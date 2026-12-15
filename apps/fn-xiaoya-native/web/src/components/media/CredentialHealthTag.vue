<!--
  凭据检测状态标签。

  四个网盘卡片（阿里云盘 / 115 / 夸克 / UC）共用同一套展示：
  - 有结果：按状态上色，悬停看说明；
  - 检测中：灰色标签 + 旋转图标，文案固定为「检测」，不再用省略号
    ——省略号在窄列里会被折行，看起来像两个残字。

  单独抽成组件是因为这段模板原来在页面里重复了四份，改一次文案要
  改四处，漏一处就出现两种说法。
-->
<script setup lang="ts">
  import { computed } from 'vue'
  import { Loading } from '@element-plus/icons-vue'

  defineOptions({ name: 'CredentialHealthTag' })

  const props = defineProps<{
    /** 检测结果；空表示还没结果 */
    health?: Health | null
    /** 是否正在检测（决定是否显示 loading） */
    loading?: boolean
  }>()

  interface Health {
    status: string
    message: string
  }

  const STATUS_TEXT: Record<string, string> = {
    valid: '有效',
    invalid: '失效',
    unknown: '未知'
  }

  const tagType = computed(() => {
    switch (props.health?.status) {
      case 'valid':
        return 'success'
      case 'invalid':
        return 'danger'
      default:
        return 'info'
    }
  })

  const label = computed(
    () => STATUS_TEXT[props.health?.status ?? ''] ?? props.health?.message ?? '未知'
  )
</script>

<template>
  <ElTag
    v-if="health"
    :type="tagType"
    effect="light"
    size="small"
    class="credential-health"
    :title="health.message"
  >
    {{ label }}
  </ElTag>
  <ElTag
    v-else-if="loading"
    type="info"
    effect="plain"
    size="small"
    class="credential-health credential-health--loading"
  >
    <ElIcon class="is-loading">
      <Loading />
    </ElIcon>
    检测
  </ElTag>
</template>

<style lang="scss" scoped>
  .credential-health {
    // 标签不换行：列宽不够时宁可让列撑开，也不要出现「检 / 测」两行
    white-space: nowrap;

    &--loading {
      display: inline-flex;
      gap: 4px;
      align-items: center;
    }
  }
</style>
