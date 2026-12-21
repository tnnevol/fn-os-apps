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
import { join } from 'node:path'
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
    progress: 0,
    logs: [],
  })

  running = 'sync'
  log(`开始同步，目录：${config.paths.join('、')}`)

  // 后台执行，不阻塞 HTTP 响应
  void runSync(mediaBase, config).finally(() => {
    running = null
  })

  return readSyncState()
}

/** 同步主流程。 */
async function runSync(mediaBase, config) {
  try {
    // 扫描可能持续很久：定期写一条应用日志，避免只有「开始同步」一条
    let scanPages = 0
    let scanEntries = 0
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
        ({ pages, entries: count }) => {
          scanPages = pages
          scanEntries = count
          writeState({
            stage: 'scanning',
            message: `正在扫描目录：${pages} 个目录，${count} 个文件`,
          })
          // 首次回报立即落一条日志，之后每 15 秒同步一次实际进度
          if (lastScanLog === 0 || Date.now() - lastScanLog >= 15_000) {
            lastScanLog = Date.now()
            log(`扫描目录：${pages} 个目录，${count} 个文件`)
          }
        },
        config.mirror,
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

    // 先整体判断哪些需要下载：让用户尽早看到「实际工作量」
    const pending = entries.filter(entry => needsSync(mediaBase, entry, { nfo: config.nfo }))
    writeState({ stage: 'diffing', total: pending.length, progress: 0, message: `需要更新 ${pending.length} 个文件` })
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
        const entry = queue.shift()
        if (entry === undefined) return
        try {
          const result = await syncEntry(mediaBase, entry, config)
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
            progress: pending.length > 0 ? Math.round((done / pending.length) * 100) : 0,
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

    const touchedDirs = new Set(
      entries.filter(entry => entry.name.toLowerCase().endsWith('.strm')).map(entry => entry.dir)
    )
    const pruned = pruneMeta(mediaBase, touchedDirs)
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
    const message = error instanceof Error ? error.message : String(error)
    log(`同步异常：${message}`)
    writeState({ status: 'failed', stage: 'failed', finishedAt: Date.now(), message })
  }
}

/** 供路由读取「上次结果」。 */
export function syncSnapshot() {
  const state = readSyncState()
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
