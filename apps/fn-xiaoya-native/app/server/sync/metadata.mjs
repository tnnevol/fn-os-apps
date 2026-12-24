/**
 * 元数据同步（对齐 xiaoya_db / solid.py）。
 *
 * 用途：把小雅线上元数据（nfo、图片、strm）增量同步到本地媒体目录。
 * 这是「元数据包下载解压」之外的另一条更新路径：后者是全量包，
 * 前者是按文件增量更新，日常定时跑前者代价太大。
 *
 * ## 关键机制（与 solid.py 一致，不能自行简化）
 *
 * **strm 的内容会被替换**：用户的播放地址前缀（`strm_from`）要改成本地可访问的
 * （`strm_to`），否则播放器拿到的是小雅内部地址。替换后文件大小与线上**必然不同**。
 *
 * 因此判断「这个 strm 是否已同步」不能比较本地文件大小，而是看
 * `<文件名>.<线上大小>.meta` 这个空标记文件是否存在：
 * - 存在 → 该文件已按「线上大小 X」同步过，跳过；
 * - 不存在 → 需要下载；下载并替换成功后写入该 meta。
 *
 * 线上大小一旦变化（文件被更新），meta 文件名随之变化，旧 meta 不匹配 → 自动重新下载。
 * 这就是要用「线上 filesize 入文件名」而不是「本地实际大小」的原因。
 *
 * ## 依赖
 *
 * 只依赖 Node 内置能力（fetch + 正则解析），不引入 Python/bs4，
 * 避免在目标 NAS 上多装一套运行时。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readdir as readdirAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { badRequest } from '../http/respond.mjs'
import { stateDir } from '../paths.mjs'
import { resolveMediaDir } from '../trim/media-dir.mjs'
import { assertKnownMirror, resolveMirror } from './mirror.mjs'
import { detectCapacity, MAX_CONCURRENCY, MIN_CONCURRENCY } from '../system/capacity.mjs'
import { strmMetaPath, writeStrmFile } from './strm.mjs'


/**
 * 可同步的顶层目录（与 solid.py 的 s_paths_all 对齐）。
 *
 * 用户勾选哪些，就只拉哪些目录的内容；不勾选不下载，避免一次拉全站。
 */
/** 配置文件名。 */
const CONFIG_NAME = 'sync.json'

/** 同步配置默认值。 */
const DEFAULTS = {
  enabled: false,
  /**
   * 只同步这些目录。
   *
   * 默认为空：同步是「把线上内容拉到本地」的动作，目录决定拉多少、
   * 磁盘吃掉多少。新装应用不应该替用户预先勾好一批目录——那会让
   * 用户一开同步就下载自己没要的内容。
   */
  paths: [],
  /** strm 内容替换：把线上地址前缀换成本地可访问的地址 */
  strmFrom: 'http://xiaoya.host:5678/d',
  strmTo: '',
  /** 并发下载数：默认取设备推荐值（见 system/capacity.mjs），用户可覆盖 */
  count: detectCapacity().recommended,
  /** 是否同时更新 nfo */
  nfo: true,
  /**
   * 定时调度。
   *
   * 三种重复模式，覆盖常见诉求：
   * - `daily`  每天 HH:mm
   * - `weekly` 每周 day(0-6) 的 HH:mm
   * - `monthly` 每月 day(1-31) 的 HH:mm
   *
   * 为什么不用「一次性日期+时间」：原生日期面板要求年月日时分五项全选，
   * 对「每天凌晨 3 点更新一次」这类需求是多余负担，也不符合定时器语义。
   * 重复执行天然不会漏跑，也不需要「跑完清空」这类额外状态。
   *
   * mode 为 `off` 表示不定时。
   */
  schedule: {
    mode: 'off',
    hour: 3,
    minute: 0,
    /** weekly 用 0-6（周日 0）；monthly 用 1-31 */
    day: 1,
  },
  /**
   * 用户选择的镜像；空字符串表示自动选择最快镜像。
   *
   * 仅影响同步扫描/目录树，不改变其他网络请求。
   */
  mirror: '',

  /** 最近一次运行信息 */
  lastRun: null,
}

/** 配置文件路径。 */
function configPath() {
  return join(stateDirOf(), CONFIG_NAME)
}

/** 配置放在应用 state 目录，与任务状态同处。 */
function stateDirOf() {
  return stateDir
}

/**
 * 从 xiaoya/scan-paths.txt 导入同步目录。
 *
 * 仅当应用自己的 sync.json 没有任何同步目录时使用；一旦应用里已有
 * 配置，就不再读取这个文件，避免用户手动调整后被旧文件覆盖。
 *
 * @returns {string[]} 合法的相对目录
 */
function importScanPathsFromMedia() {
  const root = resolveMediaDir()
  if (root === null) return []
  const file = join(root, 'xiaoya', 'scan-paths.txt')
  if (!existsSync(file)) return []
  try {
    const paths = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '' && !line.startsWith('#'))
      .map(line => line.replace(/^\.?\/+/, '').replace(/\/+$/, ''))
      .filter(line => line !== '' && !line.startsWith('/') && !line.includes('..'))
      .filter((line) => {
        const depth = line.split('/').length
        return depth <= 4
      })
    return [...new Set(paths)]
  }
  catch {
    return []
  }
}

/**
 * 读取同步配置。
 *
 * 配置文件损坏或不存在时回退默认值，不抛错——
 * 面板需要能正常渲染，让用户重新保存一次即可修复。
 */
export function readSyncConfig() {
  let raw = {}
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf8'))
  }
  catch {
    // 配置文件损坏或不存在：回退默认值，由调用方决定是否重新保存
    raw = {}
  }
  const config = {
    ...DEFAULTS,
    ...raw,
    // schedule 是嵌套对象，浅合并会把缺省字段丢掉（例如旧配置只有 mode）
    schedule: { ...DEFAULTS.schedule, ...(raw?.schedule ?? {}) },
    // 不按白名单过滤：真实可选目录来自镜像站，用户也可能自建目录。
    // 这里只丢掉明显不合法的值，避免脏配置把同步任务带偏。
    paths: Array.isArray(raw?.paths)
      ? raw.paths.filter(p => typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.includes('..'))
      : DEFAULTS.paths,
  }
  if (config.paths.length === 0) {
    // 应用里没有目录配置时，用小雅元数据目录里的 scan-paths.txt 初始化
    const imported = importScanPathsFromMedia()
    if (imported.length > 0) {
      config.paths = imported
      try {
        mkdirSync(dirname(configPath()), { recursive: true })
        writeFileSync(configPath(), JSON.stringify(config, null, 2), { mode: 0o600 })
      }
      catch {
        // 写盘失败仍返回导入结果，下次读取会再次尝试
      }
    }
  }
  return config
}

/**
 * 校验定时调度配置。
 *
 * 只接受三种模式，且各字段取值范围明确——调度器每分钟 tick 一次，
 * 一旦写入非法值就可能在错误时刻触发，所以这里收紧。
 *
 * @param {unknown} raw 前端提交的调度对象
 * @returns {{mode: string, hour: number, minute: number, day: number}} 清洗后的调度配置
 */
function validateSchedule(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const mode = String(input.mode ?? 'off')
  if (!['off', 'daily', 'weekly', 'monthly'].includes(mode)) {
    throw badRequest(`不支持的调度模式：${mode}`, '请选择每天、每周或每月')
  }

  const hour = Number(input.hour ?? 3)
  const minute = Number(input.minute ?? 0)
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw badRequest('小时必须在 0-23 之间', '请重新选择时间')
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw badRequest('分钟必须在 0-59 之间', '请重新选择时间')
  }

  const day = Number(input.day ?? 1)
  if (mode === 'weekly' && (!Number.isInteger(day) || day < 0 || day > 6)) {
    throw badRequest('星期必须在 0-6 之间', '0 表示周日')
  }
  if (mode === 'monthly' && (!Number.isInteger(day) || day < 1 || day > 31)) {
    throw badRequest('日期必须在 1-31 之间', '超出当月天数时该月不执行')
  }

  return { mode, hour, minute, day }
}

/** 保存同步配置（带校验）。 */
export function writeSyncConfig(input) {
  const next = { ...readSyncConfig() }

  /*
   * 先处理目录、再判断 enabled。
   *
   * 面板保存时会同时提交两者；若先判断 enabled，拿到的还是上一份的
   * 空目录，用户第一次勾选目录并开启就会被「尚未选择要同步的目录」
   * 挡回去（实测踩到）。这个顺序是有意为之，不要调换。
   */
  if (input?.paths !== undefined) {
    if (!Array.isArray(input.paths)) throw badRequest('paths 必须是数组', '请重新选择要同步的目录')
    // 目录树允许选到任意层级（例如「每日更新/电影」），不能只认顶层目录。
    // 这里只做「相对路径 + 不含 ..」的安全校验，是否存在交给抓取时判断。
    const invalid = input.paths.filter((p) => {
      if (typeof p !== 'string' || p === '') return true
      if (p.startsWith('/') || p.includes('..')) return true
      return p.split('/').length > 4
    })
    if (invalid.length > 0) {
      throw badRequest(`目录路径不合法：${invalid.join('、')}`, '请通过目录树重新选择')
    }
    next.paths = [...new Set(input.paths)]
  }

  if (input?.enabled !== undefined) {
    // 开启同步前必须已经有可写入的元数据目录：
    // 否则定时器每轮触发都会因「尚未配置元数据目录」失败，
    // 用户只看到同步一直不成功，却不知道根因在另一个页面。
    if (input.enabled === true && resolveMediaDir() === null) {
      throw badRequest(
        '尚未授权元数据目录，无法开启同步',
        '请先在「设置 → 常规设置」选择并授权一个目录',
      )
    }
    /*
     * 开启同步必须有至少一个目录。
     *
     * 否则定时器每轮都会在「没有选择要同步的目录」上失败，
     * 用户看到的是同步一直不成功，而根因在另一个字段。
     */
    if (input.enabled === true && next.paths.length === 0) {
      throw badRequest(
        '尚未选择要同步的目录，无法开启同步',
        '请先在「同步目录」中勾选至少一个目录',
      )
    }
    next.enabled = input.enabled === true
  }

  if (input?.strmFrom !== undefined) next.strmFrom = String(input.strmFrom).trim()
  if (input?.strmTo !== undefined) next.strmTo = String(input.strmTo).trim()
  if (input?.mirror !== undefined) {
    const value = String(input.mirror).trim()
    if (value !== '' && !/^https?:\/\/\S+$/i.test(value)) {
      throw badRequest('镜像地址不合法', '请从镜像列表中重新选择')
    }
    next.mirror = value.replace(/\/+$/, '')
  }

  if (input?.count !== undefined) {
    const n = Number(input.count)
    if (!Number.isInteger(n) || n < MIN_CONCURRENCY || n > MAX_CONCURRENCY) {
      throw badRequest(
        `并发数必须是 ${MIN_CONCURRENCY}-${MAX_CONCURRENCY} 的整数`,
        '面板会按设备性能给出推荐值，你可以按需调高；过高的并发可能被小雅站限速',
      )
    }
    next.count = n
  }

  if (input?.nfo !== undefined) next.nfo = input.nfo === true

  if (input?.schedule !== undefined) {
    next.schedule = validateSchedule(input.schedule)
  }

  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  return next
}

/**
 * 解析扫描列表。
 *
 * 与 solid.py 的 `current_amount` / 目录遍历等价：小雅提供 `.scan.list.gz`，
 * 但格式在不同版本间有差异。这里直接抓目录 HTML 并解析出
 * `(文件名, 时间戳, 线上大小)`，失败时明确返回原因。
 */
export async function fetchScanEntries(mediaBase, paths, onProgress, mirror = '', signal = null) {
  // 优先使用用户选择的镜像；空字符串时按测速自动选择
  const source = mirror === '' ? await resolveMirror() : await assertKnownMirror(mirror)
  const entries = []
  const failures = []
  const visited = new Set()
  const queue = paths.map(path => ({ dir: path.replace(/\/+$/, ''), depth: 0 }))

  /*
   * 递归爬目录树。
   *
   * 之前只抓一层：用户选「电影」时，该目录下全是分类子目录（4K系列、
   * 中国、韩国…），解析器把目录行全部跳过，结果是「0 个条目、同步完成」。
   * 上游 solid.py 是从选中目录开始递归遍历整棵树，这里对齐它的行为。
   *
   * 保护：限制目录深度与页面数量，避免异常站点把任务拖死；一旦超限
   * 明确报错，而不是悄悄少同步。
   */
  const MAX_DEPTH = 15
  const MAX_PAGES = 60_000
  let pages = 0

  while (queue.length > 0) {
    if (signal?.aborted) throw new Error('同步已停止')
    const batch = queue.splice(0, 8)
    const results = await Promise.all(batch.map(item => fetchDirectory(source, item.dir, signal)))
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]
      const current = batch[index]
      if (!result.ok) {
        failures.push(result.reason)
        continue
      }
      pages += 1
      if (pages > MAX_PAGES) {
        return { ok: false, reason: `目录数量超过 ${MAX_PAGES}，请改选更具体的子目录`, entries }
      }
      entries.push(...result.files)
      // 每 10 个目录回报一次：面板进度与日志心跳都不至于长时间不动
      if (typeof onProgress === 'function' && pages % 10 === 0) {
        onProgress({ pages, entries: entries.length, pending: queue.length })
      }
      if (current.depth >= MAX_DEPTH) continue
      for (const sub of result.dirs) {
        const key = sub.toLowerCase()
        if (visited.has(key)) continue
        visited.add(key)
        queue.push({ dir: sub, depth: current.depth + 1 })
      }
    }
  }

  return { ok: true, entries, failures, total: entries.length }
}

/**
 * 抓取并解析单个目录页。
 *
 * @param {string} source 镜像根地址（带结尾 /）
 * @param {string} dir 相对目录（如 电影/韩国）
 * @returns {Promise<{ok: boolean, reason?: string, files: object[], dirs: string[]}>} 解析结果
 */
async function fetchDirectory(source, dir, signal = null) {
  const url = new URL(`${encodeDirPath(dir)}/`, source).toString()
  let lastError = ''
  // 镜像偶发超时很常见：重试一次再判定失败，避免整棵树因单个目录中断
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; fn-xiaoya-native)' },
        signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) {
        lastError = `HTTP ${response.status}`
      }
      else {
        return { ok: true, ...parseDirectoryListing(await response.text(), dir) }
      }
    }
    catch (error) {
      if (signal?.aborted) throw new Error('同步已停止')
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (signal?.aborted) throw new Error('同步已停止')
    await new Promise(resolve => setTimeout(resolve, 800))
  }
  return { ok: false, reason: `拉取 ${dir} 失败：${lastError}`, files: [], dirs: [] }
}

/**
 * 从目录页解析文件与子目录。
 *
 * 小雅站点是 nginx 自动索引，形如：
 *   <a href="x.nfo">x.nfo</a>  18-Nov-2025 10:00  1024
 *   <a href="子目录/">子目录/</a>  18-Nov-2025 10:00  -
 * 目录行的大小是 `-`，文件名行是字节数；解析不出的行跳过，
 * 不因单个文件格式异常中断整次同步。
 *
 * @param {string} html 目录页
 * @param {string} dir 当前相对目录
 * @returns {{files: object[], dirs: string[]}} 文件与子目录
 */
export function parseDirectoryListing(html, dir) {
  const files = []
  const dirs = []
  const rowPattern = /<a\s+href="([^"]+)"[^>]*>[^<]*<\/a>\s*(\d{1,2}-[A-Za-z]{3}-\d{4}\s+\d{2}:\d{2})\s+(\d+|-)/g
  let match = rowPattern.exec(html)
  while (match !== null) {
    const [, href, timeText, sizeText] = match
    if (href.startsWith('../') || href.startsWith('?') || href.startsWith('http')) {
      match = rowPattern.exec(html)
      continue
    }
    const name = decodeURIComponent(href)
    if (href.endsWith('/')) {
      // 子目录：去掉结尾斜杠后拼相对路径
      dirs.push(`${dir}/${name.replace(/\/+$/, '')}`)
    }
    else if (!/\.(?:mp4|tgz|gz|txt|list)$/i.test(name)) {
      // 只关心元数据文件，跳过压缩包与列表文件
      const size = Number(sizeText)
      if (Number.isFinite(size) && size > 0) {
        files.push({
          dir,
          name,
          remoteSize: size,
          remoteTime: timeStrToUnix(timeText),
        })
      }
    }
    match = rowPattern.exec(html)
  }
  return { files, dirs }
}

/**
 * 按段编码相对目录路径。
 *
 * @param {string} dir 相对目录
 * @returns {string} 每段 encodeURIComponent 后的路径
 */
function encodeDirPath(dir) {
  return dir.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

/** `18-Nov-2025 10:00` → unix 秒。 */
function timeStrToUnix(text) {
  const parsed = Date.parse(text.replace(/-/g, ' '))
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

/**
 * 条目在本地媒体目录中的落地路径。
 *
 * 目录层级必须保留：小雅按分类目录组织，同名文件在不同目录下是不同资源。
 */
export function localPathOf(mediaBase, entry) {
  const safeName = entry.name.replace(/^\.\.?\//, '').replace(/^\//, '')
  return join(mediaBase, entry.dir, safeName)
}

/**
 * 判断一个条目是否需要下载。
 *
 * strm 用 meta 文件判断（内容被替换过，大小必然不同）；
 * 其它文件比较本地大小与修改时间。
 */
export function needsSync(mediaBase, entry, options = {}) {
  // 必须带上目录：小雅线上是同名文件分布在不同分类目录下，
  // 只用文件名会把「电影/xxx.strm」和「电视剧/xxx.strm」写到同一处。
  const localPath = localPathOf(mediaBase, entry)

  if (entry.name.toLowerCase().endsWith('.strm')) {
    // 关键：meta 文件名里带「线上大小」，线上变了就不会命中
    const metaPath = strmMetaPath(localPath, entry.remoteSize)
    return !existsSync(metaPath)
  }

  if (!existsSync(localPath)) return true
  if (entry.name.toLowerCase().endsWith('.nfo') && options.nfo === false) return false

  try {
    const stat = statSync(localPath)
    // 大小一致且本地更新时间不早于线上，视为已同步
    if (stat.size === entry.remoteSize && entry.remoteTime <= Math.floor(stat.mtimeMs / 1000)) {
      return false
    }
  }
  catch {
    return true
  }
  return true
}

/**
 * 下载单个条目；strm 按配置做内容替换。
 *
 * 替换成功后写入 `<path>.<线上大小>.meta` 空标记，
 * 下次 `needsSync` 据此跳过——这是保证「不重复下载」的唯一依据。
 */
export async function syncEntry(mediaBase, entry, config, signal = null, removeMeta = null) {
  const source = config.mirror === undefined || config.mirror === ''
    ? await resolveMirror()
    : await assertKnownMirror(config.mirror)
  const existed = existsSync(localPathOf(mediaBase, entry))
  const action = existed ? 'updated' : 'added'
  /*
   * 按路径段编码：文件名里可能有 #、?、空格，整体 encodeURI 会把 #
   * 当成 fragment，下载到的就是错误内容。
   */
  const url = new URL(`${encodeDirPath(entry.dir)}/${encodeURIComponent(entry.name)}`, source).toString()
  const localPath = localPathOf(mediaBase, entry)

  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; fn-xiaoya-native)' },
    signal: signal ?? AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)

  let buffer = Buffer.from(await response.arrayBuffer())

  const isStrm = entry.name.toLowerCase().endsWith('.strm')
  mkdirSync(dirname(localPath), { recursive: true })
  if (isStrm && typeof removeMeta === 'function') {
    // 线上大小/时间变化后旧标记失效，避免同名多个 meta 残留
    await removeMeta(localPath)
  }
  if (isStrm) {
    // 统一走 strm 模块：内容替换 + 原子写入 + 生成远端大小 meta
    const result = await writeStrmFile(localPath, buffer, entry.remoteSize, config.strmFrom, config.strmTo)
    return { path: localPath, bytes: result.bytes, action }
  }
  await writeFileAsync(localPath, buffer)
  return { path: localPath, bytes: buffer.length, action }
}

/**
 * 清理失效的 strm meta 标记。
 *
 * 线上文件更新后旧 meta 不再匹配，会一直残留；
 * 这里按「同目录下 meta 前缀」清理，避免长期堆积。
 */
export async function pruneMeta(mediaBase, dirs = null) {
  let removed = 0
  /** 只检查一个目录的直接子文件，不递归。 */
  const pruneDir = async (dir) => {
    if (!existsSync(dir)) return
    let entries
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      const full = join(dir, entry.name)
      try {
        // 形如 x.strm.12345.meta，且对应 strm 已不存在时删除
        const match = /^(.+\.strm)\.\d+\.meta$/.exec(entry.name)
        if (match && !existsSync(join(dir, match[1]))) {
          await unlinkAsync(full)
          removed += 1
        }
      }
      catch {
        // 单个文件异常不影响整体清理
      }
    }
  }
  /*
   * 同步任务传入本次扫描到 strm 的目录，只查这些目录；
   * 不再递归遍历整个 xiaoya 树，避免每次同步扫全盘。
   */
  if (dirs !== null) {
    for (const dir of dirs) await pruneDir(join(mediaBase, dir))
    return removed
  }
  // 兼容直接调用（测试/旧路径）：保留递归行为
  const walk = async (dir) => {
    if (!existsSync(dir)) return
    let entries
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      try {
        const match = /^(.+\.strm)\.\d+\.meta$/.exec(entry.name)
        if (match && !existsSync(join(dir, match[1]))) {
          await unlinkAsync(full)
          removed += 1
        }
      }
      catch {
        // 单个文件异常不影响整体清理
      }
    }
  }
  await walk(mediaBase)
  return removed
}

/** 安全列目录（供 pruneMeta 使用）。 */
function readdirNames(dir) {
  try {
    return readdirSync(dir)
  }
  catch {
    return []
  }
}

