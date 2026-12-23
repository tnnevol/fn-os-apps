<!--
  小雅服务页。

  对应脚本的安装/更新/卸载菜单与容器启停。
  关键差别：操作只有固定的四个，面板不能传入任意 Docker 命令——
  应用加入 docker 组后拥有的权限接近 root，这条边界必须由后端守，
  前端只负责不提供越界入口。
-->
<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
  import { storeToRefs } from 'pinia'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import ContainerStatusCard from '@/components/container/ContainerStatusCard.vue'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { loadAll } from '@/utils/loadAll'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import {
    alistAction,
    composeAction,
    fetchAddresses,
    fetchAlistImage,
    checkAlistImageUpdate,
    checkTvConnectorImageUpdate,
    cleanerAction,
    fetchCleanerStatus,
    fetchComposeStatus,
    eventStreamUrl,
    fetchStrmProxy,
    strmProxyAction,
    tvConnectorAction,
    type AddressInfo,
    type AlistImageCheck,
    type CleanerStatus,
    type StrmProxyState
  } from '@/api/xiaoya'

  defineOptions({ name: 'ServiceAlist' })

  /** 应用在统一网关下的固定前缀（与 app/ui/config 的 gatewayPrefix 一致） */
  const BASE_PREFIX = '/app/fn-xiaoya-native'

  const xiaoyaStore = useXiaoyaStore()
  const { alist: status, tv: tvStatus, compose } = storeToRefs(xiaoyaStore)
  const tvActing = ref(false)
  const tvActingAction = ref<'start' | 'stop' | 'restart' | 'update' | ''>('')
  /** 115 清理伴随容器 */
  const cleaner = ref<CleanerStatus | null>(null)
  const cleanerActing = ref(false)
  const cleanerActionLoading = ref<'start' | 'stop' | 'restart' | 'update' | ''>('')
  const strmProxy = ref<StrmProxyState | null>(null)
  const strmProxyLoading = ref<'start' | 'stop' | 'restart' | ''>('')
  const tvImageCheck = ref<AlistImageCheck | null>(null)
  const checkingTvImage = ref(false)
  const composeActionLoading = ref<'start' | 'stop' | 'clear' | ''>('')
  const composeOperation = ref<import('@/api/xiaoya').ComposeOperation | null>(null)
  /** 地址信息：用于拼小雅面板的直达链接 */
  const addresses = ref<AddressInfo | null>(null)
  /**
   * 「打开」入口列表。
   *
   * 默认走应用自己的网关前缀（`/app/fn-xiaoya-native/alist/`）：
   * 统一网关只注册一个前缀，小雅面板由后端反向代理转发到 5678，
   * 这样既带上网关登录态，公网场景也能用。
   *
   * 用户若在常规设置里填了对外地址（内含分享链接所需域名），
   * 再追加一个直连端口项，便于局域网内不经过网关访问。
   */
  const openEntries = computed(() => {
    if (!status.value?.running) return []
    const list = [{ key: 'gateway', label: '网页面板（网关）', url: `${BASE_PREFIX}/alist/` }]
    const direct = addresses.value?.dockerAddress ?? ''
    if (direct !== '') {
      list.push({ key: 'web', label: `网页面板（直连 ${direct}）`, url: direct })
      list.push({ key: 'dav', label: 'WebDAV（直连，用户名 dav）', url: `${direct}/dav` })
    }
    return list
  })

  /** 打开入口的说明文字：不再展示网关/直连提示。 */
  const openHint = computed(() => '')

  /** 下拉选择某个入口。 */
  function openEntry(key: string) {
    const item = openEntries.value.find((entry) => entry.key === key)
    if (item) window.open(item.url, '_blank', 'noopener,noreferrer')
  }

  const image = ref('')
  const loading = ref(false)
  const imageCheck = ref<AlistImageCheck | null>(null)
  const checkingImage = ref(false)
  const acting = ref(false)
  const actingAction = ref<'start' | 'stop' | 'restart' | 'update' | ''>('')

  /** 读取整套 compose 的容器列表。 */
  async function loadCompose() {
    await xiaoyaStore.refreshCompose()
    try {
      const state = await fetchComposeStatus()
      composeOperation.value = state.data.operation ?? null
    } catch {
      // 保留上一次状态
    }
  }

  /** 整组 compose 操作。 */
  async function actCompose(action: 'start' | 'stop' | 'clear') {
    if (action === 'clear') {
      try {
        await ElMessageBox.confirm(
          '将删除本应用的所有容器与网络，数据目录与配置会保留。确定继续？',
          '清除所有容器',
          { type: 'warning', confirmButtonText: '清除', cancelButtonText: '取消' }
        )
      } catch {
        return
      }
    }
    composeActionLoading.value = action
    try {
      const res = await composeAction(action)
      ElMessage.info(res.data.message)
      // 进度由 /api/events/compose SSE 推送，不再轮询。
    } catch (error) {
      composeActionLoading.value = ''
      ElMessage.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** Compose 操作 SSE。 */
  let composeStream: EventSource | undefined
  let lastComposeStatus = ''

  function startComposeStream() {
    composeStream?.close()
    lastComposeStatus = ''
    composeStream = new EventSource(eventStreamUrl('/api/events/compose'))
    composeStream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          operation?: import('@/api/xiaoya').ComposeOperation
        }
        const operation = data.operation ?? null
        composeOperation.value = operation
        if (operation === null || operation.status === lastComposeStatus) return
        lastComposeStatus = operation.status
        if (operation.status === 'running') {
          composeActionLoading.value = operation.action as 'start' | 'stop' | 'clear'
        } else if (operation.status === 'succeeded') {
          composeActionLoading.value = ''
          ElMessage.success(operation.message || 'Compose 操作完成')
          void Promise.all([loadCompose(), load(), loadTv(), loadCleaner()])
        } else if (operation.status === 'failed') {
          composeActionLoading.value = ''
          ElMessage.error(operation.message || 'Compose 操作失败')
        }
      } catch {
        // 忽略单条异常
      }
    })
  }

  function stopComposeStream() {
    composeStream?.close()
    composeStream = undefined
  }

  /** 拉取小雅容器状态与镜像版本。 */
  async function load() {
    loading.value = true
    try {
      const [imageRes] = await loadAll([fetchAlistImage()])
      if (imageRes.data) image.value = imageRes.data.data.image
      await xiaoyaStore.refreshAlist()
    } finally {
      loading.value = false
    }
  }

  /** 检测是否有新镜像；首次进入页面做一次。 */
  async function checkImage() {
    checkingImage.value = true
    try {
      const res = await checkAlistImageUpdate()
      imageCheck.value = res.data
    } catch {
      imageCheck.value = null
    } finally {
      checkingImage.value = false
    }
  }

  /** 检测 TV 连接器镜像版本。 */
  async function checkTvImage() {
    checkingTvImage.value = true
    try {
      const res = await checkTvConnectorImageUpdate()
      tvImageCheck.value = res.data
    } catch {
      tvImageCheck.value = null
    } finally {
      checkingTvImage.value = false
    }
  }

  /** 「更新」是否可用：必须确认存在新版本。 */
  const updateAvailable = computed(() => imageCheck.value?.updateAvailable === true)
  /** 更新按钮禁用原因，作为悬浮提示。 */
  const updateHint = computed(() => {
    if (imageCheck.value === null) return '正在检测镜像版本'
    if (!imageCheck.value.checked) return imageCheck.value.reason || '无法检测镜像版本'
    if (!imageCheck.value.updateAvailable) return '当前已是最新镜像'
    return '发现新镜像，点击更新'
  })

  /** 读取 TV 连接器状态。 */
  async function loadTv() {
    await xiaoyaStore.refreshTv()
  }

  /** TV 连接器启停。 */
  async function actTv(action: 'start' | 'stop' | 'restart' | 'update') {
    tvActing.value = true
    tvActingAction.value = action
    try {
      const res = await tvConnectorAction(action)
      ElMessage.success(res.data.message)
      await Promise.all([loadTv(), loadCompose()])
      if (action === 'update') await checkTvImage()
    } finally {
      tvActing.value = false
      tvActingAction.value = ''
    }
  }
  async function act(action: 'start' | 'stop' | 'restart' | 'update') {
    acting.value = true
    actingAction.value = action
    try {
      const res = await alistAction(action)
      ElMessage.success(res.data.message)
      await load()
      await loadCompose()
      if (action === 'update') await checkImage()
    } finally {
      acting.value = false
      actingAction.value = ''
    }
  }

  const tvUpdateAvailable = computed(() => tvImageCheck.value?.updateAvailable === true)
  const tvUpdateHint = computed(() => {
    if (tvImageCheck.value === null) return '正在检测镜像版本'
    if (!tvImageCheck.value.checked) return tvImageCheck.value.reason || '无法检测镜像版本'
    if (!tvImageCheck.value.updateAvailable) return '当前已是最新镜像'
    return '发现新镜像，点击更新'
  })

  /** TV 连接器状态映射到通用容器卡片。 */
  const tvCardStatus = computed(() =>
    tvStatus.value === null
      ? null
      : {
          exists: tvStatus.value.exists,
          running: tvStatus.value.running,
          statusText: tvStatus.value.statusText,
          image: tvStatus.value.image,
          ports: tvStatus.value.ports ?? []
        }
  )

  /** 读取 115 清理服务状态。 */
  async function loadCleaner() {
    try {
      const res = await fetchCleanerStatus()
      cleaner.value = res.data
    } catch {
      cleaner.value = null
    }
  }

  /** 启停 115 清理服务。 */
  async function actCleaner(action: 'start' | 'stop' | 'restart' | 'update') {
    cleanerActing.value = true
    cleanerActionLoading.value = action
    try {
      const res = await cleanerAction(action)
      ElMessage.success(res.data.message)
      await Promise.all([loadCleaner(), loadCompose()])
    } finally {
      cleanerActing.value = false
      cleanerActionLoading.value = ''
    }
  }

  /** 读取 STRM 播放代理状态。 */
  async function loadStrmProxy() {
    try {
      const res = await fetchStrmProxy()
      strmProxy.value = res.data
    } catch {
      strmProxy.value = null
    }
  }

  /** 启停 STRM 播放代理。 */
  async function actStrmProxy(action: 'start' | 'stop' | 'restart') {
    strmProxyLoading.value = action
    try {
      const res = await strmProxyAction(action)
      ElMessage.success(action === 'stop' ? 'STRM 播放代理已停止' : 'STRM 播放代理已启动')
      strmProxy.value = strmProxy.value === null ? null : { ...strmProxy.value, runtime: res.data }
      await loadStrmProxy()
    } finally {
      strmProxyLoading.value = ''
    }
  }

  /** STRM 播放代理映射到通用容器卡片。 */
  const strmProxyCardStatus = computed(() => {
    const runtime = strmProxy.value?.runtime
    if (!runtime) return null
    return {
      exists: runtime.running,
      running: runtime.running,
      statusText: runtime.running ? '监听中' : '已停止',
      image: runtime.upstream || '—',
      ports: runtime.listen ? [runtime.listen] : []
    }
  })

  /** Compose 状态：0 个容器显示未创建，不能把 0/0 说成运行中。 */
  const composeStatusText = computed(() => {
    const total = compose.value?.total ?? 0
    if (total === 0) return '未创建'
    return `${compose.value?.running ?? 0} / ${total} 运行中`
  })
  const composeTagType = computed(() => {
    const total = compose.value?.total ?? 0
    if (total === 0) return 'info'
    return compose.value?.running === total ? 'success' : 'warning'
  })

  onMounted(async () => {
    startComposeStream()
    await load()
    // 地址用于拼面板链接；失败不影响其它功能，因此不阻断
    try {
      const res = await fetchAddresses()
      addresses.value = res.data
    } catch {
      addresses.value = null
    }
    void loadTv()
    void loadCleaner()
    void loadStrmProxy()
    void loadCompose()
    void checkImage()
    void checkTvImage()
  })

  onActivated(() => startComposeStream())
  onDeactivated(() => stopComposeStream())
  onUnmounted(() => stopComposeStream())
</script>

<template>
  <div class="alist">
    <GlassPanel title="Compose 容器">
      <template #header>
        <ElButton size="small" :disabled="composeActionLoading !== ''" @click="loadCompose">
          刷新
        </ElButton>
      </template>

      <div class="alist__compose">
        <div class="alist__compose-head">
          <span class="alist__compose-project">{{ compose?.project || '—' }}</span>
          <ElTag :type="composeTagType" size="small">
            {{ composeStatusText }}
          </ElTag>
        </div>
        <div class="alist__compose-list">
          <ElTag
            v-for="item in compose?.containers ?? []"
            :key="item.name"
            :type="item.running ? 'success' : 'info'"
            effect="plain"
            size="small"
          >
            {{ item.name }} · {{ item.running ? '运行中' : item.state || '未运行' }}
          </ElTag>
          <span v-if="!compose?.containers?.length" class="alist__open-hint">暂无容器</span>
        </div>
      </div>

      <div class="alist__compose-actions">
        <ElButton
          size="small"
          type="primary"
          :loading="composeActionLoading === 'start'"
          :disabled="
            composeActionLoading === ''
              ? !compose || (compose.running === compose.total && compose.total > 0)
              : composeActionLoading !== 'start'
          "
          @click="actCompose('start')"
        >
          启动全部
        </ElButton>
        <ElButton
          size="small"
          :loading="composeActionLoading === 'stop'"
          :disabled="
            composeActionLoading === ''
              ? !compose || compose.running === 0
              : composeActionLoading !== 'stop'
          "
          @click="actCompose('stop')"
        >
          停止全部
        </ElButton>
        <ElButton
          size="small"
          type="danger"
          plain
          :loading="composeActionLoading === 'clear'"
          :disabled="
            composeActionLoading === ''
              ? !compose || compose.total === 0
              : composeActionLoading !== 'clear'
          "
          @click="actCompose('clear')"
        >
          清除全部
        </ElButton>
      </div>
      <div
        v-if="composeOperation && composeOperation.status !== 'idle'"
        class="alist__compose-progress"
      >
        <div class="alist__compose-progress-head">
          <span>{{ composeOperation.stage }}</span>
          <span>{{ composeOperation.progress }}%</span>
        </div>
        <ElProgress
          :percentage="composeOperation.progress"
          :status="
            composeOperation.status === 'failed'
              ? 'exception'
              : composeOperation.status === 'succeeded'
                ? 'success'
                : undefined
          "
          :stroke-width="6"
          :show-text="false"
        />
        <p v-if="composeOperation.detail" class="alist__compose-detail">
          {{ composeOperation.detail }}
        </p>
        <pre v-if="composeOperation.logs?.length" class="alist__compose-log">{{
          composeOperation.logs.slice(-5).join('\n')
        }}</pre>
      </div>
    </GlassPanel>
    <ContainerStatusCard
      title="运行状态"
      :status="status"
      :image="image"
      show-refresh
      show-open
      show-start
      show-stop
      show-restart
      show-update
      :open-entries="openEntries"
      :open-hint="openHint"
      :update-available="updateAvailable"
      :update-hint="updateHint"
      :update-loading="checkingImage"
      :action-loading="actingAction || null"
      :actions-disabled="
        tvActing || cleanerActing || composeActionLoading !== '' || strmProxyLoading !== ''
      "
      @refresh="load"
      @start="act('start')"
      @stop="act('stop')"
      @restart="act('restart')"
      @update="act('update')"
      @open="openEntry"
    />

    <ContainerStatusCard
      title="TV 连接器"
      :status="tvCardStatus"
      :image="tvStatus?.image"
      show-refresh
      show-start
      show-stop
      show-restart
      show-update
      :stop-disabled="tvStatus?.required === true"
      stop-disabled-hint="TV Token 依赖连接器刷新，不能单独停止"
      :update-available="tvUpdateAvailable"
      :update-hint="tvUpdateHint"
      :update-loading="checkingTvImage"
      :action-loading="tvActingAction || null"
      :actions-disabled="
        acting || cleanerActing || composeActionLoading !== '' || strmProxyLoading !== ''
      "
      @refresh="loadTv"
      @start="actTv('start')"
      @stop="actTv('stop')"
      @restart="actTv('restart')"
      @update="actTv('update')"
    />

    <ContainerStatusCard
      title="115 清理服务"
      :status="cleaner"
      :image="cleaner?.image"
      show-refresh
      show-start
      show-stop
      show-restart
      :action-loading="cleanerActionLoading || null"
      :actions-disabled="
        acting || tvActing || composeActionLoading !== '' || strmProxyLoading !== ''
      "
      @refresh="loadCleaner"
      @start="actCleaner('start')"
      @stop="actCleaner('stop')"
      @restart="actCleaner('restart')"
    />

    <ContainerStatusCard
      title="STRM 播放代理"
      :status="strmProxyCardStatus"
      :image="strmProxyCardStatus?.image"
      image-label="上游服务"
      ports-label="监听地址"
      show-refresh
      show-start
      show-stop
      show-restart
      :action-loading="strmProxyLoading || null"
      :actions-disabled="acting || tvActing || cleanerActing || composeActionLoading !== ''"
      @refresh="loadStrmProxy"
      @start="actStrmProxy('start')"
      @stop="actStrmProxy('stop')"
      @restart="actStrmProxy('restart')"
    />
  </div>
</template>

<style lang="scss" scoped>
  .alist {
    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

    &__compose-progress {
      padding-top: 12px;
      border-top: 1px solid var(--el-border-color-lighter);
    }

    &__compose-progress-head {
      display: flex;
      justify-content: space-between;
      margin-bottom: 6px;
      font-size: 12px;
      color: var(--el-text-color-secondary);
    }

    &__compose-detail,
    &__compose-log {
      margin: 6px 0 0;
      font-size: 12px;
      color: var(--el-text-color-secondary);
      word-break: break-all;
      white-space: pre-wrap;
    }

    &__compose-log {
      max-height: 96px;
      overflow: auto;
    }

    &__log-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    &__interval {
      width: 104px;
    }

    &__actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 16px;
    }

    // 说明跟在操作行末尾；窄屏时随 flex-wrap 换到下一行
    &__open-hint {
      font-size: 12px;
      color: var(--art-text-gray-500, var(--el-text-color-secondary));
    }

    &__logs {
      max-height: 46vh;
      padding: 12px;
      margin: 0;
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

  .alist__compose {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .alist__compose-head {
    display: flex;
    gap: 12px;
    align-items: center;
  }

  .alist__compose-project {
    font-family: var(--el-font-family-mono, monospace);
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  .alist__compose-list {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  /* 与容器卡操作按钮同样的小尺寸 */
  .alist__compose-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-top: 16px;
  }

  .alist__compose-actions :deep(.el-button) {
    height: 24px;
    padding: 0 10px;
    font-size: 12px;
  }

  .container-card__actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-top: 16px;
  }
</style>
