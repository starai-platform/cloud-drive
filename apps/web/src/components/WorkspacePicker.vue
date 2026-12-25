<script setup lang="ts">
import { ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { useSession } from '../stores/session';
import { useWorkspace } from '../stores/workspace';
import { useTask } from '../composables/task';
import type { Workspace } from '../types';
import Feedback from './Feedback.vue';
import Icon from './Icon.vue';
import Modal from './Modal.vue';
import WorkspaceDownloadSettings from './WorkspaceDownloadSettings.vue';

defineOptions({ name: 'WorkspacePicker' });
const router = useRouter();
const session = useSession();
const workspace = useWorkspace();
const { busy, error, requestId, run } = useTask();
const mode = ref<'create' | 'rename' | ''>('');
const name = ref('');
const visibility = ref<'private' | 'public'>('private');
const slug = ref('');
const editing = shallowRef<Workspace>();
async function change(event: Event): Promise<void> { await router.push({ path: '/files', query: { workspaceId: (event.target as HTMLSelectElement).value } }); }
function create(): void { name.value = ''; visibility.value = 'private'; slug.value = ''; editing.value = undefined; mode.value = 'create'; }
function rename(): void { editing.value = workspace.current; name.value = editing.value?.name ?? ''; mode.value = 'rename'; }
function close(): void { if (!busy.value) mode.value = ''; }
async function save(): Promise<void> {
  const saved = await run(async () => {
    if (mode.value === 'create') { const created = await workspace.create(name.value, { visibility: visibility.value, ...(slug.value.trim() ? { slug: slug.value.trim() } : {}) }); await router.push({ path: '/files', query: { workspaceId: created.id } }); }
    else if (editing.value) await workspace.rename(editing.value.id, name.value, editing.value.revision);
  });
  if (saved) mode.value = '';
}
</script>
<template>
  <section class="workspace-picker" aria-label="工作空间选择"><label for="active-workspace">当前工作空间</label><div class="workspace-select"><Icon name="folder" :size="16" /><select id="active-workspace" :value="workspace.selectedId" aria-label="选择工作空间" @change="change"><option v-if="!workspace.current" value="" disabled>请选择有效空间</option><option v-for="space in workspace.items" :key="space.id" :value="space.id">{{ space.name }}</option></select></div><div v-if="session.canWrite" class="workspace-picker-actions"><button class="text-link" @click="create"><Icon name="plus" :size="13" />新建空间</button><button class="text-link" :disabled="!workspace.current" @click="rename">重命名空间</button></div><WorkspaceDownloadSettings /></section>
  <Modal :open="!!mode" :title="mode === 'create' ? '新建工作空间' : '重命名工作空间'" @close="close"><form @submit.prevent="save"><Feedback :error="error" :request-id="requestId" /><label>空间名称<input v-model="name" autofocus required maxlength="180" placeholder="例如 设计素材、客户资料、内部文档" /></label><template v-if="mode === 'create'"><label>下载可见性<select v-model="visibility"><option value="private">私有 · 下载需要令牌</option><option value="public">公开 · 文件可匿名下载</option></select></label><label>下载地址标识（可选）<input v-model="slug" maxlength="180" placeholder="留空时由空间名称生成" /></label><p v-if="visibility === 'public'" class="feedback error">此空间内上传的文件可通过下载地址匿名访问。管理页面仍需登录。</p></template><p class="form-footnote">每个空间拥有独立目录、搜索与回收站。新空间默认私有，文件下载可签发限时令牌；更新制品由全站统一管理。</p><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="close">取消</button><button class="button primary" :disabled="busy">{{ busy ? '保存中…' : mode === 'create' ? '创建空间' : '保存名称' }}</button></div></form></Modal>
</template>
