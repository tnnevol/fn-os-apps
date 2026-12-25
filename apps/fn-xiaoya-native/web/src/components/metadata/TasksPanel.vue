<!--
  元数据任务（嵌入「元数据」页最底部）。

  脚本时代任务是在前台跑的：终端一关或 Ctrl+C，进度和错误全部丢失。
  这里把任务状态、阶段、速度与日志摊开，并且刷新页面不会中断任务。

  原来独立成「任务」菜单，现在跟随元数据包页：下载/解压的结果就在
  任务区，拆成两个菜单会让用户在两页之间来回确认。
-->

<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
  import { storeToRefs } from 'pinia'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import {
    cancelTask,
    clearTasks,
    eventStreamUrl,
    fetchTask,
    type MetadataTask
  } from '@/api/xiaoya'
  import { openPathInFileManager } from '@/utils/trimAuth'

  defineOptions({ name: 'TasksPanel' })

  const xiaoyaStore = useXiaoyaStore()
  const { tasks, hostOpenSupported } = storeToRefs(xiaoyaStore)

  /** 插槽行收敛：ElTable 的 row 是 DefaultRow，无法从 :data 反推元素类型。 */
  function asTask(row: unknown): MetadataTask {
    return row as MetadataTask
  }
  const drawer = ref(false)
  const detail = ref<MetadataTask | null>(null)
  /** 是否已经加载过：用于区分「首次加载中」与「后台静默刷新」 */
  const loaded = ref(false)

  const MAX_LOG_LINES = 200
  const MAX_LOG_CHARS = 64 * 1024
  const logText = computed(() => {
    const lines = (detail.value?.logs ?? []).slice(-MAX_LOG_LINES)
    let text = lines.join('\n')
    if (text.length > MAX_LOG_CHARS) text = text.slice(-MAX_LOG_CHARS)
    return text || '（暂无日志）'
  })

  const TYPE_LABELS: Record<string, string> = {
    download: '下载',
    extract: '解压',
    download_extract: '下载并解压',
    selective_extract: '指定目录解压',
    sync: '元数据同步',
    strm_replace: 'STRM 替换',
    cleanup: '清理'
  }

  const STATUS_LABELS: Record<string, string> = {
    pending: '排队中',
    running: '运行中',
    succeeded: '已完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断'
  }

  /** 状态筛选；空数组表示全部，支持多选。 */
  const selectedStatuses = ref<string[]>([])
  const statusOptions = Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label }))
  const filteredTasks = computed(() =>
    selectedStatuses.value.length === 0
      ? tasks.value
      : tasks.value.filter((task) => selectedStatuses.value.includes(task.status))
  )
  const emptyText = computed(() =>
    tasks.value.length === 0 ? '还没有任务记录' : '没有符合筛选条件的任务'
  )

  function typeLabel(type: string) {
    return TYPE_LABELS[type] ?? type
  }

  function statusLabel(status: string) {
    return STATUS_LABELS[status] ?? status
  }

  function tagType(status: string): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
    if (status === 'succeeded') return 'success'
    if (status === 'running' || status === 'pending') return 'primary'
    if (status === 'failed') return 'danger'
    if (status === 'interrupted') return 'warning'
    return 'info'
  }

  function formatTime(value: number): string {
    if (!value) return '—'
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  }

  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024
      unit += 1
    }
    return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`
  }

  /**
   * 拉取任务列表。
   *
   * 刻意不在这里管理 loading：定时刷新与手动刷新共用本函数，
   * 若置 loading 会让空状态与列表来回切换（视觉抖动）。
   */
  async function load() {
    await xiaoyaStore.refreshTasks()
    // 详情抽屉打开时同步刷新，避免看到过期进度
    if (detail.value !== null) await refreshDetail(detail.value.id)
    loaded.value = true
  }

  /**
   * 用飞牛文件管理器打开下载目录。
   *
   * 失败时把路径直接显示出来，用户至少可以手动去文件管理器里找。
   */
  async function openDownloadDir(path: string) {
    const result = await openPathInFileManager(path)
    if (!result.supported) {
      ElMessage.warning(result.reason ?? `无法打开文件管理器，目录：${path}`)
    }
  }

  /** 清除已结束任务记录；有筛选时只清当前筛选状态。 */
  async function clearRecords() {
    const filtered = selectedStatuses.value.length > 0
    const scope = filtered ? '当前筛选状态' : '全部已结束任务'
    try {
      await ElMessageBox.confirm(
        `确定清除${scope}的任务记录吗？运行中和排队中的任务不会被清除。`,
        '清除任务记录',
        { type: 'warning', confirmButtonText: '清除', cancelButtonText: '取消' }
      )
    } catch {
      return
    }
    const res = await clearTasks(selectedStatuses.value)
    ElMessage.success(`已清除 ${res.data.cleared} 条任务记录`)
    detail.value = null
    drawer.value = false
    await xiaoyaStore.refreshTasks()
  }

  /** 手动刷新时的 loading；SSE 推送不动它 */
  const manualLoading = ref(false)

  async function doRefresh() {
    manualLoading.value = true
    try {
      await load()
    } finally {
      manualLoading.value = false
    }
  }

  async function refreshDetail(id: string) {
    const res = await fetchTask(id)
    detail.value = res.data
  }

  async function openDetail(row: MetadataTask) {
    await refreshDetail(row.id)
    drawer.value = true
    startDetailStream(row.id)
  }

  async function cancel(row: MetadataTask) {
    await cancelTask(row.id)
    ElMessage.success('已请求取消')
    await load()
  }

  /** 当前详情抽屉的 SSE；切换任务时重建 */
  let detailStream: EventSource | undefined
  /** 页面被 keep-alive 缓存后，任务详情流不应继续占用连接 */
  let wasDeactivated = false

  /** 订阅某个任务的进度与日志。 */
  function startDetailStream(id: string) {
    detailStream?.close()
    detailStream = new EventSource(eventStreamUrl(`/api/events/tasks/${id}`))
    detailStream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          task: (MetadataTask & { logs?: string[] }) | null
          missing?: boolean
        }
        if (data.missing === true || data.task === null) {
          drawer.value = false
          return
        }
        // 只在同一个任务时覆盖，避免取消等操作后把别的详情顶掉
        if (detail.value === null || detail.value.id === id) detail.value = data.task
      } catch {
        // 忽略单条异常
      }
    })
  }

  /** 关闭详情时断开对应的流，避免服务端为没人看的任务留通道。 */
  function stopDetailStream() {
    detailStream?.close()
    detailStream = undefined
  }

  onMounted(() => {
    void load()
  })

  onDeactivated(() => {
    wasDeactivated = true
    stopDetailStream()
  })

  onActivated(() => {
    if (!wasDeactivated) return
    wasDeactivated = false
    if (detail.value !== null) startDetailStream(detail.value.id)
  })

  onUnmounted(() => {
    stopDetailStream()
  })
</script>

<template>
  <div class="tasks">
    <GlassPanel title="任务列表">
      <template #header>
        <div class="tasks__header">
          <ElSelect
            v-model="selectedStatuses"
            multiple
            collapse-tags
            collapse-tags-tooltip
            clearable
            size="small"
            placeholder="全部状态"
            class="tasks__filter"
          >
            <ElOption
              v-for="option in statusOptions"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </ElSelect>
          <ElButton size="small" :loading="manualLoading" @click="doRefresh"> 刷新 </ElButton>
          <ElButton size="small" type="danger" plain @click="clearRecords"> 清除记录 </ElButton>
        </div>
      </template>

      <ElEmpty v-if="filteredTasks.length === 0" :description="emptyText" />

      <ElTable
        v-else
        :data="filteredTasks"
        size="small"
        row-key="id"
        max-height="440"
        @row-click="openDetail"
      >
        <ElTableColumn prop="label" label="元数据包" min-width="130" />
        <ElTableColumn label="类型" width="110">
          <template #default="{ row }">
            {{ typeLabel(row.type) }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="状态" width="120">
          <template #default="{ row }">
            <ElTag :type="tagType(row.status)" effect="light" size="small">
              {{ statusLabel(row.status) }}
            </ElTag>
          </template>
        </ElTableColumn>
        <ElTableColumn label="进度" min-width="180">
          <template #default="{ row }">
            <ElProgress
              :percentage="row.progress"
              :status="
                row.status === 'failed'
                  ? 'exception'
                  : row.status === 'succeeded'
                    ? 'success'
                    : undefined
              "
              :stroke-width="8"
            />
          </template>
        </ElTableColumn>
        <ElTableColumn label="阶段" min-width="150">
          <template #default="{ row }">
            {{ row.message }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="创建时间" width="170">
          <template #default="{ row }">
            {{ formatTime(row.createdAt) }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="操作" width="150" fixed="right">
          <template #default="{ row }">
            <ElButton
              v-if="row.status === 'running' || row.status === 'pending'"
              size="small"
              type="danger"
              plain
              @click.stop="cancel(asTask(row))"
            >
              取消
            </ElButton>
            <ElButton size="small" @click.stop="openDetail(asTask(row))"> 详情 </ElButton>
          </template>
        </ElTableColumn>
      </ElTable>
    </GlassPanel>

    <ElDrawer
      v-model="drawer"
      :title="detail ? `任务详情 — ${detail.label}` : '任务详情'"
      size="560px"
      :append-to-body="true"
      @close="stopDetailStream"
    >
      <template v-if="detail">
        <ElDescriptions :column="1" size="small" border>
          <ElDescriptionsItem label="状态">
            <ElTag :type="tagType(detail.status)" effect="light" size="small">
              {{ statusLabel(detail.status) }}
            </ElTag>
          </ElDescriptionsItem>
          <ElDescriptionsItem label="任务类型">
            {{ typeLabel(detail.type) }}
          </ElDescriptionsItem>
          <ElDescriptionsItem label="阶段">
            {{ detail.stage }}
          </ElDescriptionsItem>
          <ElDescriptionsItem label="进度"> {{ detail.progress }}% </ElDescriptionsItem>
          <ElDescriptionsItem v-if="detail.totalBytes > 0" label="已传输">
            {{ formatBytes(detail.downloadedBytes) }} / {{ formatBytes(detail.totalBytes) }}
          </ElDescriptionsItem>
          <ElDescriptionsItem v-if="detail.speed > 0" label="速度">
            {{ formatBytes(detail.speed) }}/s
          </ElDescriptionsItem>
          <ElDescriptionsItem v-if="detail.dirs.length > 0" label="目录">
            {{ detail.dirs.join('、') }}
          </ElDescriptionsItem>
          <!--
            位置信息：文件在小雅里的路径 + 宿主机下载目录。
            下载目录用链接给出，点击调飞牛 SDK 打开文件管理器并定位。
          -->
          <ElDescriptionsItem v-if="detail.remotePath" label="小雅路径">
            <code class="tasks__path">{{ detail.remotePath }}</code>
          </ElDescriptionsItem>
          <ElDescriptionsItem v-if="detail.downloadDir && hostOpenSupported" label="下载目录">
            <ElLink type="primary" :underline="false" @click="openDownloadDir(detail.downloadDir!)">
              {{ detail.downloadDir }}
            </ElLink>
          </ElDescriptionsItem>
          <ElDescriptionsItem v-if="detail.verify" label="哈希校验">
            <ElTag
              :type="
                detail.verify.ok === true
                  ? 'success'
                  : detail.verify.ok === false
                    ? 'danger'
                    : 'info'
              "
              effect="light"
              size="small"
            >
              {{ detail.verify.message }}
            </ElTag>
            <div v-if="detail.verify.expected" class="tasks__hash">
              {{ detail.verify.algorithm.toUpperCase() }}：
              <code>{{ detail.verify.actual }}</code>
            </div>
          </ElDescriptionsItem>
        </ElDescriptions>

        <pre class="tasks__logs">{{ logText }}</pre>
      </template>
    </ElDrawer>
  </div>
</template>

<style lang="scss" scoped>
  .tasks {
    &__path {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      word-break: break-all;
    }

    &__hash {
      margin-top: 6px;
      font-size: 12px;
      color: var(--el-text-color-secondary);
      word-break: break-all;
    }

    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

    &__logs {
      max-height: 46vh;
      padding: 12px;
      margin-top: 16px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 1.7;
      color: #e2e8f0;
      word-break: break-all;
      white-space: pre-wrap;
      background: rgb(15 23 42 / 88%);
      border-radius: 10px;
    }
  }

  .tasks__header {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .tasks__filter {
    width: 220px;
  }
</style>
