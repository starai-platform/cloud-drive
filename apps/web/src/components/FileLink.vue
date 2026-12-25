<script setup lang="ts">
import { useFileLinks } from '../composables/fileLinks';
import type { DownloadLink, FileNode } from '../types';
import CopyUrl from './CopyUrl.vue';

defineOptions({ name: 'FileLink' });
const props = defineProps<{ item: FileNode; label?: string; compact?: boolean }>();
const links = useFileLinks();
async function resolve(): Promise<DownloadLink> { return links.resolve(props.item); }
</script>
<template><div class="file-link"><CopyUrl :key="String(item.downloadUrl) + ':' + item.downloadRequiresToken" :url="links.url(item)" :label="label ?? item.name + ' 的URL'" :compact="compact" :resolve-url="resolve" /><small>{{ item.kind === 'folder' ? '管理目录入口 · 需登录' : links.requiresToken(item) ? '私有文件 · 点击生成24小时链接' : '公开文件 · 无需登录' }}</small></div></template>
