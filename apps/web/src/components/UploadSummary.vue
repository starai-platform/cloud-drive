<script setup lang="ts">
import { computed } from 'vue';
import type { Transfer } from '../stores/transfers';
import { formatBytes, stateLabel } from '../shared';
import Icon from './Icon.vue';

defineOptions({ name: 'UploadSummary' });
const props = defineProps<{ tasks: Transfer[] }>();
const completed = computed(() => props.tasks.filter(task => task.state === 'completed').length);
const failed = computed(() => props.tasks.filter(task => ['failed', 'expired'].includes(task.state)).length);
const visible = computed(() => props.tasks.filter(task => !['completed', 'cancelled'].includes(task.state)).slice(-3));
const progress = (task: Transfer): number => task.state === 'completed' ? 100 : task.size ? Math.min(99, Math.round(task.uploaded / task.size * 100)) : 0;
</script>
<template>
  <section v-if="tasks.length" class="upload-summary panel" aria-label="当前上传进度">
    <div class="upload-summary-head"><Icon name="transfer" :size="18" /><strong>本次上传 {{ tasks.length }} 项</strong><span role="status">已完成 {{ completed }} / {{ tasks.length }}<span v-if="failed"> · {{ failed }} 项需要处理</span></span><RouterLink to="/transfers" class="text-link">查看全部任务</RouterLink></div>
    <div v-for="task in visible" :key="task.id" class="upload-mini-row"><span class="truncate" :title="task.relativePath || task.name">{{ task.relativePath || task.name }}</span><progress :value="progress(task)" max="100" :aria-label="`${task.name} 上传进度`"></progress><span class="muted">{{ formatBytes(task.size) }}</span><span class="badge" :class="task.state">{{ task.state === 'hashing' ? '计算摘要中' : stateLabel(task.state) }}</span></div>
  </section>
</template>
