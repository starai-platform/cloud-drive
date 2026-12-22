<script setup lang="ts">
import { onMounted, shallowRef, ref } from 'vue';
import { useSession } from '../stores/session';
import { useWorkspace } from '../stores/workspace';
import { json } from '../api';
import { useTask } from '../composables/task';
import { formatBytes, formatDate } from '../shared';
import type { FileList, FileNode } from '../types';
import Icon from '../components/Icon.vue';
import Feedback from '../components/Feedback.vue';
import Modal from '../components/Modal.vue';
defineOptions({ name: 'TrashPage' });
const session = useSession();
const workspace = useWorkspace();
const { busy, error, requestId, notice, run } = useTask();
const items = shallowRef<FileNode[]>([]);
const deleting = shallowRef<FileNode>();
const confirmName = ref('');
async function fetchItems(): Promise<void> { items.value = (await session.api<FileList>(`/trash?workspaceId=${encodeURIComponent(workspace.selectedId)}`)).items; }
async function load(): Promise<void> { await run(fetchItems); }
async function restore(item: FileNode): Promise<void> { await run(async () => { await session.api(`/trash/${item.id}/restore`, { method: 'POST', body: json({workspaceId: workspace.selectedId}) }); await fetchItems(); notice.value = `“${item.name}”已恢复`; }); }
function confirmDelete(item: FileNode): void { deleting.value = item; confirmName.value = ''; }
function close(): void { if (!busy.value) deleting.value = undefined; }
async function remove(): Promise<void> {
  if (!deleting.value || confirmName.value !== deleting.value.name) return;
  const saved = await run(async () => { await session.api(`/trash/${deleting.value!.id}`, { method: 'DELETE' }); await fetchItems(); notice.value = '回收站项目已永久清理'; });
  if (saved) deleting.value = undefined;
}
onMounted(load);
</script>
<template><Feedback :error="deleting ? '' : error" :request-id="requestId" :notice="notice" /><div class="info-strip"><Icon name="info" :size="18" /><span>普通删除可恢复；存在公开制品或保护批次引用的内容不会被清理。</span></div><section class="panel"><div class="panel-header"><h2>{{ workspace.current?.name }} · 已删除项目 <span class="muted">{{ items.length }}</span></h2><button class="button secondary" :disabled="busy" @click="load"><Icon name="refresh" :size="16" />刷新</button></div><div class="table-scroll"><table><thead><tr><th>名称</th><th>大小</th><th>删除时间</th><th class="align-right">操作</th></tr></thead><tbody><tr v-for="item in items" :key="item.id"><td><span class="file-name"><span class="file-icon" :class="{ folder: item.kind === 'folder' }"><Icon :name="item.kind" /></span>{{ item.name }}</span></td><td>{{ item.kind === 'folder' ? '—' : formatBytes(item.size) }}</td><td>{{ formatDate(item.deletedAt) }}</td><td><div class="row-actions"><button v-if="session.canWrite" class="button secondary" :disabled="busy" @click="restore(item)">恢复</button><button v-if="session.isAdmin" class="text-link danger-text" :disabled="busy" @click="confirmDelete(item)">永久清理</button></div></td></tr></tbody></table></div><div v-if="!items.length" class="empty-state large"><Icon name="trash" :size="43" /><h3>{{ busy ? '正在读取…' : error ? '回收站暂时无法读取' : '回收站是空的' }}</h3><p>删除的文件会暂存在这里，便于重新找回。</p></div></section><Modal :open="!!deleting" title="永久清理回收站项目" @close="close"><Feedback :error="error" :request-id="requestId" /><p>将永久清理“<strong>{{ deleting?.name }}</strong>”及其已删除后代，此操作无法从回收站恢复。</p><label>输入项目名称以确认<input v-model="confirmName" autocomplete="off" /></label><div class="modal-actions"><button class="button secondary" :disabled="busy" @click="close">取消</button><button class="button danger" :disabled="busy || confirmName !== deleting?.name" @click="remove">永久清理</button></div></Modal></template>
