<!--
  概览页。

  回答四个问题：小雅在不在跑、账号配好没有、有没有任务在跑、磁盘够不够。
  这四件事恰好是脚本时代每次都要回终端重新跑一遍菜单才能确认的信息。
-->

<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
  import { storeToRefs } from 'pinia'
  import { useRouter } from 'vue-router'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { ElMessage } from 'element-plus'
  import { loadAll } from '@/utils/loadAll'
  import { openPathInFileManager } from '@/utils/trimAuth'
  import {
    fetchAlistImage,
    fetchCapacity,
    fetchCleanerStatus,
    fetchDockerStatus,
    fetchStrmProxy,
    fetchSystemInfo,
    type CapacityInfo,
    type CleanerStatus,
    type StrmProxyState,
    type SystemInfo
  } from '@/api/xiaoya'

  defineOptions({ name: 'Console' })

  const router = useRouter()
  const xiaoyaStore = useXiaoyaStore()
  const {
    alist: service,
    tv: tvStatus,
    runningTask,
    packages,
    authConfigured,
    authLoaded,
    hostOpenSupported
  } = storeToRefs(xiaoyaStore)

  /*
   * 容器/授权/任务/元数据来自共享 store，切换页面不会产生另一份状态。
   */
  const serviceImage = ref('')
  const serviceLoading = ref(false)

  const capacity = ref<CapacityInfo | null>(null)
  const capacityLoading = ref(false)

  const info = ref<SystemInfo | null>(null)
  const docker = ref<{ available: boolean; version?: string; reason?: string } | null>(null)
  const cleaner = ref<CleanerStatus | null>(null)
  const strmProxy = ref<StrmProxyState | null>(null)

  function go(path: string) {
    void router.push(path)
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

  /** 小雅服务模块：容器状态 + 镜像版本。 */
  async function loadService() {
    serviceLoading.value = true
    try {
      const [imageRes] = await loadAll([fetchAlistImage()])
      if (imageRes.data) serviceImage.value = imageRes.data.data.image
      await xiaoyaStore.refreshAlist()
    } finally {
      serviceLoading.value = false
    }
  }

  /** 账号授权模块 */
  async function loadAuth() {
    await xiaoyaStore.refreshAuth()
  }

  /** 元数据任务模块 */
  async function loadTasks() {
    await xiaoyaStore.refreshTasks()
  }

  /** TV 连接器模块 */
  async function loadTv() {
    await xiaoyaStore.refreshTv()
  }

  /** 115 清理服务状态。 */
  async function loadCleaner() {
    try {
      const res = await fetchCleanerStatus()
      cleaner.value = res.data
    } catch {
      cleaner.value = null
    }
  }

  /** STRM 播放代理状态。 */
  async function loadStrmProxy() {
    try {
      const res = await fetchStrmProxy()
      strmProxy.value = res.data
    } catch {
      strmProxy.value = null
    }
  }

  /** 存储状态模块。 */
  async function loadCapacity() {
    capacityLoading.value = true
    try {
      const res = await fetchCapacity()
      capacity.value = res.data
    } catch {
      capacity.value = null
    } finally {
      capacityLoading.value = false
    }
  }

  /** fnOS 的 /volN/... 展示为「存储空间 N/...」，打开时仍使用真实路径。 */
  function semanticPath(path: string): string {
    return path.replace(/^\/vol(\d+)\/(?:1000\/)?/, '存储空间 $1/')
  }

  /** 打开运行信息里的宿主机目录；独立 Web 下按钮不渲染。 */
  async function openDirectory(path: string) {
    const result = await openPathInFileManager(path)
    if (!result.supported) ElMessage.warning(result.reason ?? `无法打开：${path}`)
  }

  /** 运行信息模块：版本/用户/目录 + Docker 各自独立接口。 */
  async function loadInfo() {
    const [infoRes, dockerRes] = await loadAll([fetchSystemInfo(), fetchDockerStatus()])
    if (infoRes.data) info.value = infoRes.data.data
    if (dockerRes.data) docker.value = dockerRes.data.data
  }

  /** 元数据包模块 */
  async function loadPackages() {
    await xiaoyaStore.refreshPackages()
  }

  const usedPercent = computed(() => {
    if (!capacity.value?.total) return '0%'
    return `${Math.round(((capacity.value.used ?? 0) / capacity.value.total) * 100)}%`
  })
  const lowSpace = computed(() => {
    const free = capacity.value?.free
    const need = capacity.value?.recommendedFreeBytes
    return free !== undefined && need !== undefined && free < need
  })
  const spaceAdvice = computed(() => {
    const free = capacity.value?.free ?? 0
    const need = capacity.value?.recommendedFreeBytes ?? 0
    return `当前可用 ${formatBytes(free)}，建议至少保留 ${formatBytes(need)}`
  })

  function loadAllModules() {
    // 各模块独立发起，不聚合成一个页面级请求
    void loadService()
    void loadAuth()
    void loadTasks()
    void loadTv()
    void loadCleaner()
    void loadStrmProxy()
    void loadCapacity()
    void loadInfo()
    void loadPackages()
  }

  onMounted(() => {
    loadAllModules()
    xiaoyaStore.connectTaskStream('dashboard')
  })

  onActivated(() => xiaoyaStore.connectTaskStream('dashboard'))

  onDeactivated(() => xiaoyaStore.disconnectTaskStream('dashboard'))

  onUnmounted(() => xiaoyaStore.disconnectTaskStream('dashboard'))
</script>

<template>
  <div class="console">
    <!-- 运行环境提示：Docker 不可用时后续所有操作都会失败，必须先说清楚 -->
    <ElAlert
      v-if="docker && !docker.available"
      type="error"
      show-icon
      :closable="false"
      title="Docker 服务不可用"
      :description="`${docker.reason || '未知原因'}。小雅容器需要 Docker，请先在飞牛中启动 Docker 服务。`"
      class="console__alert"
    />

    <ElAlert
      v-if="authLoaded && authConfigured === 0"
      type="warning"
      show-icon
      :closable="false"
      title="尚未完成账号授权"
      description="小雅需要阿里云盘令牌才能工作。请到「账号配置 → 网盘授权」完成扫码或粘贴令牌。"
      class="console__alert"
    />

    <ElRow :gutter="20">
      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="小雅服务">
          <div class="metric">
            <span class="metric__value">{{ service?.running ? '运行中' : '已停止' }}</span>
            <ElTag :type="service?.running ? 'success' : 'info'" effect="light" size="small">
              {{ service?.statusText || '未创建' }}
            </ElTag>
          </div>
          <p class="metric__hint"> 镜像 {{ service?.image || serviceImage || '—' }} </p>
          <!--
            概览页只做「看得见 + 跳得过去」：启停、更新这类操作会改变
            容器状态，需要看到日志和即时反馈，放在这里容易误点，
            也无法展示启动失败的原因。统一到「小雅服务」页操作。
          -->
          <ElButton size="small" :loading="serviceLoading" @click="go('/service/alist')">
            {{ service?.running ? '查看服务' : '去启动' }}
          </ElButton>
        </GlassPanel>
      </ElCol>

      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="TV 连接器">
          <div class="metric">
            <span class="metric__value">{{ tvStatus?.running ? '运行中' : '未启动' }}</span>
            <ElTag :type="tvStatus?.running ? 'success' : 'info'" effect="light" size="small">
              {{ tvStatus?.statusText || '未创建' }}
            </ElTag>
          </div>
          <p class="metric__hint"> 与小雅服务同组启动，负责刷新 TV Token。 </p>
          <ElButton size="small" @click="go('/service/alist')">
            {{ tvStatus?.running ? '查看服务' : '去启动' }}
          </ElButton>
        </GlassPanel>
      </ElCol>

      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="115 清理服务">
          <div class="metric">
            <span class="metric__value">{{ cleaner?.running ? '运行中' : '未启动' }}</span>
            <ElTag :type="cleaner?.running ? 'success' : 'info'" effect="light" size="small">
              {{ cleaner?.statusText || '未创建' }}
            </ElTag>
          </div>
          <p class="metric__hint"> 回收站清理伴随服务 </p>
          <ElButton size="small" @click="go('/service/alist')">
            {{ cleaner?.running ? '查看服务' : '去启动' }}
          </ElButton>
        </GlassPanel>
      </ElCol>

      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="STRM 播放代理">
          <div class="metric">
            <span class="metric__value">{{
              strmProxy?.runtime.running ? '运行中' : '未启动'
            }}</span>
            <ElTag
              :type="strmProxy?.runtime.running ? 'success' : 'info'"
              effect="light"
              size="small"
            >
              {{ strmProxy?.runtime.running ? '可访问' : '已停止' }}
            </ElTag>
          </div>
          <p class="metric__hint">
            {{ strmProxy?.runtime.url ? strmProxy.runtime.url : '未配置监听地址' }}
          </p>
          <ElButton size="small" @click="go('/service/alist')"> 查看控制 </ElButton>
        </GlassPanel>
      </ElCol>

      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="账号授权">
          <div class="metric">
            <span class="metric__value">{{ authConfigured > 0 ? '已配置' : '未配置' }}</span>
            <ElTag :type="authConfigured > 0 ? 'success' : 'warning'" effect="light" size="small">
              {{ authConfigured }} 项
            </ElTag>
          </div>
          <p class="metric__hint"> 阿里云盘令牌与网盘 Cookie </p>
          <ElButton size="small" @click="go('/account/pan')"> 去配置 </ElButton>
        </GlassPanel>
      </ElCol>

      <ElCol :xs="24" :sm="12" :lg="8">
        <GlassPanel title="元数据任务">
          <div class="metric">
            <span class="metric__value">{{
              runningTask ? `${runningTask.progress}%` : '空闲'
            }}</span>
            <ElTag v-if="runningTask" type="primary" effect="light" size="small">
              {{ runningTask.label }}
            </ElTag>
          </div>
          <p class="metric__hint">
            {{ runningTask ? runningTask.message : '当前没有运行中的任务' }}
          </p>
          <ElButton size="small" @click="go('/metadata/packages')"> 查看任务 </ElButton>
        </GlassPanel>
      </ElCol>
    </ElRow>

    <GlassPanel title="存储状态">
      <div v-if="capacity && !capacity.unavailable" class="metric console__storage">
        <div class="console__bar">
          <div class="console__bar-inner" :style="{ width: usedPercent }" />
        </div>
        <p class="console__storage-info">
          <span class="console__storage-used">
            已用 {{ formatBytes(capacity.used ?? 0) }} / 共 {{ formatBytes(capacity.total ?? 0) }}
          </span>
          <span class="console__storage-free"> 可用 {{ formatBytes(capacity.free ?? 0) }} </span>
        </p>
        <ElAlert
          v-if="lowSpace"
          type="warning"
          show-icon
          :closable="false"
          title="可用空间偏紧"
          :description="spaceAdvice"
        />
      </div>
      <p v-else class="metric__hint"> 无法读取容量：{{ capacity?.reason ?? '未知原因' }} </p>
    </GlassPanel>

    <GlassPanel title="运行信息">
      <ElDescriptions :column="1" size="small" border>
        <ElDescriptionsItem label="应用版本">
          {{ info?.version ?? '—' }}
        </ElDescriptionsItem>
        <ElDescriptionsItem label="运行模式">
          {{ info?.mode === 'development' ? '开发（直连端口）' : '生产（飞牛网关）' }}
        </ElDescriptionsItem>
        <ElDescriptionsItem label="当前用户">
          {{ info?.user.username || info?.user.uid || '—' }}
        </ElDescriptionsItem>
        <ElDescriptionsItem label="Docker">
          <ElTag :type="docker?.available ? 'success' : 'danger'" size="small">
            {{ docker?.available ? `可用（${docker.version}）` : docker?.reason || '不可用' }}
          </ElTag>
        </ElDescriptionsItem>
        <ElDescriptionsItem label="配置目录">
          <ElLink
            v-if="hostOpenSupported && info?.paths.configDir"
            type="primary"
            :underline="false"
            @click="openDirectory(info.paths.configDir)"
          >
            {{ semanticPath(info.paths.configDir) }}
          </ElLink>
          <span v-else>{{ info?.paths.configDir ? semanticPath(info.paths.configDir) : '—' }}</span>
        </ElDescriptionsItem>
        <ElDescriptionsItem label="媒体目录">
          <ElLink
            v-if="hostOpenSupported && info?.paths.mediaRoot"
            type="primary"
            :underline="false"
            @click="openDirectory(info.paths.mediaRoot)"
          >
            {{ semanticPath(info.paths.mediaRoot) }}
          </ElLink>
          <span v-else>{{ info?.paths.mediaRoot ? semanticPath(info.paths.mediaRoot) : '—' }}</span>
        </ElDescriptionsItem>
      </ElDescriptions>
    </GlassPanel>

    <GlassPanel title="元数据包">
      <ElTable :data="packages" size="small" max-height="360" :show-overflow-tooltip="true">
        <ElTableColumn prop="label" label="元数据包" min-width="140" />
        <ElTableColumn prop="name" label="文件" min-width="130" />
        <ElTableColumn label="本地大小" min-width="110">
          <template #default="{ row }">
            {{ row.size > 0 ? formatBytes(row.size) : '未下载' }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="状态" min-width="120">
          <template #default="{ row }">
            <ElTag v-if="row.incomplete" type="warning" effect="light" size="small">
              下载不完整
            </ElTag>
            <ElTag v-else-if="row.extracted" type="success" effect="light" size="small">
              已解压
            </ElTag>
            <ElTag v-else-if="row.downloaded" type="primary" effect="light" size="small">
              已下载
            </ElTag>
            <ElTag v-else type="info" effect="light" size="small"> 未下载 </ElTag>
          </template>
        </ElTableColumn>
      </ElTable>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  .console {
    // 本页是混合布局：上方四张指标卡在 ElRow 网格里横向排列，
    // 下方元数据包是通栏卡片。不能用统一的 column+gap（会把网格压成一列），
    // 改为给顶层块加间距，网格内部的间距由 ElRow 的 gutter 控制。
    display: flex;
    flex-direction: column;
    gap: 20px;

    // 网格内的列在窄屏会换行（sm/md 断点），列之间需要纵向间距。
    // ElRow 的 gutter 只解决横向间隔，换行后行与行会贴在一起，
    // 所以给每列加下边距——最后一行的多余边距由 row 的负边距惯例抵消。
    & .el-col {
      margin-bottom: 20px;
    }

    & .el-row {
      // 抵消最后一行多出来的 20px，避免与下一张通栏卡片叠加成 40px
      margin-bottom: -20px;
    }

    &__alert {
      margin-bottom: 16px;
      border-radius: 12px;
    }
  }

  /* 覆盖 .metric 的横向 flex：容量文字与进度条改为上下结构 */
  .metric.console__storage {
    display: flex;
    flex-direction: column;
    gap: 10px;
    align-items: stretch;
  }

  .console__storage-info {
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
    margin: 0;
    font-size: 12px;
  }

  .console__storage-used {
    color: var(--el-text-color-regular);
  }

  .console__storage-free {
    font-weight: 600;
    color: var(--el-color-success);
  }

  .console__bar {
    width: 100%;
    height: 10px;
    overflow: hidden;
    background: var(--el-fill-color-darker);
    border-radius: 999px;
  }

  .console__bar-inner {
    height: 100%;
    background: var(--el-color-primary);
    border-radius: inherit;
    transition: width 0.3s ease;
  }

  .metric {
    display: flex;
    gap: 8px;
    align-items: baseline;

    &__value {
      font-size: 22px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    &__hint {
      margin: 6px 0 12px;
      font-size: 12px;
      color: var(--el-text-color-secondary);
    }
  }
</style>
