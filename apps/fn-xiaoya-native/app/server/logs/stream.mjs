/**
 * 实时事件推送（SSE）。
 *
 * 面板上三类内容是持续变化的：应用日志（server.log）、小雅容器日志、
 * 元数据任务进度。轮询要么慢半拍、要么为了「及时」把间隔调得很短，
 * 后端与浏览器都在空转。改成 SSE 后，服务端只在真的发生变化时推一条，
 * 前端也不需要定时器。
 *
 * SSE 协议本身（心跳、断线重连、事件缓冲）交给 `better-sse`（MIT，
 * 零依赖，单文件 ESM，见 vendor/better-sse.mjs），这里只负责：
 * - 监听变化（fs.watch / docker logs -f / 任务事件）；
 * - 维护一份小的滚动缓冲，供新连接立即拿到完整上下文；
 * - 合并高频事件（日志一行一行来，按 250ms 合并成一次快照推送）。
 */
import { watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { createChannel, createSession } from '../vendor/better-sse.mjs'
import { alistLogs, composeEvents, composeOperationState, streamContainerLogs } from '../docker/manager.mjs'
import { compactTaskLogs, getTask, listTasks, taskEvents } from '../tasks/engine.mjs'
import { syncEvents, syncSnapshot } from '../sync/task.mjs'
import { appLogPath, readAppLog } from './app-log.mjs'

/**
 * 路由层用来表示「响应已经自行写完」。
 *
 * 普通接口返回数据后由 server.mjs 统一包 JSON；SSE 要保持连接不关闭，
 * 必须让服务器跳过收尾逻辑。
 */
export const RAW_RESPONSE = Symbol('raw-response')

/** 新连接读取的行数：与应用日志页、容器日志页保持一致的量级。 */
const APP_LOG_LINES = 500
const CONTAINER_LOG_LINES = 200

/** 合并高频事件的时间窗：日志逐行到达，没必要一行推一次。 */
const COALESCE_MS = 250
/**
 * 应用日志单独使用更长窗口：多个任务同时写日志时，短窗口会反复
 * 同步读取 512KB 日志文件，阻塞 Node 事件循环并拖垮网关请求。
 */
const APP_LOG_COALESCE_MS = 2000

/** 应用日志通道：所有订阅同一份快照。 */
const appLogChannel = createChannel()
let appLogWatcher = null
let appLogTimer = null

/** 容器日志通道：按服务各一份。 */
const containerChannels = new Map()
const containerTailers = new Map()
const containerRetryTimers = new Map()

/** Compose 操作通道：一个全局快照。 */
const composeChannel = createChannel()
let composeTimer = null
let composeListenerAttached = false

/** 任务通道：列表一份，单个任务各一份。 */
const syncChannel = createChannel()
let syncTimer = null

const taskListChannel = createChannel()
const taskDetailChannels = new Map()
let taskListTimer = null
const taskDetailTimers = new Map()

/**
 * 建立 SSE 连接并注册到通道。
 *
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {import('better-sse').Channel} channel 目标通道
 * @returns {Promise<import('better-sse').Session>} 会话
 */
async function attach(req, res, channel) {
  const session = await createSession(req, res)
  channel.register(session)
  return session
}

/** 应用日志快照。 */
function appLogSnapshot() {
  const result = readAppLog(APP_LOG_LINES)
  return {
    logs: result.logs,
    available: result.available,
    reason: result.reason ?? '',
    size: result.size,
    path: result.path,
  }
}

/** 首次订阅时启动文件监听（只启动一次）。 */
function ensureAppLogWatcher() {
  if (appLogWatcher !== null) return
  const file = appLogPath()
  try {
    // 监听目录而不是文件：日志可能被轮转/重建，盯文件句柄会失效
    appLogWatcher = watch(dirname(file), (_event, name) => {
      if (name !== null && basename(file) !== name) return
      scheduleAppLogPush()
    })
    appLogWatcher.on('error', () => {
      appLogWatcher = null
    })
  }
  catch {
    // 文件不存在等情况：首次推送仍然有快照，后续由手动刷新兜底
  }
}

/** 合并窗口内只推一次。 */
function scheduleAppLogPush() {
  // 没有订阅者时不做无意义的文件读取；新订阅会主动推一次初始快照。
  if (appLogChannel.activeSessions.length === 0) return
  if (appLogTimer !== null) return
  appLogTimer = setTimeout(() => {
    appLogTimer = null
    appLogChannel.broadcast(appLogSnapshot(), 'snapshot')
  }, APP_LOG_COALESCE_MS)
}

/**
 * Compose 操作状态 SSE。
 *
 * @param {object} ctx 路由上下文
 * @param {import('node:http').IncomingMessage} ctx.req 请求
 * @param {import('node:http').ServerResponse} ctx.res 响应
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function composeSse({ req, res }) {
  if (!composeListenerAttached) {
    composeListenerAttached = true
    composeEvents.on('change', () => {
      if (composeTimer !== null) return
      composeTimer = setTimeout(() => {
        composeTimer = null
        composeChannel.broadcast({ operation: composeOperationState() }, 'snapshot')
      }, 250)
    })
  }
  const session = await attach(req, res, composeChannel)
  session.push({ operation: composeOperationState() }, 'snapshot')
  return RAW_RESPONSE
}

/**
 * 应用日志 SSE。
 *
 * @param {object} ctx 路由上下文
 * @param {import('node:http').IncomingMessage} ctx.req 请求
 * @param {import('node:http').ServerResponse} ctx.res 响应
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function appLogSse({ req, res }) {
  ensureAppLogWatcher()
  const session = await attach(req, res, appLogChannel)
  session.push(appLogSnapshot(), 'snapshot')
  session.on('disconnected', () => {
    if (appLogChannel.activeSessions.length !== 0) return
    if (appLogTimer !== null) clearTimeout(appLogTimer)
    appLogTimer = null
    appLogWatcher?.close()
    appLogWatcher = null
  })
  return RAW_RESPONSE
}

/** 容器日志通道与跟随进程（按服务懒启动）。 */
function containerHub(service) {
  const key = service === 'tvtoken' ? 'tvtoken' : 'alist'
  if (!containerChannels.has(key)) containerChannels.set(key, createChannel())
  const channel = containerChannels.get(key)

  if (!containerTailers.has(key)) {
    startContainerTailer(key, channel)
  }
  return channel
}

/**
 * 启动一条 `docker logs -f` 管道，把新行广播出去。
 *
 * 管道结束（容器停止或删除）后按 5 秒重试：容器重启后日志应自动接上，
 * 不该要求用户重新进页面。
 */
function startContainerTailer(key, channel) {
  const tailer = streamContainerLogs(key, {
    onLine: (line) => {
      channel.broadcast({ line }, 'append')
    },
    onError: (reason) => {
      channel.broadcast({ unavailable: reason, reason: '' }, 'snapshot')
    },
    onEnd: () => {
      containerTailers.delete(key)
      if (channel.activeSessions.length === 0) return
      containerRetryTimers.set(
        key,
        setTimeout(() => {
          containerRetryTimers.delete(key)
          if (channel.activeSessions.length > 0) startContainerTailer(key, channel)
        }, 5000),
      )
    },
  })
  containerTailers.set(key, tailer)

  /*
   * 管道重建（容器重启/首次订阅）时补一份全量快照：
   * 只用增量的话，重启期间产生的行会永久缺失；而快照本身是排好序的
   * 完整尾部，重新订阅也能拿到一致视图。
   */
  void alistLogs(CONTAINER_LOG_LINES, key)
    .then((snapshot) => {
      channel.broadcast(
        {
          logs: snapshot.logs ?? '',
          unavailable: snapshot.unavailable ?? '',
          reason: snapshot.reason ?? '',
          snapshot: true,
        },
        'snapshot',
      )
    })
    .catch(() => {
      // 容器未就绪等情况：订阅方已经拿到自己的初始快照
    })
}

/**
 * 容器日志 SSE。
 *
 * @param {object} ctx 路由上下文
 * @param {import('node:http').IncomingMessage} ctx.req 请求
 * @param {import('node:http').ServerResponse} ctx.res 响应
 * @param {'alist'|'tvtoken'} service 服务标识
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function containerLogSse({ req, res }, service) {
  const channel = containerHub(service)
  const session = await attach(req, res, channel)
  // 先给一份快照（含不可用原因），再接后续增量
  const snapshot = await alistLogs(CONTAINER_LOG_LINES, service)
  session.push(
    {
      logs: snapshot.logs ?? '',
      unavailable: snapshot.unavailable ?? '',
      reason: snapshot.reason ?? '',
      snapshot: true,
    },
    'snapshot',
  )
  session.on('disconnected', () => {
    // 没人看了就停管道，避免空跑 docker 进程
    if (channel.activeSessions.length === 0) {
      containerTailers.get(service)?.stop()
      containerTailers.delete(service)
      const timer = containerRetryTimers.get(service)
      if (timer !== undefined) clearTimeout(timer)
      containerRetryTimers.delete(service)
    }
  })
  return RAW_RESPONSE
}

/** 任务列表快照。 */
function taskListSnapshot() {
  return { tasks: listTasks() }
}

/** 合并任务事件：一次任务执行会高频更新（下载进度等）。 */
function scheduleTaskListPush() {
  if (taskListTimer !== null) return
  taskListTimer = setTimeout(() => {
    taskListTimer = null
    taskListChannel.broadcast(taskListSnapshot(), 'snapshot')
  }, COALESCE_MS)
}

let taskListenerAttached = false
function ensureTaskListener() {
  if (taskListenerAttached) return
  taskListenerAttached = true
  taskEvents.on('change', (id) => {
    scheduleTaskListPush()
    const detailChannel = taskDetailChannels.get(id)
    if (detailChannel === undefined) return
    scheduleTaskDetailPush(id, detailChannel)
  })
  // 同步是独立任务引擎；把它的变化也映射到统一任务列表的 sync 条目。
  syncEvents.on('change', () => {
    scheduleTaskListPush()
    const detailChannel = taskDetailChannels.get('sync')
    if (detailChannel !== undefined) scheduleTaskDetailPush('sync', detailChannel)
  })
}

/** 单任务快照（含日志）。 */
function taskDetailSnapshot(id) {
  try {
    const task = getTask(id, { logOffset: 0 })
    return { task: { ...task, logs: compactTaskLogs(task.logs) } }
  }
  catch {
    return { task: null, missing: true }
  }
}

function scheduleTaskDetailPush(id, channel) {
  if (taskDetailTimers.has(id)) return
  const timer = setTimeout(() => {
    taskDetailTimers.delete(id)
    channel.broadcast(taskDetailSnapshot(id), 'snapshot')
  }, COALESCE_MS)
  taskDetailTimers.set(id, timer)
}

/**
 * 元数据同步状态 SSE。
 *
 * 同步是长任务（扫描目录可能几分钟），轮询既慢又容易错过中间状态。
 * 状态文件每次变更都会触发事件，这里合并 250ms 后推送完整快照。
 *
 * @param {object} ctx 路由上下文
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function syncSse({ req, res }) {
  if (syncTimer === null) {
    syncEvents.on('change', () => {
      if (syncTimer !== null) return
      syncTimer = setTimeout(() => {
        syncTimer = null
        syncChannel.broadcast(syncSnapshot(), 'snapshot')
      }, COALESCE_MS)
    })
  }
  const session = await attach(req, res, syncChannel)
  session.push(syncSnapshot(), 'snapshot')
  return RAW_RESPONSE
}

/**
 * 任务列表 SSE。
 *
 * @param {object} ctx 路由上下文
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function tasksSse({ req, res }) {
  ensureTaskListener()
  const session = await attach(req, res, taskListChannel)
  session.push(taskListSnapshot(), 'snapshot')
  return RAW_RESPONSE
}

/**
 * 单个任务（进度 + 日志）SSE。
 *
 * @param {object} ctx 路由上下文
 * @param {string} id 任务 id
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function taskDetailSse({ req, res }, id) {
  ensureTaskListener()
  if (!taskDetailChannels.has(id)) taskDetailChannels.set(id, createChannel())
  const channel = taskDetailChannels.get(id)
  const session = await attach(req, res, channel)
  session.push(taskDetailSnapshot(id), 'snapshot')
  session.on('disconnected', () => {
    if (channel.activeSessions.length === 0) {
      const timer = taskDetailTimers.get(id)
      if (timer !== undefined) clearTimeout(timer)
      taskDetailTimers.delete(id)
      taskDetailChannels.delete(id)
    }
  })
  return RAW_RESPONSE
}
