import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';

interface Workspace { id: string; name: string; rootId: string }
async function login(page: Page, viewer = false): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('账号', { exact: true }).fill(viewer ? 'e2eviewer' : 'e2eadmin');
  await page.getByLabel('密码', { exact: true }).fill(viewer ? 'e2e-view-password' : 'e2e-only-password');
  await page.getByRole('button', { name: '登录工作空间' }).click();
  await expect(page.getByRole('heading', { name: '空间概览', exact: true })).toBeVisible();
}
async function createSpace(page: Page, name: string): Promise<string> {
  await page.getByRole('button', { name: '新建空间', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建工作空间' });
  await dialog.getByLabel('空间名称', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: '创建空间', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByLabel('选择工作空间')).toHaveValue(/[a-z0-9-]+/);
  const id = new URL(page.url()).searchParams.get('workspaceId');
  expect(id).toBeTruthy();
  await expect(page.getByLabel('选择工作空间').locator('option:checked')).toHaveText(name);
  return id!;
}
async function folder(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '新建文件夹', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建文件夹', exact: true });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
}
async function switchSpace(page: Page, id: string): Promise<void> {
  await page.getByLabel('选择工作空间').selectOption(id);
  await expect(page).toHaveURL(`/files?workspaceId=${id}`);
}

test('named spaces keep folders, search, trash, rename and copied URLs in the selected space', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await login(page);
  const first = await createSpace(page, '设计素材空间');
  await folder(page, '跨空间同名目录'); await folder(page, '设计空间专属');
  const second = await createSpace(page, '客户合同空间');
  await folder(page, '跨空间同名目录'); await folder(page, '合同空间专属');
  await expect(page.getByRole('button', { name: '设计空间专属', exact: true })).toHaveCount(0);
  await page.getByLabel('搜索团队文件').fill('专属'); await page.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page.getByRole('button', { name: '合同空间专属', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '设计空间专属', exact: true })).toHaveCount(0);
  await switchSpace(page, first);
  await page.getByRole('button', { name: '重命名空间', exact: true }).click();
  const rename = page.getByRole('dialog', { name: '重命名工作空间' });
  await rename.getByLabel('空间名称', { exact: true }).fill('设计归档空间');
  await rename.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(page.getByLabel('选择工作空间').locator('option:checked')).toHaveText('设计归档空间');
  await page.reload(); await expect(page.getByLabel('选择工作空间')).toHaveValue(first);
  await expect(page.locator('.topbar-path')).toContainText('设计归档空间');
  const url = `http://127.0.0.1:6173/files?workspaceId=${first}`;
  await expect(page.getByRole('button', { name: '复制当前目录地址', exact: true })).toHaveAttribute('title', url);
  await page.getByRole('button', { name: '复制当前目录地址', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  await page.getByRole('button', { name: '将 设计空间专属 移入回收站', exact: true }).click();
  await page.getByRole('link', { name: '回收站', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '设计空间专属' })).toBeVisible();
  await switchSpace(page, second); await page.getByRole('link', { name: '回收站', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '设计空间专属' })).toHaveCount(0);
  await switchSpace(page, first); await page.getByRole('link', { name: '回收站', exact: true }).click();
  await page.getByRole('row').filter({ hasText: '设计空间专属' }).getByRole('button', { name: '恢复', exact: true }).click();
  await page.getByRole('link', { name: '空间概览', exact: true }).click();
  await expect(page).toHaveURL(`/?workspaceId=${first}`);
  await expect(page.getByRole('heading', { name: '设计归档空间 的文件', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('multiple-workspaces.png'), fullPage: true });
  const spaces = await (await page.request.get('/api/v1/workspaces')).json();
  expect(spaces.data.items.find((space: Workspace) => space.id === first).name).toBe('设计归档空间');
  expect(errors).toEqual([]);
});

test('switching spaces during upload preserves the original destination through completion and refresh', async ({ page }) => {
  await login(page);
  const destination = await createSpace(page, '上传目标空间');
  const other = await createSpace(page, '切换后空间');
  await switchSpace(page, destination);
  const bytes = Buffer.alloc(10 * 1024 * 1024 + 37, 51);
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  await page.route(/\/api\/v1\/uploads\/[^/]+\/parts\/0$/, async route => { started = true; await gate; await route.continue().catch(() => undefined); });
  try {
    await page.getByLabel('选择上传文件', { exact: true }).setInputFiles({ name: '空间归属.zip', mimeType: 'application/zip', buffer: bytes });
    await expect.poll(() => started).toBe(true);
    await switchSpace(page, other);
    await expect(page.getByRole('button', { name: '空间归属.zip', exact: true })).toHaveCount(0);
  } finally { release(); }
  await page.getByRole('link', { name: /^传输列表(?: \d+)?$/ }).click();
  const task = page.locator('.transfer-row').filter({ hasText: '空间归属.zip' });
  await expect(task).toContainText('上传目标空间 / 空间归属.zip');
  await expect(task.locator('.badge')).toHaveText('已完成', { timeout: 30000 });
  await page.reload(); await expect(task).toContainText('上传目标空间 / 空间归属.zip');
  const target = await (await page.request.get(`/api/v1/files?workspaceId=${destination}&limit=200`)).json();
  const wrong = await (await page.request.get(`/api/v1/files?workspaceId=${other}&limit=200`)).json();
  expect(target.data.items.find((item: { name: string }) => item.name === '空间归属.zip').sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(wrong.data.items.some((item: { name: string }) => item.name === '空间归属.zip')).toBe(false);
  await switchSpace(page, destination); await expect(page.getByRole('button', { name: '空间归属.zip', exact: true })).toBeVisible();
});

test('viewer can switch named spaces and unknown workspace links cannot write to the default space', async ({ page }) => {
  await login(page);
  const id = await createSpace(page, '查看者可见空间');
  await folder(page, '只读空间资料');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await login(page, true);
  await switchSpace(page, id);
  await expect(page.getByRole('button', { name: '只读空间资料', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '新建空间', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重命名空间', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '新建文件夹', exact: true })).toHaveCount(0);
  await page.goto('/files?workspaceId=missing-workspace');
  await expect(page.getByRole('heading', { name: '工作空间不存在或不可访问' })).toBeVisible();
  await expect(page.getByLabel('选择上传文件', { exact: true })).toHaveCount(0);
  await expect(page).toHaveURL('/files?workspaceId=missing-workspace');
});
