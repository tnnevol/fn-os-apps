<!--
  元数据目录管理。

  对应 all_in_one.sh 的 `get_media_dir`：脚本让用户手输一个绝对路径，
  然后无条件 chmod 777 并把元数据解压进去。这里改成飞牛的方式：
  用户通过系统目录选择器授权一个目录，应用只在这个目录里工作。

  关键约束：
  - 没有授权就不能选目录：前端不提供「手输路径」入口，
    后端也会用已授权目录列表做二次校验，前端被改也绕不过去；
  - 开发环境没有宿主能力时，明确说明「请在飞牛中使用」，
    而不是给一个点了没反应的按钮。

  两个入口的职责：
  - 「授权目录」调用飞牛目录选择器，新增一个授权范围，选中后直接生效；
  - 「选择目录」在弹框里用树形结构浏览已授权范围，选中任意一层使用。
-->
<script setup lang="ts">
  import { onMounted, onUnmounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { FolderOpened } from '@element-plus/icons-vue'
  import {
    fetchMediaBrowse,
    fetchMediaDir,
    fetchMediaRoots,
    saveMediaDir,
    type MediaDirState
  } from '@/api/xiaoya'
  import { onAuthCallback, pickSharedFolder, warmupTrim } from '@/utils/trimAuth'

  defineOptions({ name: 'MediaDirPicker' })

  const emit = defineEmits<{ changed: [path: string] }>()

  /** 树节点数据：path 唯一，label 只显示末级名称。 */
  interface TreeNode {
    path: string
    label: string
    leaf?: boolean
  }

  const state = ref<MediaDirState>({
    root: '',
    subdir: '',
    path: null,
    configured: false,
    authAvailable: false
  })
  const roots = ref<string[]>([])
  const pickerVisible = ref(false)
  const selectedPath = ref('')
  /** 树的挂载键：+1 会让 ElTree 重新加载根节点 */
  const treeKey = ref(0)
  const refreshingRoots = ref(false)
  const picking = ref(false)
  const saving = ref(false)
  const loadingRoots = ref(false)

  const treeProps = {
    label: 'label',
    isLeaf: 'leaf',
    children: 'children'
  }

  async function load() {
    const res = await fetchMediaDir()
    state.value = res.data
  }

  /**
   * 打开飞牛目录选择器。
   *
   * 只完成「把目录授权给应用」这一步，不自动改写当前元数据目录：
   * 授权范围与「用哪个目录」是两件事，授权完由用户在「选择目录」
   * 里挑，避免点一次授权就把正在生效的目录换掉。
   */
  async function pickFolder() {
    picking.value = true
    try {
      const result = await pickSharedFolder()
      if (!result.supported) {
        ElMessage.warning(result.reason ?? '当前环境不支持目录授权')
        return
      }
      if (result.paths.length === 0) {
        // 独立浏览器路径：授权在系统页完成，结果通过 postMessage 回来，
        // 这里只提示用户继续操作，不当成失败。
        // 没有 reason 时也必须说一句，否则点击看起来毫无反应。
        ElMessage.info(result.reason || '已取消选择目录')
        return
      }
      await refreshRoots({ silent: true })
      ElMessage.success('目录已授权，可在「选择目录」中选用')
    } catch (error) {
      // 真机验收发现：pickSharedFolder 抛错时这里只有 finally，
      // 结果按钮转一下就结束，用户看不到任何提示，像是点击无效。
      ElMessage.error(
        `打开目录选择器失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      picking.value = false
    }
  }

  /**
   * 重新拉取授权目录并让树重新渲染。
   *
   * 授权是在飞牛系统页完成的，应用这边不会收到推送；用户授权完回来
   * 必须主动刷新，否则弹框里还是旧的授权范围。
   *
   * @param {object} [options] silent 为真时不提示成功（供授权流程内部使用）
   */
  async function refreshRoots(options: { silent?: boolean } = {}) {
    refreshingRoots.value = true
    try {
      const res = await fetchMediaRoots()
      if (!res.data.available) {
        if (!options.silent) ElMessage.warning(res.data.reason || '无法读取授权目录')
        return
      }
      roots.value = res.data.paths
      selectedPath.value = ''
      // 换 key 强制重挂载：lazy 树的根节点只在挂载时加载一次
      treeKey.value += 1
      if (!options.silent) ElMessage.success('授权目录已更新')
    } finally {
      refreshingRoots.value = false
    }
  }

  /**
   * 打开树形选择器。
   *
   * 先确认有授权目录、成功后才开弹框：没有授权时直接提示去「授权目录」，
   * 不必先弹一个空树再让用户关掉。
   */
  async function openPicker() {
    loadingRoots.value = true
    try {
      const res = await fetchMediaRoots()
      if (!res.data.available) {
        ElMessage.warning(res.data.reason || '无法读取授权目录')
        return
      }
      const paths = res.data.paths
      if (paths.length === 0) {
        ElMessage.warning('当前没有已授权的目录，请先点「授权目录」完成授权')
        return
      }
      roots.value = paths
      selectedPath.value = ''
      pickerVisible.value = true
    } catch (error) {
      ElMessage.error(
        `读取已授权目录失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      loadingRoots.value = false
    }
  }

  /**
   * 树节点按需加载。
   *
   * level 0 是根列表（已授权目录）；其余层级走 /api/media/browse。
   * 返回空数组时不再显示展开箭头，等价于「这一层没有子目录」。
   */
  async function loadNode(
    node: { level: number; data: TreeNode },
    resolve: (nodes: TreeNode[]) => void
  ) {
    try {
      if (node.level === 0) {
        const res = await fetchMediaRoots()
        const paths = res.data.available ? res.data.paths : []
        if (!res.data.available && res.data.reason) ElMessage.warning(res.data.reason)
        roots.value = paths
        // 根节点显示完整路径：不同存储卷下可能有同名末级目录（如两个 1000）
        resolve(paths.map((p) => ({ path: p, label: p })))
        return
      }
      const res = await fetchMediaBrowse(node.data.path)
      const dirs = res.data.items.filter((item) => item.type === 'dir')
      resolve(
        dirs.map((item) => ({
          path: item.path,
          label: item.name
        }))
      )
    } catch (error) {
      // 某个目录读不出来时保留树可用：只提示，不整体失败
      ElMessage.error(`读取目录失败：${error instanceof Error ? error.message : String(error)}`)
      resolve([])
    }
  }

  function onNodeClick(data: TreeNode) {
    selectedPath.value = data.path
  }

  /**
   * 把选中路径拆成「授权根 + 相对子目录」。
   *
   * 后端只接受已授权根作为 root，其余层级放进 subdir；因此这里必须找
   * 最长匹配的授权根，且按路径段比较（`/a/b` 不是 `/a/bc` 的根）。
   */
  function splitPath(path: string): { root: string; subdir: string } | null {
    const matched = roots.value
      .filter((root) => path === root || path.startsWith(`${root}/`))
      .sort((a, b) => b.length - a.length)[0]
    if (matched === undefined) return null
    return { root: matched, subdir: path.slice(matched.length).replace(/^\/+/, '') }
  }

  async function confirmPick() {
    if (selectedPath.value === '') return
    const split = splitPath(selectedPath.value)
    if (split === null) {
      ElMessage.warning('所选目录不在已授权范围内，请重新选择')
      return
    }
    saving.value = true
    try {
      await saveMediaDir(split)
      ElMessage.success('元数据目录已设置')
      pickerVisible.value = false
      await load()
      emit('changed', state.value.path ?? '')
    } finally {
      saving.value = false
    }
  }

  /**
   * 授权回调：系统授权页完成后，回调页 postMessage 回来。
   *
   * 独立浏览器下这是唯一能拿到授权结果的途径。同样只刷新授权列表，
   * 不替用户决定用哪个目录。
   */
  const stopAuthListen = onAuthCallback(async (paths) => {
    if (paths[0] === undefined) return
    await refreshRoots({ silent: true })
    ElMessage.success('目录已授权，可在「选择目录」中选用')
  })

  // SDK 握手已在应用启动时预热（见 main.ts），这里只加载目录配置
  onMounted(() => {
    void load()
    // SDK 握手最长约 9s（非宿主环境要等 1.5s+5s+1.5s 三轮探测才放弃）。
    // 进入页面就开始预热，用户点按钮时通常已经就绪，不必干等。
    void warmupTrim()
  })

  onUnmounted(stopAuthListen)

  // 供父组件在需要时刷新（例如授权后返回）
  defineExpose({ reload: load })
</script>

<template>
  <div class="media-dir">
    <!--
      未配置时不再堆提示条：用一条空状态占位说明「还没选」，
      具体怎么做交给左侧按钮自己表达（点下去没有宿主支持时会给出提示）。
    -->
    <div class="media-dir__bar">
      <div class="media-dir__buttons">
        <ElButton type="primary" :loading="picking" @click="pickFolder"> 授权目录 </ElButton>
        <ElButton v-if="state.authAvailable" :loading="loadingRoots" @click="openPicker">
          选择目录
        </ElButton>
      </div>
      <div class="media-dir__current">
        <code v-if="state.path" class="media-dir__path">{{ state.path }}</code>
        <span v-else class="media-dir__empty">
          <ElIcon><FolderOpened /></ElIcon>
          未选择元数据目录
        </span>
      </div>
    </div>

    <!--
      树形选择器：按需展开（lazy），避免一次性递归整棵授权目录树。
      只有目录会出现在树里，文件不参与选择。
    -->
    <ElDialog v-model="pickerVisible" title="选择元数据目录" width="560px" append-to-body>
      <div class="media-dir__tree-wrap">
        <ElTree
          :key="treeKey"
          :props="treeProps"
          :load="loadNode"
          lazy
          node-key="path"
          highlight-current
          :expand-on-click-node="false"
          empty-text="没有可选的目录"
          @node-click="onNodeClick"
        />
      </div>
      <template #footer>
        <div class="media-dir__footer">
          <span class="media-dir__tree-tip" :title="selectedPath">
            {{ selectedPath || '请选择要使用的目录' }}
          </span>
          <div class="media-dir__footer-actions">
            <!-- 重新挂载树：lazy 树自己不会再拉根节点，靠 key 变更加载最新授权列表 -->
            <ElButton :loading="refreshingRoots" @click="refreshRoots"> 刷新 </ElButton>
            <ElButton @click="pickerVisible = false"> 取消 </ElButton>
            <ElButton
              type="primary"
              :loading="saving"
              :disabled="selectedPath === ''"
              @click="confirmPick"
            >
              使用该目录
            </ElButton>
          </div>
        </div>
      </template>
    </ElDialog>
  </div>
</template>

<style lang="scss" scoped>
  .media-dir {
    // 按钮在左、路径紧随其后：先操作、后看结果，与页面其它表单一致
    &__bar {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
    }

    &__current {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    &__path {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: var(--el-text-color-primary);
      word-break: break-all;
    }

    // 未配置时的占位：图标 + 一句说明，不额外堆提示条
    &__empty {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      font-size: 13px;
      color: var(--el-text-color-secondary);
    }

    &__buttons {
      display: flex;
      flex-shrink: 0;
      gap: 8px;
    }

    // 固定高度避免展开时弹框不停长高，树内部自己滚动
    &__tree-wrap {
      height: 320px;
      padding: 4px;
      overflow: auto;
      border: 1px solid var(--el-border-color-lighter);
      border-radius: 8px;
    }

    &__footer {
      display: flex;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
    }

    &__footer-actions {
      display: flex;
      flex-shrink: 0;
      gap: 8px;
    }

    // 选中路径较长时省略，完整路径放在 title 里
    &__tree-tip {
      min-width: 0;
      overflow: hidden;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--el-text-color-secondary);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
