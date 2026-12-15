<!--
  应用日志页。

  对应「可查看应用日志获取详细信息」这句话：应用后端和生命周期脚本把
  启动、停止、失败原因写进 server.log，这里把它读出来展示。

  与小雅容器日志的区别：容器日志来自 `docker logs`（小雅自己的输出），
  这里只读应用自己的文件，两者不混在一起。
-->
<template>
  <div class="app-log">
    <GlassPanel title="应用日志" :description="`来源：${path || '应用数据目录 / server.log'}`">
      <template #header>
        <div class="app-log__header">
          <ElSelect v-model="interval" size="small" class="app-log__interval">
            <ElOption
              v-for="item in options"
              :key="item.value"
              :label="item.label"
              :value="item.value"
            />
          </ElSelect>
          <ElButton size="small" :loading="manualLoading" @click="refresh">刷新</ElButton>
          <ElButton size="small" :disabled="logs === ''" @click="copy">复制</ElButton>
        </div>
      </template>

      <ElAlert
        v-if="!available && reason"
        type="info"
        :closable="false"
        show-icon
        :title="reason"
        class="app-log__alert"
      />

      <div v-else class="app-log__viewer" :class="{ 'app-log__viewer--wrap': wrap }">
        <pre class="app-log__text">{{ logs }}</pre>
      </div>

      <div class="app-log__footer">
        <ElCheckbox v-model="wrap" size="small">自动换行</ElCheckbox>
        <span class="app-log__meta">
          <template v-if="size > 0">文件大小 {{ formatSize(size) }} · </template>
          显示最近 {{ lineCount }} 行
        </span>
      </div>
    </GlassPanel>
  </div>
</template>

<script setup lang="ts">
  import { computed, onMounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { fetchAppLog } from '@/api/xiaoya'
  import { useAutoRefresh } from '@/composables/useAutoRefresh'

  defineOptions({ name: 'AppLogs' })

  const logs = ref('')
  const path = ref('')
  const available = ref(true)
  const reason = ref('')
  const size = ref(0)

  /** 自动换行：默认开——日志里路径与直链很长，不开只能横向拖动 */
  const wrap = ref(true)

  const lineCount = computed(() => (logs.value === '' ? 0 : logs.value.split('\n').length))

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  async function load() {
    // 一次取 1000 行：排查「启动失败」通常要看上下文，200 行常被截断
    const res = await fetchAppLog(1000)
    logs.value = res.data.logs
    path.value = res.data.path
    available.value = res.data.available
    reason.value = res.data.reason ?? ''
    size.value = res.data.size ?? 0
  }

  // 定时刷新不点亮按钮，手动点才转圈（与容器日志页保持一致）
  const auto = useAutoRefresh({ storageKey: 'fn-xiaoya:app-log-refresh', run: load })
  const interval = auto.interval
  const options = auto.options
  const manualLoading = auto.manualLoading
  const refresh = auto.refresh

  async function copy() {
    try {
      await navigator.clipboard.writeText(logs.value)
      ElMessage.success('已复制到剪贴板')
    } catch {
      // 非安全上下文（http + 非 localhost）里 Clipboard API 不可用
      ElMessage.warning('复制失败：浏览器拒绝了剪贴板访问，请手动选中复制')
    }
  }

  onMounted(() => {
    void auto.start()
  })
</script>

<style lang="scss" scoped>
  .app-log {
    &__header {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    &__interval {
      width: 96px;
    }

    &__alert {
      margin-bottom: 12px;
    }

    // 深色底 + 等宽字体：日志里的时间戳与路径对齐后更容易扫读
    &__viewer {
      height: 460px;
      padding: 12px 14px;
      overflow: auto;
      background: var(--el-fill-color-darker);
      border-radius: 10px;

      &--wrap {
        overflow-x: hidden;
      }
    }

    &__text {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 1.7;
      color: var(--el-text-color-primary);
      white-space: pre;

      .app-log__viewer--wrap & {
        word-break: break-all;
        white-space: pre-wrap;
      }
    }

    &__footer {
      display: flex;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
      margin-top: 10px;
    }

    &__meta {
      font-size: 12px;
      color: var(--el-text-color-secondary);
    }
  }
</style>
