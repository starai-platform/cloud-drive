<script setup lang="ts">
import { ref } from 'vue';
import { useClipboard } from '@vueuse/core';
import Icon from './Icon.vue';

defineOptions({ name: 'CopyUrl' });
const props = defineProps<{ url: string; label: string; compact?: boolean }>();
const { copy, copied } = useClipboard({ legacy: true });
const error = ref('');
async function copyUrl(): Promise<void> {
  error.value = '';
  try { await copy(props.url); } catch { error.value = '复制失败，请选中地址手动复制'; }
}
</script>
<template>
  <span class="copy-url-wrap" :class="{ compact }">
    <button type="button" class="copy-url" :title="url" :aria-label="`复制${label}`" :disabled="!url" @click="copyUrl">
      <span class="copy-url-text">{{ copied ? '已复制' : url || '读取中…' }}</span>
      <Icon :name="copied ? 'check' : 'copy'" :size="15" />
    </button>
    <span v-if="url" class="url-tooltip" role="tooltip">{{ url }}</span>
    <small v-if="error" class="danger-text" role="alert">{{ error }}</small>
    <span class="visually-hidden" role="status">{{ copied ? `${label}已复制` : '' }}</span>
  </span>
</template>
