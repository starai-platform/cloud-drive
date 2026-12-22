<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { useSession } from '../stores/session';
import { useTransfers } from '../stores/transfers';
import { useWorkspace } from '../stores/workspace';
import { useTask } from '../composables/task';
import { formatBytes, formatDate, stateLabel } from '../shared';
import type { Batch, FileList, MetricsSummary, MaintenanceStatus } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
import WorkspaceAddresses from '../components/WorkspaceAddresses.vue';
defineOptions({ name: 'OverviewPage' });
const session = useSession();
const transfers = useTransfers();
const workspace = useWorkspace();
const { busy, error, requestId, run } = useTask();
const metrics = shallowRef<MetricsSummary>();
const maintenance = shallowRef<MaintenanceStatus>();
const files = shallowRef<FileList>();
const batches = shallowRef<Batch[]>([]);
const diskPercent = computed(() => maintenance.value?.disk ? Math.round((1 - maintenance.value.disk.freeBytes / maintenance.value.disk.totalBytes) * 100) : 0);
async function load(): Promise<void> {
  await run(async () => {
    const fileQuery = new URLSearchParams({ workspaceId: workspace.selectedId, parentId: workspace.rootId, limit: '5' });
    const [summary, list, releases, status] = await Promise.all([session.api<MetricsSummary>('/metrics/summary'), session.api<FileList>(`/files?${fileQuery}`), session.api<{ items: Batch[] }>('/artifacts/batches?limit=5'), session.api<MaintenanceStatus>('/maintenance/status')]);
    metrics.value = summary; files.value = list; batches.value = releases.items.slice(0, 5); maintenance.value = status;
  });
}
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => transfers.metadataVersion, () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { void load(); }, 250); });
onMounted(load);
onBeforeUnmount(() => clearTimeout(refreshTimer));
</script>
<template><Feedback :error="error" :request-id="requestId" /><WorkspaceAddresses /><div class="welcome-banner"><div><span class="badge soft">TEAM WORKSPACE</span><h2>一处存储，协同交付。</h2><p>{{ workspace.current?.name }} · 私有资料妥善管理，更新制品稳定分发。</p><RouterLink :to="workspace.fileLink()" class="button primary">打开文件空间<Icon name="chevron" :size="16" /></RouterLink></div><div class="banner-art" aria-hidden="true"><div class="art-folder"><Icon name="folder" :size="86" /></div><div class="art-chip"><Icon name="check" :size="16" /> 安全存储 · 原始字节</div></div></div><div class="stat-grid"><section class="stat-card"><span class="stat-icon"><Icon name="chart" /></span><span>已采集响应体流量</span><strong>{{ metrics ? formatBytes(metrics.bodyBytes) : '—' }}</strong><small>以 Nginx 实际发送字节为准</small></section><section class="stat-card"><span class="stat-icon blue"><Icon name="transfer" /></span><span>传输任务</span><strong>{{ transfers.active }} <em>项进行中</em></strong><small>完成后才生成可下载文件</small></section><section class="stat-card"><span class="stat-icon amber"><Icon name="package" /></span><span>最近批次</span><strong>{{ batches.length }} <em>项记录</em></strong><small>文件就绪后前往版本后台发布</small></section><section class="stat-card"><span class="stat-icon violet"><Icon name="folder" /></span><span>可用磁盘空间</span><strong>{{ formatBytes(maintenance?.disk?.freeBytes) }}</strong><small>{{ maintenance?.disk ? `已使用 ${diskPercent}%` : '等待存储状态数据' }}</small></section></div><div v-if="metrics?.collector.warnings?.length" class="feedback error" role="status"><p v-for="alert in metrics.collector.warnings" :key="alert">{{ alert }}</p></div><div class="overview-columns"><section class="panel"><div class="panel-header"><h2>{{ workspace.current?.name }} 的文件</h2><RouterLink :to="workspace.fileLink()" class="text-link">查看全部 <Icon name="chevron" :size="14" /></RouterLink></div><div v-if="busy" class="empty-state">正在读取空间…</div><div v-else-if="!files?.items.length" class="empty-state"><Icon name="folder" :size="38" /><h3>{{ error ? '文件暂时无法读取' : '从第一份文件开始' }}</h3><p>上传团队资料，或为项目创建目录。</p><RouterLink :to="workspace.fileLink()" class="button secondary">前往文件管理</RouterLink></div><RouterLink v-for="item in files?.items" :key="item.id" :to="workspace.fileLink(item.kind === 'folder' ? item.id : undefined)" class="recent-row"><span class="file-icon" :class="{ folder: item.kind === 'folder' }"><Icon :name="item.kind" /></span><span class="grow"><strong>{{ item.name }}</strong><small>{{ item.kind === 'folder' ? '文件夹' : formatBytes(item.size) }}</small></span><small>{{ formatDate(item.updatedAt) }}</small></RouterLink></section><section class="panel"><div class="panel-header"><h2>更新制品</h2><RouterLink to="/artifacts" class="text-link">管理批次 <Icon name="chevron" :size="14" /></RouterLink></div><div v-if="!batches.length" class="empty-state"><Icon name="package" :size="38" /><h3>尚无更新批次</h3><p>导入制品清单，开始可靠的版本交付。</p></div><RouterLink v-for="batch in batches" :key="batch.id" :to="`/artifacts/${batch.id}`" class="recent-row"><span class="file-icon"><Icon name="package" /></span><span class="grow"><strong>{{ batch.revision ?? batch.externalRevision ?? batch.id.slice(0, 8) }}</strong><small>{{ Object.values(batch.target).join(' / ') }}</small></span><span class="badge" :class="batch.state">{{ stateLabel(batch.state) }}</span></RouterLink></section></div><div class="info-strip"><Icon name="info" :size="18" /><span>统计采集水位：{{ formatDate(metrics?.lastCollectedAt) }}。请求数包含 HEAD 与 Range，不代表完整下载次数。</span><button class="text-link" :disabled="busy" @click="load">刷新数据</button></div></template>
