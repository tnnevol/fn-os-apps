/**
 * 日志读取与排序。
 *
 * 两件事：
 *
 * 1）按时间排序。`docker logs` 给的是**流顺序**，不是时间顺序：容器里
 *    入口脚本、nginx、小雅本体、helper 各自写自己的 time 前缀，合并到
 *    同一个 stdout 之后，会出现「新的一条跑到了上面、旧的一条留在下面」。
 *    用户在长日志里找线索时看到时间倒流，会怀疑日志本身不可信。
 *
 * 2）读取应用自己的日志（server.log）。生命周期脚本直接用
 *    `>> "${TRIM_PKGVAR}/server.log"` 追加，格式是
 *    `YYYY-MM-DD HH:mm:ss - 消息`，比容器日志简单，不需要排序。
 */
import { appendFileSync, chmodSync, closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pkgVar } from '../paths.mjs'
import { writeAppLogLine } from './rotation.mjs'

/** 应用日志文件名（与 cmd/main 的 LOG_FILE 保持一致）。 */
const APP_LOG_NAME = 'server.log'

/** 尾部读取上限：日志可能很大，只读最后一段即可覆盖排查现场。 */
const MAX_TAIL_BYTES = 512 * 1024

/**
 * 日志行的时间戳格式。
 *
 * 目前见过的两种（都来自小雅容器）：
 * - `12-15-2026 16:14:07`  小雅 helper / 转存脚本
 * - `INFO[2026-12-15 14:15:22]`  alist 本体（logrus）
 *
 * 只解析到秒；没有时间前缀的行（Python traceback、aria2 进度、分隔线）
 * 视为「上一条日志的续行」，跟随上一条一起排序，避免把多行栈拆散。
 */
const TIMESTAMP_PATTERNS = [
  // 12-15-2026 16:14:07
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/, order: 'mdy' },
  // INFO[2026-12-15 14:15:22] / WARN[...] / ERROR[...]
  { re: /^(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\[(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\]/, order: 'ymd' },
  // 2026-12-15 14:15:22（裸时间前缀）
  { re: /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})/, order: 'ymd' },
]

/**
 * 解析一行日志的时间戳。
 *
 * @param {string} line 原始行
 * @returns {number|null} 毫秒时间戳（本地时区解释）；无法解析返回 null
 */
export function parseLogTime(line) {
  for (const { re, order } of TIMESTAMP_PATTERNS) {
    const match = re.exec(line)
    if (match === null) continue
    const [a, b, c] = [Number(match[1]), Number(match[2]), Number(match[3])]
    const [hour, minute, second] = [Number(match[4]), Number(match[5]), Number(match[6])]
    const [year, month, day] = order === 'mdy' ? [c, a, b] : [a, b, c]
    const time = new Date(year, month - 1, day, hour, minute, second).getTime()
    return Number.isNaN(time) ? null : time
  }
  return null
}

/**
 * 把日志文本按时间升序重排。
 *
 * 规则：
 * - 带时间戳的行是「一条日志」，其后的无时间戳行并入同一条（续行）；
 * - 同秒日志保持原有相对顺序（sort 稳定 + 用序号兜底）；
 * - 开头就出现的无时间戳行单独成组，排在最前（它们本来就没有时间归属）。
 *
 * @param {string} text 原始日志
 * @returns {string} 按时间升序的日志
 */
export function sortLogLines(text) {
  if (typeof text !== 'string' || text.trim() === '') return text

  const lines = text.split('\n')
  /** @type {Array<{at: number|null, seq: number, lines: string[]}>} */
  const entries = []
  let current = null

  for (const line of lines) {
    const at = parseLogTime(line)
    if (at !== null || current === null) {
      current = { at, seq: entries.length, lines: [line] }
      entries.push(current)
      continue
    }
    current.lines.push(line)
  }

  // 稳定排序：时间相同按出现顺序，避免同一秒内多条日志被重新打乱
  const sorted = [...entries].sort((left, right) => {
    if (left.at === null && right.at === null) return left.seq - right.seq
    if (left.at === null) return -1
    if (right.at === null) return 1
    if (left.at !== right.at) return left.at - right.at
    return left.seq - right.seq
  })

  return sorted.flatMap(entry => entry.lines).join('\n')
}

/**
 * 追加一行应用日志。
 *
 * 用途：让「元数据同步」这类跑在内存里的任务把过程写进同一个文件，
 * 用户只需在「应用日志」里看一处就能追到同步与容器的全部输出，
 * 不必在两个页面之间对照时间线。
 *
 * @param {string} message 日志内容（不包含时间前缀）
 * @param {string} [scope] 来源标记，如 'sync'，会渲染成 `[sync]`
 */
export function appendAppLog(message, scope = '') {
  const text = String(message ?? '').trim()
  if (text === '') return
  const stamp = new Date()
  const pad = n => String(n).padStart(2, '0')
  const time = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} `
    + `${pad(stamp.getHours())}:${pad(stamp.getMinutes())}:${pad(stamp.getSeconds())}`
  const prefix = scope === '' ? '' : `[${scope}] `
  const line = `${time} - ${prefix}${text}\n`
  try {
    if (!writeAppLogLine(line)) {
      // 分片流异常时退回直接追加，至少不丢当前日志
      appendFileSync(appLogPath(), line, { mode: 0o644 })
    }
    // 首次创建时补一次权限：生命周期脚本以包用户写，其它用户只读即可
    chmodSync(appLogPath(), 0o644)
  }
  catch {
    // 日志写不进去不应影响业务：内存里的任务日志仍然可用
  }
}

/** 应用日志路径。 */
export function appLogPath() {
  return join(pkgVar, APP_LOG_NAME)
}

/**
 * 读取一个日志文件末尾，按行边界截断。
 *
 * @param {string} path 日志文件
 * @param {number} maxBytes 最大字节数
 * @returns {{text: string, size: number}}
 */
function readFileTail(path, maxBytes = MAX_TAIL_BYTES) {
  let size = 0
  try {
    size = statSync(path).size
  }
  catch {
    return { text: '', size: 0 }
  }
  const start = Math.max(0, size - maxBytes)
  const length = Math.max(0, size - start)
  const buffer = Buffer.alloc(length)
  let fd = null
  try {
    fd = openSync(path, 'r')
    readSync(fd, buffer, 0, length, start)
  }
  catch {
    return { text: '', size }
  }
  finally {
    if (fd !== null) closeSync(fd)
  }
  let text = buffer.toString('utf8')
  if (start > 0) {
    const firstBreak = text.indexOf('\n')
    text = firstBreak === -1 ? '' : text.slice(firstBreak + 1)
  }
  return { text, size }
}

/**
 * 读取应用日志尾部。
 *
 * 只读当前分片 + 最近一个归档分片的末尾，避免日志涨到几十兆时把
 * 整个文件读进内存。按行边界截断，防止读到半行。
 *
 * @param {number} tail 期望的行数
 * @returns {{ logs: string, path: string, available: boolean, reason?: string, size: number }} 日志内容
 */
export function readAppLog(tail = 500) {
  const count = Number.isInteger(tail) ? Math.min(Math.max(tail, 1), 5000) : 500
  const path = appLogPath()

  if (!existsSync(path)) {
    return {
      logs: '',
      path,
      available: false,
      reason: '尚未生成应用日志：应用还未通过飞牛生命周期脚本启动过',
      size: 0,
    }
  }

  const current = readFileTail(path)
  if (current.size === 0) {
    return { logs: '', path, available: true, size: 0 }
  }

  // 首次启用分片时旧 server.log 会归档为 *-legacy.log；把它接在后面，
  // 保证升级后打开日志页仍能看到启动/历史内容。
  let previous = { text: '', size: 0 }
  try {
    let activeReal = ''
    try {
      activeReal = realpathSync(path)
    }
    catch {
      activeReal = path
    }
    const archives = readdirSync(dirname(path))
      .filter(name => /^server-\d{4}-\d{2}-\d{2}(?:-legacy)?(?:[^/]*)\.log(?:\.\d+)?$/.test(name))
      .filter((name) => {
        try {
          return realpathSync(join(dirname(path), name)) !== activeReal
        }
        catch {
          return true
        }
      })
      .map(name => ({ name, path: join(dirname(path), name), mtime: statSync(join(dirname(path), name)).mtimeMs, size: statSync(join(dirname(path), name)).size }))
      .filter(item => item.size > 0)
      .sort((a, b) => b.mtime - a.mtime)
    if (archives.length > 0) previous = readFileTail(archives[0].path, MAX_TAIL_BYTES / 2)
  }
  catch {
    // 归档读取失败不影响当前分片
  }

  const merged = previous.text === '' ? current.text : `${previous.text}\n${current.text}`
  const lines = merged.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const picked = lines.slice(-count)

  return { logs: picked.join('\n'), path, available: true, size: current.size + previous.size }
}
