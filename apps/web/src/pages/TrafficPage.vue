<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useSession } from '../stores/session';
import { useTask } from '../composables/task';
import { formatBytes, formatDate } from '../shared';
import type { MetricObject, MetricsSummary } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
defineOptions({ name: 'TrafficPage' });
const session = useSession();
const { busy, error, requestId, run } = useTask();
const summary = shallowRef<MetricsSummary>();
const objects = shallowRef<MetricObject[]>([]);
const truncated = ref(false);
const now = new Date();
const from = ref(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10));
const to = ref(now.toISOString().slice(0, 10));
const timezone = ref('Asia/Shanghai');
const binary = ref(false);
const status = ref('');
const method = ref('');
const interval = ref('day');
const scale = computed(() => Math.max(1, ...summary.value?.series.map(point => point.bodyBytes) ?? []));
const chart = computed(() => (summary.value?.series ?? []).filter(point => point.bodyBytes > 0).slice(-120));
function utcOffset(timeZone: string, date: string): string {
  const zone = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(`${date}T00:00:00Z`)).find(part => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /^GMT([+-])(\d{2}):?(\d{2})?$/.exec(zone);
  return match ? `${match[1]}${match[2]}:${match[3] ?? '00'}` : 'Z';
}
async function load(): Promise<void> {
  await run(async () => {
    const fromTime = new Date(`${from.value}T00:00:00${utcOffset(timezone.value, from.value)}`).getTime();
    const end = new Date(`${to.value}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 1);
    const endDate = end.toISOString().slice(0, 10);
    const toTime = new Date(`${endDate}T00:00:00${utcOffset(timezone.value, endDate)}`).getTime();
    const params = new URLSearchParams({ from: new Date(fromTime).toISOString(), to: new Date(toTime).toISOString(), tz: timezone.value, interval: interval.value });
    if (status.value) params.set('status', status.value);
    if (method.value) params.set('method', method.value);
    const [data, ranking] = await Promise.all([session.api<MetricsSummary>(`/metrics/summary?${params}`), session.api<{ items: MetricObject[]; truncated: boolean }>(`/metrics/objects?${params}`)]);
    summary.value = data; objects.value = ranking.items; truncated.value = ranking.truncated;
  });
}
function bytes(value: number | undefined): string { return formatBytes(value, binary.value); }
function barHeight(value: number): string { return `${Math.max(2, value / scale.value * 100)}%`; }
function chartLabel(value: string): string { return value.includes('T') ? new Date(value).toLocaleString('zh-CN', { timeZone: timezone.value, hour12: false }) : value; }
function csvCell(value: string | number | undefined): string {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
function exportCsv(): void {
  const rows = [['对象路径', '响应体 bytes', '含头 bytes', '请求数', '200', '206', '错误请求', '最近访问'], ...objects.value.map(item => [item.objectKey, item.bodyBytes, item.totalBytes, item.requests, item.success200, item.partial206, item.errors, item.lastAccessAt])];
  const url = URL.createObjectURL(new Blob(['\ufeff', rows.map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = `cloud-drive-traffic-${from.value}-${to.value}.csv`; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
onMounted(load);
</script>
<template><Feedback :error="error" :request-id="requestId" /><form class="filter-bar" @submit.prevent="load"><label>起始日期<input v-model="from" type="date" required /></label><label>结束日期<input v-model="to" type="date" required /></label><label>统计时区<select v-model="timezone"><option>Asia/Shanghai</option><option>UTC</option></select></label><label>单位<select v-model="binary"><option :value="false">GB / 十进制</option><option :value="true">GiB / 二进制</option></select></label><label>HTTP状态<select v-model="status"><option value="">全部状态</option><option>200</option><option>206</option><option>304</option><option>404</option><option>410</option><option>416</option><option>499</option><option>500</option><option>503</option></select></label><label>请求方法<select v-model="method"><option value="">GET + HEAD</option><option>GET</option><option>HEAD</option></select></label><label>聚合粒度<select v-model="interval"><option value="day">按日</option><option value="hour">按小时</option></select></label><button class="button primary" :disabled="busy">查询流量</button></form><div class="stat-grid traffic-stats"><section class="stat-card"><span class="stat-icon"><Icon name="chart" /></span><span>文件响应体发送量</span><strong>{{ bytes(summary?.bodyBytes) }}</strong><small>用户实际收到的文件字节</small></section><section class="stat-card"><span class="stat-icon blue"><Icon name="transfer" /></span><span>含 HTTP 头发送量</span><strong>{{ bytes(summary?.totalBytes) }}</strong><small>Nginx bytes_sent 口径</small></section><section class="stat-card"><span class="stat-icon amber"><Icon name="file" /></span><span>请求数</span><strong>{{ summary?.requests.toLocaleString() ?? '—' }}</strong><small>包含 HEAD、Range 与失败请求</small></section><section class="stat-card"><span class="stat-icon violet"><Icon name="info" /></span><span>服务商账单量</span><strong>未接入</strong><small>与服务商计费口径可能有差异</small></section></div><section class="panel"><div class="panel-header"><h2>响应体发送趋势</h2><small class="muted">{{ summary?.precision === 'hour' ? '按小时' : '按日' }} · 最近 {{ chart.length }} 个有流量的时间段</small></div><div v-if="chart.length" class="traffic-chart" role="img" aria-label="文件响应体发送量趋势柱状图"><div v-for="point in chart" :key="point.date" class="chart-column" :title="`${chartLabel(point.date)}：${bytes(point.bodyBytes)}`"><div class="chart-bar" :style="{ height: barHeight(point.bodyBytes) }"></div></div></div><div v-else class="empty-state"><Icon name="chart" :size="36" /><h3>{{ error ? '数据暂时无法读取' : '此时间范围尚无采集数据' }}</h3><p>数据来自 Nginx 访问日志，不以文件大小推算下载流量。</p></div><div class="panel-foot"><span v-for="entry in summary?.statuses" :key="entry.status" class="badge soft">HTTP {{ entry.status }} · {{ entry.requests }} 请求</span></div></section><section class="panel section-gap"><div class="panel-header"><h2>对象流量排行</h2><div class="toolbar-actions"><span class="muted">{{ truncated ? '前200项 · ' : '' }}按实际发送量排序</span><button v-if="session.isAdmin" class="button secondary" :disabled="!objects.length || busy" @click="exportCsv">导出当前排行 CSV</button></div></div><div class="table-scroll"><table><thead><tr><th>对象路径</th><th>响应体字节</th><th>请求数</th><th>200 / 206</th><th>错误率</th><th>最近访问</th></tr></thead><tbody><tr v-for="item in objects" :key="item.objectKey"><td class="break-all">{{ item.objectKey }}</td><td class="nowrap">{{ bytes(item.bodyBytes) }}</td><td>{{ item.requests }}</td><td>{{ item.success200 }} / {{ item.partial206 }}</td><td>{{ item.requests ? (item.errors / item.requests * 100).toFixed(1) : 0 }}%</td><td class="nowrap muted">{{ formatDate(item.lastAccessAt) }}</td></tr></tbody></table></div><div v-if="!objects.length" class="empty-state">暂无对象统计</div></section><div class="info-strip"><Icon name="info" :size="18" /><span>最后采集：{{ formatDate(summary?.lastCollectedAt) }}。未经可信标记的请求来源无法准确归因；Range 抽样与完整回读分别计入真实发送量。</span></div><div v-if="summary?.collector.warnings.length" class="feedback error"><p v-for="warning in summary.collector.warnings" :key="warning">{{ warning }}</p></div></template>
