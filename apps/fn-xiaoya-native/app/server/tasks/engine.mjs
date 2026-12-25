/**
 * 任务引擎。
 *
 * 对应脚本里 `download_xiaoya_emby` / `__unzip_metadata` 那一整套流程，
 * 但把「进程内阻塞执行 + exit 1」改成「可查询状态的后台任务」：
 * 面板刷新、网络断开、请求超时都不会打断任务，失败后也能拿到原因。
 *
 * 设计约束：
 * - 单任务串行。脚本时代并发执行会互相覆盖 temp 目录，这里显式排队。
 * - 状态落盘。进程重启后任务列表还在，运行中的任务标记为中断而不是永远 running。
 * - 日志环形。长下载会产出大量进度行，只保留最近若干条，避免把磁盘写满。
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { badRequest, conflict, notFound } from '../http/respond.mjs'
import { extractWithGlue } from '../docker/manager.mjs'
import { configDir, embyConfigDir, ensureDirs, isDev, mediaRoot, stateDir, tempDir, xiaoyaMediaDir } from '../paths.mjs'
import { mediaSubdir, resolveMediaDir } from '../trim/media-dir.mjs'
import { readSign } from '../config/sign.mjs'
import { appendAppLog } from '../logs/app-log.mjs'
import { metadataDownloadUrl } from '../alist/connectivity.mjs'
import { cancelSync, clearSyncHistory, syncSnapshot } from '../sync/task.mjs'
import { readStrmReplaceConfig } from '../sync/strm-config.mjs'
import { replaceLocalStrmFiles } from '../sync/strm.mjs'

const LOG_LIMIT = 400
/** 单条任务日志最大字符数，避免一条批量文件记录撑爆内存/SSE。 */
const LOG_MAX_LINE = 2000
/** 单任务日志总字节上限，超过后从最旧日志开始淘汰。 */
const LOG_MAX_BYTES = 128 * 1024
/** 任务详情 SSE 每次只发送最近一段日志，避免高频推送全量日志。 */
const DETAIL_LOG_LIMIT = 120
const DETAIL_LOG_BYTES = 64 * 1024
const MAX_TASKS_KEPT = 50

/**
 * 各元数据包的最小合理体积。
 *
 * 照上游 `check_metadata_size`：小雅服务在未授权或容器未就绪时，
 * 下载地址会返回一张 HTML 错误页/提示图而不是压缩包。
 * 这些错误页通常只有几十 KB，落在门槛以下，据此可以识破
 * 「下载成功但内容是网页」的假成功。
 */
const MIN_PACKAGE_BYTES = {
  'all.mp4': 30 * 1000 * 1000,
  '115.mp4': 16 * 1000 * 1000,
  '蓝光原盘.mp4': 4_200_000,
  'config.mp4': 3_200_000,
}

/**
 * 所有元数据包的通用下限。
 *
 * PACKAGES 里新增过 json/music/短剧 三个包，但上面的精确体积门槛没跟上，
 * 导致它们走的是 `minimum === undefined` 分支——等于完全不校验，
 * 上游返回几十 KB 的 HTML 错误页也会被当成下载成功。
 * 精确门槛按包维护、会有遗漏，这里再加一层与包无关的兜底：
 * 任何真实元数据压缩包都远大于 128 KB，而错误页远小于它。
 */
const GENERIC_MIN_PACKAGE_BYTES = 128 * 1000

/** 该包生效的最小体积：精确门槛优先，否则用通用下限。 */
export function minBytesOf(name) {
  return MIN_PACKAGE_BYTES[name] ?? GENERIC_MIN_PACKAGE_BYTES
}

/**
 * 把字节数格式化成可读文本。
 *
 * 下载失败提示里要告诉用户「拿到 4.2 KB，正常应有 30 MB」，
 * 直接写字节数没人看得懂。这里是 engine 模块内部使用的私有实现，
 * 不复用前端那份——后端不依赖任何浏览器代码。
 *
 * @param {number} bytes 字节数
 * @returns {string} 例：`4.2 KB`、`30 MB`
 */
export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return `${bytes} B`
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`
}

/**
 * 元数据路径解析：优先用户授权目录，未授权时退回应用自有目录。
 *
 * 回退只为兼容升级前已经下载在旧位置的压缩包与已解压内容，
 * 新任务在授权目录存在时一律写入授权目录。
 *
 * @param {'temp'|'xiaoya'|'config'} name 子目录名
 * @returns {string} 绝对路径
 */
function mediaDirFor(name) {
  const authorized = mediaSubdir(name)
  if (authorized !== null) return authorized
  if (name === 'config') return embyConfigDir
  if (name === 'xiaoya') return xiaoyaMediaDir
  return tempDir
}

/**
 * 元数据落盘卷的剩余字节数。
 *
 * 下载前按响应头里的包大小再判一次空间，避免下到 99% 才失败。
 * 探测失败（路径不存在、平台不支持）返回 null，由调用方跳过判断——
 * 宁可少一次预检，也不能因为读不到空间就不让下载。
 *
 * @returns {number | null}
 */
export function freeBytes() {
  try {
    // 授权目录才是实际落盘位置；未授权时退回应用数据目录
    const stats = statfsSync(resolveMediaDir() ?? mediaRoot)
    return Number(stats.bavail) * Number(stats.bsize)
  }
  catch {
    return null
  }
}

/** 任务表：id → 任务对象。 */
const tasks = new Map()

/**
 * 任务变更事件。
 *
 * SSE 订阅方（/api/events/tasks）依赖它推送快照：进度、阶段、日志都
 * 可能在任务执行中变化，轮询只会让面板和真实状态错开几秒。
 */
export const taskEvents = new EventEmitter()
taskEvents.setMaxListeners(0)
/** 当前运行中的任务 id。 */
let runningId = null
/** 已请求取消的任务 id。 */
const cancelRequests = new Set()
/** strm 替换任务的取消控制器。 */
const taskAbortControllers = new Map()

/**
 * 元数据包定义。
 *
 * `target` 决定解压到 `media/xiaoya` 还是 `media/config`；
 * `dirs` 恒为空：所有元数据包统一解压到用户授权的元数据目录，
 * 不再提供「指定目录解压」（该能力已按用户要求下线）。
 */
export const PACKAGES = [
  {
    name: 'all.mp4',
    label: '全量元数据',
    desc: '普通影视分类的整体元数据',
    target: 'xiaoya',
    dirs: [],
  },
  {
    name: '115.mp4',
    label: '115 元数据',
    desc: '115 网盘相关分类元数据',
    target: 'xiaoya',
    dirs: [],
  },
  {
    name: 'config.mp4',
    label: 'Emby 配置包',
    desc: 'Emby 基础配置与相关数据，解压会覆盖现有配置',
    target: 'config',
    dirs: [],
  },
  {
    name: '蓝光原盘.mp4',
    label: '蓝光原盘元数据',
    desc: '蓝光原盘分类元数据',
    target: 'xiaoya',
    dirs: [],
  },
  {
    name: 'json.mp4',
    label: 'JSON 元数据',
    desc: '结构化元数据补充包',
    target: 'xiaoya',
    dirs: [],
  },
  {
    name: 'music.mp4',
    label: '音乐元数据',
    desc: '音乐库元数据',
    target: 'xiaoya',
    dirs: [],
  },
  {
    name: '短剧.mp4',
    label: '短剧元数据',
    desc: '短剧分类元数据',
    target: 'xiaoya',
    dirs: [],
  },
]

const packageByName = new Map(PACKAGES.map(p => [p.name, p]))

const TASK_TYPES = new Set(['download', 'extract', 'download_extract', 'cleanup', 'strm_replace'])

/** 取消信号：在阶段边界抛出，由执行主体捕获后落成 cancelled。 */
class CancelledError extends Error {}

/* ── 持久化 ───────────────────────────────────────────── */

const tasksFile = () => join(stateDir, 'tasks.json')

/** 从磁盘加载任务列表；上次未结束的任务标记为中断。 */
export function loadTasks() {
  ensureDirs()
  let parsed = []
  try {
    parsed = JSON.parse(readFileSync(tasksFile(), 'utf8'))
  }
  catch {
    // 首次启动没有状态文件，或文件损坏；两种都不应阻止服务启动
    parsed = []
  }
  tasks.clear()
  if (!Array.isArray(parsed)) return
  let changed = false
  for (const task of parsed) {
    if (typeof task?.id !== 'string') continue
    if (!Array.isArray(task.logs)) task.logs = []
    if (task.status === 'running' || task.status === 'pending') {
      // 进程已重启，这些任务不可能还在跑；标成中断而不是留着假的 running
      task.status = 'interrupted'
      task.stage = 'interrupted'
      task.finishedAt = task.finishedAt ?? Date.now()
      task.logs.push(`[${stamp()}] 应用重启，任务被中断`)
      changed = true
    }
    tasks.set(task.id, task)
  }
  // 中断状态必须写回磁盘：否则进程再次崩溃时状态文件里仍是 running，
  // 面板会长期显示「运行中」而实际没有任何任务在跑。
  if (changed) persist()
}

/** 落盘（只保留最近若干条，避免状态文件无限增长）。 */
function persist() {
  ensureDirs()
  const kept = [...tasks.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_TASKS_KEPT)
  writeFileSync(tasksFile(), JSON.stringify(kept, null, 2), { mode: 0o600 })
}

/** 时间戳前缀，便于日志对齐。 */
function stamp() {
  return new Date().toISOString().slice(11, 19)
}

/** 追加环形日志。 */
function log(task, line) {
  const text = String(line)
  const clipped = text.length > LOG_MAX_LINE ? `${text.slice(0, LOG_MAX_LINE)}…` : text
  task.logs.push(`[${stamp()}] ${clipped}`)
  while (task.logs.length > LOG_LIMIT) task.logs.shift()
  while (task.logs.length > 1 && Buffer.byteLength(task.logs.join('\n')) > LOG_MAX_BYTES) task.logs.shift()
  task.logSeq = (task.logSeq ?? 0) + 1
  task.updatedAt = Date.now()
  taskEvents.emit('change', task.id)
}

/** 更新任务字段并落盘。 */
function patch(task, fields) {
  Object.assign(task, fields, { updatedAt: Date.now() })
  persist()
  taskEvents.emit('change', task.id)
}

/* ── 查询 ─────────────────────────────────────────────── */

/** 去掉日志的摘要视图（列表用）。 */
function summary(task) {
  const { logs, ...rest } = task
  return { ...rest, logCount: logs?.length ?? 0 }
}

/** 任务列表，最新在前。 */
export function listTasks() {
  const list = [...tasks.values()].sort((a, b) => b.createdAt - a.createdAt).map(summary)
  const sync = syncTaskView()
  if (sync !== null) list.push(sync)
  return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

/** 把独立同步状态适配成统一任务列表中的一项。 */
function syncTaskView() {
  const state = syncSnapshot()
  if (state.status === 'idle' && !state.startedAt && !state.finishedAt) return null
  return {
    id: 'sync',
    type: 'sync',
    label: '元数据同步',
    package: null,
    dirs: [],
    status: state.status === 'running' ? 'running' : state.status === 'succeeded' ? 'succeeded' : state.status === 'cancelled' ? 'cancelled' : 'failed',
    stage: state.stage,
    progress: state.progress,
    done: state.done,
    total: state.total,
    downloaded: state.downloaded,
    skipped: state.skipped,
    failed: state.failed,
    message: state.message,
    createdAt: state.startedAt ?? state.finishedAt ?? 0,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    logCount: state.logs.length,
  }
}

/** 单任务详情，支持日志增量读取。 */
export function getTask(id, { logOffset = 0 } = {}) {
  if (id === 'sync') {
    const state = syncSnapshot()
    const offset = Number.isInteger(logOffset) && logOffset > 0 ? logOffset : 0
    return {
      ...syncTaskView(),
      logs: state.logs.slice(offset),
      logCursor: offset + state.logs.length,
    }
  }
  const task = tasks.get(id)
  if (task === undefined) throw notFound('任务不存在', '请刷新任务列表')
  const offset = Number.isInteger(logOffset) && logOffset > 0 ? logOffset : 0
  return { ...summary(task), logs: task.logs.slice(offset), logCursor: offset + task.logs.length }
}

/** 任务详情 SSE 使用的紧凑日志：限制条数和总字节，防止高频推送大数组。 */
export function compactTaskLogs(logs) {
  let selected = Array.isArray(logs) ? logs.slice(-DETAIL_LOG_LIMIT) : []
  while (selected.length > 1 && Buffer.byteLength(selected.join('\n')) > DETAIL_LOG_BYTES) {
    selected = selected.slice(1)
  }
  return selected
}

/** 是否有任务在运行。 */
export function hasRunningTask() {
  return runningId !== null
}

/* ── 元数据包状态 ─────────────────────────────────────── */

/** 文件大小；不存在返回 0。 */
function sizeOf(path) {
  try {
    return statSync(path).size
  }
  catch {
    return 0
  }
}

/** 安全列目录。 */
function entries(path) {
  try {
    return readdirSync(path)
  }
  catch {
    return []
  }
}

/**
 * 汇总每个元数据包的本地状态。
 *
 * 刻意区分「下载不完整」：存在 `.part`/`.aria2` 说明上次中断，
 * 此时解压只会得到半成品，必须让用户先决定续传还是删除。
 */
export function packagesStatus() {
  /*
   * 有标记文件时只信标记：历史任务回填只用于「升级前没有标记文件」的
   * 一次迁移。否则用户删掉目录/重下压缩包后，旧任务记录会一直把状态
   * 标成已解压。
   */
  const markerExists = existsSync(extractedStoreFile())
  const extractedNames = markerExists
    ? new Set(Object.keys(readExtractedStore()))
    : extractedFromHistory()
  return PACKAGES.map((pkg) => {
    const archive = archivePathFor(pkg.name)
    const size = sizeOf(archive)
    const incomplete = existsSync(`${archive}.part`) || existsSync(`${archive}.aria2`)
    const targetRoot = mediaDirFor(pkg.target === 'config' ? 'config' : 'xiaoya')
    /*
     * 「已解压」必须按包判断。
     *
     * 所有包解压到同一个 xiaoya 目录，之前用「目录非空」判断，
     * 结果解压过任意一个包后，7 个包全部显示已解压（真机就是这么错的）。
     * 现在读按包记录的解压标记，再用历史成功任务回填。
     */
    /*
     * 已解压必须同时满足：压缩包还在 + 有解压记录。
     * 用户删掉 temp 里的包后，状态应回到「未下载」，不能被历史标记
     * 继续标成已解压。
     */
    const extracted = size > 0 && extractedNames.has(pkg.name)
    return {
      name: pkg.name,
      label: pkg.label,
      desc: pkg.desc,
      dirs: pkg.dirs,
      target: pkg.target,
      targetPath: targetRoot,
      size,
      downloaded: size > 0,
      incomplete,
      extracted,
    }
  })
}

/**
 * 读取小雅上元数据文件的真实信息（大小、修改时间）。
 *
 * 面板的「本地大小」只说明有没有下载过；用户还需要知道远端包多大、
 * 什么时候更新，才能判断该不该重下。数据来自小雅自己的 AList 接口：
 * 它知道分享里的文件元信息，也带鉴权 token。
 *
 * 失败（容器未起、token 未生成、接口变更）一律返回 null，不阻塞列表。
 *
 * @param {string} name 包文件名
 * @returns {Promise<{size: number, mtime: string|null}|null>} 远端信息
 */
/** 远端信息读取失败：同一原因只记一次，避免每次刷新都刷日志 */
const remoteMetaWarnings = new Set()

/**
 * 记录一次远端读取失败。
 *
 * @param {string} reason 失败原因
 */
function warnRemoteMeta(reason) {
  if (remoteMetaWarnings.has(reason)) return
  remoteMetaWarnings.add(reason)
  appendAppLog(`读取元数据信息失败：${reason}`, 'metadata')
}

/** 远端信息缓存：包列表会在页面打开时并发查询，避免每次都打容器。 */
const remoteMetaCache = new Map()
const REMOTE_META_TTL = 60_000

async function remotePackageMeta(name) {
  const cached = remoteMetaCache.get(name)
  if (cached !== undefined && Date.now() - cached.at < REMOTE_META_TTL) return cached.value

  /*
   * 接口与 HEAD 并发：
   * - AList 接口给准确的 size/mtime/hash_info；
   * - HEAD 的 ETag 在单段上传时就是 MD5。
   * 串行会叠加两个超时（曾在真机上把列表接口拖到 15s 以上，触发前端
   * axios 超时，整张表变成空）。并发后单包最多等一个超时时间。
   */
  const [viaApi, viaHead] = await Promise.all([
    remoteMetaViaApi(name),
    remoteMetaViaHead(name),
  ])

  let value = null
  if (viaApi !== null && viaHead !== null) {
    value = {
      size: viaApi.size || viaHead.size,
      mtime: viaApi.mtime ?? viaHead.mtime,
      sha1: viaApi.sha1 ?? viaHead.sha1 ?? null,
      md5: viaApi.md5 ?? viaHead.md5 ?? null,
    }
  }
  else {
    value = viaApi ?? viaHead
  }
  // 只缓存成功结果：容器刚启动时的 null 一旦缓存，页面会一直显示「—」
  if (value !== null) remoteMetaCache.set(name, { value, at: Date.now() })
  return value
}

/** AList 接口读取（路径信息最准确）。 */
async function remoteMetaViaApi(name) {
  let token = ''
  try {
    token = readFileSync(join(configDir, 'alist_auth_token.txt'), 'utf8').trim()
  }
  catch {
    return null
  }
  if (token === '') return null

  try {
    const response = await fetch('http://127.0.0.1:5678/api/fs/get', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: token },
      body: JSON.stringify({ path: `/元数据/${name}`, password: '' }),
      signal: AbortSignal.timeout(8000),
    })
    const payload = await response.json().catch(() => null)
    const data = payload?.data
    if (payload?.code !== 200 || data === null || typeof data !== 'object') {
      warnRemoteMeta(`接口返回 ${payload?.code ?? '非 JSON'}：${payload?.message ?? '无说明'}`)
      return null
    }
    const info = data.hash_info ?? {}
    return {
      size: typeof data.size === 'number' ? data.size : 0,
      mtime: typeof data.modified === 'string' ? data.modified : null,
      // AList 的 hash_info 字段名因驱动而异，统一收成小写
      sha1: typeof info.sha1 === 'string' ? info.sha1.toLowerCase() : null,
      md5: typeof info.md5 === 'string' ? info.md5.toLowerCase() : null,
    }
  }
  catch (error) {
    warnRemoteMeta(error instanceof Error ? error.message : String(error))
    return null
  }
}

/** 通过下载地址 HEAD 拿大小与修改时间（需要签名，强制登录时同样适用）。 */
async function remoteMetaViaHead(name) {
  try {
    const sign = readSign()
    const url = `http://127.0.0.1:5678/d/${encodeURIComponent('元数据')}/${encodeURIComponent(name)}${sign.query ?? ''}`
    /*
     * 用 Range 只取 1 字节。
     *
     * CDN 对 HEAD 常常不给 content-length（分块传输），而磁盘/网盘后端
     * 支持 Range：返回 206 时 content-range 里带着文件总大小，比 HEAD
     * 稳定得多，也只消耗一个字节。
     */
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok && response.status !== 206) return null

    const range = response.headers.get('content-range') ?? ''
    const total = /\/(\d+)$/.exec(range)
    /*
     * 只有 206 的 content-range 才是可靠的文件总大小。
     *
     * 未签名/被强制登录时小雅会返回 200 + 约 256 B 的登录页 HTML，
     * 之前把它的 content-length 当成元数据大小，表格里所有包都显示
     * 256 B。200 只在 Content-Type 明确不是 HTML 且体积像样时采信。
     */
    let length = 0
    if (total !== null) {
      length = Number(total[1])
    }
    else if (response.status === 200) {
      const type = (response.headers.get('content-type') ?? '').toLowerCase()
      const size = Number(response.headers.get('content-length') ?? 0)
      if (type.includes('text/html') || !Number.isFinite(size) || size < 1024 * 1024) return null
      length = size
    }
    const modified = response.headers.get('last-modified')
    if (!Number.isFinite(length) || length <= 0) return null

    /*
     * 对象存储的 ETag 在「单段上传」时就是文件 MD5。
     * 小雅元数据包体积大，可能是分片上传（ETag 形如 xxx-3），
     * 只有 32 位纯十六进制时才当作 MD5 使用，避免拿错值去比对。
     */
    const etag = (response.headers.get('etag') ?? '').replace(/"/g, '').toLowerCase()
    const etagMd5 = /^[0-9a-f]{32}$/.test(etag) ? etag : null

    return {
      size: length,
      mtime: modified === null ? null : new Date(modified).toISOString(),
      sha1: null,
      md5: etagMd5,
    }
  }
  catch {
    return null
  }
}

/**
 * 元数据包状态 + 远端文件信息。
 *
 * 与 packagesStatus 分开：远端查询要访问容器，容器没起时也不能让
 * 列表接口失败或长时间等待，因此并发查询且每条 3 秒超时。
 *
 * @returns {Promise<Array<object>>} 包状态
 */
export async function packageRemoteMeta(name) {
  if (!packageByName.has(name)) throw badRequest(`未知元数据包：${String(name)}`, '请从列表中选择元数据包')
  return remotePackageMeta(name)
}

/* ── 创建与取消 ───────────────────────────────────────── */

/**
 * 创建任务并立即入队执行。
 *
 * @param {{type: string, package: string, dirs?: string[]}} input
 */
export function createTask(input) {
  const { type, package: pkgName } = input ?? {}
  const restart = input?.restart === true
  if (!TASK_TYPES.has(type)) {
    throw badRequest('不支持的任务类型', '支持：下载、解压、下载并解压、清理压缩包、STRM 批量替换')
  }
  if (type === 'strm_replace') {
    if (resolveMediaDir() === null) throw badRequest('尚未选择元数据目录', '请先授权一个元数据目录')
    const strmFrom = typeof input.strmFrom === 'string' ? input.strmFrom.trim() : ''
    const strmTo = typeof input.strmTo === 'string' ? input.strmTo.trim() : ''
    if (strmFrom === '' || strmTo === '') throw badRequest('请填写原内容和替换内容', 'strm 中匹配到的内容会全部替换，不能为空')
    const now = Date.now()
    const task = {
      id: randomUUID(),
      type,
      package: 'strm_replace',
      label: 'STRM 批量替换',
      strmFrom,
      strmTo,
      dirs: [],
      status: 'pending',
      stage: 'queued',
      progress: 0,
      total: 0,
      done: 0,
      changed: 0,
      failed: 0,
      message: '已加入队列',
      logs: [],
      logSeq: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    }
    tasks.set(task.id, task)
    persist()
    queueMicrotask(() => {
      if (runningId === null) void runTask(task)
      else {
        patch(task, { status: 'pending', stage: 'queued', message: '已排队，等待前一个任务完成' })
        log(task, '已加入队列，等待前一个任务完成')
      }
    })
    return summary(task)
  }
  const pkg = packageByName.get(pkgName)
  if (pkg === undefined) throw badRequest(`未知元数据包：${String(pkgName)}`, '请从列表中选择元数据包')

  /*
   * 同一时间仍只执行一个任务，但允许把其它包加入队列。
   * 只有同一元数据包已有排队/运行中的任务时才拒绝，避免重复点击。
   */
  const samePackageTask = [...tasks.values()].find(
    item => item.package === pkg.name && (item.status === 'running' || item.status === 'pending'),
  )
  if (samePackageTask !== undefined) {
    throw conflict(
      `该元数据包已有任务：${samePackageTask.label ?? pkg.label}`,
      '请等待该包的任务完成，或在任务列表中取消后再试',
    )
  }

  // 所有下载/解压都落在用户授权的元数据目录；未授权时直接拒绝，
  // 避免任务写到应用自有目录、用户之后找不到文件。
  if (type !== 'cleanup' && resolveMediaDir() === null) {
    throw badRequest(
      '尚未选择元数据目录',
      '请先在页面上方的「元数据目录」中授权一个目录，再执行下载与解压',
    )
  }

  const dirs = Array.isArray(input?.dirs) ? input.dirs.filter(d => typeof d === 'string') : []

  const now = Date.now()
  const task = {
    id: randomUUID(),
    type,
    package: pkg.name,
    label: pkg.label,
    dirs,
    /** 重新下载：清掉旧压缩包/分片，忽略断点从 0 开始 */
    restart,
    /*
     * 位置信息：用户排查时最常问「文件到底在哪」。
     * - remotePath 是它在小雅里的路径（下载来源）；
     * - downloadDir 是宿主机上的下载目录（面板点击可用文件管理器打开）。
     */
    remotePath: `/元数据/${pkg.name}`,
    downloadDir: mediaDirFor('temp'),
    archivePath: archivePathFor(pkg.name),
    verify: null,
    status: 'pending',
    stage: 'queued',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speed: 0,
    message: '已加入队列',
    logs: [],
    logSeq: 0,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
  }
  tasks.set(task.id, task)
  persist()
  // 让创建请求先返回，任务在下一个微任务开始，避免请求被长任务拖住
  queueMicrotask(() => {
    if (runningId === null) void runTask(task)
    else {
      patch(task, { status: 'pending', stage: 'queued', message: '已排队，等待前一个任务完成' })
      log(task, '已加入队列，等待前一个任务完成')
    }
  })
  return summary(task)
}

/** 清除已结束的任务记录；默认清除全部，也可按状态筛选。 */
export function clearTaskRecords(statuses = []) {
  const clearable = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])
  const wanted = Array.isArray(statuses) && statuses.length > 0 ? new Set(statuses) : null
  let cleared = 0
  let skipped = 0
  for (const [id, task] of [...tasks.entries()]) {
    if (!clearable.has(task.status)) {
      skipped += 1
      continue
    }
    if (wanted !== null && !wanted.has(task.status)) continue
    tasks.delete(id)
    cleared += 1
  }
  const sync = syncTaskView()
  if (sync !== null && clearable.has(sync.status) && (wanted === null || wanted.has(sync.status))) {
    clearSyncHistory()
    cleared += 1
  }
  persist()
  taskEvents.emit('change', null)
  return { cleared, skipped }
}

/** 请求取消。 */
export function cancelTask(id) {
  if (id === 'sync') return cancelSync()
  const task = tasks.get(id)
  if (task === undefined) throw notFound('任务不存在', '请刷新任务列表')
  if (task.status !== 'running' && task.status !== 'pending') {
    throw conflict('任务已结束，无法取消', '请刷新任务列表')
  }
  if (task.status === 'pending') {
    // 排队中的任务尚未占用 Docker/网络，直接落成取消并让出位置
    patch(task, { status: 'cancelled', stage: 'cancelled', message: '任务已取消', finishedAt: Date.now() })
    log(task, '已取消排队任务')
    return summary(task)
  }
  cancelRequests.add(id)
  taskAbortControllers.get(id)?.abort(new Error('任务已取消'))
  log(task, '收到取消请求，正在停止当前操作')
  patch(task, { message: '正在取消' })
  return summary(task)
}

/** 删除 temp 下的归档与残留分片，不触碰已解压的媒体目录。 */
function removeArchive(pkgName) {
  const pkg = packageByName.get(pkgName)
  if (pkg === undefined) throw badRequest(`未知元数据包：${pkgName}`, '请从列表中选择元数据包')
  const removed = []
  for (const name of [pkg.name, `${pkg.name}.part`, `${pkg.name}.aria2`]) {
    for (const path of [join(mediaDirFor('temp'), name), join(tempDir, name)]) {
      if (existsSync(path)) {
        rmSync(path, { force: true })
        if (!removed.includes(name)) removed.push(name)
      }
    }
  }
  return removed
}

/** 面板手动删除压缩包。 */
export function cleanupArchive(pkgName) {
  const active = [...tasks.values()].find(
    item => item.package === pkgName && (item.status === 'running' || item.status === 'pending'),
  )
  if (active !== undefined) throw conflict('该包有任务正在执行或排队', '请等待任务结束后再删除压缩包')
  return { removed: removeArchive(pkgName) }
}

/* ── 执行 ─────────────────────────────────────────────── */

/** 取消检查点：只在阶段边界检查，避免打断正在写入的文件。 */
function checkpoint(task) {
  if (!cancelRequests.has(task.id)) return
  cancelRequests.delete(task.id)
  throw new CancelledError()
}

/** 执行 STRM 批量替换任务（只读本地配置与本地 strm，不访问远端）。 */
async function runStrmReplaceTask(task) {
  const root = resolveMediaDir()
  if (root === null) throw new Error('尚未选择元数据目录')
  const saved = readStrmReplaceConfig()
  const strmFrom = typeof task.strmFrom === 'string' && task.strmFrom !== '' ? task.strmFrom : saved.strmFrom
  const strmTo = typeof task.strmTo === 'string' && task.strmTo !== '' ? task.strmTo : saved.strmTo
  if (strmFrom === '' || strmTo === '') {
    throw new Error('请填写原内容和替换内容')
  }
  const base = join(root, 'xiaoya')
  appendAppLog(`STRM 批量替换开始：${base}`, 'strm')
  const controller = taskAbortControllers.get(task.id) ?? new AbortController()
  if (!taskAbortControllers.has(task.id)) taskAbortControllers.set(task.id, controller)
  patch(task, { status: 'running', stage: 'replacing', startedAt: Date.now(), message: '开始扫描本地 strm' })
  log(task, '开始扫描本地 strm 文件')
  let lastProgress = 0
  // 批量写日志：逐文件同步 append + chmod 会让大目录任务产生巨量 I/O。
  let pendingTaskLogs = []
  let pendingAppLogs = []
  function flushFileLogs() {
    if (pendingTaskLogs.length > 0) {
      log(task, pendingTaskLogs.join('\n'))
      pendingTaskLogs = []
    }
    if (pendingAppLogs.length > 0) {
      appendAppLog(`STRM 文件记录：${pendingAppLogs.join('；')}`, 'strm')
      pendingAppLogs = []
    }
  }
  const result = await replaceLocalStrmFiles(base, strmFrom, strmTo, (progress) => {
    if (Date.now() - lastProgress < 300 && progress.done < progress.total) return
    lastProgress = Date.now()
    patch(task, {
      done: progress.done,
      total: progress.total,
      changed: progress.changed,
      failed: progress.failed,
      skipped: progress.skipped,
      progress: progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 100,
      message: `已处理 ${progress.done}/${progress.total}`,
    })
  }, controller.signal, (file) => {
    if (!file.ok) {
      if (file.skipped) {
        pendingTaskLogs.push(`跳过（无权限）：${file.file}`)
        pendingAppLogs.push(`跳过（无权限）：${file.file}`)
      }
      else {
        pendingTaskLogs.push(`替换失败：${file.file}（${file.reason ?? '未知错误'}）`)
        pendingAppLogs.push(`失败：${file.file}（${file.reason ?? '未知错误'}）`)
      }
    }
    else if (file.changed === true) {
      pendingTaskLogs.push(`已替换：${file.file}`)
      pendingAppLogs.push(`已替换：${file.file}`)
    }
    if (pendingTaskLogs.length >= 20) flushFileLogs()
  })
  flushFileLogs()
  if (controller.signal.aborted) throw new CancelledError()
  log(task, `STRM 批量替换完成：共 ${result.total} 个，替换 ${result.changed} 个，失败 ${result.failed} 个，跳过无权限 ${result.skipped} 个`)
  appendAppLog(`STRM 批量替换完成：共 ${result.total} 个，替换 ${result.changed} 个，失败 ${result.failed} 个，跳过无权限 ${result.skipped} 个`, 'strm')
  patch(task, {
    status: 'succeeded',
    stage: 'completed',
    done: result.done,
    total: result.total,
    changed: result.changed,
    failed: result.failed,
    skipped: result.skipped,
    progress: 100,
    message: '批量替换完成',
    finishedAt: Date.now(),
  })
}

/** 执行任务主体。 */
async function runTask(task) {
  runningId = task.id
  // 解压/下载阶段也需要可取消信号；STRM 任务复用同一 controller。
  taskAbortControllers.set(task.id, new AbortController())
  patch(task, { status: 'running', stage: 'starting', startedAt: Date.now(), message: '开始执行' })
  try {
    if (task.type === 'strm_replace') {
      await runStrmReplaceTask(task)
      return
    }
    const pkg = packageByName.get(task.package)
    if (pkg === undefined) throw new Error('元数据包定义丢失')
    checkpoint(task)

    if (task.type === 'cleanup') {
      const removed = removeArchive(task.package)
      log(task, `已删除：${removed.join('、') || '无残留文件'}`)
      patch(task, { status: 'succeeded', stage: 'completed', progress: 100, message: '清理完成', finishedAt: Date.now() })
      return
    }

    if (pkg.target === 'config' && task.type !== 'download') {
      log(task, '注意：配置包解压会覆盖现有 Emby 配置目录')
    }

    if (task.type === 'download' || task.type === 'download_extract') {
      await downloadStage(task, pkg, taskAbortControllers.get(task.id)?.signal)
      checkpoint(task)
    }

    if (task.type !== 'download') {
      await extractStage(task, pkg, taskAbortControllers.get(task.id)?.signal)
      checkpoint(task)
    }

    log(task, '任务完成')
    patch(task, { status: 'succeeded', stage: 'completed', progress: 100, message: '任务完成', finishedAt: Date.now() })
  }
  catch (error) {
    // 无论成功失败都清掉配置包的临时解压目录，避免残留占用空间
    cleanupConfigStaging()
    if (error instanceof CancelledError || taskAbortControllers.get(task.id)?.signal.aborted === true) {
      log(task, '任务已取消')
      patch(task, { status: 'cancelled', stage: 'cancelled', message: '任务已取消', finishedAt: Date.now() })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    log(task, `失败：${message}`)
    patch(task, { status: 'failed', stage: 'failed', message, finishedAt: Date.now() })
  }
  finally {
    taskAbortControllers.delete(task.id)
    runningId = null
    persist()
    // 队列中还有任务则继续执行下一个
    const next = [...tasks.values()]
      .filter(item => item.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)[0]
    if (next !== undefined) queueMicrotask(() => void runTask(next))
  }
}

/**
 * 下载阶段。
 *
 * 用内置 fetch 流式写盘，并按 Range 续传：
 * 元数据动辄数 GB，断线重下对用户不可接受。
 */
async function downloadStage(task, pkg, signal = null) {
  const archive = archivePathFor(pkg.name)
  const partial = `${archive}.part`

  if (task.restart) {
    // 用户明确选择「重新下载」：旧包/旧分片都不可信，从 0 开始
    rmSync(archive, { force: true })
    rmSync(partial, { force: true })
    rmSync(`${archive}.aria2`, { force: true })
    log(task, '重新下载：已清理旧压缩包与断点分片')
  }
  else if (existsSync(archive)) {
    log(task, '压缩包已存在，跳过下载，改为校验现有文件')
    const remoteExisting = await remotePackageMeta(pkg.name)
    // 已存在的文件没有增量哈希，只能读一遍（此时通常是在排查上一次下载）
    const verifyExisting = await verifyArchive(task, archive, remoteExisting, null)
    patch(task, {
      stage: 'downloaded',
      progress: 100,
      message: verifyExisting.ok === null ? '压缩包已存在（哈希已记录）' : '压缩包已存在并通过哈希校验',
      verify: verifyExisting,
    })
    return
  }

  /*
   * 必须走 metadataDownloadUrl：强制登录开启时 /d/ 需要 ?sign=md5(guestpass)，
   * 否则小雅会返回登录页（约 90 KB 的 HTML），体积校验虽然能拦住，
   * 但用户只会看到「下载内容异常」而不是真正原因。
   * 这里原来自己拼 URL，漏掉了签名。
   */
  const url = metadataDownloadUrl(pkg.name, alistBaseUrl())
  log(task, `下载地址：${url}`)

  let existing = sizeOf(partial)
  const headers = existing > 0 ? { Range: `bytes=${existing}-` } : {}
  if (existing > 0) log(task, `从 ${existing} 字节续传`)

  /**
   * 连不上上游时给出可操作的提示。
   *
   * 不包这层，Node 只会抛「fetch failed」——用户完全看不出该去做什么。
   * 下载地址固定指向本机 5678（小雅容器），连不上最常见的原因就是
   * 容器还没创建或没启动。
   */
  let response
  try {
    response = await fetch(url, { headers, redirect: 'follow', signal })
  }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `无法连接下载地址（${url}）：${reason}。`
      + '小雅元数据由本机小雅服务提供，请先到「小雅服务」确认容器已创建并启动，再重试下载',
    )
  }
  if (!response.ok && response.status !== 206) {
    throw new Error(`下载失败（HTTP ${response.status}），请确认小雅服务已启动且账号授权有效`)
  }
  if (response.body === null) throw new Error('下载响应为空，请检查小雅服务状态')

  /*
   * 服务端支持 Range 时返回 206；如果返回 200，说明断点没有生效，
   * 不能以 append 方式把完整文件接到旧分片后面，否则文件会损坏。
   * 这种情况直接从头写。
   */
  const contentRange = response.headers.get('content-range') ?? ''
  const rangeStart = /^bytes\s+(\d+)-/i.exec(contentRange)?.[1]
  if (existing > 0 && (response.status !== 206 || (rangeStart !== undefined && Number(rangeStart) !== existing))) {
    log(task, '服务端未按断点返回，改为从 0 重新下载')
    existing = 0
  }

  /**
   * 下载前先按响应头判断：体积明显偏小就不必白下。
   *
   * 小雅未就绪时返回的是 HTML 页面，content-length 只有几十 KB。
   */
  const expectLength = Number(response.headers.get('content-length') ?? 0)
  const minimumBytes = minBytesOf(pkg.name)
  if (expectLength > 0 && expectLength < minimumBytes) {
    throw new Error(
      `下载地址返回的内容只有 ${formatBytes(expectLength)}，远小于正常的 ${formatBytes(minimumBytes)}。`
      + '实际返回的是错误页或提示图（不是压缩包），通常因小雅容器尚未就绪或账号授权失效。'
      + '请先到「小雅服务」确认容器状态与账号授权，等容器就绪后重试',
    )
  }

  const rangeTotal = /\/(\d+)$/.exec(contentRange)?.[1]
  const remaining = Number(response.headers.get('content-length') ?? 0)
  const total = rangeTotal !== undefined
    ? Number(rangeTotal)
    : existing + remaining
  patch(task, { stage: 'downloading', totalBytes: total })

  // 拿到真实大小后再校验一次剩余空间。
  // 创建任务时的 300G 是上游脚本沿用的粗粒度门槛，但单个包的实际大小
  // 只有响应头才知道；这里按「剩余空间要够装下整个包并留出解压余量」再判一次，
  // 避免下载到 99% 才因空间不足失败。
  if (!isDev && total > 0) {
    const free = freeBytes()
    // 解压后的体积通常是压缩包的数倍，按 2 倍预留
    const needed = Math.max(total, total * 2 - existing)
    if (free !== null && free < needed) {
      throw new Error(
        `剩余空间不足：需要约 ${formatBytes(needed)}（含解压余量），当前仅 ${formatBytes(free)}。`
        + '请清理空间后重试',
      )
    }
  }

  /*
   * 下载前取一次远端哈希，用于下载完成后校验。
   *
   * 拿不到（AList 接口不可用）不影响下载：仍会计算本地哈希并如实说明
   * 「远端未提供，无法比对」，而不是假装校验通过。
   */
  const remote = await remotePackageMeta(pkg.name)
  patch(task, { remoteHash: remote === null ? null : { sha1: remote.sha1, md5: remote.md5 } })

  const hashers = {
    md5: createHash('md5'),
    sha1: createHash('sha1'),
    sha256: createHash('sha256'),
  }

  /*
   * 续传时不要先读几十 GB 的旧分片补哈希：真机上这一步会让任务
   * 长时间停在「开始执行」，用户以为继续下载失效，也无法取消。
   * 续传完成时不声称整包哈希通过，明确标记为未校验。
   */
  const resumed = existing > 0
  const sink = createWriteStream(partial, { flags: existing > 0 ? 'a' : 'w' })
  let received = existing
  let tickAt = Date.now()
  let tickBytes = received

  try {
    for await (const chunk of response.body) {
      // 下载过程中不中断，只在块之间响应取消，保证落盘内容连续
      if (cancelRequests.has(task.id)) break
      sink.write(chunk)
      // 边下边算：完成时不必再把几十 GB 的文件读一遍
      for (const hasher of Object.values(hashers)) hasher.update(chunk)
      received += chunk.length
      const now = Date.now()
      if (now - tickAt >= 1000) {
        patch(task, {
          downloadedBytes: received,
          totalBytes: total,
          speed: Math.round(((received - tickBytes) * 1000) / (now - tickAt)),
          progress: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0,
        })
        tickAt = now
        tickBytes = received
      }
    }
  }
  finally {
    await new Promise(resolve => sink.end(resolve))
  }

  checkpoint(task)

  if (total > 0 && received < total) {
    throw new Error(`下载不完整：已获取 ${received} / ${total} 字节，可稍后重试续传`)
  }

  /**
   * 体积门槛：挡掉「下载到的是网页」这种假成功。
   *
   * 那种情况 HTTP 状态是 200、字节数也收得完整，只有体积能识破。
   */
  const minimum = minBytesOf(pkg.name)
  if (received < minimum) {
    rmSync(partial, { force: true })
    throw new Error(
      `下载内容异常：${pkg.name} 只有 ${formatBytes(received)}，`
      + `远小于正常的 ${formatBytes(minimum)}。`
      + '实际拿到的是错误页或提示图而非压缩包，通常因小雅容器尚未就绪或账号授权失效。'
      + '请确认「小雅服务」运行正常且账号授权有效后重新下载',
    )
  }

  renameSync(partial, archive)
  // 外部下载器残留的 .aria2 会让状态一直显示「下载不完整」
  rmSync(`${archive}.aria2`, { force: true })
  // 新压缩包意味着旧的解压记录失效，等本次解压成功后再写入
  clearExtractedMarker(task.package)
  log(task, `下载完成：${received} 字节`)

  // 只有从头下载时增量哈希才是完整的；续传不阻塞读取旧分片
  const verify = resumed
    ? {
        algorithm: 'none',
        expected: null,
        actual: '',
        ok: null,
        message: '续传完成，未做整包哈希校验',
      }
    : await verifyArchive(task, archive, remote, hashers)
  patch(task, {
    stage: 'downloaded',
    progress: 100,
    speed: 0,
    downloadedBytes: received,
    message: verify.ok === null ? '下载完成（哈希已记录，远端未提供比对值）' : '下载完成并通过哈希校验',
    verify,
  })

  if (verify.ok === false) {
    throw new Error(
      `文件哈希校验失败：期望 ${verify.expected}，实际 ${verify.actual}（${verify.algorithm?.toUpperCase()}）。`
      + '文件已保留在下载目录，可删除后重新下载',
    )
  }
}

/** 解压完成标记：按包记录，避免「共享目录非空 = 所有包都解压过」的误判。 */
function extractedStoreFile() {
  return join(stateDir, 'metadata-extracted.json')
}

/**
 * 读取已解压包的标记。
 *
 * @returns {Record<string, {at: number}>} 包名 → 记录
 */
function readExtractedStore() {
  try {
    return JSON.parse(readFileSync(extractedStoreFile(), 'utf8'))
  }
  catch {
    return {}
  }
}

/**
 * 标记某个包已成功解压。
 *
 * @param {string} name 包文件名
 */
function markExtracted(name) {
  try {
    const store = readExtractedStore()
    store[name] = { at: Date.now() }
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(extractedStoreFile(), JSON.stringify(store, null, 2), { mode: 0o600 })
  }
  catch {
    // 写不进标记不影响解压结果，只是下次状态会退回「已下载」
  }
}

/**
 * 从历史任务回填解压标记。
 *
 * 升级前没有这个标记文件，但任务列表里保留着成功记录；首次读取时
 * 用它们补齐，用户不必为了状态重新解压一遍。
 *
 * @returns {Set<string>} 已解压包名集合
 */
function extractedFromHistory() {
  const result = new Set()
  for (const task of tasks.values()) {
    if (task.status !== 'succeeded') continue
    if (task.type !== 'extract' && task.type !== 'download_extract') continue
    result.add(task.package)
  }
  return result
}

/**
 * 清除全部解压标记。
 *
 * 用户删除已解压目录时调用：无法从目录反推它属于哪个元数据包，
 * 只能保守地让所有包回到「已下载、待解压」，避免状态继续骗人。
 */
export function invalidateExtractedMarkers() {
  try {
    rmSync(extractedStoreFile(), { force: true })
  }
  catch {
    // 标记文件本来不存在时不影响删除结果
  }
}

/**
 * 删除某个包的解压标记。
 *
 * @param {string} name 包文件名
 */
function clearExtractedMarker(name) {
  try {
    const store = readExtractedStore()
    if (store[name] === undefined) return
    delete store[name]
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(extractedStoreFile(), JSON.stringify(store, null, 2), { mode: 0o600 })
  }
  catch {
    // 清理失败不影响下载
  }
}

/** 本地哈希记录文件：跨任务比对，能发现文件被改写或损坏。 */
const hashStoreFile = () => join(stateDir, 'archive-hashes.json')

/**
 * 读取本地哈希记录。
 *
 * @returns {Record<string, {sha256: string, size: number, at: number}>} 包名 → 记录
 */
function readHashStore() {
  try {
    return JSON.parse(readFileSync(hashStoreFile(), 'utf8'))
  }
  catch {
    return {}
  }
}

/**
 * 写入某个包的哈希记录。
 *
 * @param {string} name 包文件名
 * @param {{sha256: string, size: number}} entry 记录
 */
function writeHashEntry(name, entry) {
  try {
    const store = readHashStore()
    store[name] = { ...entry, at: Date.now() }
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(hashStoreFile(), JSON.stringify(store, null, 2), { mode: 0o600 })
  }
  catch {
    // 记录失败不影响任务：下次仍会重新计算
  }
}

/**
 * 校验下载完成的压缩包。
 *
 * 远端提供 sha1/md5 时逐个比对；远端没有哈希时退化为「计算并记录」，
 * 返回 ok = null，绝不把未校验说成通过。
 *
 * @param {object} task 当前任务（写日志用）
 * @param {string} archive 压缩包路径
 * @param {{sha1: string|null, md5: string|null}|null} remote 远端信息
 * @param {Record<string, import('node:crypto').Hash>|null} hashers 下载时增量计算的哈希
 * @returns {Promise<object>} 校验结果
 */
export async function verifyArchive(task, archive, remote, hashers) {
  let local
  if (hashers !== null) {
    local = {
      md5: hashers.md5.digest('hex'),
      sha1: hashers.sha1.digest('hex'),
      sha256: hashers.sha256.digest('hex'),
    }
  }
  else {
    // 续传场景：增量哈希不完整，只能重新读一遍文件
    log(task, '重新读取文件以计算哈希（续传或已存在）')
    local = await hashFile(archive)
  }

  const candidates = []
  if (remote?.sha1) candidates.push({ algorithm: 'sha1', expected: remote.sha1, actual: local.sha1 })
  if (remote?.md5) candidates.push({ algorithm: 'md5', expected: remote.md5, actual: local.md5 })

  if (candidates.length === 0) {
    /*
     * 远端没给哈希时，与本地历史记录比对：
     * - 首次下载：记下 SHA-256，本次无法判定（ok=null，不谎称通过）；
     * - 之后再校验：和上次记录一致 → 通过；不一致 → 失败（文件被改/损坏）。
     */
    const size = sizeOf(archive)
    const stored = readHashStore()[task.package]
    if (stored !== undefined && typeof stored.sha256 === 'string') {
      const same = stored.sha256 === local.sha256 && stored.size === size
      log(task, same
        ? `与上次记录一致：sha256=${local.sha256}`
        : `与上次记录不一致：记录 ${stored.sha256} / 当前 ${local.sha256}`)
      return {
        algorithm: 'sha256',
        expected: stored.sha256,
        actual: local.sha256,
        ok: same,
        message: same ? '与上次记录的哈希一致' : '与上次记录的哈希不一致',
      }
    }
    writeHashEntry(task.package, { sha256: local.sha256, size })
    log(task, `已记录本地哈希：sha256=${local.sha256}（远端未提供比对值）`)
    return {
      algorithm: 'sha256',
      expected: null,
      actual: local.sha256,
      ok: null,
      message: '首次下载，已记录 SHA-256（远端未提供比对值）',
    }
  }

  const failed = candidates.find(item => item.expected !== item.actual)
  if (failed !== undefined) {
    log(task, `哈希不一致：${failed.algorithm} 期望 ${failed.expected}，实际 ${failed.actual}`)
    return { ...failed, ok: false, message: `哈希不一致（${failed.algorithm}）` }
  }
  const hit = candidates[0]
  log(task, `哈希校验通过：${hit.algorithm}=${hit.actual}`)
  return { ...hit, ok: true, message: `哈希校验通过（${hit.algorithm}）` }
}

/**
 * 流式计算文件哈希。
 *
 * @param {string} path 文件路径
 * @returns {Promise<{md5: string, sha1: string, sha256: string}>} 三种哈希
 */
function hashFile(path) {
  return new Promise((resolve, reject) => {
    const md5 = createHash('md5')
    const sha1 = createHash('sha1')
    const sha256 = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => {
      md5.update(chunk)
      sha1.update(chunk)
      sha256.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => {
      resolve({ md5: md5.digest('hex'), sha1: sha1.digest('hex'), sha256: sha256.digest('hex') })
    })
  })
}

/**
 * 压缩包路径：新位置在授权目录 temp 下；旧版本把包放在应用数据目录，
 * 首次访问时迁移过去，避免用户升级后「下载过的包不见了」。
 *
 * @param {string} name 包文件名
 * @returns {string} 压缩包绝对路径
 */
function archivePathFor(name) {
  const target = join(mediaDirFor('temp'), name)
  if (existsSync(target)) return target
  if (target.startsWith(tempDir)) return target

  // 旧位置：TRIM_PKGVAR/media/temp（升级前下载的包）
  const legacy = join(tempDir, name)
  if (!existsSync(legacy)) return target
  try {
    mkdirSync(join(mediaDirFor('temp')), { recursive: true })
    renameSync(legacy, target)
    return target
  }
  catch {
    // 跨卷时 rename 会 EXDEV：退回复制后删除，失败就继续用旧路径
    try {
      copyFileSync(legacy, target)
      rmSync(legacy, { force: true })
      return target
    }
    catch {
      return legacy
    }
  }
}

/** 小雅服务地址：容器固定映射 5678，可被环境变量覆盖以便调试。 */
function alistBaseUrl() {
  return process.env.XIAOYA_ALIST_URL ?? 'http://127.0.0.1:5678'
}

/** 解压阶段。 */
async function extractStage(task, pkg, signal = null) {
  const archive = archivePathFor(pkg.name)
  if (!existsSync(archive)) throw new Error('压缩包不存在，请先下载')
  if (existsSync(`${archive}.aria2`) || existsSync(`${archive}.part`)) {
    throw new Error('检测到未完成的下载文件，请先续传完成或删除后重新下载')
  }

  /**
   * 选解压方式：宿主机有 7z 就用它，否则回退到官方 glue 容器。
   *
   * 上游脚本的默认路径就是容器：拉 xiaoyaliu/glue 跑 7z，
   * 而不是要求用户额外装 p7zip。之前只找宿主机 7z，
   * 飞牛默认不带 p7zip，于是解压必然失败并报「未找到 7z」。
   */
  const sevenZip = findSevenZip()

  const targetRoot = mediaDirFor(pkg.target === 'config' ? 'config' : 'xiaoya')
  mkdirSync(targetRoot, { recursive: true })

  // 所有包都解压到元数据目录根，目标目录已由 targetRootFor 决定
  const selected = []
  const batches = selected.length > 0 ? selected : [null]
  const onOutput = createExtractionLogger(task)

  let done = 0
  for (const dir of batches) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new CancelledError()
    checkpoint(task)
    const label = dir === null ? '全部目录' : dir
    log(task, `解压 ${pkg.name} → ${label}`)
    patch(task, {
      stage: 'extracting',
      progress: Math.round((done / batches.length) * 100),
      message: `正在解压：${label}`,
    })
    if (sevenZip !== null) {
      await runSevenZip(sevenZip, archive, targetRoot, dir, task, signal, onOutput)
    }
    else {
      // 宿主机没有 7z：用官方 glue 容器解压，与上游脚本的默认路径一致。
      // 容器内自带 7z，用户不需要额外装 p7zip。
      /*
       * 挂载「授权元数据目录」而不是应用数据目录：
       * 压缩包与解压目标现在都在用户授权目录下，若仍挂 mediaRoot，
       * 容器看不到 archive，会报「解压目标不在媒体目录内」。
       */
      await extractWithGlueContainer({
        archive,
        mediaRoot: resolveMediaDir() ?? mediaRoot,
        workdir: targetRoot,
        member: dir,
        task,
        signal,
        onOutput,
      })
    }
    done += 1
    patch(task, { progress: Math.round((done / batches.length) * 100) })
  }

  markExtracted(pkg.name)
  log(task, `解压完成 → ${targetRoot}`)
  patch(task, { stage: 'extracted', progress: 100, message: '解压完成' })
}

/** 清理配置包的临时解压目录（失败或取消时调用）。 */
function cleanupConfigStaging() {
  const staging = join(mediaRoot, '.config-staging')
  if (existsSync(staging)) {
    try {
      rmSync(staging, { recursive: true, force: true })
    }
    catch {
      // 清理失败不影响任务结论；下次解压开始时会再试一次
    }
  }
}

/**
 * 用官方 glue 容器解压。
 *
 * 容器只挂载 mediaRoot 到 /media，因此要先把「宿主机目标目录」
 * 换算成「容器内相对路径」。
 *
 * @param {object} options 参数
 * @param {string} options.archive 压缩包绝对路径
 * @param {string} options.mediaRoot 媒体根目录
 * @param {string} options.workdir 解压目标根（宿主机路径）
 * @param {string|null} options.member 成员过滤
 * @param {object} options.task 任务对象
 * @param {AbortSignal|null} [options.signal] 取消信号
 * @param {((chunk: string) => void)|null} [options.onOutput] 解压输出回调
 */
async function extractWithGlueContainer({ archive, mediaRoot: root, workdir, member, task, signal = null, onOutput = null }) {
  const relTarget = relative(root, workdir)
  if (relTarget.startsWith('..') || isAbsolute(relTarget)) {
    throw new Error('解压目标不在媒体目录内，无法用容器解压')
  }

  log(task, `宿主机没有 7z，改用官方 glue 容器解压（目标 /media/${relTarget || '.'}）`)

  const result = await extractWithGlue({
    archive,
    mediaRoot: root,
    workdir: relTarget,
    member,
    signal,
    onOutput,
  })

  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new CancelledError()
  if (result.code !== 0) {
    const detail = firstLine(result.stderr) || firstLine(result.stdout) || `退出码 ${result.code}`
    throw new Error(`容器解压失败：${detail}`)
  }
}

/** 取文本首行，用于把容器报错压缩成一句。 */
function firstLine(text) {
  const line = String(text ?? '').split('\n').map(item => item.trim()).find(item => item !== '')
  return line ?? ''
}

/** 查找 7z 可执行文件。 */
function findSevenZip() {
  const names = ['7z', '7zz', '7za', '7zr']
  for (const dir of ['/usr/bin', '/usr/local/bin', '/bin']) {
    for (const name of names) {
      const path = join(dir, name)
      if (existsSync(path)) return path
    }
  }
  return null
}

/**
 * 执行 7z。
 *
 * 参数以数组传递，路径含空格或中文时不会被 shell 拆开。
 * 输出按行并入任务日志，便于失败时定位是哪个成员出错。
 */
function runSevenZip(binary, archive, targetRoot, dir, task, signal = null, onOutput = null) {
  return new Promise((resolve, reject) => {
    const args = ['x', '-aoa', '-y', '-mmt=16', archive, `-o${targetRoot}`]
    if (dir !== null) args.push(dir)

    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let aborted = false
    let settled = false
    const onAbort = () => {
      if (aborted) return
      aborted = true
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 2000).unref?.()
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal !== null) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const onData = (chunk) => {
      const text = chunk.toString()
      onOutput?.(text)
      // 7z 正常输出极多，只记录关键行，避免日志被刷屏
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (/^(?:Error|ERROR|Cannot|No space|Disk full)/.test(trimmed)) log(task, trimmed)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`无法执行 ${binary}：${error.message}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(signal?.reason instanceof Error ? signal.reason : new CancelledError())
        return
      }
      if (code === 0) resolve()
      else reject(new Error(`7z 退出码 ${code}，可能是磁盘空间不足或压缩包损坏`))
    })
  })
}

/** 把 7z / glue 的进度输出过滤成有限的任务日志。 */
function createExtractionLogger(task) {
  let lastAt = 0
  let lastPercent = -1
  return (chunk) => {
    const lines = String(chunk).split(/\r?\n/)
    for (const raw of lines) {
      const line = raw.trim()
      if (line === '') continue
      const percent = /^(\d+)%/.exec(line)
      if (percent !== null) {
        const value = Number(percent[1])
        if (Date.now() - lastAt >= 2000 || value >= lastPercent + 5) {
          log(task, `解压进度：${line.slice(0, 160)}`)
          lastAt = Date.now()
          lastPercent = value
        }
        continue
      }
      if (/^(?:Scanning|Extracting|Everything is Ok|Error|ERROR|Cannot|No space|Disk full|Path =|Type =)/.test(line)) {
        log(task, line.slice(0, 300))
      }
    }
  }
}
