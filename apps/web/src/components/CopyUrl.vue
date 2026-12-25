<script setup lang="ts">
import { ref } from 'vue';
import { useClipboard } from '@vueuse/core';
import Icon from './Icon.vue';
import { errorMessage } from '../api';
import { formatDate } from '../shared';
import type { DownloadLink } from '../types';

defineOptions({ name: 'CopyUrl' });
const props = defineProps<{ url: string; label: string; compact?: boolean; resolveUrl?: () => Promise<DownloadLink> }>();
const { copy, copied } = useClipboard({ legacy: true });
const error = ref('');
const busy = ref(false);
const expiresAt = ref('');
async function copyUrl(): Promise<void> {
  if (busy.value) return;
  error.value = '';
  busy.value = true;
  try {
    const link = props.resolveUrl ? await props.resolveUrl() : { url: props.url };
    expiresAt.value = link.expiresAt ?? '';
    await copy(link.url);
  } catch (cause) { error.value = `未复制：${errorMessage(cause)}`; }
  finally { busy.value = false; }
}
</script>
<template>
  <span class="copy-url-wrap" :class="{ compact }">
    <button type="button" class="copy-url" :title="url" :aria-label="`复制${label}`" :disabled="!url || busy" @click="copyUrl">
      <span class="copy-url-text">{{ busy ? '正在生成链接…' : copied ? '已复制' : url || '读取中…' }}</span>
      <Icon :name="copied ? 'check' : 'copy'" :size="15" />
    </button>
    <span v-if="url" class="url-tooltip" role="tooltip">{{ url }}</span>
    <small v-if="error" class="danger-text" role="alert">{{ error }}</small>
    <small v-if="expiresAt" class="download-link-expiry">链接到期：{{ formatDate(expiresAt) }}</small>
    <span class="visually-hidden" role="status">{{ copied ? `${label}已复制` : '' }}</span>
  </span>
</template>
