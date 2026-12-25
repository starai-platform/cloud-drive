<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { useSession } from '../stores/session';
import { useWorkspace } from '../stores/workspace';
import { useTask } from '../composables/task';
import { json } from '../api';
import { formatDate } from '../shared';
import type { CreatedDownloadToken, DownloadToken, Workspace } from '../types';
import Feedback from './Feedback.vue';
import Modal from './Modal.vue';
import CopyUrl from './CopyUrl.vue';

defineOptions({ name: 'WorkspaceDownloadSettings' });
const session = useSession();
const workspace = useWorkspace();
const { busy, error, requestId, notice, run } = useTask();
const mode = ref<'policy' | 'tokens' | ''>('');
const editing = shallowRef<Workspace>();
const visibility = ref<'public' | 'private'>('private');
const slug = ref('');
const rateKiB = ref(0);
const blockedIps = ref('');
const tokens = shallowRef<DownloadToken[]>([]);
const created = shallowRef<CreatedDownloadToken>();
const label = ref('');
const days = ref(7);
const activeTokens = computed(() => tokens.value.filter(token => token.active));
function tokenState(token: DownloadToken): string { return token.revokedAt ? '已撤销' : Date.parse(token.expiresAt) <= Date.now() ? '已到期' : token.active ? '有效' : '已失效'; }

function openPolicy(): void {
  const current = workspace.current;
  if (!current) return;
  editing.value = current;
  visibility.value = current.visibility;
  slug.value = current.slug;
  rateKiB.value = current.downloadRateLimit / 1024;
  blockedIps.value = current.blockedIps.join('\n');
  error.value = ''; notice.value = ''; mode.value = 'policy';
}
function close(): void { if (!busy.value) { mode.value = ''; created.value = undefined; } }
async function savePolicy(): Promise<void> {
  const current = editing.value;
  if (!current) return;
  const saved = await run(async () => {
    await workspace.updatePolicy(current.id, { visibility: visibility.value, slug: slug.value, downloadRateLimit: Math.round(rateKiB.value * 1024), blockedIps: blockedIps.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) }, current.revision);
  });
  if (saved) mode.value = '';
}
async function fetchTokens(): Promise<void> {
  if (!editing.value) return;
  tokens.value = (await session.api<{items: DownloadToken[]}>(`/workspaces/${encodeURIComponent(editing.value.id)}/download-tokens`)).items;
}
async function openTokens(): Promise<void> {
  editing.value = workspace.current;
  created.value = undefined; label.value = ''; days.value = 7; notice.value = ''; mode.value = 'tokens';
  await run(fetchTokens);
}
async function createToken(): Promise<void> {
  if (!editing.value) return;
  await run(async () => {
    created.value = await session.api<CreatedDownloadToken>(`/workspaces/${encodeURIComponent(editing.value!.id)}/download-tokens`, { method: 'POST', body: json({ label: label.value || '空间下载', expiresInSeconds: days.value * 86400 }) });
    label.value = ''; await fetchTokens();
  });
}
function hideCreated(): void { created.value = undefined; }
async function revoke(token: DownloadToken): Promise<void> {
  if (!editing.value) return;
  await run(async () => {
    await session.api(`/workspaces/${encodeURIComponent(editing.value!.id)}/download-tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
    if (created.value?.id === token.id) created.value = undefined;
    await fetchTokens(); notice.value = '下载令牌已撤销，新下载请求立即失效。';
  });
}
</script>
<template>
  <div class="workspace-download-actions"><button v-if="session.canWrite" class="text-link" :disabled="!workspace.current" @click="openPolicy">下载设置</button><button class="text-link" :disabled="!workspace.current" @click="openTokens">下载令牌</button></div>
  <Modal :open="mode === 'policy'" title="空间下载设置" @close="close"><form @submit.prevent="savePolicy"><Feedback :error="error" :request-id="requestId" /><p><strong>{{ editing?.name }}</strong></p><label>下载可见性<select v-model="visibility"><option value="private">私有 · 下载需要令牌</option><option value="public">公开 · 文件可匿名下载</option></select></label><div v-if="visibility !== editing?.visibility" class="feedback" :class="visibility === 'public' ? 'error' : 'success'">{{ visibility === 'public' ? '保存后空间中的全部现有文件可通过下载地址匿名访问。' : '保存后新下载请求需要有效下载令牌。' }} 可见性变更会使已有下载令牌失效，已发出的字节无法收回。</div><label>下载地址标识（slug）<input v-model="slug" required maxlength="180" autocomplete="off" /></label><p class="form-footnote">组成 /d/地址标识/目录/文件名。更改标识会改变下载 URL；改名不会自动修改标识。</p><label>每连接下载限速（KiB/s）<input v-model.number="rateKiB" type="number" min="0" step="0.001" required /></label><p class="form-footnote">1 KiB = 1024 bytes，0 表示不限速。此值限制每个连接，多个连接分别计速。</p><div v-if="workspace.capabilities?.clientIpStatus === 'unverified-proxy'" class="feedback error">当前代理尚未配置可信访客 IP。启用非空黑名单会暂停文件下载，请先由部署管理员配置可信回源和访客 IP 还原。清空名单可恢复默认下载策略。</div><label>IP 黑名单（每行一个 IP 或 CIDR）<textarea v-model="blockedIps" rows="5" spellcheck="false" placeholder="默认空，允许所有 IP&#10;例如 192.0.2.1 或 2001:db8::/32"></textarea></label><p class="form-footnote">限速与 IP 黑名单作用于新的文件下载请求。空间的管理页面仍要求团队账号登录，下载根地址不提供目录列表。</p><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy">保存下载设置</button></div></form></Modal>
  <Modal :open="mode === 'tokens'" title="空间下载令牌" @close="close"><div class="download-tokens-body"><Feedback :error="error" :request-id="requestId" :notice="notice" /><p><strong>{{ editing?.name }}</strong> · {{ session.canWrite ? '空间内全部令牌' : '我创建的文件令牌' }}</p><p class="form-footnote">下载令牌仅授权下载。私有文件列表中的复制操作会创建单文件24小时令牌。撤销、到期或切换空间可见性后，新请求失效。</p><div v-if="created" class="issued-download-token"><h3>请保存下载令牌</h3><p>明文仅显示本次，关闭后不可找回。有效至 {{ formatDate(created.expiresAt) }}。</p><code class="secret-box break-all">{{ created.token }}</code><CopyUrl :url="created.url" label="空间下载令牌地址" /><p class="form-footnote">空间级令牌不提供目录列表。请在下载根前缀后拼接已知文件相对路径，并保留 token 查询参数。</p><button class="text-link" @click="hideCreated">已保存，隐藏明文</button></div><form v-if="session.canWrite && !created" class="download-token-form" @submit.prevent="createToken"><label>令牌标签<input v-model="label" maxlength="100" placeholder="例如 自动下载任务" /></label><label>有效期（天）<input v-model.number="days" type="number" min="1" max="30" required /></label><button class="button secondary" :disabled="busy">创建空间下载令牌</button></form><p class="muted">{{ activeTokens.length }} 个未到期且未撤销令牌</p><div class="table-scroll"><table><thead><tr><th>标签 / 范围</th><th>到期 / 状态</th><th>操作</th></tr></thead><tbody><tr v-for="token in tokens" :key="token.id"><td><strong>{{ token.label || '文件分享' }}</strong><small class="hash-line">{{ token.nodeId ? '单文件 · ' + token.nodeId : '整个空间' }}</small></td><td class="nowrap"><small>{{ formatDate(token.expiresAt) }}</small><span class="badge" :class="token.active ? 'ready' : 'retired'">{{ tokenState(token) }}</span></td><td><button v-if="!token.revokedAt" class="text-link danger-text" :disabled="busy" @click="revoke(token)">撤销</button></td></tr></tbody></table></div><p v-if="!tokens.length" class="empty-state">暂无下载令牌</p><div class="modal-actions"><button class="button secondary" :disabled="busy" @click="openTokens">刷新列表</button><button class="button primary" :disabled="busy" @click="close">关闭</button></div></div></Modal>
</template>


