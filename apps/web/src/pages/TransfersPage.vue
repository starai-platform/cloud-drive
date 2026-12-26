<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTransfers } from '../stores/transfers';
import { useWorkspace } from '../stores/workspace';
import { useTask } from '../composables/task';
import { formatBytes, formatDate, stateLabel } from '../shared';
import type { Transfer } from '../stores/transfers';
import Icon from '../components/Icon.vue';
import Feedback from '../components/Feedback.vue';
defineOptions({ name: 'TransfersPage' });
const transfers = useTransfers();
const workspace = useWorkspace();
const { busy, error, requestId, notice, run } = useTask();
const fileInput = ref<HTMLInputElement>();
const selectedId = ref('');
const filter = ref('all');
const visible = computed(() => transfers.tasks.filter(task => filter.value === 'all' || (filter.value === 'completed' ? task.state === 'completed' : !['completed', 'cancelled'].includes(task.state))));
function progress(task: Transfer): number { return task.state === 'completed' ? 100 : task.size ? Math.min(99, Math.round(task.uploaded / task.size * 100)) : 0; }
function label(task: Transfer): string { return task.state === 'hashing' ? '正在计算文件摘要' : stateLabel(task.state); }
function destination(task: Transfer): string {
  const target = task.target;
  if (target.kind === 'artifact') return target.objectKey;
  return `${workspace.items.find(space => space.id === target.workspaceId)?.name ?? task.workspaceName ?? workspace.items[0]?.name ?? '原文件空间'} / ${task.relativePath ?? task.name}`;
}
async function pause(task: Transfer): Promise<void> { await run(() => transfers.pause(task.id)); }
async function resume(task: Transfer): Promise<void> { await run(() => transfers.resume(task.id)); }
async function restart(task: Transfer): Promise<void> { await run(() => transfers.restart(task.id)); }
async function retryAssembly(task: Transfer): Promise<void> { await run(() => transfers.retryAssembly(task.id)); }
async function cancel(task: Transfer): Promise<void> { await run(async () => { await transfers.cancel(task.id); notice.value = '上传已取消，服务端将清理未完成分片。'; }); }
function reselect(task: Transfer): void { selectedId.value = task.id; fileInput.value?.click(); }
async function picked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const task = transfers.tasks.find(entry => entry.id === selectedId.value);
  if (file && task) await run(() => task.state === 'expired' ? transfers.restart(task.id, file) : transfers.resume(task.id, file));
  input.value = '';
}
</script>
<template><Feedback :error="error || transfers.persistenceWarning" :request-id="requestId" :notice="notice" /><div class="info-strip"><Icon name="info" :size="18" /><span>刷新后请重新选择原文件，系统核对完整摘要与已有分片后继续上传。网络进度 100% 后仍需等待服务端合并校验。</span></div><section class="panel"><div class="panel-header"><div class="tabs"><button :class="{ active: filter === 'all' }" @click="filter = 'all'">全部任务</button><button :class="{ active: filter === 'active' }" @click="filter = 'active'">进行中</button><button :class="{ active: filter === 'completed' }" @click="filter = 'completed'">已完成</button></div><RouterLink :to="workspace.fileLink()" class="button secondary"><Icon name="plus" :size="16" />添加文件</RouterLink></div><div v-if="!visible.length" class="empty-state large"><Icon name="transfer" :size="46" /><h3>暂无传输任务</h3><p>在文件空间上传文件，任务进度会显示在这里。</p><RouterLink :to="workspace.fileLink()" class="button primary">打开文件空间</RouterLink></div><article v-for="task in visible" :key="task.id" class="transfer-row"><span class="file-icon"><Icon :name="task.target.kind === 'artifact' ? 'package' : 'file'" :size="24" /></span><div class="grow transfer-body"><div class="transfer-title"><strong class="truncate">{{ task.name }}</strong><span class="badge" :class="task.state">{{ label(task) }}</span></div><p class="muted">{{ destination(task) }} · {{ formatBytes(task.size) }} · {{ formatDate(task.createdAt) }}</p><progress :value="progress(task)" max="100" :aria-label="`${task.name} 上传进度`"></progress><div class="transfer-meta"><span>{{ formatBytes(task.uploaded) }} / {{ formatBytes(task.size) }} · {{ progress(task) }}%</span><span v-if="task.state === 'uploading' && task.speed">{{ formatBytes(task.speed) }}/s · 约 {{ Math.ceil((task.size - task.uploaded) / task.speed) }} 秒</span><span v-if="task.error" class="danger-text">{{ task.error }}</span></div><code v-if="task.receipt?.sha256" class="hash-line">SHA-256 {{ task.receipt.sha256 }}</code></div><div class="row-actions"><button v-if="['queued', 'hashing', 'uploading'].includes(task.state)" class="button secondary" :disabled="busy" @click="pause(task)">暂停</button><button v-if="['paused', 'failed'].includes(task.state)" class="button secondary" :disabled="busy" @click="resume(task)">继续</button><button v-if="task.state === 'failed' && task.uploadId" class="button secondary" :disabled="busy" @click="retryAssembly(task)">重新合并</button><button v-if="['expired', 'failed'].includes(task.state)" class="button secondary" :disabled="busy" @click="restart(task)">重新开始</button><button v-if="['reselect', 'paused', 'failed', 'expired'].includes(task.state)" class="button secondary" :disabled="busy" @click="reselect(task)">选择原文件</button><button v-if="!['completed', 'cancelled'].includes(task.state)" class="icon-button danger-text" :disabled="busy" :aria-label="`取消 ${task.name} 上传`" @click="cancel(task)"><Icon name="close" :size="18" /></button><Icon v-if="task.state === 'completed'" name="check" :size="24" /></div></article></section><input ref="fileInput" class="visually-hidden" type="file" @change="picked" /></template>
