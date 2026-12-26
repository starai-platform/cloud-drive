import { computed, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import { useSession } from './session';
import { useWorkspace } from './workspace';
import { json, errorMessage } from '../api';
import { objectValue } from '../shared';
import { selectedFiles, uploadPathParts, type UploadBatchResult, type UploadSelection } from '../uploads/selection';
import type { ArtifactItem, Capabilities, FileList, FileNode, Job, UploadReceipt, UploadSession, Workspace } from '../types';

type Target = { kind: 'file'; workspaceId?: string; parentId: string; name: string } | { kind: 'artifact'; objectKey: string; batchId: string };
export interface Transfer { id: string; ownerId: string; creationKey: string; name: string; size: number; sha256: string; state: string; target: Target; uploadId?: string; jobId?: string; uploaded: number; error?: string; receipt?: UploadReceipt; createdAt: string; speed?: number; relativePath?: string; workspaceName?: string }

function isTransfer(value: unknown): value is Transfer {
  const task = objectValue(value);
  const target = objectValue(task.target);
  const validTarget = target.kind === 'file' ? typeof target.parentId === 'string' && typeof target.name === 'string'
    : target.kind === 'artifact' && typeof target.objectKey === 'string' && typeof target.batchId === 'string';
  return validTarget && ['id', 'ownerId', 'creationKey', 'name', 'sha256', 'state', 'createdAt'].every(key => typeof task[key] === 'string') &&
    typeof task.size === 'number' && Number.isSafeInteger(task.size) && task.size >= 0 && typeof task.uploaded === 'number' && Number.isSafeInteger(task.uploaded) && task.uploaded >= 0;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const operation = indexedDB.open('cloud-drive-transfers', 1);
    operation.onupgradeneeded = () => operation.result.createObjectStore('tasks', { keyPath: 'id' });
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

async function persistTasks(tasks: readonly Transfer[]): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('tasks', 'readwrite');
      tasks.forEach(task => tx.objectStore('tasks').put(JSON.parse(JSON.stringify(task))));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function restoreTasks(): Promise<Transfer[]> {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const operation = db.transaction('tasks').objectStore('tasks').getAll();
      operation.onsuccess = () => {
        const values: unknown = operation.result;
        resolve(Array.isArray(values) ? values.filter(isTransfer) : []);
      };
      operation.onerror = () => reject(operation.error);
    });
  } finally { db.close(); }
}

export function hashFile(file: File, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../hash.worker.ts', import.meta.url), { type: 'module' });
    const finish = (): void => { worker.terminate(); signal?.removeEventListener('abort', abort); };
    const abort = (): void => { finish(); reject(new DOMException('已暂停', 'AbortError')); };
    worker.onmessage = (event: MessageEvent<{ sha256?: string; error?: string }>) => {
      if (event.data.sha256) { finish(); resolve(event.data.sha256); }
      if (event.data.error) { finish(); reject(new Error(event.data.error)); }
    };
    worker.onerror = () => { finish(); reject(new Error('摘要计算失败，请重试')); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    worker.postMessage(file);
  });
}

async function partHash(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const useTransfers = defineStore('transfers', () => {
  const session = useSession();
  const workspace = useWorkspace();
  const entries = shallowRef<Transfer[]>([]);
  const tasks = computed(() => entries.value.filter(task => task.ownerId === session.current?.user.id));
  const persistenceWarning = ref('');
  const metadataVersion = ref(0);
  const fileConcurrency = ref(1);
  const globalStreams = ref(1);
  const active = computed(() => tasks.value.filter(task => !['completed', 'cancelled'].includes(task.state)).length);
  const files = new Map<string, File>();
  const controllers = new Map<string, AbortController>();
  let processing = false;
  let loadedFor: string | undefined;
  let loading: Promise<void> | undefined;

  async function uploadCapabilities(): Promise<Capabilities> {
    const capabilities = await session.api<Capabilities>('/capabilities');
    globalStreams.value = capabilities.globalConcurrency;
    fileConcurrency.value = Math.max(1, Math.min(3, Math.floor(capabilities.globalConcurrency / capabilities.maxConcurrency)));
    return capabilities;
  }

  function taskById(id: string): Transfer {
    const task = entries.value.find(entry => entry.id === id);
    if (!task) throw new Error('传输记录不存在');
    return task;
  }
  const persistAt = new Map<string, number>();
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  async function flushPersistence(id: string): Promise<void> {
    const task = entries.value.find(entry => entry.id === id);
    if (!task) return;
    persistAt.set(id, Date.now());
    try { await persistTasks([task]); }
    catch { persistenceWarning.value = '浏览器无法持久保存续传信息。请保持此页面打开。'; }
  }
  async function update(id: string, fields: Partial<Transfer>): Promise<void> {
    const previous = entries.value.find(task => task.id === id);
    if (!previous) return;
    entries.value = entries.value.map(task => task.id === id ? { ...task, ...fields } : task);
    if (fields.state === 'completed' && previous.state !== 'completed') metadataVersion.value += 1;
    // State transitions persist immediately; per-part progress is coalesced to at most one write per second.
    const immediate = fields.state !== undefined || fields.receipt !== undefined || fields.error !== undefined || fields.uploaded === undefined;
    if (immediate || Date.now() - (persistAt.get(id) ?? 0) >= 1000) {
      const timer = persistTimers.get(id);
      if (timer) { clearTimeout(timer); persistTimers.delete(id); }
      await flushPersistence(id);
      return;
    }
    if (persistTimers.has(id)) return;
    persistTimers.set(id, setTimeout(() => { persistTimers.delete(id); void flushPersistence(id); }, 1000));
  }
  async function init(): Promise<void> {
    const ownerId = session.current?.user.id;
    if (!ownerId) return;
    if (loadedFor === ownerId) return loading;
    loadedFor = ownerId;
    loading = restoreTasks().then(saved => {
      if (session.current?.user.id !== ownerId) return;
      entries.value = saved.filter(task => task.ownerId === ownerId).map(task => ({ ...task, state: ['completed', 'cancelled'].includes(task.state) ? task.state : 'reselect' }));
    }).catch(() => { persistenceWarning.value = '此浏览器无法保存上传任务，刷新后需要重新上传。'; });
    await loading;
  }

  function createTransfer(ownerId: string, file: File, target: Target, sha256 = '', relativePath = file.name): Transfer {
    return { id: crypto.randomUUID(), creationKey: crypto.randomUUID(), ownerId, name: file.name, size: file.size, sha256, state: 'queued', target, uploaded: 0, createdAt: new Date().toISOString(), relativePath };
  }
  async function enqueue(queued: { task: Transfer; file: File }[], ownerId: string): Promise<void> {
    if (session.current?.user.id !== ownerId) throw new Error('账号已切换，请重新选择文件');
    queued.forEach(entry => files.set(entry.task.id, entry.file));
    entries.value = [...entries.value, ...queued.map(entry => entry.task)];
    try { await persistTasks(queued.map(entry => entry.task)); }
    catch { persistenceWarning.value = '浏览器无法持久保存续传信息。请保持此页面打开。'; }
    void processQueue();
  }

  async function ensureFolder(parentId: string, name: string, workspaceId: string): Promise<string> {
    try { return (await session.api<FileNode>('/folders', { method: 'POST', body: json({ workspaceId, parentId, name }) })).id; }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'NAME_CONFLICT')) throw error;
      let cursor: string | null | undefined;
      do {
        const page = await session.api<FileList>(`/files?workspaceId=${encodeURIComponent(workspaceId)}&parentId=${encodeURIComponent(parentId)}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const folder = page.items.find(item => item.kind === 'folder' && item.name.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase());
        if (folder) return folder.id;
        cursor = page.nextCursor;
      } while (cursor);
      throw new Error(`目录 ${name} 与已有文件冲突`);
    }
  }

  async function addSelection(selection: UploadSelection, parentId: string, destination = workspace.current): Promise<UploadBatchResult> {
    if (!destination) throw new Error('请选择有效工作空间');
    const destinationSpace: Pick<Workspace, 'id' | 'name'> = { id: destination.id, name: destination.name };
    await init();
    const ownerId = session.current?.user.id;
    if (!ownerId || !session.canWrite) throw new Error('当前账号没有上传权限');
    const capabilities = await uploadCapabilities();
    const directoryCache = new Map<string, string>([['', parentId]]);
    const failures = new Map<string, string>();
    const rejected = [...selection.rejected];
    const queued: { task: Transfer; file: File }[] = [];
    const names = new Set<string>();
    const ensurePath = async (parts: string[]): Promise<string> => {
      let folder = parentId;
      for (const [index, name] of parts.entries()) {
        if (session.current?.user.id !== ownerId) throw new Error('账号已切换，请重新选择文件');
        const key = parts.slice(0, index + 1).join('/').toLowerCase();
        const failure = failures.get(key);
        if (failure) throw new Error(failure);
        const existing = directoryCache.get(key);
        if (existing) { folder = existing; continue; }
        try { folder = await ensureFolder(folder, name, destinationSpace.id); }
        catch (error) { failures.set(key, errorMessage(error)); throw error; }
        directoryCache.set(key, folder);
        metadataVersion.value += 1;
      }
      return folder;
    };
    for (const directory of selection.directories) {
      try { await ensurePath(uploadPathParts(directory)); }
      catch (error) { rejected.push({ name: directory, message: errorMessage(error) }); }
    }
    for (const entry of selection.files) {
      try {
        if (entry.file.size > capabilities.maxUploadBytes) throw new Error('超过单文件上限');
        const parts = uploadPathParts(entry.relativePath);
        const folder = await ensurePath(parts.slice(0, -1));
        const name = parts.at(-1)!;
        const key = `${folder}/${name.toLowerCase()}`;
        if (names.has(key)) throw new Error('本批次包含同目录同名文件');
        names.add(key);
        const task = { ...createTransfer(ownerId, entry.file, { kind: 'file', workspaceId: destinationSpace.id, parentId: folder, name }, '', parts.join('/')), workspaceName: destinationSpace.name };
        queued.push({ task, file: entry.file });
      } catch (error) { rejected.push({ name: entry.relativePath, message: errorMessage(error) }); }
    }
    if (queued.length) await enqueue(queued, ownerId);
    return { taskIds: queued.map(entry => entry.task.id), directories: directoryCache.size - 1, rejected };
  }
  const addFiles = (selected: File[], parentId: string): Promise<UploadBatchResult> => addSelection(selectedFiles(selected), parentId);

  async function addArtifact(file: File, batchId: string, item: ArtifactItem): Promise<void> {
    if (file.size !== item.size) throw new Error('所选文件大小与批次清单不一致');
    await init();
    const ownerId = session.current?.user.id;
    if (!ownerId) throw new Error('请先登录');
    await uploadCapabilities();
    await enqueue([{ task: createTransfer(ownerId, file, { kind: 'artifact', batchId, objectKey: item.objectKey }, item.sha256), file }], ownerId);
  }

  async function uploadParts(task: Transfer, file: File, upload: UploadSession, signal: AbortSignal): Promise<void> {
    const confirmed = new Set<number>();
    for (const part of upload.receivedParts) {
      const index = part.index ?? part.partIndex;
      if (index === undefined) throw new Error('服务器返回的分片记录无效');
      const blob = file.slice(index * upload.chunkSize, Math.min(file.size, (index + 1) * upload.chunkSize));
      if (await partHash(blob) !== part.sha256) throw new Error('重新选择的文件与服务器已收到的分片不一致');
      confirmed.add(index);
    }
    const missing = Array.from({ length: upload.partCount }, (_, index) => index).filter(index => !confirmed.has(index));
    let sent = Array.from(confirmed).reduce((sum, index) => sum + Math.min(upload.chunkSize, file.size - index * upload.chunkSize), 0);
    await update(task.id, { state: 'uploading', uploaded: sent });
    const started = performance.now();
    const initial = sent;
    const partController = new AbortController();
    const abortParts = (): void => partController.abort();
    signal.addEventListener('abort', abortParts, { once: true });
    if (signal.aborted) abortParts();
    let failure: { cause: unknown } | undefined;
    let next = 0;
    async function worker(): Promise<void> {
      try {
        while (next < missing.length && !partController.signal.aborted) {
          const index = missing[next++]!;
          const blob = file.slice(index * upload.chunkSize, Math.min(file.size, (index + 1) * upload.chunkSize));
          const sha256 = await partHash(blob);
          await session.api(`/uploads/${upload.id}/parts/${index}`, { method: 'PUT', body: blob, signal: partController.signal, headers: { 'Content-Type': 'application/octet-stream', 'X-Part-SHA256': sha256 } });
          sent += blob.size;
          await update(task.id, { uploaded: sent, speed: (sent - initial) / Math.max(1, (performance.now() - started) / 1000) });
        }
      } catch (cause) {
        failure ??= { cause }; partController.abort();
      }
    }
    const partConcurrency = Math.max(1, Math.min(upload.maxConcurrency, Math.floor(globalStreams.value / fileConcurrency.value)));
    try { await Promise.all(Array.from({ length: partConcurrency }, worker)); }
    finally { signal.removeEventListener('abort', abortParts); }
    if (failure) throw failure.cause;
    if (signal.aborted) throw new DOMException('已暂停', 'AbortError');
  }

  async function waitForJob(id: string, jobId: string, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; !signal.aborted; attempt += 1) {
      const job = await session.api<Job>(`/jobs/${jobId}`, { signal });
      if (job.state === 'succeeded') {
        const task = entries.value.find(entry => entry.id === id);
        if (task) await update(id, { state: 'completed', receipt: job.result as UploadReceipt, uploaded: task.size });
        files.delete(id); return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') throw new Error(`服务端任务失败：${job.errorCode ?? job.state}`);
      await new Promise(resolve => setTimeout(resolve, [1000, 2000, 5000][Math.min(attempt, 2)]));
    }
    throw new DOMException('已暂停', 'AbortError');
  }

  async function execute(task: Transfer): Promise<void> {
    const controller = new AbortController();
    controllers.set(task.id, controller);
    try {
      if (task.jobId) return await waitForJob(task.id, task.jobId, controller.signal);
      const file = files.get(task.id);
      if (!file) { await update(task.id, { state: 'reselect' }); return; }
      await update(task.id, { state: 'hashing', error: '' });
      const digest = await hashFile(file, controller.signal);
      if (task.sha256 && task.sha256 !== digest) throw new Error('所选文件摘要与原文件或制品清单不一致');
      await update(task.id, { sha256: digest });
      const upload = task.uploadId
        ? await session.api<UploadSession>(`/uploads/${task.uploadId}`, { signal: controller.signal })
        : await session.api<UploadSession>('/uploads', { method: 'POST', body: json({ target: task.target, size: file.size, sha256: digest }), headers: { 'Idempotency-Key': task.creationKey }, signal: controller.signal });
      await update(task.id, { uploadId: upload.id });
      if (upload.state === 'completed' && upload.receipt) { await update(task.id, { state: 'completed', receipt: upload.receipt, uploaded: file.size }); return; }
      await uploadParts(task, file, upload, controller.signal);
      await update(task.id, { state: 'assembling' });
      const result = await session.api<{ jobId?: string; receipt?: UploadReceipt } & Partial<UploadReceipt>>(`/uploads/${upload.id}/complete`, { method: 'POST', body: '{}', signal: controller.signal });
      if (result.jobId) { await update(task.id, { jobId: result.jobId }); await waitForJob(task.id, result.jobId, controller.signal); }
      else { await update(task.id, { state: 'completed', receipt: result.receipt ?? result as UploadReceipt, uploaded: file.size }); files.delete(task.id); }
    } catch (error) {
      const currentTask = entries.value.find(entry => entry.id === task.id);
      if (!currentTask || currentTask.state === 'cancelled') return;
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      const mustRestart = typeof code === 'string' && ['UPLOAD_EXPIRED', 'HASH_MISMATCH', 'PART_CONFLICT'].includes(code);
      await update(task.id, { state: controller.signal.aborted ? 'paused' : mustRestart ? 'expired' : 'failed', error: controller.signal.aborted ? '' : errorMessage(error) });
    } finally { controllers.delete(task.id); }
  }

  async function processQueue(): Promise<void> {
    if (processing) return;
    const ownerId = session.current?.user.id;
    if (!ownerId) return;
    processing = true;
    try {
      const worker = async (): Promise<void> => {
        while (session.current?.user.id === ownerId) {
          const task = tasks.value.find(item => item.state === 'queued' && !controllers.has(item.id));
          if (!task) return;
          await execute(task);
        }
      };
      await Promise.all(Array.from({ length: fileConcurrency.value }, worker));
    } finally {
      processing = false;
      if (tasks.value.some(task => task.state === 'queued')) void processQueue();
    }
  }
  async function pause(id: string): Promise<void> {
    if (['completed', 'cancelled'].includes(taskById(id).state)) return;
    controllers.get(id)?.abort();
    await update(id, { state: 'paused' });
  }
  async function resume(id: string, file?: File): Promise<void> {
    const task = taskById(id);
    if (controllers.has(id)) throw new Error('正在停止上一次传输，请稍后继续');
    if (file && file.size !== task.size) throw new Error('重新选择的文件大小不同');
    if (file) files.set(id, file);
    if (!files.has(id) && !task.jobId) { await update(id, { state: 'reselect' }); return; }
    await uploadCapabilities();
    await update(id, { state: 'queued', error: '' });
    void processQueue();
  }
  async function restart(id: string, file?: File): Promise<void> {
    const task = taskById(id);
    if (controllers.has(id)) throw new Error('正在停止上一次传输，请稍后重试');
    if (file && file.size !== task.size) throw new Error('重新选择的文件大小不同');
    if (file) files.set(id, file);
    if (task.uploadId) {
      try {
        const response = await session.api<{state?: string; receipt?: UploadReceipt}>(`/uploads/${task.uploadId}`, { method: 'DELETE' });
        if (response.state === 'completed') { await update(id, { state: 'completed', receipt: response.receipt, uploaded: task.size }); files.delete(id); return; }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'UPLOAD_EXPIRED')) throw error;
      }
    }
    if (!files.has(id)) { await update(id, { state: 'reselect', uploadId: undefined, jobId: undefined, creationKey: crypto.randomUUID(), uploaded: 0 }); return; }
    await uploadCapabilities();
    await update(id, { uploadId: undefined, jobId: undefined, creationKey: crypto.randomUUID(), state: 'queued', uploaded: 0, error: '' });
    void processQueue();
  }
  async function retryAssembly(id: string): Promise<void> {
    const task = taskById(id);
    if (controllers.has(id)) throw new Error('正在停止上一次传输，请稍后重试');
    if (!task.uploadId) { await update(id, { state: 'reselect' }); return; }
    const controller = new AbortController();
    controllers.set(id, controller);
    try {
      await uploadCapabilities();
      await update(id, { state: 'assembling', error: '' });
      const result = await session.api<{ jobId?: string }>(`/uploads/${task.uploadId}/complete`, { method: 'POST', body: '{}', signal: controller.signal });
      if (result.jobId) { await update(id, { jobId: result.jobId }); await waitForJob(id, result.jobId, controller.signal); }
    } catch (error) {
      const currentTask = entries.value.find(entry => entry.id === id);
      if (!currentTask || currentTask.state === 'cancelled') return;
      await update(id, { state: controller.signal.aborted ? 'paused' : 'failed', error: controller.signal.aborted ? '' : errorMessage(error) });
    } finally { controllers.delete(id); }
  }
  async function cancel(id: string): Promise<void> {
    controllers.get(id)?.abort();
    const task = taskById(id);
    if (task.uploadId) {
      const response = await session.api<{state?: string; receipt?: UploadReceipt}>(`/uploads/${task.uploadId}`, { method: 'DELETE' });
      if (response.state === 'completed') { await update(id, { state: 'completed', receipt: response.receipt, uploaded: task.size }); files.delete(id); return; }
    }
    await update(id, { state: 'cancelled' });
    files.delete(id);
  }
  watch(() => session.current?.user.id, () => {
    controllers.forEach(controller => controller.abort());
    files.clear();
    entries.value = [];
    metadataVersion.value = 0;
    fileConcurrency.value = 1;
    globalStreams.value = 1;
    loadedFor = undefined;
    void init();
  });
  return { tasks, active, metadataVersion, fileConcurrency, persistenceWarning, init, addFiles, addSelection, addArtifact, pause, resume, restart, retryAssembly, cancel };
});
