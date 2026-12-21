<!--
  应用日志页。

  对应「可查看应用日志获取详细信息」这句话：应用后端和生命周期脚本把
  启动、停止、失败原因写进 server.log，这里把它读出来展示。

  与小雅容器日志的区别：容器日志来自 `docker logs`（小雅自己的输出），
  这里只读应用自己的文件，两者不混在一起。
-->
<script setup lang="ts">
  import {
    computed,
    nextTick,
    onActivated,
    onDeactivated,
    onMounted,
    onUnmounted,
    ref,
    watch
  } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { eventStreamUrl, fetchAppLog } from '@/api/xiaoya'

  defineOptions({ name: 'AppLogs' })

  const logs = ref('')
  const containerLogs = ref('')
  const tvLogs = ref('')
  const serviceReasons = ref<Record<string, string>>({})
  const path = ref('')
  const available = ref(true)
  const reason = ref('')
  const size = ref(0)

  /** 自动换行：默认开——日志里路径与直链很长，不开只能横向拖动 */
  const wrap = ref(true)

  /**
   * 新日志到达时滚动到底部。
   *
   * 默认开：日志的用法就是「看最新一条」。关掉后用户可以停在自己
   * 关心的那一段，不会被新日志顶走。
   */
  const autoScroll = ref(true)

  const rootEl = ref<HTMLElement>()
  const viewerEl = ref<HTMLElement>()
  const pageHeight = ref('')

  /**
   * 让卡片撑满剩余空间。
   *
   * 不能用 height: 100%：外层 `.art-page-view` 没有固定高度，百分比会
   * 退化成内容高度。这里量一次卡片顶部位置，用视口高度减掉它，
   * 侧栏折叠、标签页开关导致的高度变化由 resize 重新计算。
   */
  function updateHeight() {
    const el = rootEl.value
    if (!el) return
    const top = el.getBoundingClientRect().top
    // 320px 是下限：窗口再矮也保证能看清几行日志
    pageHeight.value = `${Math.max(320, window.innerHeight - top - 24)}px`
  }

  /** 英文月份缩写 → 0-based 月份。 */
  const MONTHS: Record<string, number> = {
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    may: 4,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    oct: 9,
    nov: 10,
    dec: 11
  }

  /**
   * 从一行日志里解析时间戳。
   *
   * 三个来源格式不同：
   * - 应用：2026-12-17 15:24:20 -
   * - 小雅：INFO[2026-12-17 15:24:20] / 12-17-2026 15:24:21
   * - 连接器：17/Dec/2026 15:22:52 或 [2026-12-17 15:22:52,334]
   *
   * @param {string} line 原始行
   * @returns {number} 毫秒时间戳；解析失败为 0
   */
  function lineTimestamp(line: string): number {
    const iso = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(line)
    if (iso !== null) {
      const [, y, mo, d, h, mi, sec] = iso
      return new Date(
        Number(y),
        Number(mo) - 1,
        Number(d),
        Number(h),
        Number(mi),
        Number(sec)
      ).getTime()
    }
    const us = /(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})/.exec(line)
    if (us !== null) {
      const [, mo, d, y, h, mi, sec] = us
      return new Date(
        Number(y),
        Number(mo) - 1,
        Number(d),
        Number(h),
        Number(mi),
        Number(sec)
      ).getTime()
    }
    const mon = /(\d{1,2})[/-]([A-Za-z]{3})[/-](\d{4})[ :T](\d{2}):(\d{2}):(\d{2})/.exec(line)
    if (mon !== null) {
      const [, d, name, y, h, mi, sec] = mon
      const month = MONTHS[name.toLowerCase()]
      if (month !== undefined) {
        return new Date(Number(y), month, Number(d), Number(h), Number(mi), Number(sec)).getTime()
      }
    }
    return 0
  }

  /**
   * 合并展示：按时间排序成一条流。
   *
   * 之前按来源分段拼接，新到达的容器日志会出现在自己那一段的开头，
   * 看起来像「插入到置顶模块」。现在把三个来源按时间归并，新日志
   * 始终落在底部；没有时间戳的续行跟随上一行的时间。
   */
  const logEntries = computed(() => {
    const entries: Array<{ ts: number; order: number; label: string; text: string }> = []
    let order = 0
    const add = (label: string, text: string) => {
      let lastTs = 0
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        const parsed = lineTimestamp(line)
        if (parsed > 0) lastTs = parsed
        entries.push({ ts: lastTs, order: order++, label, text: line })
      }
    }
    add('应用', logs.value)
    add('小雅服务', containerLogs.value)
    add('TV连接器', tvLogs.value)
    entries.sort((a, b) => a.ts - b.ts || a.order - b.order)
    return entries
  })

  /** 日志来源筛选；空数组表示全部。 */
  const selectedTypes = ref<string[]>([])
  const logTypeOptions = ['应用', '小雅服务', 'TV连接器']
  const filteredEntries = computed(() =>
    selectedTypes.value.length === 0
      ? logEntries.value
      : logEntries.value.filter((entry) => selectedTypes.value.includes(entry.label))
  )
  const displayLogs = computed(() =>
    filteredEntries.value.map((item) => `[${item.label}] ${item.text}`).join('\n')
  )

  const lineCount = computed(() =>
    displayLogs.value === '' ? 0 : displayLogs.value.split('\n').length
  )

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  /** 有新内容且开着自动滚动时，把日志区推到底部。 */
  async function scrollToBottom() {
    if (!autoScroll.value) return
    await nextTick()
    const el = viewerEl.value
    if (el) el.scrollTop = el.scrollHeight
  }

  /** 容器日志只保留尾部，避免长时间跟随 stream 把整个字符串撑爆。 */
  const MAX_LOG_CHARS = 512 * 1024

  /** SSE 连接；页面卸载时关闭，浏览器会自动重连断开的流。 */
  let stream: EventSource | undefined
  const containerStreams: EventSource[] = []

  /**
   * 应用日志变化由服务端推送。
   *
   * 事件只有一种 `snapshot`（服务端在 250ms 窗口内合并多次文件变化），
   * 直接拿整段尾部日志覆盖即可，不需要前端合并行，也就不会出现
   * 「刷新后旧行还在」这类状态错位。
   */
  function startStream() {
    stream = new EventSource(eventStreamUrl('/api/events/app-log'))
    stream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          logs: string
          available: boolean
          reason?: string
          size: number
          path: string
        }
        logs.value = typeof data.logs === 'string' ? data.logs.slice(-MAX_LOG_CHARS) : ''
        available.value = data.available
        reason.value = data.reason ?? ''
        size.value = data.size ?? 0
        path.value = data.path
        loading.value = false
      } catch {
        // 单条事件解析失败不该打断流
      }
    })
  }

  /**
   * 订阅容器日志。
   *
   * @param {'alist'|'tvtoken'} service 服务标识
   * @param {import('vue').Ref<string>} target 目标文本
   */
  function startContainerStream(service: 'alist' | 'tvtoken', target: import('vue').Ref<string>) {
    const stream = new EventSource(eventStreamUrl(`/api/events/alist-log?service=${service}`))
    stream.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          logs?: string
          unavailable?: string
          reason?: string
        }
        if (typeof data.logs === 'string') target.value = data.logs.slice(-MAX_LOG_CHARS)
        if (data.unavailable) serviceReasons.value[service] = data.unavailable
      } catch {
        // 忽略单条异常
      }
    })
    stream.addEventListener('append', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { line?: string }
        if (typeof data.line !== 'string') return
        const next = target.value === '' ? data.line : `${target.value}\n${data.line}`
        target.value = next.length > MAX_LOG_CHARS ? next.slice(-MAX_LOG_CHARS) : next
      } catch {
        // 忽略单条异常
      }
    })
    return stream
  }

  async function load() {
    // 一次取 1000 行：排查「启动失败」通常要看上下文，200 行常被截断
    loading.value = true
    const res = await fetchAppLog(1000)
    logs.value = res.data.logs
    path.value = res.data.path
    available.value = res.data.available
    reason.value = res.data.reason ?? ''
    size.value = res.data.size ?? 0
    loading.value = false
    await scrollToBottom()
  }

  // 首次渲染后也要贴底：否则打开页面看到的是最旧的一段
  watch(displayLogs, () => {
    void scrollToBottom()
  })

  /** 手动刷新时的 loading（SSE 推送不动它） */
  const loading = ref(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(displayLogs.value)
      ElMessage.success('已复制到剪贴板')
    } catch {
      // 非安全上下文（http + 非 localhost）里 Clipboard API 不可用
      ElMessage.warning('复制失败：浏览器拒绝了剪贴板访问，请手动选中复制')
    }
  }

  let streamsActive = false

  function startStreams() {
    if (streamsActive) return
    streamsActive = true
    stream?.close()
    startStream()
    containerStreams.forEach((item) => item.close())
    containerStreams.length = 0
    containerStreams.push(startContainerStream('alist', containerLogs))
    containerStreams.push(startContainerStream('tvtoken', tvLogs))
  }

  function stopStreams() {
    if (!streamsActive) return
    streamsActive = false
    stream?.close()
    stream = undefined
    containerStreams.forEach((item) => item.close())
    containerStreams.length = 0
  }

  onMounted(() => {
    updateHeight()
    window.addEventListener('resize', updateHeight)
    // 先用 REST 拿一次（SSE 建连前也可能已有日志），再接实时推送
    void load()
    startStreams()
  })

  onActivated(() => {
    // keep-alive 页面重新可见时才恢复日志流
    startStreams()
  })

  onDeactivated(() => {
    // 页面被缓存后停止 docker logs 跟随，避免后台持续累积内存
    stopStreams()
  })

  onUnmounted(() => {
    window.removeEventListener('resize', updateHeight)
    stopStreams()
  })
</script>

<template>
  <div ref="rootEl" class="app-log" :style="{ height: pageHeight }">
    <GlassPanel title="应用日志">
      <template #header>
        <div class="app-log__header">
          <ElSelect
            v-model="selectedTypes"
            multiple
            collapse-tags
            collapse-tags-tooltip
            clearable
            size="small"
            placeholder="全部日志类型"
            class="app-log__filter"
          >
            <ElOption v-for="type in logTypeOptions" :key="type" :label="type" :value="type" />
          </ElSelect>
          <ElButton size="small" :loading="loading" @click="load"> 刷新 </ElButton>
          <ElButton size="small" :disabled="logs === ''" @click="copy"> 复制 </ElButton>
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

      <div v-else ref="viewerEl" class="app-log__viewer" :class="{ 'app-log__viewer--wrap': wrap }">
        <pre class="app-log__text">{{ displayLogs }}</pre>
      </div>

      <div class="app-log__footer">
        <div class="app-log__switches">
          <ElCheckbox v-model="wrap" size="small"> 自动换行 </ElCheckbox>
          <span class="app-log__auto-scroll">
            <ElSwitch v-model="autoScroll" size="small" />
            {{ autoScroll ? '开启日志触底' : '关闭日志触底' }}
          </span>
        </div>
        <span class="app-log__meta">
          <template v-if="size > 0">文件大小 {{ formatSize(size) }} · </template>
          显示最近 {{ lineCount }} 行
        </span>
      </div>
    </GlassPanel>
  </div>
</template>

<style lang="scss" scoped>
  .app-log {
    // 卡片撑满剩余高度：外层高度由脚本量出，内部用 flex 把日志区吃掉
    display: flex;
    flex-direction: column;
    min-height: 0;

    :deep(.glass-panel) {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }

    :deep(.glass-panel__body) {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }

    &__header {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    &__filter {
      width: 210px;
    }

    &__alert {
      margin-bottom: 12px;
    }

    // 深色底 + 等宽字体：日志里的时间戳与路径对齐后更容易扫读
    &__viewer {
      flex: 1;
      min-height: 160px;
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
      flex-shrink: 0;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
      margin-top: 10px;
    }

    &__switches {
      display: flex;
      gap: 16px;
      align-items: center;
    }

    &__auto-scroll {
      display: inline-flex;
      gap: 8px;
      align-items: center;
      font-size: 12px;
      color: var(--el-text-color-secondary);
      cursor: pointer;
    }

    &__meta {
      font-size: 12px;
      color: var(--el-text-color-secondary);
    }
  }
</style>
