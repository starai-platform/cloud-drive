<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useWorkspace } from '../stores/workspace';
import CopyUrl from './CopyUrl.vue';
import Icon from './Icon.vue';

defineOptions({ name: 'WorkspaceAddresses' });
defineProps<{ folderUrl?: string }>();
const workspace = useWorkspace();
const error = ref('');
async function load(): Promise<void> {
  error.value = '';
  try { await workspace.load(); } catch { error.value = '下载地址暂时无法读取'; }
}
onMounted(load);
</script>
<template>
  <section class="workspace-addresses panel" aria-label="空间地址">
    <div class="workspace-address"><span><Icon name="folder" :size="17" />{{ folderUrl ? '当前目录地址' : '空间访问地址' }}</span><CopyUrl :url="folderUrl || workspace.spaceUrl" :label="folderUrl ? '当前目录地址' : '空间访问地址'" /></div>
    <div class="workspace-address"><span><Icon name="download" :size="17" />制品下载根地址</span><CopyUrl v-if="!error" :url="workspace.downloadUrl" label="制品下载根地址" /><button v-else class="text-link" @click="load">{{ error }}，点击重试</button></div>
  </section>
</template>
