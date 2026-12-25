<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useClipboard } from '@vueuse/core';
import { useSession } from '../stores/session';
import { useTransfers } from '../stores/transfers';
import { useWorkspace } from '../stores/workspace';
import { useTask } from '../composables/task';
import { useFileLinks } from '../composables/fileLinks';
import { waitForJob } from '../composables/jobs';
import { json } from '../api';
import { formatBytes, formatDate } from '../shared';
import { errorMessage } from '../api';
import { droppedFiles, isFileDrag, selectedFiles, type UploadSelection } from '../uploads/selection';
import type { FileList, FileNode } from '../types';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
import Modal from '../components/Modal.vue';
import FileLink from '../components/FileLink.vue';
import WorkspaceAddresses from '../components/WorkspaceAddresses.vue';
import UploadSummary from '../components/UploadSummary.vue';
defineOptions({ name: 'FilesPage' });
const route = useRoute();
const router = useRouter();
const session = useSession();
const transfers = useTransfers();
const workspace = useWorkspace();
const links = useFileLinks();
const { copy } = useClipboard({ legacy: true });
const { busy, error, requestId, notice, run } = useTask();
const polling = new AbortController();
const parentId = computed(() => typeof route.params.folderId === 'string' ? route.params.folderId : workspace.rootId);
const result = shallowRef<FileList>({ items: [] });
const search = ref(typeof route.query.q === 'string' ? route.query.q : '');
const sort = ref('updatedAt');
const cursor = ref<string | undefined>();
const selected = shallowRef<string[]>([]);
const fileInput = ref<HTMLInputElement>();
const directoryInput = ref<HTMLInputElement>();
const dragging = ref(false);
const adding = ref(false);
const syncing = ref(false);
const recentUploadIds = shallowRef<string[]>([]);
const modal = ref<'folder' | 'rename' | 'move' | 'details' | ''>('');
const editing = shallowRef<FileNode>();
const name = ref('');
const moveResult = shallowRef<FileList>({ items: [] });
const moveParent = ref(workspace.rootId);
const folders = computed(() => moveResult.value.items.filter(item => item.kind === 'folder' && item.id !== editing.value?.id));
const breadcrumbs = computed(() => result.value.breadcrumbs?.filter(item => item.id !== workspace.rootId) ?? []);
const moveBreadcrumbs = computed(() => moveResult.value.breadcrumbs?.filter(item => item.id !== workspace.rootId) ?? []);
const allSelected = computed(() => result.value.items.length > 0 && selected.value.length === result.value.items.length);
const folderUrl = computed(() => workspace.fileUrl(parentId.value));
const recentUploads = computed(() => transfers.tasks.filter(task => recentUploadIds.value.includes(task.id)));
const downloadingIds = shallowRef<string[]>([]);
let dragDepth = 0;
let listSequence = 0;
let disposed = false;
let listController: AbortController | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

async function fetchList(append = false, preserveSelection = false): Promise<void> {
  const sequence = ++listSequence;
  listController?.abort();
  const controller = new AbortController();
  listController = controller;
  const query = new URLSearchParams({ workspaceId: workspace.selectedId, sort: sort.value, order: sort.value === 'name' ? 'asc' : 'desc' });
  if (search.value.trim()) query.set('q', search.value.trim()); else query.set('parentId', parentId.value);
  const endpoint = search.value.trim() ? '/files/search' : '/files';
  const targetCount = append ? 50 : Math.max(50, result.value.items.length);
  const items: FileNode[] = [];
  let next = append ? cursor.value : undefined;
  let page: FileList = { items: [] };
  try {
    do {
      query.set('limit', String(Math.min(200, targetCount - items.length)));
      if (next) query.set('cursor', next); else query.delete('cursor');
      page = await session.api<FileList>(`${endpoint}?${query}`, { signal: controller.signal });
      items.push(...page.items); next = page.nextCursor ?? undefined;
    } while (!append && next && items.length < targetCount);
    if (disposed || sequence !== listSequence) return;
    const merged = append ? [...result.value.items, ...items] : items;
    result.value = { ...page, items: [...new Map(merged.map(item => [item.id, item])).values()] };
    cursor.value = next;
    if (!preserveSelection && !append) selected.value = [];
    else selected.value = selected.value.filter(id => result.value.items.some(item => item.id === id));
  } catch (cause) { if (!controller.signal.aborted) throw cause; }
}
async function load(): Promise<void> { await run(() => fetchList()); }
async function more(): Promise<void> { await run(() => fetchList(true)); }
function toggleSelection(id: string): void { selected.value = selected.value.includes(id) ? selected.value.filter(item => item !== id) : [...selected.value, id]; }
function toggleAll(): void { selected.value = allSelected.value ? [] : result.value.items.map(item => item.id); }
function openFolder(item: FileNode): void { if (item.kind === 'folder') void router.push(workspace.fileLink(item.id)); else { editing.value = item; modal.value = 'details'; } }
function createFolder(): void { name.value = ''; modal.value = 'folder'; }
function rename(item: FileNode): void { editing.value = item; name.value = item.name; modal.value = 'rename'; }
function closeModal(): void { if (!busy.value) modal.value = ''; }
async function saveName(): Promise<void> {
  const saved = await run(async () => {
    if (modal.value === 'folder') await session.api('/folders', { method: 'POST', body: json({ workspaceId: workspace.selectedId, parentId: parentId.value, name: name.value }) });
    else if (editing.value) await session.api(`/files/${editing.value.id}`, { method: 'PATCH', body: json({ name: name.value, expectedRevision: editing.value.revision }) });
    await fetchList();
    notice.value = '文件空间已更新';
  });
  if (saved) modal.value = '';
}
async function deleteNode(item: FileNode): Promise<void> {
  const response = await session.api<{ id: string; jobId?: string }>(`/files/${item.id}`, { method: 'DELETE', body: json({ expectedRevision: item.revision }) });
  if (!response.jobId) return;
  notice.value = `“${item.name}”正在服务端移入回收站，请等待后台任务完成…`;
  await waitForJob(session.api, response.jobId, polling.signal);
}
async function remove(item: FileNode): Promise<void> {
  await run(async () => { await deleteNode(item); await fetchList(); notice.value = `“${item.name}”已移入回收站，可在回收站恢复。`; });
}
async function removeSelected(): Promise<void> {
  await run(async () => {
    try {
      for (const item of result.value.items.filter(entry => selected.value.includes(entry.id))) await deleteNode(item);
      notice.value = '所选项目已移入回收站';
    } finally { await fetchList(); }
  });
}
async function browseMove(id: string): Promise<void> {
  await run(async () => { moveResult.value = await session.api<FileList>(`/files?workspaceId=${encodeURIComponent(workspace.selectedId)}&parentId=${encodeURIComponent(id)}&limit=200`); moveParent.value = id; });
}
async function moreMoveFolders(): Promise<void> {
  await run(async () => {
    const page = await session.api<FileList>(`/files?workspaceId=${encodeURIComponent(workspace.selectedId)}&parentId=${encodeURIComponent(moveParent.value)}&limit=200&cursor=${encodeURIComponent(moveResult.value.nextCursor ?? '')}`);
    moveResult.value = { ...page, items: [...moveResult.value.items, ...page.items] };
  });
}
async function openMove(item: FileNode): Promise<void> { editing.value = item; modal.value = 'move'; await browseMove(workspace.rootId); }
async function move(): Promise<void> {
  if (!editing.value) return;
  const saved = await run(async () => { await session.api(`/files/${editing.value!.id}`, { method: 'PATCH', body: json({ parentId: moveParent.value, expectedRevision: editing.value!.revision }) }); await fetchList(); notice.value = '项目已移动'; });
  if (saved) modal.value = '';
}
function chooseFiles(): void { fileInput.value?.click(); }
function chooseDirectory(): void { directoryInput.value?.click(); }
async function addSelection(selection: Promise<UploadSelection> | UploadSelection): Promise<void> {
  if (adding.value) { error.value = '正在读取上一批文件，请稍候再添加'; return; }
  const destination = parentId.value;
  const destinationWorkspace = workspace.current;
  if (!destinationWorkspace) { error.value = '请选择有效工作空间'; return; }
  adding.value = true;
  try {
    error.value = ''; requestId.value = '';
    const batch = await transfers.addSelection(await selection, destination, destinationWorkspace);
    if (disposed) return;
    recentUploadIds.value = [...recentUploadIds.value, ...batch.taskIds];
    const summary = [batch.taskIds.length ? `${batch.taskIds.length} 个文件已加入上传队列` : '', batch.directories ? `已处理 ${batch.directories} 个目录` : ''].filter(Boolean).join('，') || '没有可上传的文件';
    notice.value = summary;
    if (batch.rejected.length) error.value = `${summary}；${batch.rejected.length} 项未加入：${batch.rejected.slice(0, 5).map(item => `${item.name}（${item.message}）`).join('；')}`;
  } catch (cause) {
    if (!disposed) error.value = errorMessage(cause);
  } finally { adding.value = false; }
}
async function pickedFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement; const files = Array.from(input.files ?? []); input.value = '';
  if (files.length) await addSelection(selectedFiles(files));
}
function dragEnter(event: DragEvent): void { if (isFileDrag(event.dataTransfer)) { dragDepth += 1; dragging.value = session.canWrite; } }
function dragOver(event: DragEvent): void {
  if (!isFileDrag(event.dataTransfer)) return;
  event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = session.canWrite ? 'copy' : 'none';
}
function dragLeave(event: DragEvent): void {
  if (!isFileDrag(event.dataTransfer)) return;
  dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth || !event.relatedTarget) { dragDepth = 0; dragging.value = false; }
}
async function drop(event: DragEvent): Promise<void> {
  if (!isFileDrag(event.dataTransfer)) return;
  event.preventDefault(); dragDepth = 0; dragging.value = false;
  if (!session.canWrite || !event.dataTransfer) return;
  if (adding.value) { error.value = '正在读取上一批文件，请稍候再添加'; return; }
  await addSelection(droppedFiles(event.dataTransfer));
}
async function copySelectedUrls(): Promise<void> {
  const items = result.value.items.filter(item => selected.value.includes(item.id));
  await run(async () => {
    const successes: string[] = [];
    const failures: string[] = [];
    let expiring = 0;
    for (const item of items) {
      try { const resolved = await links.resolve(item); successes.push(resolved.url); if (resolved.expiresAt) expiring += 1; }
      catch (cause) { failures.push(`${item.name}（${errorMessage(cause)}）`); }
    }
    if (successes.length) await copy(successes.join('\n'));
    notice.value = successes.length ? `已复制 ${successes.length} 个 URL${expiring ? `，其中 ${expiring} 个私有文件链接24小时后到期` : ''}。目录 URL 是需登录的管理入口。` : '';
    if (failures.length) throw new Error(`${successes.length ? `已复制 ${successes.length} 项${expiring ? '（私有文件链接24小时后到期）' : ''}；` : ''}${failures.length} 项未复制：${failures.join('；')}`);
  });
}
async function copyPrivateLink(): Promise<void> {
  const item = editing.value;
  if (!item) return;
  await run(async () => { const result = await links.resolve(item); await copy(result.url); notice.value = result.expiresAt ? `私有文件链接已复制，24小时后到期。` : '公开下载 URL 已复制，无需登录。'; });
}
async function download(item: FileNode): Promise<void> {
  if (downloadingIds.value.includes(item.id)) return;
  downloadingIds.value = [...downloadingIds.value, item.id];
  try {
    const result = await links.resolve(item, 300);
    const anchor = document.createElement('a'); anchor.href = result.url; anchor.download = item.name; anchor.rel = 'noreferrer'; anchor.click();
  } catch (cause) { error.value = `下载未开始：${errorMessage(cause)}`; }
  finally { downloadingIds.value = downloadingIds.value.filter(id => id !== item.id); }
}
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    syncing.value = true;
    void fetchList(false, true).catch(cause => { if (!disposed) error.value = `文件已上传，列表同步失败：${errorMessage(cause)}`; }).finally(() => { syncing.value = false; });
  }, 200);
}
watch(() => transfers.metadataVersion, scheduleRefresh);
watch(() => workspace.current?.updatedAt, scheduleRefresh);
onMounted(() => {
  void load();
  document.addEventListener('dragenter', dragEnter); document.addEventListener('dragover', dragOver); document.addEventListener('dragleave', dragLeave); document.addEventListener('drop', drop);
});
onBeforeUnmount(() => {
  disposed = true; polling.abort(); listController?.abort(); clearTimeout(refreshTimer);
  document.removeEventListener('dragenter', dragEnter); document.removeEventListener('dragover', dragOver); document.removeEventListener('dragleave', dragLeave); document.removeEventListener('drop', drop);
});
</script>
<template>
  <Feedback :error="modal ? '' : error" :request-id="requestId" :notice="notice" />
  <WorkspaceAddresses :folder-url="folderUrl" />
  <section v-if="session.canWrite" class="file-drop-zone" :class="{ 'drop-active': dragging }" aria-label="文件拖拽上传区域">
    <span class="drop-zone-icon"><Icon name="upload" :size="27" /></span>
    <div class="grow"><h2>{{ adding ? '正在读取文件和目录…' : '拖拽文件或文件夹到这里' }}</h2><p>上传至 {{ workspace.current?.name }} 的当前目录；文件夹会保留目录结构。</p></div>
    <button class="button primary" :disabled="adding || busy" @click="chooseFiles">选择多个文件</button>
    <button class="button secondary" :disabled="adding || busy" @click="chooseDirectory">选择文件夹</button>
  </section>
  <UploadSummary :tasks="recentUploads" />
  <section class="panel file-panel" :aria-busy="busy || syncing">
    <div class="file-toolbar">
      <form class="search-box" @submit.prevent="load"><Icon name="search" :size="18" /><input v-model="search" aria-label="搜索团队文件" :placeholder="'搜索 ' + workspace.current?.name + ' 中的文件…'" /><button class="text-link" :disabled="busy">搜索</button></form>
      <div class="toolbar-actions">
        <select v-model="sort" aria-label="文件排序" @change="load"><option value="updatedAt">最近更新</option><option value="name">按名称排序</option><option value="size">按文件大小</option></select>
        <button class="button secondary" :disabled="busy" aria-label="刷新文件" @click="load"><Icon name="refresh" :size="16" /></button>
        <template v-if="session.canWrite">
          <button class="button secondary" :disabled="busy" @click="createFolder"><Icon name="plus" :size="16" />新建文件夹</button>
          <button class="button primary" :disabled="busy || adding" aria-label="上传文件" @click="chooseFiles"><Icon name="upload" :size="16" />上传文件<span class="button-hint">可多选</span></button>
        </template>
      </div>
    </div>
    <div class="breadcrumb">
      <RouterLink :to="workspace.fileLink()">{{ workspace.current?.name }} / 全部文件</RouterLink>
      <template v-for="crumb in breadcrumbs" :key="crumb.id"><Icon name="chevron" :size="14" /><RouterLink :to="workspace.fileLink(crumb.id)">{{ crumb.name }}</RouterLink></template>
      <span v-if="search.trim()" class="muted">/ 搜索结果</span><span class="grow"></span>
      <span v-if="syncing" class="muted" role="status">正在同步列表…</span>
      <span>{{ selected.length ? '已选择 ' + selected.length + ' 项' : '已加载 ' + result.items.length + ' 项' }}</span>
      <button v-if="selected.length" class="text-link" :disabled="busy" @click="copySelectedUrls"><Icon name="copy" :size="14" />复制所选 URL</button>
      <button v-if="selected.length && session.canWrite" class="text-link danger-text" :disabled="busy" @click="removeSelected">移入回收站</button>
    </div>
    <div class="table-scroll">
      <table class="files-table">
        <thead><tr><th class="check-cell"><input type="checkbox" :checked="allSelected" aria-label="选择全部文件" @change="toggleAll" /></th><th>名称</th><th>大小</th><th>更新时间</th><th>URL · 点击复制</th><th>引用状态</th><th class="align-right">操作</th></tr></thead>
        <tbody>
          <tr v-for="item in result.items" :key="item.id">
            <td><input type="checkbox" :checked="selected.includes(item.id)" :aria-label="'选择 ' + item.name" @change="toggleSelection(item.id)" /></td>
            <td><button class="file-name" :title="item.name" @click="openFolder(item)"><span class="file-icon" :class="{ folder: item.kind === 'folder' }"><Icon :name="item.kind" /></span><span>{{ item.name }}</span></button></td>
            <td class="nowrap muted">{{ item.kind === 'folder' ? '—' : formatBytes(item.size) }}</td>
            <td class="muted nowrap">{{ formatDate(item.updatedAt) }}</td>
            <td class="file-url-cell"><FileLink :item="item" compact /></td>
            <td><RouterLink v-if="item.referenced" to="/artifacts" class="badge ready">制品引用</RouterLink><span v-else class="muted">—</span></td>
            <td><div class="row-actions">
              <button v-if="item.kind === 'file'" class="icon-button" :disabled="downloadingIds.includes(item.id)" :aria-label="'下载 ' + item.name" title="下载" @click="download(item)"><Icon name="download" :size="17" /></button>
              <template v-if="session.canWrite"><button :disabled="busy" class="text-link" @click="rename(item)">改名</button><button :disabled="busy" class="text-link" @click="openMove(item)">移动</button><button :disabled="busy" class="icon-button danger-text" :aria-label="'将 ' + item.name + ' 移入回收站'" title="移入回收站" @click="remove(item)"><Icon name="trash" :size="17" /></button></template>
            </div></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="!result.items.length" class="empty-state large"><Icon :name="search ? 'search' : 'folder'" :size="48" /><h3>{{ busy ? '正在读取文件…' : error ? '文件暂时无法读取' : search ? '没有找到匹配文件' : '这个目录还很安静' }}</h3><p>{{ search ? '试试其他关键词，在整个团队空间中查找。' : session.canWrite ? '多选文件，或将文件和文件夹直接拖到页面开始上传。' : '团队上传的文件会显示在这里。' }}</p></div>
    <div v-if="cursor" class="load-more"><button class="button secondary" :disabled="busy" @click="more">{{ busy ? '读取中…' : '加载更多' }}</button></div>
    <div class="panel-foot"><Icon name="shield" :size="16" />公开文件直接复制；私有文件点击生成24小时链接，可在下载令牌中撤销。<RouterLink :to="workspace.link('/transfers')" class="text-link">查看传输列表</RouterLink></div>
  </section>
  <div v-if="dragging" class="page-drop-overlay" aria-live="polite"><div><Icon name="upload" :size="44" /><h2>松开鼠标，开始上传</h2><p>支持多个文件和文件夹，将上传至当前目录</p></div></div>
  <input ref="fileInput" class="visually-hidden" type="file" multiple aria-label="选择上传文件" @change="pickedFiles" />
  <input ref="directoryInput" class="visually-hidden" type="file" webkitdirectory multiple aria-label="选择上传文件夹" @change="pickedFiles" />
  <Modal :open="modal === 'folder' || modal === 'rename'" :title="modal === 'folder' ? '新建文件夹' : '重命名项目'" @close="closeModal">
    <form @submit.prevent="saveName"><Feedback :error="error" :request-id="requestId" /><label>名称<input v-model="name" autofocus required maxlength="180" /></label><p class="form-footnote">同一目录内名称不区分大小写，文件内容保持不变。</p><div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="closeModal">取消</button><button class="button primary" :disabled="busy">{{ busy ? '保存中…' : '保存' }}</button></div></form>
  </Modal>
  <Modal :open="modal === 'move'" title="选择目标文件夹" @close="closeModal">
    <Feedback :error="error" :request-id="requestId" /><p>移动“{{ editing?.name }}”到：</p>
    <div class="breadcrumb"><button class="text-link" @click="browseMove(workspace.rootId)">{{ workspace.current?.name }} 根目录</button><template v-for="crumb in moveBreadcrumbs" :key="crumb.id"><Icon name="chevron" :size="12" /><button class="text-link" @click="browseMove(crumb.id)">{{ crumb.name }}</button></template></div>
    <div class="folder-picker"><button v-for="folder in folders" :key="folder.id" class="folder-option" :disabled="busy" @click="browseMove(folder.id)"><Icon name="folder" />{{ folder.name }}<Icon name="chevron" :size="16" /></button><p v-if="!folders.length" class="muted">此文件夹没有子目录</p><button v-if="moveResult.nextCursor" class="folder-option" :disabled="busy" @click="moreMoveFolders">加载更多文件夹</button></div>
    <div class="modal-actions"><button class="button secondary" :disabled="busy" @click="closeModal">取消</button><button class="button primary" :disabled="busy" @click="move">移至此文件夹</button></div>
  </Modal>
  <Modal :open="modal === 'details'" title="文件详情" @close="closeModal">
    <div v-if="editing" class="detail-list"><label>文件名<strong class="break-all">{{ editing.name }}</strong></label><label>大小<strong>{{ formatBytes(editing.size) }}</strong></label><label>访问 URL<FileLink :item="editing" :label="editing.name + ' 的访问URL'" /></label><label>SHA-256<code class="break-all">{{ editing.sha256 ?? '无摘要' }}</code></label><label>更新时间<strong>{{ formatDate(editing.updatedAt) }}</strong></label></div>
    <p class="form-footnote">{{ editing && links.requiresToken(editing) ? '私有文件：点击复制生成单文件24小时令牌链接，可在下载令牌中撤销。' : '公开文件：下载地址无需登录。' }}</p><p v-if="editing?.publicUrl" class="feedback error">此文件另有已发布的公开更新制品映射。将空间设为私有不会撤回原制品 URL，需要前往更新制品页退役该映射。</p>
    <div class="modal-actions"><button class="button secondary" @click="copyPrivateLink"><Icon name="copy" :size="16" />复制文件 URL</button><button v-if="editing" class="button primary" :disabled="downloadingIds.includes(editing.id)" @click="download(editing)">下载文件</button></div>
  </Modal>
</template>
