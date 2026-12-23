<!--
  设置页。

  只放真正会影响行为、且用户可以安全修改的项：
  镜像版本、代理地址、目录信息。
  目录不提供「任意路径输入」——脚本时代用户能填任意路径，
  结果应用既写不进去也删不掉，这里只展示本应用实际使用的目录。
-->

<script setup lang="ts">
  import { onMounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { loadAll } from '@/utils/loadAll'
  import MediaDirPicker from '@/components/media/MediaDirPicker.vue'
  import AccessControl from '@/components/settings/AccessControl.vue'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import {
    fetchAlistImage,
    fetchConfig,
    fetchHealth,
    fetchLogRetention,
    fetchStrmProxy,
    saveAlistImage,
    saveLogRetention,
    saveStrmProxy,
    saveConfig,
    type ConfigState,
    type HealthInfo
  } from '@/api/xiaoya'
  import request from '@/utils/http'

  defineOptions({ name: 'SettingsGeneral' })

  interface PathsEnvelope {
    code: number
    data: { configDir: string; mediaRoot: string; pkgVar: string }
  }

  const xiaoyaStore = useXiaoyaStore()
  const image = ref('xiaoyaliu/alist:latest')
  /** 是否暴露 Emby 端口（2345-2347） */
  const embyPorts = ref(false)
  const savingEmby = ref(false)
  const proxy = ref('')
  const savingProxy = ref(false)
  /** 日志保留天数，0 表示不清除 */
  const logRetention = ref(7)
  const savingLogRetention = ref(false)
  const health = ref<HealthInfo | null>(null)
  const config = ref<ConfigState>({ values: {}, secrets: {}, switches: {} })
  const paths = ref<PathsEnvelope['data'] | null>(null)
  /** STRM 播放代理：默认只监听回环地址 */
  const strmProxyHost = ref('127.0.0.1')
  const strmProxyPort = ref(5679)
  const strmProxyUpstreamHost = ref('127.0.0.1')
  const strmProxyUpstreamPort = ref(5678)
  const strmProxyUrl = ref('')
  const savingStrmProxy = ref(false)

  async function load() {
    // 四个接口互相独立；任一失败（例如 Docker 未就绪）不应让整页白屏
    const [imageRes, configRes, healthRes, pathsRes, logRetentionRes, strmProxyRes] = await loadAll(
      [
        fetchAlistImage(),
        fetchConfig(),
        fetchHealth(),
        request.get<PathsEnvelope>({ url: '/api/system/paths' }),
        fetchLogRetention(),
        fetchStrmProxy()
      ]
    )
    if (imageRes.data) image.value = imageRes.data.data.image
    if (configRes.data) {
      config.value = configRes.data.data
      proxy.value = configRes.data.data.values.proxy ?? ''
      embyPorts.value = configRes.data.data.switches.embyPorts === true
    }
    if (healthRes.data) health.value = healthRes.data.data
    if (pathsRes.data) paths.value = pathsRes.data.data
    if (logRetentionRes.data) logRetention.value = logRetentionRes.data.data.days
    if (strmProxyRes.data) {
      strmProxyHost.value = strmProxyRes.data.data.config.host
      strmProxyPort.value = strmProxyRes.data.data.config.port
      strmProxyUpstreamHost.value = strmProxyRes.data.data.config.upstreamHost
      strmProxyUpstreamPort.value = strmProxyRes.data.data.config.upstreamPort
      strmProxyUrl.value = strmProxyRes.data.data.runtime.url
    }
  }

  /** 切换 Emby 端口开关：需要重建 compose，提示用户重启才生效。 */
  async function saveEmbyPorts(value: boolean | string | number) {
    savingEmby.value = true
    try {
      const res = await saveConfig({ switches: { embyPorts: Boolean(value) } })
      ElMessage.success(res.data.restart?.message || '已保存，重启小雅服务后生效')
      await load()
    } catch {
      // 失败回滚开关，避免界面与真实配置不一致
      embyPorts.value = !embyPorts.value
    } finally {
      savingEmby.value = false
    }
  }

  async function saveImage() {
    await saveAlistImage(image.value)
    ElMessage.success('镜像已保存，重启容器后生效')
  }

  async function saveProxy() {
    savingProxy.value = true
    try {
      await saveConfig({ values: { proxy: proxy.value.trim() } })
      ElMessage.success(proxy.value.trim() === '' ? '已清除代理' : '代理已保存')
      await load()
    } finally {
      savingProxy.value = false
    }
  }

  /** 保存 STRM 播放代理监听地址；保存即重启代理，不重启整个应用。 */
  async function saveStrmProxySettings() {
    savingStrmProxy.value = true
    try {
      const res = await saveStrmProxy({
        host: strmProxyHost.value.trim(),
        port: Number(strmProxyPort.value),
        upstreamHost: strmProxyUpstreamHost.value.trim(),
        upstreamPort: Number(strmProxyUpstreamPort.value)
      })
      strmProxyHost.value = res.data.config.host
      strmProxyPort.value = res.data.config.port
      strmProxyUpstreamHost.value = res.data.config.upstreamHost
      strmProxyUpstreamPort.value = res.data.config.upstreamPort
      strmProxyUrl.value = res.data.runtime.url
      ElMessage.success('STRM 播放代理已保存并生效')
    } finally {
      savingStrmProxy.value = false
    }
  }

  async function saveRetention(value: number | string) {
    savingLogRetention.value = true
    try {
      await saveLogRetention(Number(value))
      ElMessage.success('日志保留策略已保存')
    } finally {
      savingLogRetention.value = false
    }
  }

  function onMediaChanged() {
    // 目录授权后立即同步到共享 store，其它 keep-alive 页面无需重新激活
    void xiaoyaStore.refreshMedia()
  }

  onMounted(load)
</script>

<template>
  <div class="general">
    <GlassPanel title="镜像版本">
      <ElForm label-width="120px" label-position="left">
        <ElFormItem label="小雅镜像">
          <ElSelect v-model="image" style="max-width: 320px" @change="saveImage">
            <ElOption
              label="xiaoyaliu/alist:latest（bridge 网络，默认）"
              value="xiaoyaliu/alist:latest"
            />
            <ElOption
              label="xiaoyaliu/alist:hostmode（host 网络）"
              value="xiaoyaliu/alist:hostmode"
            />
          </ElSelect>
        </ElFormItem>
        <ElFormItem label="Emby 端口">
          <ElSwitch v-model="embyPorts" :loading="savingEmby" @change="saveEmbyPorts" />
          <span class="general__hint">
            打开后额外映射 2345-2347（供 Emby 客户端直连）；不装 Emby 时无需开启。
          </span>
        </ElFormItem>
      </ElForm>
      <ElAlert
        type="warning"
        show-icon
        :closable="false"
        title="host 模式会直接占用宿主端口"
        :description="`host 模式跳过端口映射，若 ${embyPorts ? '5678/2345/2346/2347' : '5678'} 已被占用会启动失败。一般场景保持 latest 即可。`"
      />
    </GlassPanel>

    <GlassPanel title="网络代理">
      <ElForm label-width="120px" label-position="left">
        <ElFormItem label="代理地址">
          <ElInput
            v-model="proxy"
            placeholder="http://192.168.1.2:7890"
            clearable
            class="general__proxy-input"
          />
          <ElButton type="primary" :loading="savingProxy" @click="saveProxy"> 保存 </ElButton>
        </ElFormItem>
      </ElForm>
      <p class="general__hint"> 当前状态：{{ config.values.proxy ? '已配置' : '未配置' }} </p>
    </GlassPanel>

    <GlassPanel title="STRM 播放代理">
      <ElForm label-width="120px" label-position="left">
        <ElFormItem label="Xiaoya 地址">
          <ElInput v-model="strmProxyUpstreamHost" placeholder="127.0.0.1" clearable />
        </ElFormItem>
        <ElFormItem label="Xiaoya 端口">
          <ElInputNumber v-model="strmProxyUpstreamPort" :min="1" :max="65535" :step="1" />
        </ElFormItem>
        <ElFormItem label="监听地址">
          <ElInput v-model="strmProxyHost" placeholder="127.0.0.1" clearable />
        </ElFormItem>
        <ElFormItem label="监听端口">
          <ElInputNumber v-model="strmProxyPort" :min="1024" :max="65535" :step="1" />
          <ElButton type="primary" :loading="savingStrmProxy" @click="saveStrmProxySettings">
            保存并重启
          </ElButton>
        </ElFormItem>
      </ElForm>
      <p class="general__hint">
        默认只监听 127.0.0.1，不暴露到局域网。需要其它设备上的飞牛影视访问时，改为 0.0.0.0 或 NAS
        局域网 IP；当前入口：{{ strmProxyUrl || '—' }}
      </p>
    </GlassPanel>

    <GlassPanel title="应用日志">
      <ElForm label-width="120px" label-position="left">
        <ElFormItem label="保留天数">
          <ElSelect
            v-model="logRetention"
            :loading="savingLogRetention"
            style="max-width: 220px"
            @change="saveRetention"
          >
            <ElOption label="保留 3 天" :value="3" />
            <ElOption label="保留 7 天" :value="7" />
            <ElOption label="保留 1 个月（30 天）" :value="30" />
            <ElOption label="不清除" :value="0" />
          </ElSelect>
          <span class="general__hint">日志按天和 20MB 分片，超过保留期的分片自动清理。</span>
        </ElFormItem>
      </ElForm>
    </GlassPanel>

    <!--
      元数据目录属于「一次性配置」，放在常规设置比放在元数据包页更合适：
      那里是日常操作页，配置项混在操作里容易被忽略。
    -->
    <GlassPanel title="元数据目录">
      <MediaDirPicker @changed="onMediaChanged" />
    </GlassPanel>

    <!--
      访问控制并入本页：强制登录、回收站密码、链接签名同属「这台应用
      怎么被访问」的配置，与镜像/代理一样属于低频但重要的开关。
    -->
    <AccessControl />
  </div>
</template>

<style lang="scss" scoped>
  // ElFormItem 的内容区本身是 flex + align-items:center，只缺元素间距。
  // 直接给 gap 比在每个表单项里包 flex 容器更省事，也不会破坏它原有的换行行为。
  :deep(.el-form-item__content) {
    gap: 12px;
  }

  .general {
    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

    &__proxy-input {
      max-width: 400px;
    }

    // 说明文字：作为行的最后一个元素时不带上边距（由容器 gap 控制间距）
    &__hint {
      margin: 0;
      font-size: 12px;
      line-height: 1.5;
      color: var(--el-text-color-secondary);
    }
  }
</style>
