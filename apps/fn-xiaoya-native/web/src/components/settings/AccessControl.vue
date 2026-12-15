<!--
  访问控制（嵌入「设置」页）。

  对应脚本里的「强制登入」与「115 回收站密码」。
  开关用开关控件而不是让用户手写配置文件，避免出现
  「密码填了但开关没开」这类只有读脚本才能理解的组合问题。

  原来是独立菜单，现在并入设置：这几项同属「这台应用怎么被访问」，
  单独占一个菜单不值当。
-->

<script setup lang="ts">
  import { onMounted, reactive, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { loadAll } from '@/utils/loadAll'
  import { fetchConfig, saveConfig, type ConfigState } from '@/api/xiaoya'

  defineOptions({ name: 'AccessControl' })

  const config = ref<ConfigState>({ values: {}, secrets: {}, switches: {} })
  const switches = reactive({
    forceLogin: false,
    noSign: false,
    ali2115: false,
    tvTokenConnector: false
  })
  const password = ref('')
  const recyclePassword = ref('')
  const saving = ref(false)
  const savingRecycle = ref(false)

  async function load() {
    // 页面只依赖这一个接口；仍用 loadAll 包裹，保持与其它页面一致的容错语义
    const [res] = await loadAll([fetchConfig()])
    if (!res.data) return
    config.value = res.data.data
    switches.forceLogin = res.data.data.switches.forceLogin ?? false
    switches.noSign = res.data.data.switches.noSign ?? false
    switches.ali2115 = res.data.data.switches.ali2115 ?? false
    switches.tvTokenConnector = res.data.data.switches.tvTokenConnector ?? false
  }

  /**
   * 开关即时生效。
   *
   * 这几项由容器在启动时读取，后端保存后会就地重启小雅服务并回报结果，
   * 这里如实展示（「已保存并重启」/「启动后生效」/「重启失败」），
   * 避免用户以为点了没反应又去手动重启一次。
   */
  async function saveSwitch(key: 'forceLogin' | 'noSign' | 'ali2115' | 'tvTokenConnector') {
    try {
      const res = await saveConfig({ switches: { [key]: switches[key] } })
      ElMessage.success(res.data.restart?.message || '已保存')
    } catch {
      // 保存失败时回滚界面状态，避免显示成功但实际未生效
      switches[key] = !switches[key]
    }
  }

  async function savePassword() {
    if (password.value === '') {
      ElMessage.warning('请输入新密码')
      return
    }
    saving.value = true
    try {
      const res = await saveConfig({ values: { guestPassword: password.value } })
      ElMessage.success(res.data.restart?.message || '访问密码已保存')
      password.value = ''
      await load()
    } finally {
      saving.value = false
    }
  }

  async function saveRecycle() {
    if (recyclePassword.value === '') {
      ElMessage.warning('请输入回收站密码')
      return
    }
    savingRecycle.value = true
    try {
      const res = await saveConfig({ values: { recyclePassword: recyclePassword.value } })
      ElMessage.success(res.data.restart?.message || '回收站密码已保存')
      recyclePassword.value = ''
      await load()
    } finally {
      savingRecycle.value = false
    }
  }

  onMounted(load)
</script>

<template>
  <div class="access">
    <GlassPanel title="强制登录" description="开启后访问需要密码，用户名固定 dav。公网暴露必须开。">
      <ElForm label-width="140px" label-position="left">
        <ElFormItem label="强制登录">
          <ElSwitch v-model="switches.forceLogin" @change="saveSwitch('forceLogin')" />
        </ElFormItem>

        <ElFormItem label="访问密码">
          <ElInput
            v-model="password"
            type="password"
            show-password
            clearable
            placeholder="留空表示不修改当前密码"
            class="access__pwd-input"
          />
          <ElButton type="primary" :loading="saving" @click="savePassword"> 保存密码 </ElButton>
        </ElFormItem>

        <ElFormItem label="当前状态">
          <span v-if="config.secrets.guestPassword?.configured" class="access__masked">
            {{ config.secrets.guestPassword.masked }}
          </span>
          <ElTag v-else type="info" size="small"> 未设置密码 </ElTag>
        </ElFormItem>
      </ElForm>
    </GlassPanel>

    <GlassPanel
      title="115 回收站密码"
      description="115 Cleaner 清理回收站时使用，与网盘登录密码不同。"
    >
      <ElForm label-width="140px" label-position="left">
        <ElFormItem label="回收站密码">
          <ElInput
            v-model="recyclePassword"
            type="password"
            show-password
            clearable
            placeholder="留空表示不修改"
            class="access__pwd-input"
          />
          <ElButton type="primary" :loading="savingRecycle" @click="saveRecycle"> 保存 </ElButton>
        </ElFormItem>
        <ElFormItem label="当前状态">
          <span v-if="config.secrets.recyclePassword?.configured" class="access__masked">
            {{ config.secrets.recyclePassword.masked }}
          </span>
          <ElTag v-else type="info" size="small"> 未设置 </ElTag>
        </ElFormItem>
      </ElForm>
    </GlassPanel>

    <GlassPanel title="链接签名" description="关闭签名后拿到直链就能下载，公网不建议关。">
      <ElForm label-width="140px" label-position="left">
        <ElFormItem label="关闭签名">
          <ElSwitch v-model="switches.noSign" @change="saveSwitch('noSign')" />
        </ElFormItem>
        <ElFormItem label="阿里转存 115">
          <ElSwitch v-model="switches.ali2115" @change="saveSwitch('ali2115')" />
          <span class="access__hint">
            需先在「网盘授权」配好 115 Cookie；开启后会写入 ali2115.txt 并重启小雅服务。
          </span>
        </ElFormItem>
        <ElFormItem label="TV Token 连接器">
          <ElSwitch v-model="switches.tvTokenConnector" @change="saveSwitch('tvTokenConnector')" />
          <span class="access__hint">
            仅在拿到阿里云盘 TV 端 Token 时开启；标准 Open Token 会被连接器拒绝，
            开启后换取地址自动切到内网服务名。
          </span>
        </ElFormItem>
      </ElForm>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  // ElFormItem 内容区本身是 flex + align-items:center，只需补元素间距
  :deep(.el-form-item__content) {
    gap: 12px;
  }

  .access {
    // 作为设置页的一段渲染：卡片间距与设置页其它面板保持一致
    display: flex;
    flex-direction: column;
    gap: 20px;

    &__pwd-input {
      max-width: 360px;
    }

    &__hint {
      margin: 0;
      font-size: 12px;
      line-height: 1.5;
      color: var(--el-text-color-secondary);
    }

    &__masked {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
  }
</style>
