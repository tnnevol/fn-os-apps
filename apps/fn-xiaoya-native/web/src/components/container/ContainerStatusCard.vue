<!--
  通用容器状态卡片。

  小雅服务与 TV 连接器都是「容器 + 状态 + 操作」，之前各写一套表格与
  按钮，状态字段和禁用逻辑容易分叉。这里以原来的小雅卡片为模板抽出
  公共展示，具体操作由调用方通过 actions 插槽注入。
-->
<script setup lang="ts">
  import GlassPanel from '@/components/glass/GlassPanel.vue'

  interface ContainerStatus {
    exists: boolean
    running: boolean
    statusText: string
    image: string
    ports?: string[]
  }

  const props = defineProps<{
    title: string
    status: ContainerStatus | null
    /** status 尚未加载时的镜像回退值 */
    image?: string
  }>()

  const stateText = () => {
    if (props.status === null) return '未创建'
    if (props.status.running) return '运行中'
    return props.status.exists ? '已停止' : '未创建'
  }
</script>

<template>
  <GlassPanel :title="title">
    <template #header>
      <slot name="header" />
    </template>

    <ElDescriptions :column="2" size="small" border>
      <ElDescriptionsItem label="状态">
        <ElTag :type="status?.running ? 'success' : 'info'" effect="light" size="small">
          {{ stateText() }}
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

    <div class="container-card__actions">
      <slot name="actions" />
    </div>
  </GlassPanel>
</template>

<style lang="scss" scoped>
  .container-card__actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-top: 16px;
  }
</style>
