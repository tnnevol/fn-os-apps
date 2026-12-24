<!--
  网盘授权页。

  与 all_in_one.sh 的对应关系：替代 `settings_aliyunpan_refreshtoken`、
  `settings_115_cookie` 等一串终端交互函数。

  交互约定：扫码为主，手工粘贴为辅。
  二维码被确认后由后端直接换取令牌/Cookie 并写入配置；
  同时保留手工粘贴入口——令牌过期、或用户手上已经有现成凭据时，
  重新扫码反而更麻烦（还要再走一次手机登录）。
-->
<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref } from 'vue'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import { loadAll } from '@/utils/loadAll'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { Iphone, Key } from '@element-plus/icons-vue'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import QrCanvas from '@/components/glass/QrCanvas.vue'
  import EditableValue from '@/components/media/EditableValue.vue'
  import CredentialHealthTag from '@/components/media/CredentialHealthTag.vue'
  import {
    create115Qr,
    createAlipanQr,
    cancelTvTokenQr,
    createTvTokenQr,
    fetch115Apps,
    fetchConfig,
    eventStreamUrl,
    fetchCredentialHealth,
    saveConfig,
    type AllCredentialsHealth,
    type ConfigState,
    type QrcodeApp
  } from '@/api/xiaoya'

  defineOptions({ name: 'AccountPan' })

  const xiaoyaStore = useXiaoyaStore()
  const config = ref<ConfigState>({ values: {}, secrets: {}, switches: {} })

  /* ── 可编辑字段（表格预览 / 双击编辑） ─────────────── */

  /** 表格行的通用形状。 */
  interface CredentialRow {
    key: string
    label: string
    masked: string
    configured: boolean
    secret: boolean
    multiline: boolean
    placeholder: string
    value: string
    /** 授权渠道，只读展示 */
    source?: string
    readonly?: boolean
    /**
     * 这一行对应的凭据检测项。
     *
     * 检测结果显示在字段旁边而不是卡片标题上：用户看某个字段时
     * 才知道它是否有效，挂在标题上还得自己对应是哪个字段。
     */
    healthKey?: keyof AllCredentialsHealth
  }

  /** 取密钥类字段的展示信息。 */
  function secretRow(
    key: string,
    label: string,
    placeholder: string,
    multiline = false
  ): CredentialRow {
    const secret = config.value.secrets[key]
    return {
      key,
      label,
      masked: secret?.masked ?? '',
      configured: secret?.configured === true,
      secret: true,
      multiline,
      placeholder,
      value: '',
      source: secret?.source ?? ''
    }
  }

  /** 只读的授权渠道行。 */
  function sourceRow(key: string, label: string): CredentialRow {
    const secret = config.value.secrets[key]
    return {
      key: `source:${key}`,
      label,
      masked: secret?.source || (secret?.configured === true ? '未记录（旧配置）' : '—'),
      configured: secret?.configured === true,
      secret: false,
      multiline: false,
      placeholder: '',
      value: '',
      readonly: true
    }
  }

  /** 取明文类字段（例如转存目录 ID）。 */
  function plainRow(key: string, label: string, placeholder: string): CredentialRow {
    return {
      key,
      label,
      masked: config.value.values[key] ?? '',
      configured: (config.value.values[key] ?? '') !== '',
      secret: false,
      multiline: false,
      placeholder,
      value: config.value.values[key] ?? ''
    }
  }

  // 占位提示写成「格式 + 从哪来」，与上游脚本的校验规则一致：
  // mytoken.txt 必须 32 位、myopentoken.txt 只能是 280/335 位、folder id 40 位
  const aliRows = computed<CredentialRow[]>(() => [
    {
      ...secretRow(
        'refreshToken',
        'Refresh Token',
        '必须 32 位；扫码自动获取，或从阿里云盘网页端复制'
      ),
      healthKey: 'refreshToken'
    },
    {
      // Open Token 现在由右侧 TV Token 扫码写入；保留手工粘贴入口作为兜底
      ...secretRow(
        'openToken',
        'Open Token（TV）',
        '由 TV Token 扫码自动写入；仅在已有现成 token 时手工粘贴',
        true
      ),
      healthKey: 'openToken'
    },
    plainRow('transferFolderId', '转存目录 ID', '必须 40 位；阿里云盘资源库中转存目录的 folder id'),
    sourceRow('refreshToken', 'Refresh Token 授权渠道'),
    sourceRow('openToken', 'Open Token 授权渠道')
  ])

  const pan115Rows = computed<CredentialRow[]>(() => [
    {
      ...secretRow('cookie115', '115 Cookie', 'UID=...; CID=...; SEID=...', true),
      healthKey: 'pan115'
    },
    sourceRow('cookie115', '授权渠道')
  ])

  const quarkRows = computed<CredentialRow[]>(() => [
    {
      ...secretRow('cookieQuark', '夸克 Cookie', '需包含 __pus 或 __kp', true),
      healthKey: 'quark'
    },
    sourceRow('cookieQuark', '授权渠道')
  ])

  const ucRows = computed<CredentialRow[]>(() => [
    {
      ...secretRow('cookieUc', 'UC Cookie', '需包含 __pus / __kp / __puus', true),
      healthKey: 'uc'
    },
    sourceRow('cookieUc', '授权渠道')
  ])

  /**
   * 保存单个字段。
   *
   * 抛错即代表失败，EditableValue 会保持编辑态让用户修改；
   * 校验规则全在后端，前端不重复实现。
   */
  async function onEdit(key: string, value: string) {
    await saveConfig({ values: { [key]: value } })
    await loadConfig()
  }

  /** 清除单个字段（写空串即删除对应文件）。 */
  async function onClear(key: string, label: string) {
    try {
      await ElMessageBox.confirm(
        `清除后小雅将无法使用该凭据，需要重新授权。确定清除${label}？`,
        `清除${label}`,
        { type: 'warning', confirmButtonText: '清除', cancelButtonText: '取消' }
      )
    } catch {
      return
    }
    await saveConfig({ values: { [key]: '' } })
    ElMessage.success('已清除')
    await loadConfig()
  }

  /** 阿里云盘扫码状态。 */
  const ali = reactive({
    qr: null as string | null,
    sessionId: '',
    status: 'waiting',
    loading: false,
    polling: false,
    /** 二维码过期时间（毫秒时间戳） */
    expiresAt: 0,
    /** 已经自动写入配置，停止轮询 */
    done: false
  })

  /** 115 扫码状态。 */
  /** 115 可选的扫码端 */
  const qrApps = ref<QrcodeApp[]>([])
  /** 默认端（后端给的是支付宝小程序） */
  const defaultQrApp = ref('alipaymini')

  const pan = reactive({
    /** 当前选中的扫码端 */
    app: 'alipaymini',
    qr: null as string | null,
    sessionId: '',
    status: 'waiting',
    loading: false,
    polling: false,
    expiresAt: 0,
    done: false
  })

  const STATUS_TEXT: Record<string, string> = {
    waiting: '等待扫码',
    scanned: '已扫码，请在手机上确认',
    confirmed: '已确认',
    saved: '已写入配置',
    expired: '二维码已过期，请重新生成',
    cancelled: '已取消'
  }

  /** 每秒刷新一次，用于二维码倒计时。 */
  const now = ref(Date.now())
  const countdownTimer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
  /** 是否已过期（会话状态或本地倒计时）。 */
  function isExpired(status: { expiresAt: number; done: boolean; qr: unknown }) {
    if (status.done || status.qr === null || status.qr === '') return false
    return status.expiresAt > 0 && now.value >= status.expiresAt
  }
  function remainText(expiresAt: number): string {
    const left = Math.max(0, Math.ceil((expiresAt - now.value) / 1000))
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
  }
  const aliStatusText = computed(() => {
    if (ali.done) return '扫码成功'
    if (isExpired(ali) || ali.status === 'expired') return '二维码已过期，请重新生成'
    if (ali.qr === null) return STATUS_TEXT[ali.status] ?? ali.status
    return `等待扫码（剩余 ${remainText(ali.expiresAt)}）`
  })
  const panStatusText = computed(() => {
    if (pan.done) return '扫码成功'
    if (isExpired(pan) || pan.status === 'expired') return '二维码已过期，请重新生成'
    if (pan.qr === null) return STATUS_TEXT[pan.status] ?? pan.status
    return `等待扫码（剩余 ${remainText(pan.expiresAt)}）`
  })
  const tvStatusText = computed(() => {
    if (tv.done) return '扫码成功'
    if (isExpired(tv) || tv.status === 'expired') return '二维码已过期，请重新生成'
    if (tv.qr === '') return STATUS_TEXT[tv.status] ?? tv.status
    return `等待扫码（剩余 ${remainText(tv.expiresAt)}）`
  })
  /** 已授权时按钮显示「重新登录」，否则「扫码登录」 */
  const aliAuthorized = computed(() => config.value.secrets?.refreshToken?.configured === true)
  const panAuthorized = computed(() => config.value.secrets?.cookie115?.configured === true)
  const tvAuthorized = computed(() => config.value.secrets?.openToken?.configured === true)

  /** 转存目录选择对话框 */
  const folderVisible = ref(false)

  /**
   * 打开转存目录选择器前的必要前置条件。
   *
   * 列目录要用 Refresh Token 换 access_token；没有它，
   * 弹窗打开后只会显示一句「未配置」的空列表，用户还得再找一遍原因。
   * 这里先拦住并直接告诉他去哪配。
   */
  function openFolderPicker() {
    if (config.value.secrets?.refreshToken?.configured !== true) {
      ElMessage.warning('请先完成阿里云盘授权（Refresh Token），再选择转存目录')
      return
    }
    folderVisible.value = true
  }

  /** 选中目录后写入 transferFolderId 并关闭对话框。 */
  async function onFolderPicked(id: string, name: string) {
    try {
      await saveConfig({ values: { transferFolderId: id } })
      ElMessage.success(`已设置转存目录：${name}`)
      folderVisible.value = false
      await loadConfig()
    } catch {
      // 错误提示由 HTTP 层统一弹出，这里不重复
    }
  }

  /**
   * TV Token 扫码状态。
   *
   * 这是 Open Token 的唯一来源：普通桥 token 写入 myopentoken.txt 后，
   * AliyundriveShare2Pan115 会判为 AccessTokenInvalid；TV 端 token
   * 带写权限，同时满足普通挂载与 115 转存。
   */
  const tv = reactive({
    qr: '' as string,
    sessionId: '',
    status: 'waiting',
    message: '',
    loading: false,
    polling: false,
    expiresAt: 0,
    done: false
  })

  /** 生成 TV Token 二维码。 */
  async function startTv() {
    tv.loading = true
    tv.done = false
    tv.status = 'waiting'
    tv.message = ''
    try {
      const res = await createTvTokenQr()
      tv.qr = res.data.qrContent
      tv.sessionId = res.data.sessionId
      tv.expiresAt = Date.now() + (res.data.expiresIn ?? 300) * 1000
      startQrStream('tv', tv.sessionId)
    } catch (error) {
      tv.message = error instanceof Error ? error.message : String(error)
    } finally {
      tv.loading = false
    }
  }

  /** 取消 TV 扫码：通知后端释放临时启动的连接器，再回到生成前状态。 */
  async function cancelTv() {
    closeQrStream('tv')
    if (tv.sessionId !== '') {
      try {
        await cancelTvTokenQr(tv.sessionId)
      } catch {
        // 会话已过期等情况不影响本地复位
      }
    }
    tv.qr = ''
    tv.sessionId = ''
    tv.status = 'waiting'
    tv.message = ''
    tv.expiresAt = 0
    tv.done = false
  }

  /** 重新生成 TV 二维码。 */
  async function regenerateTv() {
    await cancelTv()
    await startTv()
  }

  /* ── 二维码状态 SSE ────────────────────────────────── */

  type QrStreamKey = 'ali' | 'pan' | 'tv'
  const qrStreams = reactive<Record<QrStreamKey, EventSource | null>>({
    ali: null,
    pan: null,
    tv: null
  })

  function closeQrStream(kind: QrStreamKey) {
    qrStreams[kind]?.close()
    qrStreams[kind] = null
  }

  function closeAllQrStreams() {
    closeQrStream('ali')
    closeQrStream('pan')
    closeQrStream('tv')
  }

  function startQrStream(kind: QrStreamKey, sessionId: string) {
    closeQrStream(kind)
    if (sessionId === '') return
    const path =
      kind === 'ali'
        ? `/api/events/auth/alipan-qrcode/${sessionId}`
        : kind === 'pan'
          ? `/api/events/auth/115-qrcode/${sessionId}`
          : `/api/events/auth/tv-token-qrcode/${sessionId}`
    const stream = new EventSource(eventStreamUrl(path))
    qrStreams[kind] = stream
    stream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          status: string
          saved?: boolean
          message?: string
        }
        if (kind === 'ali') {
          ali.status = data.status
          if (data.saved === true) {
            ali.done = true
            closeQrStream('ali')
            ElMessage.success('阿里云盘令牌已自动写入配置')
            void loadConfig()
          } else if (data.status === 'confirmed') {
            closeQrStream('ali')
            if (data.message) ElMessage.warning(data.message)
          } else if (data.status === 'expired' || data.status === 'cancelled') {
            closeQrStream('ali')
          }
        } else if (kind === 'pan') {
          pan.status = data.status
          if (data.saved === true) {
            pan.done = true
            closeQrStream('pan')
            ElMessage.success('115 Cookie 已自动写入配置')
            void loadConfig()
          } else if (data.status === 'confirmed') {
            closeQrStream('pan')
            if (data.message) ElMessage.warning(data.message)
          } else if (data.status === 'expired' || data.status === 'cancelled') {
            closeQrStream('pan')
          }
        } else {
          tv.status = data.status
          tv.message = data.message ?? ''
          if (data.status === 'success') {
            tv.done = true
            closeQrStream('tv')
            ElMessage.success('TV Token 已写入，小雅正在重启')
            void loadConfig()
            setTimeout(() => void loadHealth(), 20_000)
          } else if (data.status === 'expired' || data.status === 'cancelled') {
            closeQrStream('tv')
          }
        }
      } catch {
        // 单条异常不影响后续事件
      }
    })
    stream.onerror = () => {
      // 不依赖 EventSource 自动重连，避免失效会话反复请求
      closeQrStream(kind)
    }
  }

  async function loadConfig() {
    const res = await fetchConfig()
    config.value = res.data
    // 凭据变化后同步共享授权汇总，运行概览无需重新激活
    void xiaoyaStore.refreshAuth()

    /**
     * 凭据已就位时收起扫码面板。
     *
     * 否则会出现「Cookie 已写入、页面还在显示二维码等确认」的矛盾状态——
     * 用户以为没生效，实际后端早就好了。
     */
    if (res.data.secrets?.cookie115?.configured === true && pan.sessionId !== '') {
      pan.done = true
      pan.status = 'saved'
    }
    if (res.data.secrets?.refreshToken?.configured === true && ali.done === true) {
      // 阿里云盘同理：已写入就不再展示二维码
    }
  }

  /* ── 阿里云盘 ───────────────────────────────────────── */

  async function startAli() {
    ali.loading = true
    try {
      const res = await createAlipanQr()
      ali.qr = res.data.qrContent
      ali.sessionId = res.data.sessionId
      ali.expiresAt = Date.now() + 5 * 60 * 1000
      ali.status = 'waiting'
      ali.done = false
      startQrStream('ali', ali.sessionId)
    } finally {
      ali.loading = false
    }
  }

  function resetAli() {
    closeQrStream('ali')
    ali.qr = null
    ali.sessionId = ''
    ali.status = 'waiting'
    ali.expiresAt = 0
    ali.done = false
  }

  /** 重新生成二维码（取消当前会话后立刻开新会话）。 */
  async function regenerateAli() {
    resetAli()
    await startAli()
  }

  /* ── 115 ────────────────────────────────────────────── */

  async function start115() {
    pan.loading = true
    try {
      const res = await create115Qr(pan.app)
      pan.qr = res.data.qrContent
      pan.sessionId = res.data.sessionId
      pan.expiresAt = Date.now() + 5 * 60 * 1000
      pan.status = 'waiting'
      pan.done = false
      startQrStream('pan', pan.sessionId)
    } finally {
      pan.loading = false
    }
  }

  function reset115() {
    closeQrStream('pan')
    pan.qr = null
    pan.sessionId = ''
    pan.status = 'waiting'
    pan.expiresAt = 0
    pan.done = false
  }

  /** 重新生成二维码（取消当前会话后立刻开新会话）。 */
  async function regenerate115() {
    reset115()
    await start115()
  }

  /* ── 网盘凭据健康检测 ───────────────────────────────── */

  /**
   * 各网盘的凭据有效性。
   *
   * 只在进入页面时查一次，不做轮询：这些检测都会打到网盘官方接口，
   * 频繁请求会被限流；凭据有效期以天计，也没有盯着的必要。
   */
  const health = ref<AllCredentialsHealth | null>(null)
  const healthLoading = ref(false)

  /** 拉一次检测结果。 */
  async function loadHealth() {
    healthLoading.value = true
    try {
      const res = await fetchCredentialHealth()
      health.value = res.data
    } catch {
      // 检测失败不影响页面其它功能，错误提示由 HTTP 层统一弹出
    } finally {
      healthLoading.value = false
    }
  }

  /**
   * 取该行对应的检测结果。
   *
   * 模板里直接 health[row.healthKey] 会因插槽 row 类型是 DefaultRow 而报索引错误，
   * 收到一个函数里做一次收窄。
   */
  function fieldHealth(raw: unknown) {
    const row = raw as CredentialRow
    return row.healthKey ? health.value?.[row.healthKey] : undefined
  }

  onMounted(async () => {
    // 配置和可选登录端并行加载；任一失败不阻断另一个结果
    const [, appsRes] = await loadAll([loadConfig(), fetch115Apps()])
    if (appsRes.data) {
      qrApps.value = appsRes.data.data.apps
      defaultQrApp.value = appsRes.data.data.defaultApp
      pan.app = appsRes.data.data.defaultApp
    } else {
      qrApps.value = [{ value: 'alipaymini', label: '支付宝小程序（推荐）' }]
    }
    // 进入页面查一次凭据状态；二维码状态由 SSE 推送
    void loadHealth()
  })

  onActivated(() => {
    // 回到页面时恢复仍在等待的扫码 SSE
    if (ali.sessionId !== '' && !ali.done) startQrStream('ali', ali.sessionId)
    if (pan.sessionId !== '' && !pan.done) startQrStream('pan', pan.sessionId)
    if (tv.sessionId !== '' && !tv.done) startQrStream('tv', tv.sessionId)
  })

  onDeactivated(() => {
    closeAllQrStreams()
  })

  onUnmounted(() => {
    closeAllQrStreams()
    clearInterval(countdownTimer)
  })
</script>

<template>
  <div class="pan">
    <!--
      统一说明放这里，避免每张卡都重复一遍「双击可编辑」。
      四个网盘面板的操作方式完全一样，逐卡提示只是噪音。
    -->
    <GlassPanel title="阿里云盘">
      <!-- 状态表格要放 40 位的转存目录 ID 和行内「选择」按钮，
           三列等分（各 8）时表格最小宽度 330px 会超出 268px 的列宽被裁剪，
           按钮正好落在裁剪区里点不到。这里给表格多分两格。 -->
      <ElRow :gutter="24">
        <ElCol :xs="24" :md="7">
          <div class="pan__scan">
            <template v-if="ali.qr !== null">
              <div class="pan__qr-wrap">
                <QrCanvas :content="ali.qr" :size="160" />
                <div v-if="ali.done" class="pan__qr-mask">
                  <div class="pan__qr-success"> ✓<span>扫码成功</span> </div>
                </div>
              </div>
              <p class="pan__state">
                {{ aliStatusText }}
              </p>
              <div class="pan__actions">
                <ElButton size="small" text @click="resetAli"> 取消 </ElButton>
                <ElButton size="small" text type="primary" @click="regenerateAli">
                  重新生成
                </ElButton>
              </div>
            </template>
            <template v-else>
              <div class="pan__placeholder">
                <ElIcon :size="28">
                  <Iphone />
                </ElIcon>
                <p>用阿里云盘 App 扫码授权</p>
              </div>
              <ElButton type="primary" :loading="ali.loading" @click="startAli">
                {{ aliAuthorized ? '重新登录' : '扫码登录' }}
              </ElButton>
            </template>
          </div>
        </ElCol>

        <!--
          TV Token 与 Refresh Token 是两套独立授权：左边是网页端登录凭据，
          这里是开放平台写权限。普通桥的 Open Token 会被 115 转存驱动拒绝，
          所以 Open Token 只能从 TV 端扫码获取。
        -->
        <ElCol :xs="24" :md="7">
          <div class="pan__scan">
            <template v-if="tv.qr !== ''">
              <div class="pan__qr-wrap">
                <QrCanvas :content="tv.qr" :size="160" />
                <div v-if="tv.done" class="pan__qr-mask">
                  <div class="pan__qr-success"> ✓<span>扫码成功</span> </div>
                </div>
              </div>
              <p class="pan__state">
                {{ tvStatusText }}
              </p>
              <div class="pan__actions">
                <ElButton size="small" text @click="cancelTv"> 取消 </ElButton>
                <ElButton size="small" text type="primary" @click="regenerateTv">
                  重新生成
                </ElButton>
              </div>
            </template>
            <template v-else>
              <div class="pan__placeholder">
                <ElIcon :size="24">
                  <Key />
                </ElIcon>
                <p>TV Token 扫码（115 转存）</p>
              </div>
              <ElButton type="primary" :loading="tv.loading" @click="startTv">
                {{ tvAuthorized ? '重新登录' : '扫码登录' }}
              </ElButton>
            </template>
          </div>
        </ElCol>

        <ElCol :xs="24" :md="10">
          <!-- 状态挂在各自字段行上：标题只给一个笼统结论时，
               用户看不出到底是哪个凭据有效 -->
          <h4 class="pan__label"> 当前状态 </h4>
          <!-- 用 ElTable 承载：与面板其它页面的表格视觉一致，且支持行分隔 -->
          <ElTable :data="aliRows" size="small" border class="pan__table">
            <ElTableColumn label="字段" width="190">
              <template #default="{ row }">
                <span class="pan__field">
                  {{ row.label }}
                  <CredentialHealthTag
                    :health="fieldHealth(row)"
                    :loading="row.healthKey !== undefined && healthLoading"
                  />
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="值" min-width="180">
              <template #default="{ row }">
                <div class="pan__value-cell">
                  <span v-if="row.readonly" class="pan__source">{{ row.masked || '—' }}</span>
                  <EditableValue
                    v-else
                    :label="row.label"
                    :masked="row.masked"
                    :configured="row.configured"
                    :secret="row.secret"
                    :multiline="row.multiline"
                    :placeholder="row.placeholder"
                    :value="row.value"
                    :on-save="(v) => onEdit(row.key, v)"
                    :on-clear="row.configured ? () => onClear(row.key, row.label) : undefined"
                  />
                  <!-- 转存目录只能从网盘里挑，不让人手输 40 位十六进制串 -->
                  <!-- 点击前先校验 Refresh Token：没有它列不出目录，
                     与其弹出空壳对话框再报错，不如当场说清缺什么 -->
                  <ElButton
                    v-if="row.key === 'transferFolderId'"
                    size="small"
                    type="primary"
                    plain
                    class="pan__pick-folder"
                    @click="openFolderPicker"
                  >
                    选择
                  </ElButton>
                </div>
              </template>
            </ElTableColumn>
          </ElTable>
        </ElCol>
      </ElRow>

      <ElDialog v-model="folderVisible" title="选择转存目录" width="600px" append-to-body>
        <AliyunFolderPicker @picked="onFolderPicked" />
        <template #footer>
          <ElButton @click="folderVisible = false"> 取消 </ElButton>
        </template>
      </ElDialog>
    </GlassPanel>

    <GlassPanel title="115 网盘">
      <ElRow :gutter="24">
        <ElCol :xs="24" :md="12">
          <div class="pan__scan">
            <!--
              扫码前选设备端：不同端换到的 Cookie 设备类型与风控等级不同。
              支付宝小程序最宽松，设为默认。
            -->
            <div v-if="pan.qr === null" class="pan__app-picker">
              <span class="pan__label">登录端</span>
              <ElSelect v-model="pan.app" size="small" class="pan__app-select">
                <ElOption
                  v-for="item in qrApps"
                  :key="item.value"
                  :label="item.label"
                  :value="item.value"
                />
              </ElSelect>
            </div>
            <template v-if="pan.qr !== null">
              <div class="pan__qr-wrap">
                <QrCanvas :content="pan.qr" :size="160" />
                <div v-if="pan.done" class="pan__qr-mask">
                  <div class="pan__qr-success"> ✓<span>扫码成功</span> </div>
                </div>
              </div>
              <p class="pan__state">
                {{ panStatusText }}
              </p>
              <div class="pan__actions">
                <ElButton size="small" text @click="reset115"> 取消 </ElButton>
                <ElButton size="small" text type="primary" @click="regenerate115">
                  重新生成
                </ElButton>
              </div>
            </template>
            <template v-else>
              <div class="pan__placeholder">
                <ElIcon :size="28">
                  <Iphone />
                </ElIcon>
                <p>用 115 App 扫码授权</p>
              </div>
              <ElButton type="primary" :loading="pan.loading" @click="start115">
                {{ panAuthorized ? '重新登录' : '扫码登录' }}
              </ElButton>
            </template>
            <p class="pan__hint"> 确认登录后会自动换取 Cookie 并写入配置。 </p>
          </div>
        </ElCol>

        <ElCol :xs="24" :md="12">
          <h4 class="pan__label"> 当前状态 </h4>
          <ElTable :data="pan115Rows" size="small" border class="pan__table">
            <ElTableColumn label="字段" width="180">
              <template #default="{ row }">
                <span class="pan__field">
                  {{ row.label }}
                  <CredentialHealthTag
                    :health="fieldHealth(row)"
                    :loading="row.healthKey !== undefined && healthLoading"
                  />
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="值" min-width="220">
              <template #default="{ row }">
                <EditableValue
                  :label="row.label"
                  :masked="row.masked"
                  :configured="row.configured"
                  :secret="row.secret"
                  :multiline="row.multiline"
                  :placeholder="row.placeholder"
                  :value="row.value"
                  :on-save="(v) => onEdit(row.key, v)"
                  :on-clear="row.configured ? () => onClear(row.key, row.label) : undefined"
                />
              </template>
            </ElTableColumn>
          </ElTable>
        </ElCol>
      </ElRow>
    </GlassPanel>

    <!--
      夸克 / UC 没有可用的扫码授权接口，只能手工粘贴 Cookie。
      与上面「扫码即写入」的两家刻意分开呈现：如果混在同一个扫码卡片里，
      用户会一直等二维码，而这两项永远不会有二维码可扫。
    -->
    <GlassPanel title="夸克 / UC 网盘">
      <ElRow :gutter="24">
        <ElCol :xs="24" :md="12">
          <h4 class="pan__label"> 夸克网盘 </h4>
          <ElTable :data="quarkRows" size="small" border class="pan__table">
            <ElTableColumn label="字段" width="170">
              <template #default="{ row }">
                <span class="pan__field">
                  {{ row.label }}
                  <CredentialHealthTag
                    :health="fieldHealth(row)"
                    :loading="row.healthKey !== undefined && healthLoading"
                  />
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="值" min-width="180">
              <template #default="{ row }">
                <EditableValue
                  :label="row.label"
                  :masked="row.masked"
                  :configured="row.configured"
                  :secret="row.secret"
                  :multiline="row.multiline"
                  :placeholder="row.placeholder"
                  :value="row.value"
                  :on-save="(v) => onEdit(row.key, v)"
                  :on-clear="row.configured ? () => onClear(row.key, row.label) : undefined"
                />
              </template>
            </ElTableColumn>
          </ElTable>
        </ElCol>

        <ElCol :xs="24" :md="12">
          <h4 class="pan__label"> UC 网盘 </h4>
          <ElTable :data="ucRows" size="small" border class="pan__table">
            <ElTableColumn label="字段" width="170">
              <template #default="{ row }">
                <span class="pan__field">
                  {{ row.label }}
                  <CredentialHealthTag
                    :health="fieldHealth(row)"
                    :loading="row.healthKey !== undefined && healthLoading"
                  />
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="值" min-width="180">
              <template #default="{ row }">
                <EditableValue
                  :label="row.label"
                  :masked="row.masked"
                  :configured="row.configured"
                  :secret="row.secret"
                  :multiline="row.multiline"
                  :placeholder="row.placeholder"
                  :value="row.value"
                  :on-save="(v) => onEdit(row.key, v)"
                  :on-clear="row.configured ? () => onClear(row.key, row.label) : undefined"
                />
              </template>
            </ElTableColumn>
          </ElTable>
        </ElCol>
      </ElRow>
      <p class="pan__hint">
        获取方式：浏览器登录对应网盘网页版 → 开发者工具 Network → 任选一个请求 → 复制请求头 Cookie
        整段。
      </p>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  .pan {
    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

    // 字段名 + 有效性标签；标签跟字段走，窄屏时允许换行
    // 字段名与状态标签排在同一行：状态只占两三个字，折行反而更难扫读
    &__field {
      display: inline-flex;
      flex-wrap: nowrap;
      gap: 6px;
      align-items: center;
      white-space: nowrap;
    }

    &__label {
      margin: 0 0 12px;
      font-size: 13px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    // 值 + 行内「选择」按钮：EditableValue 根是块级 div，包一层 flex 才能同行
    &__value-cell {
      display: flex;
      gap: 8px;
      align-items: center;
      width: 100%;

      /* min-width: 0 让内部长值可以收缩并省略，否则会把行内按钮挤出去 */
      min-width: 0;

      /* 兜底：万一内部仍有不可收缩的元素，裁掉而不是溢出到表格外 */
      overflow: hidden;
    }

    &__pick-folder {
      flex: none;
    }

    &__app-picker {
      display: flex;
      gap: 8px;
      align-items: center;
      width: 100%;
      margin-bottom: 4px;
    }

    &__app-select {
      // 固定宽度并禁止被父级 flex 压扁：之前显示成「支付...」看不清选的是哪个端
      flex: 0 0 200px;
      width: 200px;
    }

    &__scan {
      display: flex;
      flex-direction: column;
      gap: 10px;
      align-items: center;
      padding: 16px;
      // 用框架的填充色变量：浅色是浅灰、深色是深灰，不会再在深色主题下露出亮块
      background: var(--el-fill-color-light);
      border-radius: 12px;
    }

    &__placeholder {
      display: flex;
      flex-direction: column;
      gap: 8px;
      align-items: center;
      justify-content: center;
      width: 184px;
      height: 184px;
      color: var(--el-text-color-secondary);
      background: var(--el-fill-color);
      border: 1px dashed var(--el-border-color);
      border-radius: 10px;

      p {
        margin: 0;
        font-size: 12px;
      }
    }

    &__state {
      margin: 0;
      font-size: 12px;
      color: var(--el-text-color-regular);
    }

    &__actions {
      display: flex;
      gap: 4px;
    }

    &__actions--left {
      justify-content: flex-start;
      margin-top: 12px;
    }

    &__qr-wrap {
      position: relative;
      display: inline-flex;
    }

    &__qr-mask {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgb(0 0 0 / 62%);
      border-radius: 8px;
      animation: pan-fade-in 0.25s ease-out;
    }

    &__qr-success {
      display: flex;
      flex-direction: column;
      gap: 4px;
      align-items: center;
      font-size: 30px;
      font-weight: 700;
      color: #22c55e;
      animation: pan-pop 0.35s cubic-bezier(0.2, 1.4, 0.4, 1);

      span {
        font-size: 13px;
        font-weight: 500;
      }
    }

    &__hint {
      margin: 8px 0 0;
      font-size: 12px;
      line-height: 1.6;
      color: var(--el-text-color-secondary);
    }

    &__textarea {
      margin-top: 12px;
    }

    &__label--spaced {
      margin-top: 20px;
    }

    // 官方二维码图片与 QrCanvas 保持同样尺寸，避免三列里的码大小不一致。
    // 官方图是 430x430 的 JPEG，必须显式限宽，否则会按原尺寸撑开。
    &__qr-image {
      width: 160px;
      height: 160px;
      object-fit: contain;
      // 二维码需要白底才能被扫描器正确识别
      background: #fff;
      border-radius: 8px;
    }

    &__table {
      margin-bottom: 8px;
    }

    &__masked {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
  }

  @keyframes pan-fade-in {
    from {
      opacity: 0;
    }

    to {
      opacity: 1;
    }
  }

  @keyframes pan-pop {
    from {
      opacity: 0;
      transform: scale(0.5);
    }

    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  .pan__source {
    font-size: 12px;
    color: var(--el-text-color-regular);
    white-space: pre-wrap;
  }
</style>
