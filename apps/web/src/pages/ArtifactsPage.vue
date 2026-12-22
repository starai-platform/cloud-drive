<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSession } from '../stores/session';
import { useTransfers, hashFile } from '../stores/transfers';
import { useTask } from '../composables/task';
import { json } from '../api';
import { formatBytes, formatDate, objectValue, stateLabel } from '../shared';
import type { ArtifactItem, Asset, Batch, Capabilities, Job } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
import Modal from '../components/Modal.vue';
import CopyUrl from '../components/CopyUrl.vue';
import WorkspaceAddresses from '../components/WorkspaceAddresses.vue';
defineOptions({ name: 'ArtifactsPage' });
const route = useRoute();
const router = useRouter();
const session = useSession();
const transfers = useTransfers();
const { busy, error, requestId, notice, run } = useTask();
const batches = shallowRef<Batch[]>([]);
const current = shallowRef<Batch>();
const assets = shallowRef<Asset[]>([]);
const capabilities = shallowRef<Capabilities>();
const modal = ref<'create' | 'verify' | 'protection' | 'retire' | ''>('');
const revision = ref('');
const edition = ref('general');
const platform = ref('win');
const version = ref('');
const arch = ref('x64');
const manifest = ref('');
const reason = ref('');
const verifyMode = ref('range');
const verifyingJob = shallowRef<Job>();
const retiring = shallowRef<Asset>();
const uploadItem = shallowRef<ArtifactItem>();
const input = ref<HTMLInputElement>();
const batchInput = ref<HTMLInputElement>();
const selectedFiles = shallowRef<File[]>([]);
const estimatedBytes = computed(() => current.value?.items?.filter(item => item.required).reduce((sum, item) => sum + (verifyMode.value === 'range' ? 1 : item.size), 0) ?? 0);
const roleNames: Record<string, string> = { 'ui-full': 'UI 完整包', 'ui-delta': 'UI 增量包', installer: '桌面安装器', 'app-zip': '应用 ZIP', blockmap: '差分索引', 'manual-installer': '手动安装包', 'historical-blockmap': '历史索引' };

async function fetchData(): Promise<void> {
  const [caps, list, assetList] = await Promise.all([session.api<Capabilities>('/capabilities'), session.api<{ items: Batch[] }>('/artifacts/batches'), session.api<{ items: Asset[] }>('/artifacts/assets')]);
  capabilities.value = caps; batches.value = list.items; assets.value = assetList.items;
  if (typeof route.params.id === 'string' && route.params.id) current.value = await session.api<Batch>(`/artifacts/batches/${route.params.id}`);
}
async function load(): Promise<void> { await run(fetchData); }
function close(): void { if (!busy.value) modal.value = ''; }
function openCreate(): void { modal.value = 'create'; }
function roleFor(file: File): string {
  if (file.name.endsWith('.blockmap')) return 'blockmap';
  if (file.name.endsWith('.exe')) return 'installer';
  if (file.name.endsWith('.dmg')) return 'manual-installer';
  if (file.name.startsWith('ui-')) return file.name.includes('delta') ? 'ui-delta' : 'ui-full';
  return 'app-zip';
}
function chooseBatchFiles(): void { batchInput.value?.click(); }
async function batchFilesPicked(event: Event): Promise<void> {
  const inputElement = event.target as HTMLInputElement;
  const files = Array.from(inputElement.files ?? []);
  if (!files.length) return;
  await run(async () => {
    const items: ArtifactItem[] = [];
    for (const file of files) items.push({ objectKey: `${edition.value}/${platform.value}/${file.name}`, role: roleFor(file), size: file.size, sha256: await hashFile(file), required: true });
    manifest.value = JSON.stringify(items, null, 2);
    selectedFiles.value = files;
    notice.value = '已读取原始文件并计算摘要，创建批次后会自动加入上传队列。';
  });
  inputElement.value = '';
}
function parseItems(): ArtifactItem[] {
  const parsed: unknown = JSON.parse(manifest.value);
  const source = Array.isArray(parsed) ? parsed : objectValue(parsed).items;
  if (!Array.isArray(source) || !source.length || source.length > 200) throw new Error('清单需要包含 1–200 个制品条目');
  return source.map(entry => {
    const item = objectValue(entry);
    if (typeof item.objectKey !== 'string' || typeof item.role !== 'string' || typeof item.size !== 'number' || typeof item.sha256 !== 'string') throw new Error('每个条目必须包含 objectKey、role、size 和 sha256');
    return { objectKey: item.objectKey, role: item.role, size: item.size, sha256: item.sha256, required: item.required !== false, ...(typeof item.sha512 === 'string' ? { sha512: item.sha512 } : {}) };
  });
}
async function create(): Promise<void> {
  const saved = await run(async () => {
    const items = parseItems();
    const created = await session.api<Batch>('/artifacts/batches', { method: 'POST', body: json({ revision: revision.value, target: { edition: edition.value, platform: platform.value, version: version.value, arch: arch.value }, items }) });
    for (const file of selectedFiles.value) {
      const item = items.find(entry => entry.objectKey === `${edition.value}/${platform.value}/${file.name}`);
      if (item) await transfers.addArtifact(file, created.id, item);
    }
    modal.value = ''; await router.push(`/artifacts/${created.id}`);
  });
  if (saved) modal.value = '';
}
function selectFile(item: ArtifactItem): void { uploadItem.value = item; input.value?.click(); }
async function filePicked(event: Event): Promise<void> {
  const element = event.target as HTMLInputElement;
  const file = element.files?.[0];
  if (file && uploadItem.value && current.value) await run(async () => { await transfers.addArtifact(file, current.value!.id, uploadItem.value!); notice.value = '制品已加入上传队列，完成后会自动更新列表。'; });
  element.value = '';
}
async function verify(mode?: string): Promise<void> {
  if (!current.value) return;
  const saved = await run(async () => {
    const result = await session.api<{ jobId: string }>(`/artifacts/batches/${current.value!.id}/verify`, { method: 'POST', body: json({ mode: mode ?? verifyMode.value }) });
    verifyingJob.value = { id: result.jobId, state: 'queued', type: 'verify' };
    notice.value = `校验任务已提交，可点击“刷新校验状态”查看进度。`;
    await fetchData();
  });
  if (saved) modal.value = '';
}
async function refreshJob(): Promise<void> {
  if (!verifyingJob.value) return;
  await run(async () => { verifyingJob.value = await session.api<Job>(`/jobs/${verifyingJob.value!.id}`); await fetchData(); if (verifyingJob.value.state === 'failed') throw new Error(`校验失败：${verifyingJob.value.errorCode ?? '请检查文件清单'}`); });
}
function openProtection(): void { reason.value = ''; modal.value = 'protection'; }
async function protection(): Promise<void> {
  if (!current.value) return;
  const saved = await run(async () => { await session.api(`/artifacts/batches/${current.value!.id}/protection`, { method: 'PUT', body: json({ protected: !current.value!.protected, reason: reason.value }) }); await fetchData(); notice.value = '批次保护状态已更新'; });
  if (saved) modal.value = '';
}
function openRetire(asset: Asset): void { retiring.value = asset; reason.value = ''; modal.value = 'retire'; }
async function retire(): Promise<void> {
  if (!retiring.value) return;
  const saved = await run(async () => { await session.api(`/artifacts/assets/${retiring.value!.id}/retire`, { method: 'POST', body: json({ reason: reason.value }) }); await fetchData(); notice.value = '公开路径已退役，将返回 410；路径墓碑永久保留。'; });
  if (saved) modal.value = '';
}
async function restore(asset: Asset): Promise<void> { await run(async () => { await session.api(`/artifacts/assets/${asset.id}/restore`, { method: 'POST', body: '{}' }); await fetchData(); notice.value = '原内容已恢复，公开路径绑定保持一致。'; }); }
function publicUrl(key: string): string { return capabilities.value ? `${capabilities.value.downloadOrigin}/${key}` : ''; }
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => transfers.metadataVersion, () => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { void fetchData().catch(() => { error.value = '制品列表同步失败，请点击刷新重试'; }); }, 200);
});
onMounted(load);
onBeforeUnmount(() => clearTimeout(refreshTimer));
</script>
<template><Feedback :error="modal ? '' : error" :request-id="requestId" :notice="notice" /><WorkspaceAddresses /><div v-if="current" class="breadcrumb"><RouterLink to="/artifacts">全部批次</RouterLink><Icon name="chevron" :size="15" />{{ current.revision ?? current.externalRevision }}</div><div class="section-toolbar"><div><h2>{{ current ? `${current.revision ?? current.externalRevision}` : '制品批次' }}</h2><p v-if="current" class="muted">{{ Object.values(current.target).join(' / ') }} · {{ formatDate(current.createdAt) }}</p><p v-else class="muted">制品就绪仅表示文件可用，设备更新由版本后台发布。</p></div><div class="toolbar-actions"><button class="button secondary" :disabled="busy" @click="load"><Icon name="refresh" :size="16" />刷新</button><template v-if="current"><span class="badge" :class="current.state">{{ stateLabel(current.state) }}</span><button v-if="session.isAdmin" class="button secondary" :disabled="busy" @click="openProtection"><Icon name="shield" :size="16" />{{ current.protected ? '已保护' : '未保护' }}</button><template v-if="session.canWrite"><button class="button secondary" :disabled="busy" @click="verify('local')">本地摘要校验</button><button class="button primary" :disabled="busy" @click="modal = 'verify'">公开 URL 校验</button></template></template><button v-else-if="session.canWrite" class="button primary" @click="openCreate"><Icon name="plus" :size="16" />创建批次</button></div></div><div v-if="verifyingJob" class="info-strip"><Icon name="info" :size="18" /><span>校验任务：{{ stateLabel(verifyingJob.state) }}</span><button class="text-link" :disabled="busy" @click="refreshJob">刷新校验状态</button></div><template v-if="current"><div v-if="current.state === 'ready'" class="feedback success">文件就绪，可回到版本后台审核发布。此站点不会自动激活客户端更新。</div><section class="panel"><div class="table-scroll"><table><thead><tr><th>必需文件 / 公开路径</th><th>角色</th><th>大小</th><th>存储状态</th><th class="align-right">操作</th></tr></thead><tbody><tr v-for="item in current.items" :key="item.objectKey"><td><div class="artifact-key"><Icon name="package" :size="18" /><strong>{{ item.objectKey }}</strong><span v-if="item.required" class="badge soft">必需</span></div><CopyUrl class="artifact-url" :url="publicUrl(item.objectKey)" :label="item.objectKey + ' 的公开URL'" compact /><code class="hash-line">{{ item.sha256 }}</code></td><td class="nowrap muted">{{ roleNames[item.role] ?? item.role }}</td><td class="nowrap">{{ formatBytes(item.size) }}</td><td><span class="badge" :class="item.state === 'stored' ? 'ready' : 'draft'">{{ item.state === 'stored' ? '摘要匹配 · 已落盘' : item.state === 'mismatch' ? '内容不匹配' : '缺失' }}</span></td><td><div class="row-actions"><button v-if="session.canWrite && item.state !== 'stored'" class="button secondary" :disabled="busy" @click="selectFile(item)">上传</button></div></td></tr></tbody></table></div></section></template><section v-else class="panel"><div class="table-scroll"><table><thead><tr><th>修订 / 版本</th><th>品牌与平台</th><th>状态</th><th>保护</th><th>创建时间</th><th></th></tr></thead><tbody><tr v-for="batch in batches" :key="batch.id"><td><RouterLink :to="`/artifacts/${batch.id}`" class="file-name"><span class="file-icon"><Icon name="package" /></span>{{ batch.revision ?? batch.externalRevision }}</RouterLink></td><td>{{ Object.values(batch.target).join(' / ') }}</td><td><span class="badge" :class="batch.state">{{ stateLabel(batch.state) }}</span></td><td><span class="muted">{{ batch.protected ? '保护中' : '未保护' }}</span></td><td class="muted">{{ formatDate(batch.createdAt) }}</td><td><RouterLink :to="`/artifacts/${batch.id}`" class="text-link">查看清单</RouterLink></td></tr></tbody></table></div><div v-if="!batches.length" class="empty-state large"><Icon name="package" :size="44" /><h3>{{ busy ? '正在读取…' : error ? '制品暂时无法读取' : '创建第一个更新批次' }}</h3><p>导入完整摘要清单，或选择本地制品自动计算摘要。</p></div></section><section class="panel section-gap"><div class="panel-header"><h2>公开路径</h2><span class="muted">公开 key 永久绑定原始内容</span></div><div class="table-scroll"><table><thead><tr><th>对象路径</th><th>大小</th><th>状态</th><th class="align-right">操作</th></tr></thead><tbody><tr v-for="asset in assets" :key="asset.id"><td><span class="break-all">{{ asset.objectKey }}</span><CopyUrl class="artifact-url" :url="publicUrl(asset.objectKey)" :label="asset.objectKey + ' 的公开URL'" compact /></td><td class="nowrap">{{ formatBytes(asset.size) }}</td><td><span class="badge" :class="asset.state">{{ stateLabel(asset.state) }}</span></td><td><div class="row-actions"><button v-if="session.isAdmin && asset.state === 'ready'" class="text-link danger-text" @click="openRetire(asset)">退役</button><button v-if="session.isAdmin && asset.state === 'retired'" class="text-link" :disabled="busy" @click="restore(asset)">恢复原内容</button></div></td></tr></tbody></table></div><div v-if="!assets.length" class="empty-state">暂无公开路径，私有文件不会自动公开。</div></section><input ref="input" class="visually-hidden" type="file" @change="filePicked" /><input ref="batchInput" class="visually-hidden" type="file" multiple accept=".exe,.zip,.dmg,.blockmap" @change="batchFilesPicked" /><Modal :open="modal === 'create'" title="创建更新制品批次" @close="close"><form @submit.prevent="create"><Feedback :error="error" :request-id="requestId" /><div class="form-grid"><label>品牌<select v-model="edition" :disabled="busy"><option v-for="value in capabilities?.artifactEditions" :key="value">{{ value }}</option></select></label><label>平台<select v-model="platform" :disabled="busy"><option v-for="value in capabilities?.artifactPlatforms" :key="value">{{ value }}</option></select></label><label>修订号<input v-model="revision" required placeholder="构建批次修订号" /></label><label>版本<input v-model="version" placeholder="版本号" /></label><label>架构<select v-model="arch"><option>x64</option><option>arm64</option></select></label></div><button type="button" class="button secondary" :disabled="busy" @click="chooseBatchFiles"><Icon name="upload" :size="16" />{{ busy ? '正在计算摘要…' : '选择本地制品并生成清单' }}</button><label>制品清单 JSON<textarea v-model="manifest" rows="9" required spellcheck="false" placeholder='[{"objectKey":"general/win/文件名.zip","role":"ui-full","size":字节数,"sha256":"完整摘要","required":true}]'></textarea></label><p class="form-footnote">粘贴 API 规范的 items 数组或包含 items 的批次 JSON。桌面安装器需同时包含对应 blockmap。创建后公开路径不可改名或覆盖。</p><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy">创建批次</button></div></form></Modal><Modal :open="modal === 'verify'" title="公开 URL 校验" @close="close"><Feedback :error="error" :request-id="requestId" /><p>校验来源：<code class="break-all">{{ capabilities?.downloadOrigin }}</code></p><label>校验模式<select v-model="verifyMode"><option value="range">Range 单字节抽样</option><option value="full">完整回读与摘要校验</option></select></label><div class="info-strip"><Icon name="info" :size="18" /><span>预计文件响应体发送量：<strong>{{ formatBytes(estimatedBytes) }}</strong>。{{ verifyMode === 'range' ? '抽样不替代完整摘要验证。' : '完整回读消耗 VPS 出口流量。' }}</span></div><div class="modal-actions"><button class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy" @click="verify()">开始校验</button></div></Modal><Modal :open="modal === 'protection'" :title="current?.protected ? '解除批次保护' : '保护批次'" @close="close"><form @submit.prevent="protection"><Feedback :error="error" :request-id="requestId" /><p>当前稳定版、回退基线及历史 blockmap 应保持保护。</p><label>操作理由<input v-model="reason" required minlength="3" /></label><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy">保存保护状态</button></div></form></Modal><Modal :open="modal === 'retire'" title="退役公开下载路径" @close="close"><form @submit.prevent="retire"><Feedback :error="error" :request-id="requestId" /><p class="break-all"><strong>{{ retiring?.objectKey }}</strong></p><p>此路径会返回 410，永久保留占用记录。已被浏览器或 CDN 缓存的内容仍可能可用。受保护批次引用会阻止退役。</p><label>退役理由<input v-model="reason" required minlength="3" /></label><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button danger" :disabled="busy">退役此路径</button></div></form></Modal></template>
