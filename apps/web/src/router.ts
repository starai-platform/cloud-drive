import { createRouter, createWebHistory } from 'vue-router';
import { useSession } from './stores/session';
import { isWorkspacePath, useWorkspace } from './stores/workspace';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: () => import('./pages/LoginPage.vue'), meta: { title: '登录' } },
    { path: '/', component: () => import('./pages/OverviewPage.vue'), meta: { title: '空间概览', subtitle: '文件、更新制品与传输，一处掌握。' } },
    { path: '/files/:folderId?', component: () => import('./pages/FilesPage.vue'), meta: { title: '全部文件', subtitle: '团队共享的私有文件空间。' } },
    { path: '/transfers', component: () => import('./pages/TransfersPage.vue'), meta: { title: '传输列表', subtitle: '分片持久保存，随时暂停与继续。' } },
    { path: '/artifacts/:id?', component: () => import('./pages/ArtifactsPage.vue'), meta: { title: '更新制品', subtitle: '不可变的公开路径，可靠的版本交付。' } },
    { path: '/trash', component: () => import('./pages/TrashPage.vue'), meta: { title: '回收站', subtitle: '恢复已删除文件，保护团队的重要资料。' } },
    { path: '/traffic', component: () => import('./pages/TrafficPage.vue'), meta: { title: '流量统计', subtitle: '按 Nginx 实际发送字节计量。' } },
    { path: '/audit', component: () => import('./pages/AuditPage.vue'), meta: { title: '审计日志', subtitle: '追踪团队空间的管理操作。', admin: true } },
    { path: '/settings', component: () => import('./pages/SettingsPage.vue'), meta: { title: '系统设置', subtitle: '账号、权限与存储维护。' } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});
router.beforeEach(async to => {
  const session = useSession();
  if (!session.checked) {
    try { await session.load(); } catch { if (to.path !== '/login') return '/login'; }
  }
  if (!session.current && to.path !== '/login') return { path: '/login', query: { next: to.fullPath } };
  if (session.current && to.path === '/login') return '/';
  if (to.meta.admin && !session.isAdmin) return '/';
  if (session.current) {
    const workspace = useWorkspace();
    await workspace.load();
    if (isWorkspacePath(to.path)) {
      const requested = typeof to.query.workspaceId === 'string' ? to.query.workspaceId : workspace.selectedId || workspace.items[0]?.id || '';
      workspace.select(requested);
      if (to.query.workspaceId !== requested) return { path: to.path, query: { ...to.query, workspaceId: requested }, hash: to.hash, replace: true };
    }
  }
  document.title = `${to.meta.title ?? '团队空间'} · Cloud Drive`;
});
