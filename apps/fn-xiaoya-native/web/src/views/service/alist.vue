<!--
  小雅服务页。

  对应脚本的安装/更新/卸载菜单与容器启停。
  关键差别：操作只有固定的四个，面板不能传入任意 Docker 命令——
  应用加入 docker 组后拥有的权限接近 root，这条边界必须由后端守，
  前端只负责不提供越界入口。
-->
<script setup lang="ts">
  import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { loadAll } from '@/utils/loadAll'
  import { router } from '@/router'
  import {
    alistAction,
    fetchAddresses,
    fetchAlistImage,
    fetchAlistLogs,
    eventStreamUrl,
    fetchAlistStatus,
    type AddressInfo,
    type AlistStatus
  } from '@/api/xiaoya'

  defineOptions({ name: 'ServiceAlist' })

  /** 应用在统一网关下的固定前缀（与 app/ui/config 的 gatewayPrefix 一致） */
  const BASE_PREFIX = '/app/fn-xiaoya-native'

  const status = ref<AlistStatus | null>(null)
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

  /** 下拉旁的一句说明：告诉用户「打开」实际会跳到哪里。 */
  const openHint = computed(() => {
    if (!status.value?.running) return '容器未运行，启动后可打开'
    if ((addresses.value?.dockerAddress ?? '') === '') {
      return '经统一网关访问；可在「常规设置」补对外地址后直连'
    }
    return '优先走网关；下拉可选直连地址'
  })

  /** 点主按钮：默认打开网关入口。 */
  function openFirst() {
    const first = openEntries.value[0]
    if (first) window.open(first.url, '_blank', 'noopener,noreferrer')
  }

  /** 下拉选择某个入口。 */
  function openEntry(key: string) {
    const item = openEntries.value.find((entry) => entry.key === key)
    if (item) window.open(item.url, '_blank', 'noopener,noreferrer')
  }

  const image = ref('')
  const logs = ref('')
  const loading = ref(false)
  const acting = ref(false)
  const logsLoading = ref(false)
  /**
   * 新日志到达时滚动到底部。
   *
   * 默认开：容器日志以「看最新一行」为主（启动失败原因往往在末尾）。
   * 关掉后可以停在某段历史日志上，不被定时刷新顶走。
   */
  const autoScroll = ref(true)
  const logsEl = ref<HTMLElement>()

  /** 后端报告的「日志暂不可用」原因；非空时不展示空白 */
  const logsUnavailable = ref('')
  const logsReason = ref('')

  /** 拉取容器状态与镜像信息。 */
  async function load() {
    loading.value = true
    try {
      // Docker 未就绪时状态接口会失败；不能因此让整页报错
      const [statusRes, imageRes] = await loadAll([fetchAlistStatus(), fetchAlistImage()])
      if (statusRes.data) status.value = statusRes.data.data
      if (imageRes.data) image.value = imageRes.data.data.image
    } finally {
      loading.value = false
    }
  }

  /** 容器日志 SSE；卸载时关闭。 */
  let logStream: EventSource | undefined

  /**
   * 订阅容器日志实时推送。
   *
   * 服务端跑的是 `docker logs -f`，日志产生即推送；`snapshot` 用于首帧
   * 与容器重建后的全量覆盖，`append` 只带来新行，前端追加即可。
   */
  function startLogStream() {
    logStream = new EventSource(eventStreamUrl('/api/events/alist-log?service=alist'))
    logStream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          logs?: string
          unavailable?: string
          reason?: string
          snapshot?: boolean
        }
        // 只有带 logs 的快照才覆盖内容；纯「不可用」通知不能清空已有日志
        if (typeof data.logs === 'string') {
          logs.value = data.logs
          void scrollLogsToBottom()
        }
        if (data.unavailable !== undefined) logsUnavailable.value = data.unavailable
        if (data.reason !== undefined) logsReason.value = data.reason
      } catch {
        // 解析失败忽略本条
      }
    })
    logStream.addEventListener('append', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { line?: string }
        if (typeof data.line !== 'string') return
        logs.value = logs.value === '' ? data.line : `${logs.value}\n${data.line}`
        void scrollLogsToBottom()
      } catch {
        // 同上
      }
    })
  }

  /** 贴底（受「开启日志触底」开关控制）。 */
  async function scrollLogsToBottom() {
    if (!autoScroll.value) return
    await nextTick()
    const el = logsEl.value
    if (el) el.scrollTop = el.scrollHeight
  }

  /** 提示里提到「应用日志」时，给一个能直接跳过去的入口。 */
  const showAppLogLink = computed(() => /应用日志/.test(logDisplay.value))

  function goAppLog() {
    void router.push('/logs')
  }

  /**
   * 日志区展示内容。
   *
   * 拉取失败或 Docker 不可用时，后端会返回 unavailable 而不是 500，
   * 这里把它翻译成一句人话，避免一片空白让人以为页面挂了。
   */
  const logDisplay = computed(() => {
    if (logs.value !== '') return logs.value
    if (logsUnavailable.value !== '') {
      return `（无法读取日志：${logsUnavailable.value}${
        logsReason.value ? `；${logsReason.value}` : ''
      }）`
    }
    return '（暂无日志，容器可能尚未创建）'
  })

  /** 日志请求进行中标记；与按钮 loading 分开，静默刷新也要防重入。 */
  let logsInFlight = false

  /** 拉取容器日志。 */
  async function loadLogs() {
    if (logsInFlight) return
    logsInFlight = true
    logsLoading.value = true
    try {
      const res = await fetchAlistLogs(200)
      logs.value = res.data.logs ?? ''
      logsUnavailable.value = res.data.unavailable ?? ''
      logsReason.value = res.data.reason ?? ''
    } catch (error) {
      // Docker 未运行 / 容器未创建时该接口返回 500。
      // 自动刷新会周期性触发，若不吞掉错误就会变成每 5 秒一条
      // 未捕获的 Promise 拒绝，控制台被刷屏。
      // 这里把原因写进日志区，用户看得到，且不打断自动刷新。
      const message = error instanceof Error ? error.message : String(error)
      logs.value = `（无法读取日志：${message}）`
    } finally {
      // 先贴底再收 loading：否则按钮回弹与滚动错开，看起来会闪一下
      await nextTick()
      const el = logsEl.value
      if (el && autoScroll.value) el.scrollTop = el.scrollHeight
      logsInFlight = false
      logsLoading.value = false
    }
  }

  async function act(action: 'start' | 'stop' | 'restart' | 'update') {
    acting.value = true
    try {
      const res = await alistAction(action)
      ElMessage.success(res.data.message)
      await load()
      await loadLogs()
    } finally {
      acting.value = false
    }
  }

  onUnmounted(() => {
    logStream?.close()
  })

  onMounted(async () => {
    await load()
    // 地址用于拼面板链接；失败不影响其它功能，因此不阻断
    try {
      const res = await fetchAddresses()
      addresses.value = res.data
    } catch {
      addresses.value = null
    }
    // 先用 REST 取一次（含不可用原因），再接 SSE 实时增量
    void loadLogs()
    startLogStream()
  })
</script>

<template>
  <div class="alist">
    <GlassPanel title="运行状态" description="容器由本应用的固定 Compose 项目管理">
      <template #header>
        <ElButton size="small" :loading="loading" @click="load()"> 刷新 </ElButton>
      </template>

      <ElDescriptions :column="2" size="small" border>
        <ElDescriptionsItem label="状态">
          <ElTag :type="status?.running ? 'success' : 'info'" effect="light" size="small">
            {{ status?.running ? '运行中' : status?.exists ? '已停止' : '未创建' }}
          </ElTag>
        </ElDescriptionsItem>
        <ElDescriptionsItem label="镜像">
          {{ status?.image || image || '—' }}
        </ElDescriptionsItem>
        <ElDescriptionsItem label="详细状态">
          {{ status?.statusText || '—' }}
        </ElDescriptionsItem>
        <ElDescriptionsItem label="端口">
          <span v-if="status?.ports?.length">{{ status.ports.join('，') }}</span>
          <span v-else>—</span>
        </ElDescriptionsItem>
      </ElDescriptions>

      <div class="alist__actions">
        <ElButton
          type="primary"
          :loading="acting"
          :disabled="status?.running"
          @click="act('start')"
        >
          启动
        </ElButton>
        <ElButton :loading="acting" :disabled="!status?.running" @click="act('stop')">
          停止
        </ElButton>
        <!--
          打开入口紧跟「停止」：它和启停一样是"对当前容器做的事"，
          放在最右侧、又需要先看状态，反而不连贯。
          不再写 http://NAS地址:5678 这类占位文本：地址可推导，
          走统一网关后也不该让用户去拼端口。
        -->
        <ElDropdown
          split-button
          type="primary"
          :disabled="!openEntries.length"
          @click="openFirst"
          @command="openEntry"
        >
          <span class="alist__open-label">打开</span>
          <template #dropdown>
            <ElDropdownMenu>
              <ElDropdownItem v-for="item in openEntries" :key="item.key" :command="item.key">
                {{ item.label }}
              </ElDropdownItem>
            </ElDropdownMenu>
          </template>
        </ElDropdown>
        <!--
          重启需要已有容器：未创建时点击只会拿到 Docker 的
          「No such container」错误。与「停止」「打开」保持一致地禁用，
          避免用户点一个注定失败的按钮。
        -->
        <ElButton :loading="acting" :disabled="!status?.exists" @click="act('restart')">
          重启
        </ElButton>
        <ElButton :loading="acting" @click="act('update')"> 更新 </ElButton>
        <span class="alist__open-hint">{{ openHint }}</span>
      </div>
    </GlassPanel>

    <GlassPanel title="容器日志" description="只读取最近 200 行，避免大日志拖慢页面">
      <template #header>
        <div class="alist__log-controls">
          <span class="alist__auto-scroll">
            <ElSwitch v-model="autoScroll" size="small" />
            {{ autoScroll ? '开启日志触底' : '关闭日志触底' }}
          </span>
          <ElButton size="small" :loading="logsLoading" @click="loadLogs()"> 刷新 </ElButton>
        </div>
      </template>
      <pre ref="logsEl" class="alist__logs">{{ logDisplay }}</pre>
      <!--
        「可查看应用日志」是容器日志页里最常出现的一句提示。它是句文字，
        用户还得自己去菜单里找，所以在下面直接给一个入口。
      -->
      <p v-if="showAppLogLink" class="alist__log-link">
        <ElLink type="primary" :underline="false" @click="goAppLog"> 打开应用日志 </ElLink>
      </p>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  .alist {
    &__log-link {
      margin: 8px 0 0;
    }

    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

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
</style>
