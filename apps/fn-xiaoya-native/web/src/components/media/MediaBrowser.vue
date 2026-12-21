<!--
  授权目录内的文件浏览器。

  只做用户要求的四件事：浏览、新建文件夹、重命名、删除。
  上传/下载文件不在这里做——元数据由应用自己的任务下载，
  让用户通过这个面板传大文件没有意义。

  安全边界由后端负责：这里传的路径都会在服务端校验
  「必须落在已授权根内」，并检查当前用户 ACL。
-->
<script setup lang="ts">
  import { onMounted, ref } from 'vue'
  import { storeToRefs } from 'pinia'
  import { useXiaoyaStore } from '@/store/modules/xiaoya'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { Document, Folder, MoreFilled } from '@element-plus/icons-vue'
  import { openFileInHost, openPathInFileManager } from '@/utils/trimAuth'
  import {
    createMediaFolder,
    deleteMediaEntry,
    fetchMediaList,
    renameMediaEntry,
    type MediaEntry
  } from '@/api/xiaoya'

  const props = defineProps<{ root: string }>()

  const xiaoyaStore = useXiaoyaStore()
  const { hostOpenSupported } = storeToRefs(xiaoyaStore)

  /**
   * 用飞牛文件管理器打开条目。
   *
   * 打开目录和文件都走 openFileManager：它会定位到所在目录/文件，
   * 用户不必再自己一层层找。
   */
  async function openEntry(entry: MediaEntry) {
    /*
     * 目录：进入它在 NAS 文件管理器中的位置；
     * 文件：打开系统详情页。文件用 openFileManager 只会定位到父目录，
     * 看不到详情，也不符合「打开文件」的预期。
     */
    const result =
      entry.type === 'dir'
        ? await openPathInFileManager(entry.path)
        : await openFileInHost(entry.path)
    if (!result.supported) {
      ElMessage.warning(result.reason ?? `无法打开：${entry.path}`)
    }
  }

  const current = ref('')
  const parent = ref<string | null>(null)
  const items = ref<MediaEntry[]>([])
  const loading = ref(false)

  const dialog = ref(false)
  const dialogMode = ref<'create' | 'rename'>('create')
  /** 新建文件夹的目标父目录（顶栏=当前目录，行内=该行文件夹） */
  const dialogParent = ref('')
  const dialogName = ref('')
  const submitting = ref(false)
  const renaming = ref<MediaEntry | null>(null)

  /** ElTable 插槽行类型无法从泛型推导，这里显式收敛一次。 */
  function asEntry(row: unknown): MediaEntry {
    return row as MediaEntry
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

  function formatTime(value: string | null): string {
    if (!value) return '—'
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  }

  /** 加载目录内容；首次进入从授权根开始。 */
  async function load(path: string) {
    loading.value = true
    try {
      const res = await fetchMediaList(path)
      current.value = res.data.path
      parent.value = res.data.parent
      items.value = res.data.items
    } finally {
      loading.value = false
    }
  }

  function go(path: string | null) {
    if (path === null) return
    void load(path)
  }

  function openCreate(parent = current.value) {
    dialogMode.value = 'create'
    dialogParent.value = parent
    dialogName.value = ''
    renaming.value = null
    dialog.value = true
  }

  /**
   * 行内「更多」菜单。
   *
   * @param {'create'|'rename'} command 操作
   */
  function onMore(raw: unknown, command: string) {
    if (command === 'create') {
      // 行内新建：在该行文件夹内部创建，而不是当前层级
      const entry = asEntry(raw)
      if (entry.type !== 'dir') return
      openCreate(entry.path)
      return
    }
    if (command === 'rename') openRename(asEntry(raw))
  }

  function openRename(row: MediaEntry) {
    dialogMode.value = 'rename'
    dialogName.value = row.name
    renaming.value = row
    dialog.value = true
  }

  async function submitDialog() {
    const name = dialogName.value.trim()
    if (name === '') {
      ElMessage.warning('请输入名称')
      return
    }
    submitting.value = true
    try {
      if (dialogMode.value === 'create') {
        await createMediaFolder(dialogParent.value, name)
        ElMessage.success('已创建文件夹')
      } else if (renaming.value !== null) {
        const parent = renaming.value.path.slice(0, renaming.value.path.lastIndexOf('/'))
        const target = `${parent}/${name}`
        await renameMediaEntry(renaming.value.path, target)
        ElMessage.success('已重命名')
      }
      dialog.value = false
      await load(current.value)
    } finally {
      submitting.value = false
    }
  }

  async function remove(row: MediaEntry) {
    const extra = row.type === 'dir' ? '该文件夹内的所有内容都会一并删除。' : ''
    try {
      await ElMessageBox.confirm(`确定删除「${row.name}」？${extra}`, '删除确认', {
        type: 'warning',
        confirmButtonText: '删除',
        cancelButtonText: '取消'
      })
    } catch {
      return
    }
    await deleteMediaEntry(row.path)
    ElMessage.success('已删除')
    await load(current.value)
  }

  onMounted(() => {
    void load(props.root)
    if (!hostOpenSupported.value) void xiaoyaStore.refreshHostOpenSupport()
  })

  defineExpose({ reload: () => load(current.value || props.root) })
</script>

<template>
  <div class="browser">
    <div class="browser__toolbar">
      <div class="browser__nav">
        <ElButton size="small" :disabled="parent === null" @click="go(parent)"> 上一级 </ElButton>
        <ElButton size="small" :loading="loading" @click="load(current)"> 刷新 </ElButton>
      </div>
      <div class="browser__actions">
        <ElButton size="small" type="primary" @click="openCreate()"> 新建文件夹 </ElButton>
      </div>
    </div>

    <p class="browser__path">
      <span class="browser__path-label">位置</span>
      <code>{{ current }}</code>
    </p>

    <ElTable
      v-loading="loading"
      max-height="460"
      :data="items"
      size="small"
      row-key="path"
      :show-overflow-tooltip="true"
    >
      <template #empty>
        <ElEmpty />
      </template>
      <ElTableColumn label="名称" min-width="220">
        <template #default="{ row }">
          <span class="browser__name">
            <ElIcon v-if="row.type === 'dir'"><Folder /></ElIcon>
            <ElIcon v-else><Document /></ElIcon>
            <a
              v-if="row.type === 'dir'"
              href="javascript:void(0)"
              class="browser__link"
              @click="go(row.path)"
            >
              {{ row.name }}
            </a>
            <span v-else>{{ row.name }}</span>
          </span>
        </template>
      </ElTableColumn>
      <ElTableColumn label="类型" width="90">
        <template #default="{ row }">
          <ElTag :type="row.type === 'dir' ? 'primary' : 'info'" effect="light" size="small">
            {{ row.type === 'dir' ? '文件夹' : '文件' }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="大小" width="110">
        <template #default="{ row }">
          {{ row.type === 'dir' ? '—' : formatBytes(row.size) }}
        </template>
      </ElTableColumn>
      <ElTableColumn label="修改时间" width="170">
        <template #default="{ row }">
          {{ formatTime(row.mtime) }}
        </template>
      </ElTableColumn>
      <ElTableColumn label="操作" width="200" fixed="right">
        <template #default="{ row }">
          <ElButton
            v-if="hostOpenSupported"
            size="small"
            text
            type="primary"
            @click="openEntry(asEntry(row))"
          >
            打开
          </ElButton>
          <ElButton size="small" text type="danger" @click="remove(asEntry(row))"> 删除 </ElButton>
          <ElDropdown trigger="click" @command="(cmd: string) => onMore(row, cmd)">
            <ElButton size="small" text class="browser__more">
              <ElIcon><MoreFilled /></ElIcon>
            </ElButton>
            <template #dropdown>
              <ElDropdownMenu>
                <ElDropdownItem command="create"> 新建文件夹 </ElDropdownItem>
                <ElDropdownItem command="rename"> 重命名 </ElDropdownItem>
              </ElDropdownMenu>
            </template>
          </ElDropdown>
        </template>
      </ElTableColumn>
    </ElTable>

    <!-- 空状态使用 Element Plus 默认 ElEmpty，不再用表格文案 -->

    <!-- 新建 / 重命名共用对话框 -->
    <ElDialog
      v-model="dialog"
      :title="dialogMode === 'create' ? '新建文件夹' : '重命名'"
      width="440px"
      :append-to-body="true"
    >
      <!--
        不要 label：对话框标题已说明操作（新建文件夹 / 重命名），
        再给表单加标签是同一句话写两遍。把含义放进 placeholder 即可。
      -->
      <ElInput
        v-model="dialogName"
        :placeholder="dialogMode === 'create' ? '请输入文件夹名称' : '请输入新名称'"
        @keyup.enter="submitDialog"
      />
      <template #footer>
        <ElButton @click="dialog = false"> 取消 </ElButton>
        <ElButton type="primary" :loading="submitting" @click="submitDialog"> 确定 </ElButton>
      </template>
    </ElDialog>
  </div>
</template>

<style lang="scss" scoped>
  .browser {
    &__toolbar {
      display: flex;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 12px;
    }

    &__nav,
    &__actions {
      display: flex;
      gap: 8px;
    }

    &__more {
      width: 24px;
      height: 24px;
      padding: 0;
      margin-left: 4px;
    }

    &__path {
      display: flex;
      gap: 8px;
      align-items: baseline;
      margin: 0 0 12px;
      font-size: 12px;
      word-break: break-all;

      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        color: var(--el-text-color-regular);
      }
    }

    &__path-label {
      flex-shrink: 0;
      color: var(--el-text-color-secondary);
    }

    &__name {
      display: inline-flex;
      gap: 6px;
      align-items: center;
    }

    &__link {
      color: var(--el-color-primary);
      text-decoration: none;

      &:hover {
        text-decoration: underline;
      }
    }
  }
</style>
