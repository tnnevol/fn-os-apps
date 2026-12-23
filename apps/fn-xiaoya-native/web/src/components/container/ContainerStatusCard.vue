<!--
  通用容器状态卡片。

  小雅服务与 TV 连接器共用同一套状态表与操作按钮。哪些按钮出现、
  是否可点全部通过 props 控制，父组件只负责提供状态与事件。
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

  interface OpenEntry {
    key: string
    label: string
  }

  const props = withDefaults(
    defineProps<{
      title: string
      status: ContainerStatus | null
      /** status 尚未加载时的镜像回退值 */
      image?: string
      /** 字段标题：容器卡片默认「镜像」，代理卡片可改成「上游服务」 */
      imageLabel?: string
      portsLabel?: string
      showRefresh?: boolean
      showOpen?: boolean
      showStart?: boolean
      showStop?: boolean
      showRestart?: boolean
      showUpdate?: boolean
      /** 当前卡片正在执行的按钮；loading 只落在该按钮上 */
      actionLoading?: 'start' | 'stop' | 'restart' | 'update' | null
      /** 其它卡片有操作进行时，整卡按钮禁用 */
      actionsDisabled?: boolean
      openEntries?: OpenEntry[]
      openHint?: string
      updateAvailable?: boolean
      updateHint?: string
      updateLoading?: boolean
      startDisabled?: boolean
      stopDisabled?: boolean
      stopDisabledHint?: string
      restartDisabled?: boolean
    }>(),
    {
      image: '',
      imageLabel: '镜像',
      portsLabel: '端口',
      showRefresh: false,
      showOpen: false,
      showStart: true,
      showStop: true,
      showRestart: true,
      showUpdate: false,
      actionLoading: null,
      actionsDisabled: false,
      openEntries: () => [],
      openHint: '',
      updateAvailable: false,
      updateHint: '',
      updateLoading: false,
      startDisabled: false,
      stopDisabled: false,
      stopDisabledHint: '',
      restartDisabled: false
    }
  )

  const emit = defineEmits<{
    (e: 'refresh'): void
    (e: 'start'): void
    (e: 'stop'): void
    (e: 'restart'): void
    (e: 'update'): void
    (e: 'open', key: string): void
  }>()

  const stateText = () => {
    if (props.status === null) return '未创建'
    if (props.status.running) return '运行中'
    return props.status.exists ? '已停止' : '未创建'
  }

  function openFirst() {
    const first = props.openEntries[0]
    if (first !== undefined) emit('open', first.key)
  }
</script>

<template>
  <GlassPanel :title="title">
    <template #header>
      <ElButton v-if="showRefresh" size="small" @click="emit('refresh')"> 刷新 </ElButton>
    </template>

    <ElDescriptions :column="2" size="small" border>
      <ElDescriptionsItem label="状态">
        <ElTag :type="status?.running ? 'success' : 'info'" effect="light" size="small">
          {{ stateText() }}
        </ElTag>
      </ElDescriptionsItem>
      <ElDescriptionsItem :label="imageLabel">
        {{ status?.image || image || '—' }}
      </ElDescriptionsItem>
      <ElDescriptionsItem label="详细状态">
        {{ status?.statusText || '—' }}
      </ElDescriptionsItem>
      <ElDescriptionsItem :label="portsLabel">
        <span v-if="status?.ports?.length">{{ status.ports.join('，') }}</span>
        <span v-else>—</span>
      </ElDescriptionsItem>
    </ElDescriptions>

    <div class="container-card__actions">
      <ElButton
        v-if="showStart"
        size="small"
        type="primary"
        :loading="actionLoading === 'start'"
        :disabled="
          actionsDisabled ||
          (actionLoading === null ? startDisabled || status?.running : actionLoading !== 'start')
        "
        @click="emit('start')"
      >
        启动
      </ElButton>
      <ElTooltip
        v-if="showStop"
        :content="stopDisabled ? stopDisabledHint : ''"
        :disabled="!stopDisabled"
      >
        <span>
          <ElButton
            size="small"
            :loading="actionLoading === 'stop'"
            :disabled="
              actionsDisabled ||
              (actionLoading === null ? stopDisabled || !status?.running : actionLoading !== 'stop')
            "
            @click="emit('stop')"
          >
            停止
          </ElButton>
        </span>
      </ElTooltip>
      <ElDropdown
        v-if="showOpen && openEntries.length > 0"
        split-button
        size="small"
        type="primary"
        @click="openFirst"
        @command="(key: string) => emit('open', key)"
      >
        <span class="container-card__open-label">打开</span>
        <template #dropdown>
          <ElDropdownMenu>
            <ElDropdownItem v-for="item in openEntries" :key="item.key" :command="item.key">
              {{ item.label }}
            </ElDropdownItem>
          </ElDropdownMenu>
        </template>
      </ElDropdown>
      <ElButton
        v-if="showRestart"
        size="small"
        :loading="actionLoading === 'restart'"
        :disabled="
          actionsDisabled ||
          (actionLoading === null
            ? restartDisabled || !status?.exists
            : actionLoading !== 'restart')
        "
        @click="emit('restart')"
      >
        重启
      </ElButton>
      <ElTooltip v-if="showUpdate" :content="updateHint" :disabled="updateAvailable">
        <span>
          <ElButton
            size="small"
            :loading="actionLoading === 'update' || (actionLoading === null && updateLoading)"
            :disabled="
              actionsDisabled ||
              (actionLoading === null ? !updateAvailable : actionLoading !== 'update')
            "
            @click="emit('update')"
          >
            更新
          </ElButton>
        </span>
      </ElTooltip>
      <span v-if="openHint !== ''" class="container-card__hint">{{ openHint }}</span>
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

  // 统一卡片操作按钮的紧凑尺寸，避免小雅卡片默认尺寸比 TV 大
  .container-card__actions :deep(.el-button) {
    height: 24px;
    padding: 0 10px;
    font-size: 12px;
  }

  .container-card__open-label {
    display: inline-flex;
    align-items: center;
  }

  .container-card__hint {
    font-size: 12px;
    color: var(--art-text-gray-500, var(--el-text-color-secondary));
  }
</style>
