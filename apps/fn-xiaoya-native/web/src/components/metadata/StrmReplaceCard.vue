<!--
  STRM 批量替换：使用独立配置，只处理本地媒体目录中的 strm，不访问远端。
-->
<script setup lang="ts">
  import { onMounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import GlassPanel from '@/components/glass/GlassPanel.vue'
  import { createTask, fetchStrmReplaceConfig, saveStrmReplaceConfig } from '@/api/xiaoya'

  const strmFrom = ref('')
  const strmTo = ref('')
  const starting = ref(false)
  const saving = ref(false)
  const loading = ref(false)

  async function load() {
    loading.value = true
    try {
      const res = await fetchStrmReplaceConfig()
      strmFrom.value = res.data.strmFrom
      strmTo.value = res.data.strmTo
    } finally {
      loading.value = false
    }
  }

  async function save() {
    if (strmFrom.value.trim() === '' || strmTo.value.trim() === '') {
      ElMessage.warning('请填写原内容和替换内容')
      return
    }
    saving.value = true
    try {
      const res = await saveStrmReplaceConfig({ strmFrom: strmFrom.value, strmTo: strmTo.value })
      strmFrom.value = res.data.strmFrom
      strmTo.value = res.data.strmTo
      ElMessage.success('STRM 替换配置已保存')
    } finally {
      saving.value = false
    }
  }

  async function startReplace() {
    if (strmFrom.value.trim() === '' || strmTo.value.trim() === '') {
      ElMessage.warning('请填写原内容和替换内容')
      return
    }
    starting.value = true
    try {
      await createTask({
        type: 'strm_replace',
        package: 'strm_replace',
        strmFrom: strmFrom.value,
        strmTo: strmTo.value
      })
      ElMessage.success('STRM 批量替换已加入任务队列')
    } finally {
      starting.value = false
    }
  }

  onMounted(load)
</script>

<template>
  <GlassPanel title="STRM 批量替换">
    <p class="strm-replace__hint">
      独立于元数据同步配置。仅扫描本地元数据目录中的 .strm 文件：先按文件原始大小生成空
      meta，再替换文件内容；strm
      中匹配到的内容会全部替换，不仅限于开头前缀。不访问远端、不下载文件。
    </p>
    <ElForm label-width="100px" label-position="left" :disabled="loading">
      <ElFormItem label="原内容">
        <ElInput
          v-model="strmFrom"
          placeholder="要匹配的内容，例如 http://xiaoya.host:5678/d"
          clearable
        />
      </ElFormItem>
      <ElFormItem label="替换为">
        <ElInput
          v-model="strmTo"
          placeholder="替换后的内容，例如 http://192.168.0.19:5678/d"
          clearable
        />
      </ElFormItem>
      <ElFormItem>
        <ElButton type="primary" :loading="saving" @click="save"> 保存配置 </ElButton>
        <ElButton type="primary" plain :loading="starting" @click="startReplace">
          开始替换
        </ElButton>
      </ElFormItem>
    </ElForm>
  </GlassPanel>
</template>

<style lang="scss" scoped>
  .strm-replace__hint {
    margin: 0 0 14px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-form-item__content) {
    gap: 12px;
  }
</style>
