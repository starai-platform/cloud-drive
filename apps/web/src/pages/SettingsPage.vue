<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { useClipboard } from '@vueuse/core';
import { useSession } from '../stores/session';
import { useTask } from '../composables/task';
import { json } from '../api';
import { formatBytes, formatDate, roleLabel, stateLabel } from '../shared';
import type { Capabilities, Job, MaintenanceStatus, Role, Token, User } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
import Modal from '../components/Modal.vue';
defineOptions({ name: 'SettingsPage' });
interface RuntimeSettings { revision: number; values: { minFreeDiskBytes: number; minFreeDiskPercent: number; trashRetentionDays: number; monthlyTransferBudgetBytes: number }; adminOrigin: string; downloadOrigin: string }
const session = useSession();
const router = useRouter();
const { copy } = useClipboard();
const { busy, error, requestId, notice, run } = useTask();
const settings = shallowRef<RuntimeSettings>();
const status = shallowRef<MaintenanceStatus>();
const capabilities = shallowRef<Capabilities>();
const users = shallowRef<User[]>([]);
const tokens = shallowRef<Token[]>([]);
const backupJob = shallowRef<Job>();
const modal = ref<'user' | 'token' | 'secret' | 'revoke' | ''>('');
const editingUser = shallowRef<User>();
const revokingToken = shallowRef<Token>();
const username = ref('');
const password = ref('');
const role = ref<Role>('viewer');
const disabled = ref(false);
const tokenLabel = ref('');
const tokenScopes = shallowRef<string[]>(['artifact:write']);
const tokenPrefix = ref('general/win/');
const tokenDays = ref(30);
const tokenSecret = ref('');
const minimumGiB = ref(10);
const minimumPercent = ref(10);
const trashDays = ref(30);
const budgetGB = ref(0);
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const prefixes = computed(() => capabilities.value?.artifactEditions.flatMap(edition => capabilities.value!.artifactPlatforms.map(platform => `${edition}/${platform}/`)) ?? []);
const scopes = [{ value: 'artifact:write', label: '上传更新制品' }, { value: 'artifact:read', label: '读取制品元数据' }, { value: 'file:read', label: '读取私有文件' }, { value: 'file:write', label: '上传私有文件' }];

async function fetchData(): Promise<void> {
  const [maintenance, caps] = await Promise.all([session.api<MaintenanceStatus>('/maintenance/status'), session.api<Capabilities>('/capabilities')]);
  status.value = maintenance; capabilities.value = caps;
  if (!session.isAdmin) return;
  const [runtime, userList, tokenList] = await Promise.all([session.api<RuntimeSettings>('/settings'), session.api<{items: User[]}>('/users'), session.api<{items: Token[]}>('/tokens')]);
  settings.value = runtime; users.value = userList.items; tokens.value = tokenList.items;
  minimumGiB.value = runtime.values.minFreeDiskBytes / 1024 ** 3;
  minimumPercent.value = runtime.values.minFreeDiskPercent;
  trashDays.value = runtime.values.trashRetentionDays;
  budgetGB.value = runtime.values.monthlyTransferBudgetBytes / 1e9;
}
async function load(): Promise<void> { await run(fetchData); }
function close(): void { if (busy.value) return; modal.value = ''; tokenSecret.value = ''; password.value = ''; }
function createUser(): void { editingUser.value = undefined; username.value = ''; password.value = ''; role.value = 'viewer'; disabled.value = false; modal.value = 'user'; }
function editUser(user: User): void { editingUser.value = user; username.value = user.username; role.value = user.role; disabled.value = !!user.disabledAt; modal.value = 'user'; }
async function saveUser(): Promise<void> {
  const saved = await run(async () => {
    if (editingUser.value) await session.api(`/users/${editingUser.value.id}`, { method: 'PATCH', body: json({ role: role.value, disabled: disabled.value }) });
    else await session.api('/users', { method: 'POST', body: json({ username: username.value, password: password.value, role: role.value }) });
    password.value = ''; await fetchData(); notice.value = '团队账号已更新';
  });
  if (saved) modal.value = '';
}
function openToken(): void { tokenLabel.value = ''; tokenScopes.value = ['artifact:write']; tokenDays.value = 30; modal.value = 'token'; }
function toggleScope(scope: string): void { tokenScopes.value = tokenScopes.value.includes(scope) ? tokenScopes.value.filter(value => value !== scope) : [...tokenScopes.value, scope]; }
async function createToken(): Promise<void> {
  await run(async () => {
    const result = await session.api<{token: string}>('/tokens', { method: 'POST', body: json({ label: tokenLabel.value, scopes: tokenScopes.value, prefixes: [tokenPrefix.value], expiresAt: new Date(Date.now() + tokenDays.value * 86400000).toISOString() }) });
    tokenSecret.value = result.token; modal.value = 'secret';
    tokens.value = (await session.api<{items: Token[]}>('/tokens')).items;
  });
}
async function copySecret(): Promise<void> { await run(async () => { await copy(tokenSecret.value); notice.value = '令牌已复制，请保存在受保护的凭据位置。'; }); }
function confirmRevoke(token: Token): void { revokingToken.value = token; modal.value = 'revoke'; }
async function revoke(): Promise<void> {
  if (!revokingToken.value) return;
  const saved = await run(async () => { await session.api(`/tokens/${revokingToken.value!.id}`, { method: 'DELETE' }); tokens.value = (await session.api<{items: Token[]}>('/tokens')).items; notice.value = '服务令牌已吊销'; });
  if (saved) modal.value = '';
}
async function saveSettings(): Promise<void> {
  if (!settings.value) return;
  await run(async () => {
    await session.api('/settings', { method: 'PUT', body: json({ expectedRevision: settings.value!.revision, values: { minFreeDiskBytes: Math.round(minimumGiB.value * 1024 ** 3), minFreeDiskPercent: minimumPercent.value, trashRetentionDays: trashDays.value, monthlyTransferBudgetBytes: Math.round(budgetGB.value * 1e9) } }) });
    await fetchData(); notice.value = '存储与流量阈值已保存';
  });
}
async function changePassword(): Promise<void> {
  await run(async () => {
    if (newPassword.value !== confirmPassword.value) throw new Error('两次输入的新密码不一致');
    await session.api('/auth/password', { method: 'PUT', body: json({ currentPassword: currentPassword.value, newPassword: newPassword.value }) });
    currentPassword.value = ''; newPassword.value = ''; confirmPassword.value = ''; session.current = null; await router.push('/login');
  });
}
async function backup(): Promise<void> {
  await run(async () => { const result = await session.api<{jobId: string}>('/maintenance/backups', { method: 'POST', body: '{}' }); backupJob.value = { id: result.jobId, type: 'backup', state: 'queued' }; notice.value = '一致备份任务已提交'; });
}
async function refreshBackup(): Promise<void> {
  if (!backupJob.value) return;
  await run(async () => { backupJob.value = await session.api<Job>(`/jobs/${backupJob.value!.id}`); status.value = await session.api<MaintenanceStatus>('/maintenance/status'); if (backupJob.value.state === 'failed') throw new Error(`备份失败：${backupJob.value.errorCode ?? '请查看服务日志'}`); });
}
onMounted(load);
</script>
<template><Feedback :error="modal ? '' : error" :request-id="requestId" :notice="notice" /><div class="settings-columns"><div><section class="panel"><div class="panel-header"><h2>我的账号</h2><span class="badge ready">{{ roleLabel(session.current?.user.role ?? '') }}</span></div><div class="panel-body"><p class="muted">当前账号 <strong>{{ session.current?.user.username }}</strong></p><form @submit.prevent="changePassword"><label>当前密码<input v-model="currentPassword" type="password" autocomplete="current-password" required /></label><div class="form-grid"><label>新密码<input v-model="newPassword" type="password" autocomplete="new-password" required minlength="12" /></label><label>确认新密码<input v-model="confirmPassword" type="password" autocomplete="new-password" required minlength="12" /></label></div><p class="form-footnote">至少 12 个字符。修改后撤销已有会话与服务令牌，需要重新登录。</p><button class="button secondary" :disabled="busy">修改密码</button></form></div></section><section v-if="session.isAdmin" class="panel section-gap"><div class="panel-header"><h2>存储与流量阈值</h2><small class="muted">配置版本 {{ settings?.revision ?? '—' }}</small></div><form class="panel-body" @submit.prevent="saveSettings"><div class="form-grid"><label>最低可用磁盘（GiB）<input v-model.number="minimumGiB" type="number" min="0" step="0.1" required /></label><label>最低可用磁盘（%）<input v-model.number="minimumPercent" type="number" min="0" max="90" required /></label><label>回收站保留（天）<input v-model.number="trashDays" type="number" min="1" max="3650" required /></label><label>月流量预算（GB）<input v-model.number="budgetGB" type="number" min="0" step="0.1" required /></label></div><p class="form-footnote">磁盘保护线取固定值和百分比中的较大者。预算为 0 表示尚未配置。</p><button class="button primary" :disabled="busy || !settings">保存设置</button></form></section></div><div><section class="panel"><div class="panel-header"><h2>空间状态</h2><button class="icon-button" :disabled="busy" aria-label="刷新空间状态" @click="load"><Icon name="refresh" :size="17" /></button></div><div class="panel-body detail-list"><label>可用磁盘<strong>{{ formatBytes(status?.disk.freeBytes) }} / {{ formatBytes(status?.disk.totalBytes) }}</strong></label><label>上传预留空间<strong>{{ formatBytes(status?.disk.reservedBytes) }}</strong></label><label>存储保护线<strong>{{ formatBytes(status?.disk.thresholdBytes) }}</strong></label><span v-if="status?.disk.lowSpace" class="badge failed">磁盘可用空间低于保护线</span><label>单文件上限<strong>{{ formatBytes(capabilities?.maxUploadBytes) }}</strong></label><label>分片 / 上传并发<strong>{{ formatBytes(capabilities?.chunkSize) }} / {{ capabilities?.maxConcurrency ?? '—' }}</strong></label></div></section><section v-if="session.isAdmin" class="panel section-gap"><div class="panel-header"><h2>一致备份</h2><Icon name="shield" :size="18" /></div><div class="panel-body"><p>最近完成：{{ formatDate(status?.lastBackup?.completedAt) }}</p><p v-if="status?.backupOverdue" class="danger-text">尚未完成近期备份，请及时创建并保留异机副本。</p><p class="form-footnote">备份包含 SQLite 一致快照与引用文件；本机副本仍需要异机保存。恢复演练通过服务器 CLI 在独立目录执行。</p><button class="button secondary" :disabled="busy" @click="backup">创建一致备份</button><p v-if="backupJob" class="form-footnote">任务状态：{{ stateLabel(backupJob.state) }} <button class="text-link" :disabled="busy" @click="refreshBackup">刷新状态</button></p></div></section><section v-if="settings" class="panel section-gap"><div class="panel-header"><h2>下载来源</h2><Icon name="package" :size="18" /></div><div class="panel-body"><code class="break-all">{{ settings.downloadOrigin }}</code><p class="form-footnote">来源由服务器配置。此值仅用于云盘下载和校验，不会更改客户端版本后台的线上默认地址。</p></div></section></div></div><template v-if="session.isAdmin"><section class="panel section-gap"><div class="panel-header"><h2>团队账号</h2><button class="button secondary" :disabled="busy" @click="createUser"><Icon name="plus" :size="16" />创建账号</button></div><div class="table-scroll"><table><thead><tr><th>账号</th><th>角色</th><th>状态</th><th>创建时间</th><th class="align-right">操作</th></tr></thead><tbody><tr v-for="user in users" :key="user.id"><td><strong>{{ user.username }}</strong><span v-if="user.id === session.current?.user.id" class="badge soft">我</span></td><td>{{ roleLabel(user.role) }}</td><td><span class="badge" :class="user.disabledAt ? 'failed' : 'ready'">{{ user.disabledAt ? '已停用' : '启用中' }}</span></td><td class="muted">{{ formatDate(user.createdAt) }}</td><td class="align-right"><button class="text-link" :disabled="busy" @click="editUser(user)">编辑权限</button></td></tr></tbody></table></div></section><section class="panel section-gap"><div class="panel-header"><div><h2>服务令牌</h2><p class="muted">为发布脚本分配最小权限与制品路径前缀。</p></div><button class="button secondary" :disabled="busy" @click="openToken"><Icon name="plus" :size="16" />创建令牌</button></div><div class="table-scroll"><table><thead><tr><th>标签</th><th>权限 / 路径</th><th>到期时间</th><th>状态</th><th class="align-right">操作</th></tr></thead><tbody><tr v-for="token in tokens" :key="token.id"><td><strong>{{ token.label }}</strong><code class="hash-line">{{ token.displayPrefix }}…</code></td><td>{{ token.scopes.join(', ') }}<code class="hash-line">{{ token.prefixes.join(', ') }}</code></td><td class="nowrap muted">{{ formatDate(token.expiresAt) }}</td><td><span class="badge" :class="token.revokedAt ? 'retired' : 'ready'">{{ token.revokedAt ? '已吊销' : '有效' }}</span></td><td class="align-right"><button v-if="!token.revokedAt" class="text-link danger-text" :disabled="busy" @click="confirmRevoke(token)">吊销</button></td></tr></tbody></table></div><div v-if="!tokens.length" class="empty-state">暂无服务令牌。明文只会在创建成功时显示一次。</div></section></template><Modal :open="modal === 'user'" :title="editingUser ? '编辑团队账号' : '创建团队账号'" @close="close"><form @submit.prevent="saveUser"><Feedback :error="error" :request-id="requestId" /><label>账号<input v-model="username" :disabled="!!editingUser" required minlength="3" maxlength="64" autocomplete="off" /></label><label v-if="!editingUser">初始密码<input v-model="password" type="password" autocomplete="new-password" required minlength="12" /></label><label>角色<select v-model="role"><option value="viewer">查看者 · 只读</option><option value="maintainer">维护者 · 文件与制品</option><option value="admin">管理员 · 完整管理</option></select></label><label v-if="editingUser" class="checkbox-label"><input v-model="disabled" type="checkbox" />停用账号并撤销会话</label><p class="form-footnote">空间内文件由团队共享。最后一个启用的管理员受保护。</p><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy">保存账号</button></div></form></Modal><Modal :open="modal === 'token'" title="创建服务令牌" @close="close"><form @submit.prevent="createToken"><Feedback :error="error" :request-id="requestId" /><label>标签<input v-model="tokenLabel" placeholder="例如 Windows 发布机" required maxlength="100" /></label><fieldset><legend>允许的能力</legend><label v-for="scope in scopes" :key="scope.value" class="checkbox-label"><input type="checkbox" :checked="tokenScopes.includes(scope.value)" @change="toggleScope(scope.value)" />{{ scope.label }}</label></fieldset><label>品牌 / 平台路径<select v-model="tokenPrefix"><option v-for="prefix in prefixes" :key="prefix">{{ prefix }}</option></select></label><label>有效期（天）<input v-model.number="tokenDays" type="number" min="1" max="365" required /></label><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy || !tokenScopes.length">创建并显示令牌</button></div></form></Modal><Modal :open="modal === 'secret'" title="请保存服务令牌" @close="close"><Feedback :error="error" :request-id="requestId" /><p>明文只显示这一次。关闭或刷新后无法找回，可在需要时吊销并重新创建。</p><code class="secret-box break-all">{{ tokenSecret }}</code><div class="modal-actions"><button class="button secondary" @click="copySecret"><Icon name="copy" :size="16" />复制令牌</button><button class="button primary" @click="close">已保存，关闭</button></div></Modal><Modal :open="modal === 'revoke'" title="吊销服务令牌" @close="close"><Feedback :error="error" :request-id="requestId" /><p>吊销“<strong>{{ revokingToken?.label }}</strong>”后，使用此令牌的发布脚本将无法继续上传。</p><div class="modal-actions"><button class="button secondary" :disabled="busy" @click="close">取消</button><button class="button danger" :disabled="busy" @click="revoke">吊销此令牌</button></div></Modal></template>
