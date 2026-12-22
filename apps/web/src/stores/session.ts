import { computed, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import { request, json } from '../api';
import type { Session } from '../types';

export const useSession = defineStore('session', () => {
  const current = shallowRef<Session | null>(null);
  const checked = shallowRef(false);
  const canWrite = computed(() => !!current.value && current.value.user.role !== 'viewer');
  const isAdmin = computed(() => current.value?.user.role === 'admin');
  async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
    try { return await request<T>(path, options, current.value?.csrfToken); }
    catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 401) current.value = null;
      throw error;
    }
  }
  async function load(): Promise<void> {
    try { current.value = await request<Session>('/auth/me'); }
    catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 401)) throw error;
      current.value = null;
    } finally { checked.value = true; }
  }
  async function login(username: string, password: string): Promise<void> {
    current.value = await request<Session>('/auth/login', { method: 'POST', body: json({ username, password }) });
    checked.value = true;
  }
  async function logout(): Promise<void> {
    await api('/auth/logout', { method: 'POST' });
    current.value = null;
  }
  return { current, checked, canWrite, isAdmin, api, load, login, logout };
});
