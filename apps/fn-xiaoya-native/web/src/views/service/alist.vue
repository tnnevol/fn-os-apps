<!--
  小雅服务页。

  对应脚本的安装/更新/卸载菜单与容器启停。
  关键差别：操作只有固定的四个，面板不能传入任意 Docker 命令——
  应用加入 docker 组后拥有的权限接近 root，这条边界必须由后端守，
  前端只负责不提供越界入口。
-->
<script setup lang="ts">
  import { computed, onMounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { loadAll } from '@/utils/loadAll'
  import {
    alistAction,
    fetchAddresses,
    fetchAlistImage,
    fetchAlistStatus,
    fetchTvConnectorStatus,
    tvConnectorAction,
    type AddressInfo,
    type AlistStatus,
    type TvConnectorStatus
  } from '@/api/xiaoya'

  defineOptions({ name: 'ServiceAlist' })

  /** 应用在统一网关下的固定前缀（与 app/ui/config 的 gatewayPrefix 一致） */
  const BASE_PREFIX = '/app/fn-xiaoya-native'

  const status = ref<AlistStatus | null>(null)
  const tvStatus = ref<TvConnectorStatus | null>(null)
  const tvActing = ref(false)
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
  const loading = ref(false)
  const acting = ref(false)

  /** 拉取小雅容器状态与镜像版本。 */
  async function load() {
    loading.value = true
    try {
      const [statusRes, imageRes] = await loadAll([fetchAlistStatus(), fetchAlistImage()])
      if (statusRes.data) status.value = statusRes.data.data
      if (imageRes.data) image.value = imageRes.data.data.image
    } finally {
      loading.value = false
    }
  }

  /** 读取 TV 连接器状态。 */
  async function loadTv() {
    try {
      const res = await fetchTvConnectorStatus()
      tvStatus.value = res.data
    } catch {
      tvStatus.value = null
    }
  }

  /** TV 连接器启停。 */
  async function actTv(action: 'start' | 'stop' | 'restart') {
    tvActing.value = true
    try {
      const res = await tvConnectorAction(action)
      ElMessage.success(res.data.message)
      await loadTv()
    } finally {
      tvActing.value = false
    }
  }
  async function act(action: 'start' | 'stop' | 'restart' | 'update') {
    acting.value = true
    try {
      const res = await alistAction(action)
      ElMessage.success(res.data.message)
      await load()
    } finally {
      acting.value = false
    }
  }

  onMounted(async () => {
    await load()
    // 地址用于拼面板链接；失败不影响其它功能，因此不阻断
    try {
      const res = await fetchAddresses()
      addresses.value = res.data
    } catch {
      addresses.value = null
    }
    void loadTv()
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

    <GlassPanel title="TV 连接器" description="与小雅服务同组启停，负责刷新 TV Token">
      <div class="alist__tv">
        <div>
          <p class="alist__tv-state">
            <ElTag :type="tvStatus?.running ? 'success' : 'info'" effect="light" size="small">
              {{ tvStatus?.running ? '运行中' : '未启动' }}
            </ElTag>
            <span class="alist__tv-text">{{ tvStatus?.statusText || '未创建' }}</span>
          </p>
          <p class="alist__open-hint"> 仅 TV Token 扫码时需要；扫码成功后若不启用会保持关闭。 </p>
        </div>
        <div class="alist__actions">
          <ElButton
            v-if="!tvStatus?.running"
            size="small"
            type="primary"
            :loading="tvActing"
            @click="actTv('start')"
          >
            启动
          </ElButton>
          <template v-else>
            <ElButton size="small" :loading="tvActing" @click="actTv('restart')"> 重启 </ElButton>
            <ElButton
              v-if="!tvStatus?.required"
              size="small"
              :loading="tvActing"
              @click="actTv('stop')"
            >
              停止
            </ElButton>
          </template>
        </div>
      </div>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  .alist {
    &__tv {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      align-items: center;
      justify-content: space-between;
    }

    &__tv-state {
      display: flex;
      gap: 8px;
      align-items: center;
      margin: 0;
    }

    &__tv-text {
      font-size: 12px;
      color: var(--el-text-color-secondary);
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
