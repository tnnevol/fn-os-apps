<!--
  STRM 批量替换：只处理本地媒体目录中的 strm，不访问远端。
-->
<script setup lang="ts">
  import { ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { createTask } from '@/api/xiaoya'

  const starting = ref(false)

  async function startReplace() {
    starting.value = true
    try {
      await createTask({ type: 'strm_replace', package: 'strm_replace' })
      ElMessage.success('STRM 批量替换已加入任务队列')
    } finally {
      starting.value = false
    }
  }
</script>

<template>
  <GlassPanel title="STRM 批量替换">
    <p class="strm-replace__hint">
      使用同步设置中的 strm 地址替换前缀，仅扫描本地元数据目录中的 .strm 文件。
      先按文件原始大小生成空 meta，再替换文件内容；不访问远端、不下载文件。
    </p>
    <ElButton type="primary" :loading="starting" @click="startReplace"> 开始替换 </ElButton>
  </GlassPanel>
</template>

<style lang="scss" scoped>
  .strm-replace__hint {
    margin: 0 0 14px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--el-text-color-secondary);
  }
</style>
