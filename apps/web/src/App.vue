<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSession } from './stores/session';
import { useTransfers } from './stores/transfers';
import { isWorkspacePath, useWorkspace } from './stores/workspace';
import { roleLabel } from './shared';
import Icon from './components/Icon.vue';
import CopyUrl from './components/CopyUrl.vue';
import WorkspacePicker from './components/WorkspacePicker.vue';
defineOptions({ name: 'CloudDriveApp' });
const route = useRoute();
const router = useRouter();
const session = useSession();
const transfers = useTransfers();
const workspace = useWorkspace();
const mobileNav = ref(false);
const unavailableWorkspace = computed(() => isWorkspacePath(route.path) && !workspace.current);
const links = computed(() => [
  { to: '/', label: '空间概览', icon: 'grid', exact: true },
  { to: '/files', label: '全部文件', icon: 'folder' },
  { to: '/artifacts', label: '更新制品', icon: 'package' },
  { to: '/transfers', label: '传输列表', icon: 'transfer' },
  { to: '/trash', label: '回收站', icon: 'trash' },
  { to: '/traffic', label: '流量统计', icon: 'chart' },
  ...(session.isAdmin ? [{ to: '/audit', label: '审计日志', icon: 'shield' }] : []),
  { to: '/settings', label: '系统设置', icon: 'settings' },
]);
function toggleNav(): void { mobileNav.value = !mobileNav.value; }
async function logout(): Promise<void> { try { await session.logout(); } finally { await router.push('/login'); } }
function isActive(to: string): boolean { return to === '/' ? route.path === '/' : route.path.startsWith(to); }
async function recoverWorkspace(): Promise<void> { await router.push({ path: '/files', query: { workspaceId: workspace.items[0]?.id } }); }
watch(() => route.path, () => { mobileNav.value = false; });
watch(() => session.current, current => { if (!current && session.checked && route.path !== '/login') void router.push('/login'); });
onMounted(() => { void transfers.init(); });
</script>
<template>
  <RouterView v-if="route.path === '/login'" />
  <div v-else class="app-shell">
    <aside id="workspace-nav" class="sidebar" :class="{ 'is-open': mobileNav }">
      <RouterLink :to="workspace.link('/')" class="brand"><span class="brand-mark"><Icon name="cloud" :size="25" /></span><span>Cloud Drive<small>团队文件空间</small></span></RouterLink>
      <WorkspacePicker /><p class="nav-caption">空间导航</p>
      <nav aria-label="主导航"><RouterLink v-for="link in links" :key="link.to" :to="workspace.link(link.to)" :class="{ 'nav-selected': isActive(link.to) }" active-class="" exact-active-class=""><Icon :name="link.icon" /><span>{{ link.label }}</span><span v-if="link.to === '/transfers' && transfers.active" class="nav-count">{{ transfers.active }}</span></RouterLink></nav>
      <div class="sidebar-foot sidebar-space"><div class="sidebar-space-heading"><span class="status-dot"></span>{{ workspace.current?.name ?? '工作空间' }} 地址</div><CopyUrl :url="workspace.spaceUrl" label="侧栏空间地址" compact /><small>点击复制 · 登录后访问</small></div>
    </aside>
    <div class="main-shell">
      <header class="topbar"><button class="icon-button mobile-menu" aria-label="切换导航" :aria-expanded="mobileNav" aria-controls="workspace-nav" @click="toggleNav"><Icon name="grid" /></button><div class="topbar-path">{{ workspace.current?.name ?? '工作空间' }} <Icon name="chevron" :size="14" /><span>{{ route.meta.title }}</span></div><div class="account"><span class="avatar">{{ session.current?.user.username.slice(0, 1).toUpperCase() }}</span><div>{{ session.current?.user.username }}<small>{{ roleLabel(session.current?.user.role ?? '') }}</small></div><button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><Icon name="logout" :size="18" /></button></div></header>
      <main class="content"><div class="page-title"><div><p class="eyebrow">CLOUD DRIVE / WORKSPACE</p><h1>{{ route.meta.title }}</h1><p>{{ route.meta.subtitle }}</p></div><span class="workspace-tag"><span class="status-dot"></span>{{ workspace.current?.name ?? '请选择空间' }}<span class="badge" :class="workspace.current?.visibility === 'public' ? 'ready' : 'soft'">{{ workspace.current?.visibility === 'public' ? '公开下载' : '私有下载' }}</span></span></div><section v-if="unavailableWorkspace" class="panel empty-state"><Icon name="folder" :size="42" /><h2>工作空间不存在或不可访问</h2><p>请选择侧栏中的有效空间；此地址不会自动切换到其他空间。</p><button class="button primary" @click="recoverWorkspace">返回有效空间</button></section><RouterView v-else :key="route.fullPath" /></main>
      <footer class="app-footer"><span>Cloud Drive</span><span>文件保留原始字节 · 公开制品永久绑定路径</span></footer>
    </div>
  </div>
</template>
