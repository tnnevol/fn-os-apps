/**
 * 小雅应用共享状态。
 *
 * 页面启用了 keep-alive，不能靠 onActivated 各自重新请求来同步状态。
 * 目录授权、账号授权、容器与元数据任务统一放在这个 store，页面只读
 * 共享状态；写操作完成时调用对应 refresh action。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import {
  fetchAlistStatus,
  fetchAuthSummary,
  fetchComposeStatus,
  fetchMediaDir,
  fetchPackages,
  fetchTasks,
  fetchTvConnectorStatus,
  eventStreamUrl,
  type AlistStatus,
  type ComposeStatus,
  type MetadataPackage,
  type MetadataTask,
  type TvConnectorStatus
} from '@/api/xiaoya'
import { canOpenHostFiles } from '@/utils/trimAuth'

export const useXiaoyaStore = defineStore('xiaoyaStore', () => {
  /** 元数据目录 */
  const mediaConfigured = ref(false)
  const mediaPath = ref('')

  /** 账号授权汇总 */
  const authConfigured = ref(0)
  const authLoaded = ref(false)
  /** 当前宿主是否支持文件管理器/打开文件；独立 Web 为 false */
  const hostOpenSupported = ref(false)

  /** 容器 */
  const alist = ref<AlistStatus | null>(null)
  const tv = ref<TvConnectorStatus | null>(null)
  const compose = ref<ComposeStatus | null>(null)

  /** 元数据包与任务 */
  const packages = ref<MetadataPackage[]>([])
  const tasks = ref<MetadataTask[]>([])
  let taskStream: EventSource | null = null
  /** 页面切换时 activated/deactivated 顺序可能交错，用引用计数避免误关 */
  const taskStreamOwners = new Set<string>()
  const busyPackages = computed(
    () =>
      new Set(
        tasks.value
          .filter((task) => task.status === 'running' || task.status === 'pending')
          .map((task) => task.package)
      )
  )
  const runningTask = computed(
    () => tasks.value.find((task) => task.status === 'running' || task.status === 'pending') ?? null
  )

  async function refreshMedia() {
    try {
      const res = await fetchMediaDir()
      mediaConfigured.value = res.data.configured === true
      mediaPath.value = res.data.path ?? ''
    } catch {
      // 失败时保留上一次已知状态，避免网络抖动把入口又弹出来
    }
  }

  async function refreshHostOpenSupport() {
    try {
      hostOpenSupported.value = await canOpenHostFiles()
    } catch {
      // 能力探测失败不影响其它初始化
      hostOpenSupported.value = false
    }
  }

  async function refreshAuth() {
    try {
      const res = await fetchAuthSummary()
      authConfigured.value = res.data.configured ?? 0
      authLoaded.value = true
    } catch {
      // 保留旧值
    }
  }

  async function refreshAlist() {
    try {
      const res = await fetchAlistStatus()
      alist.value = res.data
    } catch {
      // 保留旧值
    }
  }

  async function refreshTv() {
    try {
      const res = await fetchTvConnectorStatus()
      tv.value = res.data
    } catch {
      // 保留旧值
    }
  }

  async function refreshCompose() {
    try {
      const res = await fetchComposeStatus()
      compose.value = res.data
    } catch {
      // 保留旧值
    }
  }

  async function refreshContainers() {
    await Promise.all([refreshAlist(), refreshTv(), refreshCompose()])
  }

  async function refreshPackages() {
    try {
      const res = await fetchPackages()
      // 列表接口不再请求远端；保留下载时按需补到的单包信息
      const previous = new Map(packages.value.map((item) => [item.name, item.remote]))
      packages.value = res.data.packages.map((item) => ({
        ...item,
        remote: previous.get(item.name) ?? null
      }))
    } catch {
      // 保留旧值
    }
  }

  async function refreshTasks() {
    try {
      const res = await fetchTasks()
      tasks.value = res.data.tasks
    } catch {
      // 保留旧值
    }
  }

  async function refreshMetadata() {
    await Promise.all([refreshPackages(), refreshTasks()])
  }

  /** 任务列表统一走 SSE；页面激活时连接，隐藏时断开。 */
  function connectTaskStream(owner = 'default') {
    taskStreamOwners.add(owner)
    if (typeof EventSource === 'undefined' || taskStream !== null) return
    taskStream = new EventSource(eventStreamUrl('/api/events/tasks'))
    taskStream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { tasks: MetadataTask[] }
        tasks.value = data.tasks
      } catch {
        // 单条异常不影响后续事件
      }
    })
  }

  function disconnectTaskStream(owner = 'default') {
    taskStreamOwners.delete(owner)
    if (taskStreamOwners.size > 0) return
    taskStream?.close()
    taskStream = null
  }

  let initStarted = false

  /** 应用启动时统一拉一次；页面切换不再重复请求。 */
  async function init() {
    if (initStarted) return
    initStarted = true
    await Promise.all([
      refreshMedia(),
      refreshAuth(),
      refreshMetadata(),
      refreshContainers(),
      refreshHostOpenSupport()
    ])
  }

  return {
    mediaConfigured,
    mediaPath,
    authConfigured,
    authLoaded,
    hostOpenSupported,
    alist,
    tv,
    compose,
    packages,
    tasks,
    busyPackages,
    runningTask,
    refreshMedia,
    refreshAuth,
    refreshHostOpenSupport,
    refreshAlist,
    refreshTv,
    refreshCompose,
    refreshContainers,
    refreshPackages,
    refreshTasks,
    refreshMetadata,
    connectTaskStream,
    disconnectTaskStream,
    init
  }
})
