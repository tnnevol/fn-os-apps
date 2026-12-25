/**
 * 元数据同步任务。
 *
 * 与 tasks/engine.mjs（元数据包下载解压）分开：
 * 那套是「整包下载 + 解压」，这套是「按文件增量同步」，
 * 目标目录、进度口径、并发模型都不同，混在一起会让状态机难以维护。
 *
 * 但两者共用同一个串行约束：同一时间只跑一个重任务，
 * 否则两条路径同时写媒体目录，用户很难判断是哪边在动。
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir as readdirAsync, rm as rmAsync, rmdir as rmdirAsync, stat as statAsync } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { badRequest, conflict, notFound } from '../http/respond.mjs'
import { appendAppLog } from '../logs/app-log.mjs'
import { stateDir } from '../paths.mjs'
import { resolveMediaDir } from '../trim/media-dir.mjs'
import {
  fetchScanEntries,
  needsSync,
  pruneMeta,
  readSyncConfig,
  syncEntry,
} from './metadata.mjs'

/** 状态文件名。 */
const STATE_NAME = 'sync-state.json'

/** 单次任务最多保留的日志行数。 */
const LOG_LIMIT = 300

/** 当前运行中的同步任务；null 表示空闲。 */
let running = null
/** 用户停止请求：跨扫描/下载阶段检查。 */
let cancelRequested = false
/** 用于中断正在进行的 fetch。 */
let activeController = null
/** 定时触发时已有同步在跑，等待当前任务结束后再执行一次。 */
let scheduledQueued = false

/** 同步状态变更事件（供 SSE 推送）。 */
export const syncEvents = new EventEmitter()
syncEvents.setMaxListeners(0)

/** 提供的任务状态。 */
function statePath() {
  return join(stateDir, STATE_NAME)
}

/** 读取最近一次结果（供面板展示）。 */
export function readSyncState() {
  try {
    const raw = JSON.parse(readFileSync(statePath(), 'utf8'))
    return {
      status: raw?.status ?? 'idle',
      startedAt: raw?.startedAt ?? null,
      finishedAt: raw?.finishedAt ?? null,
      total: raw?.total ?? 0,
      done: raw?.done ?? 0,
      downloaded: raw?.downloaded ?? 0,
      skipped: raw?.skipped ?? 0,
      failed: raw?.failed ?? 0,
      message: raw?.message ?? '',
      stage: raw?.stage ?? 'idle',
      progress: raw?.progress ?? 0,
      queued: raw?.queued === true,
      logs: Array.isArray(raw?.logs) ? raw.logs : [],
    }
  }
  catch {
    return {
      status: 'idle',
      startedAt: null,
      finishedAt: null,
      total: 0,
      done: 0,
      downloaded: 0,
      skipped: 0,
      failed: 0,
      message: '',
      stage: 'idle',
      progress: 0,
      queued: false,
      logs: [],
    }
  }
}

/** 写入状态。 */
function writeState(patch) {
  mkdirSync(stateDir, { recursive: true })
  const next = { ...readSyncState(), ...patch }
  writeFileSync(statePath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  syncEvents.emit('change')
  return next
}

/** 追加日志（环形）。 */
function log(line) {
  const state = readSyncState()
  const logs = [...state.logs, `[${new Date().toISOString().slice(11, 19)}] ${line}`]
  writeState({ logs: logs.slice(-LOG_LIMIT) })
  // 同步日志统一进「应用日志」，用户不必再回同步页对时间线
  appendAppLog(line, 'sync')
}

/** 是否有同步任务在跑。 */
export function syncRunning() {
  return running !== null
}

/**
 * 定时任务入口：空闲时立即启动；运行中则记录一次排队，绝不并发执行。
 *
 * 只保留一个排队标记：同一个同步周期内多次 tick 不会堆出多个任务。
 */
export function requestScheduledSync() {
  if (running === null) return startSync()
  if (!scheduledQueued) {
    scheduledQueued = true
    log('定时同步与当前任务重叠，已加入队列，等待当前任务结束')
    writeState({ queued: true, message: '当前同步运行中，下一次同步已排队' })
  }
  return readSyncState()
}

/**
 * 启动一次同步。
 *
 * 立即返回，任务在后台推进；调用方（前端）轮询 readSyncState 获取进度。
 */
export function startSync() {
  if (running !== null) {
    throw conflict('已有同步任务在运行', '请等待当前同步完成，或稍后重试')
  }

  const root = resolveMediaDir()
  if (root === null) {
    throw badRequest('尚未配置元数据目录', '请先在「设置 → 常规设置」授权一个元数据目录')
  }
  /*
   * 同步也写入授权目录下的 xiaoya 子目录，与元数据解压目标保持一致；
   * 这样用户在一个目录里就能看到全部媒体文件，不必再去应用数据目录找。
   */
  const mediaBase = join(root, 'xiaoya')
  mkdirSync(mediaBase, { recursive: true })

  const config = readSyncConfig()
  if (config.enabled !== true) {
    throw badRequest('元数据同步未启用', '请先在同步设置中开启并保存')
  }
  if (config.paths.length === 0) {
    throw badRequest('没有选择要同步的目录', '请至少勾选一个目录')
  }

  writeState({
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    total: 0,
    done: 0,
    downloaded: 0,
    skipped: 0,
    failed: 0,
    message: '正在扫描线上目录',
    stage: 'scanning',
    progress: 1,
    queued: false,
    logs: [],
  })

  running = 'sync'
  cancelRequested = false
  activeController = new AbortController()
  log(`开始同步，目录：${config.paths.join('、')}`)

  // 后台执行，不阻塞 HTTP 响应。runSync 内部已 try/catch，这里再兜底
  // 一次：finally 或状态写入异常也不能变成未处理的 Promise rejection。
  void runSync(mediaBase, config, activeController.signal)
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        log(`同步任务异常：${message}`)
        writeState({ status: 'failed', stage: 'failed', finishedAt: Date.now(), message })
      }
      catch {
        // 状态写入也失败时不再抛出，避免后台 Promise 未捕获
      }
    })
    .finally(() => {
      running = null
      activeController = null
      if (scheduledQueued) {
        scheduledQueued = false
        queueMicrotask(() => {
          try {
            startSync()
          }
          catch (error) {
            log(`排队同步启动失败：${error instanceof Error ? error.message : String(error)}`)
          }
        })
      }
    })

  return readSyncState()
}

/** 停止当前同步。 */
export function cancelSync() {
  if (running === null) {
    throw conflict('当前没有正在运行的同步任务', '无需停止')
  }
  cancelRequested = true
  activeController?.abort()
  writeState({ message: '正在停止同步' })
  return syncSnapshot()
}

/** 清除同步任务的历史展示记录；运行中的同步不允许清除。 */
export function clearSyncHistory() {
  if (running !== null) throw conflict('同步任务运行中', '请等待当前同步结束后再清除记录')
  writeState({
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    total: 0,
    done: 0,
    downloaded: 0,
    skipped: 0,
    failed: 0,
    message: '',
    stage: 'idle',
    progress: 0,
    queued: false,
    logs: [],
  })
}

/** 同步清单：记录应用实际同步过的文件，用于安全判断“线上已删除”。 */
const MANIFEST_NAME = 'sync-manifest.json'

function manifestPath() {
  return join(stateDir, MANIFEST_NAME)
}

function loadManifest() {
  try {
    const raw = JSON.parse(readFileSync(manifestPath(), 'utf8'))
    return raw?.files !== null && typeof raw?.files === 'object' ? raw : { version: 1, files: {} }
  }
  catch {
    return { version: 1, files: {} }
  }
}

function saveManifest(files) {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(manifestPath(), JSON.stringify({ version: 1, files }, null, 2), { mode: 0o600 })
}

/** 路径是否属于用户选择的同步目录。 */
function isUnderSyncPaths(path, paths) {
  return paths.some((root) => {
    const normalized = root.replace(/\/+$/, '')
    return path === normalized || path.startsWith(`${normalized}/`)
  })
}

/** 删除某 strm 同目录下所有旧 meta（只删空文件，不碰其它文件）。 */
async function removeStrmMetas(localPath) {
  const dir = dirname(localPath)
  const base = basename(localPath)
  try {
    for (const name of await readdirAsync(dir)) {
      if (name.startsWith(`${base}.`) && name.endsWith('.meta')) {
        await rmAsync(join(dir, name), { force: true })
      }
    }
  }
  catch {
    // 目录不存在或不可读时忽略
  }
}

/** 删除空父目录，最多回到同步根；非空目录立即停止。 */
async function removeEmptyParents(dir, root) {
  let current = dir
  while (true) {
    const rel = relative(root, current)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) break
    try {
      if ((await readdirAsync(current)).length > 0) break
      await rmdirAsync(current)
    }
    catch {
      break
    }
    current = dirname(current)
  }
}

/**
 * 删除清单中已从线上消失的文件。
 *
 * 只处理应用自己记录过的文件，绝不按目录递归删除其它内容；
 * 删除 strm 时同步清理对应 meta，并回收空父目录。
 *
 * @param {string} mediaBase 同步根
 * @param {string} key 相对路径
 * @returns {{removed: boolean, local: string}}
 */
async function removeManagedFile(mediaBase, key) {
  const local = join(mediaBase, key)
  const rel = relative(mediaBase, local)
  if (rel.startsWith('..') || isAbsolute(rel)) return { removed: false, local }
  try {
    if (!(await statAsync(local)).isFile()) return { removed: false, local }
    await rmAsync(local, { force: true })
    await removeStrmMetas(local)
    await removeEmptyParents(dirname(local), mediaBase)
    return { removed: true, local }
  }
  catch {
    return { removed: false, local }
  }
}

/** 同步主流程。 */
async function runSync(mediaBase, config, signal = null) {
  try {
    // 扫描可能持续很久：定期写一条应用日志，避免只有「开始同步」一条
    let scanPages = 0
    let scanEntries = 0
    let maxScanProgress = 1
    let lastScanLog = 0
    const scanHeartbeat = setInterval(() => {
      if (Date.now() - lastScanLog < 15_000) return
      lastScanLog = Date.now()
      log(`扫描目录：${scanPages} 个目录，${scanEntries} 个文件`)
    }, 15_000)

    let scan
    try {
      scan = await fetchScanEntries(
        mediaBase,
        config.paths,
        ({ pages, entries: count, pending = 0 }) => {
          scanPages = pages
          scanEntries = count
          // 已处理页 / 已发现页：目录持续被发现时比例仍保持单调、可感知
          const ratio = pages + pending > 0 ? pages / (pages + pending) : 0
          const estimate = Math.min(10, Math.max(1, Math.round(ratio * 10)))
          maxScanProgress = Math.max(maxScanProgress, estimate)
          const scanProgress = maxScanProgress
          writeState({
            stage: 'scanning',
            progress: scanProgress,
            message: `正在扫描目录：${pages} 个目录，${count} 个文件`,
          })
          // 首次回报立即落一条日志，之后每 15 秒同步一次实际进度
          if (lastScanLog === 0 || Date.now() - lastScanLog >= 15_000) {
            lastScanLog = Date.now()
            log(`扫描目录：${pages} 个目录，${count} 个文件`)
          }
        },
        config.mirror,
        signal,
      )
    }
    finally {
      clearInterval(scanHeartbeat)
    }
    if (!scan.ok) {
      log(`拉取列表失败：${scan.reason}`)
      writeState({ status: 'failed', stage: 'failed', finishedAt: Date.now(), message: scan.reason })
      return
    }

    const entries = scan.entries
    const failures = Array.isArray(scan.failures) ? scan.failures : []
    log(`共发现 ${entries.length} 个条目`)
    if (failures.length > 0) {
      log(`有 ${failures.length} 个目录拉取失败，已跳过；首个原因：${failures[0]}`)
    }
    if (entries.length === 0) {
      /*
       * 扫描成功但没有任何文件：多半是选中的目录只有子目录，或镜像
       * 返回了非预期页面。明确失败，别显示「同步完成」让用户以为已同步。
       */
      writeState({
        status: 'failed',
        stage: 'failed',
        finishedAt: Date.now(),
        message: failures.length > 0
          ? `扫描失败：${failures[0]}`
          : `目录「${config.paths.join('、')}」下没有可同步的元数据文件`,
      })
      log('扫描结束但没有可同步文件，请确认目录选择')
      return
    }
    if (cancelRequested || signal?.aborted) throw new Error('同步已停止')

    /*
     * 增删改判断：
     * - 清单记录“上次同步成功看到过的文件”；
     * - 本次扫描完整（无失败目录）且文件消失 → 只删除清单内文件；
     * - 扫描有失败时跳过删除，避免把暂不可达的目录误判成线上删除。
     */
    const previous = loadManifest()
    const remoteFiles = new Map(entries.map(entry => [`${entry.dir}/${entry.name}`, {
      size: entry.remoteSize,
      time: entry.remoteTime,
    }]))
    let removedCount = 0
    if (failures.length === 0) {
      for (const key of Object.keys(previous.files ?? {})) {
        if (!isUnderSyncPaths(key, config.paths) || remoteFiles.has(key)) continue
        const result = await removeManagedFile(mediaBase, key)
        if (result.removed) {
          removedCount += 1
          log(`移除 ${key}`)
        }
      }
    }
    else {
      log(`扫描有 ${failures.length} 个目录失败，跳过线上删除检测`)
    }

    // 清单合并：删除检测成功后，替换所选目录的条目；失败时保留旧条目
    const nextManifest = {}
    for (const [key, value] of Object.entries(previous.files ?? {})) {
      if (!isUnderSyncPaths(key, config.paths)) nextManifest[key] = value
    }
    for (const [key, value] of remoteFiles) nextManifest[key] = value
    saveManifest(nextManifest)
    if (removedCount > 0) log(`本次移除 ${removedCount} 个文件`)

    // 先整体判断哪些需要下载：让用户尽早看到「实际工作量」
    const pending = entries.filter(entry => needsSync(mediaBase, entry, { nfo: config.nfo }))
    writeState({ stage: 'diffing', total: pending.length, progress: 10, message: `需要更新 ${pending.length} 个文件` })
    log(`需要更新 ${pending.length} 个文件，跳过 ${entries.length - pending.length} 个已同步文件`)

    let done = 0
    let downloaded = 0
    let failed = 0
    writeState({ skipped: entries.length - pending.length })

    // 文件可能很大，单文件下载期间没有逐文件日志；每 30 秒补一条总进度
    const downloadHeartbeat = setInterval(() => {
      log(`下载进度：${done}/${pending.length}，新增 ${downloaded}，失败 ${failed}`)
    }, 30_000)

    /*
     * 网络并发由用户配置，但磁盘写入必须再收一层：
     * 16 个并发同时落盘会把机械盘/低端 SSD 的 IO 拉到满载，
     * 影响 NAS 上其它服务。这里硬性限制在 4 路。
     */
    const ioConcurrency = Math.min(config.count, 4)
    log(`开始下载：本次需要处理 ${pending.length} 个文件，实际并发 ${ioConcurrency}（磁盘 I/O 保护）`)
    // 固定并发，避免对小雅站点造成过大压力
    const queue = [...pending]
    const workers = Array.from({ length: Math.min(ioConcurrency, queue.length) }, async () => {
      while (queue.length > 0) {
        if (cancelRequested || signal?.aborted) throw new Error('同步已停止')
        const entry = queue.shift()
        if (entry === undefined) return
        try {
          const result = await syncEntry(mediaBase, entry, config, signal, removeStrmMetas)
          downloaded += 1
          log(`${result.action === 'added' ? '新增' : '更新'} ${entry.dir}/${entry.name}`)
        }
        catch (error) {
          failed += 1
          log(`下载失败 ${entry.dir}/${entry.name}：${error.message}`)
        }
        done += 1
        // 每 10 个落一次盘，减少写放大又不至于丢太多进度
        if (done % 10 === 0 || done === pending.length) {
          writeState({
            stage: 'downloading',
            done,
            downloaded,
            failed,
            progress: pending.length > 0 ? 10 + Math.round((done / pending.length) * 90) : 100,
            message: `已处理 ${done}/${pending.length}`,
          })
        }
      }
    })

    try {
      await Promise.all(workers)
    }
    finally {
      clearInterval(downloadHeartbeat)
    }

    writeState({ stage: 'cleaning', progress: 99, message: '正在清理失效标记…' })
    const touchedDirs = new Set(
      entries.filter(entry => entry.name.toLowerCase().endsWith('.strm')).map(entry => entry.dir)
    )
    const pruned = await pruneMeta(mediaBase, touchedDirs)
    if (pruned > 0) log(`删除失效的 strm 标记 ${pruned} 个`)
    log(`同步完成：更新 ${downloaded} 个，失败 ${failed} 个`)
    writeState({
      status: failed > 0 && downloaded === 0 ? 'failed' : 'succeeded',
      stage: 'done',
      progress: 100,
      finishedAt: Date.now(),
      done,
      downloaded,
      failed,
      message: failed > 0 ? `完成，${failed} 个文件失败` : '同步完成',
    })
  }
  catch (error) {
    if (cancelRequested || signal?.aborted || (error instanceof Error && error.message === '同步已停止')) {
      log('同步已停止')
      writeState({ status: 'cancelled', stage: 'cancelled', finishedAt: Date.now(), message: '同步已停止' })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    log(`同步异常：${message}`)
    writeState({ status: 'failed', stage: 'failed', finishedAt: Date.now(), message })
  }
}

/**
 * 应用重启后把上次残留的 running 状态收敛为失败，避免面板永远显示同步中。
 * 进程退出时 runSync 的 finally 不一定执行，状态文件里的 running 必须自愈。
 */
export function recoverInterruptedSync() {
  if (running !== null) return
  const state = readSyncState()
  if (state.status !== 'running') return
  writeState({
    status: 'failed',
    stage: 'failed',
    finishedAt: Date.now(),
    message: '上次同步因应用重启中断，已标记为失败',
  })
  appendAppLog('上次同步因应用重启中断，已标记为失败', 'sync')
}

/** 供路由读取「上次结果」。 */
export function syncSnapshot() {
  let state = readSyncState()
  if (state.status === 'running' && running === null) {
    // 兜底：即使 startup 恢复没有跑（例如状态文件在运行期残留），读取时也自愈。
    writeState({
      status: 'failed',
      stage: 'failed',
      finishedAt: Date.now(),
      message: '上次同步未正常结束，已标记为失败',
    })
    state = readSyncState()
  }
  return { ...state, running: running !== null }
}

/** 取消/清理：同步本身不中断，仅用于面板判断。 */
export function assertNotRunning() {
  if (running !== null) throw conflict('同步任务运行中', '请等待当前同步结束后再操作')
}

/** 状态文件是否存在（首次运行前为 false）。 */
export function hasSyncState() {
  return existsSync(statePath())
}
