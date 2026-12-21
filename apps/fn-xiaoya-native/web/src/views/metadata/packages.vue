<!--
  元数据包页。

  对应脚本 `main_download_unzip_xiaoya_emby` 的菜单：下载、解压、
  下载并解压、删除压缩包。这些操作原本要用户输入数字编号，
  现在改为每个包一行按钮，按钮可用性直接跟随本地状态。

  两处刻意的简化：
  - 所有元数据包统一解压到用户授权的元数据目录，不提供「指定目录解压」；
  - 未授权目录时禁用全部操作——这些动作都要写入该目录，没有目录就无处落地。

  元数据目录的**选择**在「设置 → 常规设置」，本页只负责在该目录内执行操作；
  顶部会提示未配置并给一个跳转链接，避免用户在本页找不到入口。
-->

<script setup lang="ts">
  import { computed, onMounted, onUnmounted, ref } from 'vue'
  import { storeToRefs } from 'pinia'
  import { useRouter } from 'vue-router'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { MoreFilled } from '@element-plus/icons-vue'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import TasksPanel from '@/components/metadata/TasksPanel.vue'
  import SyncPage from '@/views/settings/sync.vue'
  import MediaBrowser from '@/components/media/MediaBrowser.vue'
  import { createTask, deleteArchive, fetchPackageMeta, type MetadataPackage } from '@/api/xiaoya'

  defineOptions({ name: 'MetadataPackages' })

  const router = useRouter()
  const xiaoyaStore = useXiaoyaStore()
  const { packages, mediaPath, busyPackages, tasks } = storeToRefs(xiaoyaStore)

  /**
   * 插槽行收敛。
   *
   * ElTable 的 #default 插槽把 row 推成 DefaultRow，无法从 :data 反推元素类型；
   * 这里显式断言一次，避免每处模板都写类型守卫。
   */
  function asPackage(row: unknown): MetadataPackage {
    return row as MetadataPackage
  }
  /** 当前生效的元数据目录；为空时不展示文件管理面板 */
  const mediaRoot = computed(() => mediaPath.value)
  /** 元数据页标签：包管理 / 同步 */
  const activeTab = ref('packages')
  /**
   * 元数据目录是否已授权。
   *
   * 未授权时所有下载/解压/删除操作都必须禁用：这些操作都会写入
   * 用户授权的目录，没有目录就无处落地。后端也会再校验一次。
   */
  const mediaReady = computed(() => mediaRoot.value !== '')
  const submitting = ref('')

  function goToSettings() {
    void router.push('/settings/general')
  }

  /**
   * 远端修改时间（RFC3339）→ 本地可读。
   *
   * 解析失败时原样返回，避免整列变成 Invalid Date。
   */
  function formatTime(value: string): string {
    const time = new Date(value)
    if (Number.isNaN(time.getTime())) return value
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`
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

  async function load() {
    // 包/任务/目录统一由共享 store 拉取与保存
    await Promise.all([xiaoyaStore.refreshMetadata(), xiaoyaStore.refreshMedia()])
  }

  /** 该包当前正在执行/排队的任务。 */
  function activeTaskOf(row: MetadataPackage) {
    return tasks.value.find(
      (task) =>
        task.package === row.name && (task.status === 'running' || task.status === 'pending')
    )
  }

  /** 包状态：任务优先于本地分片状态。 */
  function packageState(row: MetadataPackage): {
    text: string
    type: 'primary' | 'warning' | 'success' | 'info'
  } {
    const task = activeTaskOf(row)
    if (task !== undefined) {
      return task.status === 'pending'
        ? { text: '排队中', type: 'warning' }
        : { text: '下载中', type: 'primary' }
    }
    if (row.incomplete) return { text: '下载不完整', type: 'warning' }
    if (row.extracted) return { text: '已解压', type: 'success' }
    if (row.downloaded) return { text: '已下载', type: 'primary' }
    return { text: '未下载', type: 'info' }
  }

  /** 某一行是否有任务占用。 */
  function isPackageBusy(row: MetadataPackage): boolean {
    return busyPackages.value.has(row.name)
  }

  /** 用户点下载时再补该包的远端大小/时间，避免列表页并发请求小雅。 */
  async function hydrateRemoteMeta(row: MetadataPackage) {
    if (row.remote) return
    try {
      const res = await fetchPackageMeta(row.name)
      row.remote = res.data.remote
    } catch {
      // 远端信息拿不到不影响创建下载任务
    }
  }

  async function submit(row: MetadataPackage, type: string, restart = false) {
    // 配置包会覆盖 Emby 配置，属于破坏性操作，必须二次确认
    if (row.target === 'config' && type !== 'download') {
      try {
        await ElMessageBox.confirm(
          '配置包解压会覆盖当前 Emby 配置目录，可能导致用户、播放记录与个性化设置丢失。是否继续？',
          '确认覆盖配置',
          { type: 'warning', confirmButtonText: '继续', cancelButtonText: '取消' }
        )
      } catch {
        return
      }
    }
    submitting.value = `${row.name}:${type}`
    try {
      if (type === 'download' || type === 'download_extract') await hydrateRemoteMeta(row)
      await createTask({ type, package: row.name, restart })
      ElMessage.success('任务已创建，可在「元数据 → 任务」查看进度')
      await load()
    } finally {
      submitting.value = ''
    }
  }

  async function remove(row: MetadataPackage) {
    try {
      await ElMessageBox.confirm(
        `删除 ${row.name} 的本地压缩包？已解压的媒体目录不会被删除，但重新解压需要重新下载。`,
        '删除压缩包',
        { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
      )
    } catch {
      return
    }
    await deleteArchive(row.name)
    ElMessage.success('已删除压缩包')
    await load()
  }

  /**
   * 「更多」菜单里的次操作。
   *
   * @param {object} row 当前行
   * @param {string} command download | extract
   */
  function onMore(row: Record<string, unknown>, command: string) {
    const pkg = asPackage(row)
    if (command === 'download') {
      // 下载不完整时续传；已下载时「重新下载」必须清掉旧文件
      void submit(pkg, 'download', pkg.downloaded && !pkg.incomplete)
    } else if (command === 'restart_download_extract') void submit(pkg, 'download_extract', true)
    else if (command === 'extract') void submit(pkg, 'extract')
  }

  /** 手动刷新时的 loading：列表变化不再靠定时器，由用户或操作后主动拉 */
  const manualLoading = ref(false)

  async function doRefresh() {
    manualLoading.value = true
    try {
      await load()
    } finally {
      manualLoading.value = false
    }
  }

  onMounted(() => {
    void load()
    xiaoyaStore.connectTaskStream('metadata')
  })

  onActivated(() => xiaoyaStore.connectTaskStream('metadata'))

  onDeactivated(() => xiaoyaStore.disconnectTaskStream('metadata'))

  onUnmounted(() => xiaoyaStore.disconnectTaskStream('metadata'))
</script>

<template>
  <div class="packages">
    <ElTabs v-model="activeTab" class="packages__tabs">
      <ElTabPane label="元数据包" name="packages">
        <!--
      未配置目录时给一条明确指引。
      目录选择已移到「设置 → 常规设置」，这里只做提示与跳转，
      否则用户在本页会找不到入口、只看到操作全被禁用。
    -->
        <!-- 按钮跟在说明文字同一行，不占独立一块：这里只是给个快捷入口，
         不需要视觉上再开一行抢注意力 -->
        <ElAlert
          v-if="!mediaReady"
          type="warning"
          show-icon
          :closable="false"
          title="还没有选择元数据目录"
        >
          <template #default>
            <span class="packages__alert-text">
              所有元数据包都要解压到这个目录。请先到「设置 → 常规设置」授权一个目录，再回来操作。
              <ElButton link type="primary" class="packages__alert-link" @click="goToSettings">
                去设置
              </ElButton>
            </span>
          </template>
        </ElAlert>

        <!-- 目录内的文件操作：新建 / 重命名 / 删除 -->
        <GlassPanel v-if="mediaRoot !== ''" title="目录管理">
          <MediaBrowser :key="mediaRoot" :root="mediaRoot" />
        </GlassPanel>

        <GlassPanel title="元数据包" :flush="false">
          <template #header>
            <div class="packages__controls">
              <ElButton size="small" :loading="manualLoading" @click="doRefresh()"> 刷新 </ElButton>
            </div>
          </template>

          <ElTable :data="packages" size="small" row-key="name" max-height="520">
            <ElTableColumn prop="label" label="名称" min-width="150">
              <template #default="{ row }">
                <div class="packages__name">
                  <span>{{ row.label }}</span>
                  <small>{{ row.name }}</small>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn label="本地大小" width="110">
              <template #default="{ row }">
                {{ row.size > 0 ? formatBytes(row.size) : '—' }}
              </template>
            </ElTableColumn>
            <!-- 远端信息：连上小雅才有，用来判断「包多大、什么时候更新过」 -->
            <ElTableColumn label="元数据大小" width="120">
              <template #default="{ row }">
                <span v-if="row.remote">{{ formatBytes(row.remote.size) }}</span>
                <span v-else class="packages__muted">—</span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="修改时间" width="170">
              <template #default="{ row }">
                <span v-if="row.remote?.mtime">{{ formatTime(row.remote.mtime) }}</span>
                <span v-else class="packages__muted">—</span>
              </template>
            </ElTableColumn>
            <ElTableColumn label="状态" width="120">
              <template #default="{ row }">
                <ElTag :type="packageState(asPackage(row)).type" effect="light" size="small">
                  {{ packageState(asPackage(row)).text }}
                </ElTag>
              </template>
            </ElTableColumn>
            <ElTableColumn label="操作" min-width="300">
              <template #default="{ row }">
                <!--
              操作收敛成「主操作 + 删除 + 更多」：
              每个包都平铺四个按钮会让一行又长又难扫，主路径其实只有
              「下载并解压」。已下载过时文案改成「重新下载…」，
              让用户知道会覆盖现有压缩包。
            -->
                <ElButton
                  v-if="row.incomplete"
                  size="small"
                  type="primary"
                  :disabled="isPackageBusy(asPackage(row))"
                  :loading="submitting === `${row.name}:download_extract`"
                  title="从断点继续下载并解压"
                  @click="submit(asPackage(row), 'download_extract')"
                >
                  继续下载解压
                </ElButton>
                <ElButton
                  v-else-if="row.downloaded && !row.extracted"
                  size="small"
                  type="primary"
                  :disabled="isPackageBusy(asPackage(row))"
                  :loading="submitting === `${row.name}:extract`"
                  title="解压已下载的压缩包"
                  @click="submit(asPackage(row), 'extract')"
                >
                  解压
                </ElButton>
                <ElButton
                  v-else
                  size="small"
                  type="primary"
                  :disabled="isPackageBusy(asPackage(row))"
                  :loading="submitting === `${row.name}:download_extract`"
                  :title="row.downloaded ? '重新下载并解压' : '下载并解压'"
                  @click="submit(asPackage(row), 'download_extract', row.downloaded)"
                >
                  {{ row.downloaded ? '重新下载解压' : '下载解压' }}
                </ElButton>
                <ElButton
                  size="small"
                  type="danger"
                  plain
                  :disabled="isPackageBusy(asPackage(row)) || (!row.downloaded && !row.incomplete)"
                  title="删除压缩包"
                  @click="remove(asPackage(row))"
                >
                  删除
                </ElButton>
                <ElDropdown trigger="click" @command="(cmd: string) => onMore(row, cmd)">
                  <ElButton size="small" text class="packages__more">
                    <ElIcon><MoreFilled /></ElIcon>
                  </ElButton>
                  <template #dropdown>
                    <ElDropdownMenu>
                      <ElDropdownItem command="download" :disabled="isPackageBusy(asPackage(row))">
                        {{ row.incomplete ? '继续下载' : row.downloaded ? '重新下载' : '下载' }}
                      </ElDropdownItem>
                      <ElDropdownItem
                        v-if="row.incomplete"
                        command="restart_download_extract"
                        :disabled="isPackageBusy(asPackage(row))"
                      >
                        重新下载解压
                      </ElDropdownItem>
                      <ElDropdownItem
                        command="extract"
                        :disabled="
                          isPackageBusy(asPackage(row)) || !row.downloaded || row.incomplete
                        "
                      >
                        解压
                      </ElDropdownItem>
                    </ElDropdownMenu>
                  </template>
                </ElDropdown>
              </template>
            </ElTableColumn>
          </ElTable>

          <p class="packages__hint packages__hint--note">
            「删除」只删除下载的压缩包，已解压的媒体目录不受影响。
          </p>
        </GlassPanel>

        <!--
      任务区放在页面最底部：下载/解压的进度、阶段与日志都在这里，
      与上方的包状态是「操作 → 结果」的关系，分两页反而要来回看。
    -->
        <TasksPanel v-if="activeTab === 'packages'" />
      </ElTabPane>
      <ElTabPane label="元数据同步" name="sync">
        <SyncPage :active="activeTab === 'sync'" />
      </ElTabPane>
    </ElTabs>
  </div>
</template>

<style lang="scss" scoped>
  .packages {
    // 提示条：说明文字与「去设置」按钮同一行，按钮不换行
    &__alert-text {
      display: inline;
      line-height: 1.6;
    }

    &__alert-link {
      margin-left: 4px;
      vertical-align: baseline;
    }

    // 卡片间统一 20px 间距：由容器控制，不依赖 GlassPanel 的相邻兄弟选择器
    display: flex;
    flex-direction: column;
    gap: 20px;

    /*
     * 标签页把内容包了一层：flex gap 只作用于 .packages 的直接子元素，
     * 标签页内的卡片之前因此变成上下紧贴。这里把间距下沉到 pane，
     * 保持与其他页面一致的 20px。
     */
    &__tabs {
      :deep(.el-tabs__content) {
        padding-top: 4px;
      }

      :deep(.el-tab-pane) {
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
    }

    &__controls {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    &__capacity {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    &__bar {
      height: 10px;
      overflow: hidden;
      background: rgb(148 163 184 / 25%);
      border-radius: 999px;
    }

    &__bar-inner {
      height: 100%;
      background: linear-gradient(90deg, #6366f1, #22d3ee);
      border-radius: 999px;
      transition: width 0.3s ease;
    }

    &__capacity-text {
      margin: 0;
      font-size: 13px;
      color: var(--el-text-color-regular);
    }

    &__name {
      display: flex;
      flex-direction: column;
      line-height: 1.4;

      small {
        font-size: 11px;
        color: var(--el-text-color-secondary);
      }
    }

    &__more {
      width: 24px;
      height: 24px;
      padding: 0;
      margin-left: 8px;
    }

    &__muted {
      color: var(--el-text-color-placeholder);
    }

    &__hint {
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--el-text-color-secondary);

      &--note {
        margin-top: 12px;
      }
    }
  }
</style>
