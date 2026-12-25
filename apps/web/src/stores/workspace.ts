import { computed, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import type { LocationQueryRaw, RouteLocationRaw } from 'vue-router';
import { useSession } from './session';
import { json } from '../api';
import type { Capabilities, Workspace, WorkspacePolicy } from '../types';

export const isWorkspacePath = (path: string): boolean => path === '/' || /^\/(files|trash|transfers)(\/|$)/.test(path);

export const useWorkspace = defineStore('workspace', () => {
  const session = useSession();
  const capabilities = shallowRef<Capabilities>();
  const items = shallowRef<Workspace[]>([]);
  const selectedId = ref('');
  const current = computed(() => items.value.find(item => item.id === selectedId.value));
  const rootId = computed(() => current.value?.rootId ?? '');
  const spaceUrl = computed(() => fileUrl());
  const downloadUrl = computed(() => capabilities.value ? `${capabilities.value.downloadOrigin}/` : '');
  let pending: Promise<void> | undefined;
  let loadedFor: string | undefined;

  function select(id: string): void { selectedId.value = id; }
  function link(path: string, query: LocationQueryRaw = {}): RouteLocationRaw {
    return { path, query: isWorkspacePath(path) ? { ...query, workspaceId: selectedId.value } : query };
  }
  function fileLink(id?: string): RouteLocationRaw { return link(!id || id === rootId.value ? '/files' : `/files/${encodeURIComponent(id)}`); }
  function fileUrl(id?: string, workspaceId = selectedId.value): string {
    const root = items.value.find(item => item.id === workspaceId)?.rootId;
    const url = new URL(!id || id === root ? '/files' : `/files/${encodeURIComponent(id)}`, location.origin);
    if (workspaceId) url.searchParams.set('workspaceId', workspaceId);
    return url.href;
  }
  async function load(force = false): Promise<void> {
    const ownerId = session.current?.user.id;
    if (!ownerId) return;
    if (!force && loadedFor === ownerId && (items.value.length || pending)) return pending;
    loadedFor = ownerId;
    const request = Promise.all([session.api<Capabilities>('/capabilities'), session.api<{items: Workspace[]}>('/workspaces')]).then(([caps, spaces]) => {
      if (session.current?.user.id !== ownerId) return;
      capabilities.value = caps; items.value = spaces.items;
      if (!selectedId.value) selectedId.value = spaces.items[0]?.id ?? '';
    });
    pending = request;
    try { await request; } finally { if (pending === request) pending = undefined; }
  }
  async function create(name: string, policy: Partial<WorkspacePolicy> = {}): Promise<Workspace> {
    const created = await session.api<Workspace>('/workspaces', { method: 'POST', body: json({ name, ...policy }) });
    items.value = [...items.value, created];
    return created;
  }
  async function rename(id: string, name: string, expectedRevision: number): Promise<void> {
    const updated = await session.api<Workspace>(`/workspaces/${encodeURIComponent(id)}`, { method: 'PATCH', body: json({ name, expectedRevision }) });
    items.value = items.value.map(item => item.id === id ? updated : item);
  }
  async function updatePolicy(id: string, policy: WorkspacePolicy, expectedRevision: number): Promise<void> {
    const updated = await session.api<Workspace>(`/workspaces/${encodeURIComponent(id)}`, { method: 'PATCH', body: json({ ...policy, expectedRevision }) });
    items.value = items.value.map(item => item.id === id ? updated : item);
  }
  watch(() => session.current?.user.id, () => { capabilities.value = undefined; items.value = []; selectedId.value = ''; loadedFor = undefined; pending = undefined; });
  return { capabilities, items, selectedId, current, rootId, spaceUrl, downloadUrl, select, link, fileLink, fileUrl, load, create, rename, updatePolicy };
});
