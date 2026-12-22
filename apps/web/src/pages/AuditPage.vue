<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue';
import { useSession } from '../stores/session';
import { useTask } from '../composables/task';
import { formatDate } from '../shared';
import type { AuditEvent } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
defineOptions({ name: 'AuditPage' });
const session = useSession();
const { busy, error, requestId, run } = useTask();
const items = shallowRef<AuditEvent[]>([]);
const cursor = ref<string | null>();
const action = ref('');
const result = ref('');
async function fetchItems(append: boolean): Promise<void> {
  const params = new URLSearchParams({ limit: '50' });
  if (action.value.trim()) params.set('action', action.value.trim());
  if (result.value) params.set('result', result.value);
  if (append && cursor.value) params.set('cursor', cursor.value);
  const page = await session.api<{ items: AuditEvent[]; nextCursor?: string | null }>(`/audit?${params}`);
  items.value = append ? [...items.value, ...page.items] : page.items;
  cursor.value = page.nextCursor;
}
async function load(): Promise<void> { await run(() => fetchItems(false)); }
async function more(): Promise<void> { await run(() => fetchItems(true)); }
onMounted(load);
</script>
<template><Feedback :error="error" :request-id="requestId" /><form class="filter-bar" @submit.prevent="load"><label>操作名称<input v-model="action" placeholder="例如 file.update" /></label><label>结果<select v-model="result"><option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option><option value="denied">拒绝</option></select></label><button class="button primary" :disabled="busy"><Icon name="search" :size="16" />查询日志</button></form><section class="panel"><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>资源</th><th>结果</th><th>请求编号</th></tr></thead><tbody><tr v-for="item in items" :key="item.id"><td class="nowrap muted">{{ formatDate(item.createdAt) }}</td><td>{{ item.actorType }}<small class="hash-line">{{ item.actorId ?? '匿名' }}</small></td><td><code>{{ item.action }}</code></td><td><small>{{ item.resourceType }}</small><code class="hash-line">{{ item.resourceId }}</code></td><td><span class="badge" :class="item.result === 'success' ? 'ready' : 'failed'">{{ item.result === 'success' ? '成功' : item.result === 'denied' ? '拒绝' : '失败' }}</span></td><td><code class="hash-line" :title="item.requestId">{{ item.requestId }}</code></td></tr></tbody></table></div><div v-if="!items.length" class="empty-state"><Icon name="shield" :size="36" /><h3>{{ busy ? '正在读取…' : error ? '日志暂时无法读取' : '暂无匹配的审计记录' }}</h3></div><div v-if="cursor" class="load-more"><button class="button secondary" :disabled="busy" @click="more">加载更多</button></div></section></template>
