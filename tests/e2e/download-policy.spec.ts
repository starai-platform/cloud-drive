import { test, expect, type Page } from '@playwright/test';

interface Node { id: string; downloadUrl: string; sha256: string; downloadRequiresToken: boolean }
async function login(page: Page, viewer = false): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('账号', { exact: true }).fill(viewer ? 'e2eviewer' : 'e2eadmin');
  await page.getByLabel('密码', { exact: true }).fill(viewer ? 'e2e-view-password' : 'e2e-only-password');
  await page.getByRole('button', { name: '登录工作空间' }).click();
  await expect(page.getByRole('heading', { name: '空间概览', exact: true })).toBeVisible();
}
async function create(page: Page, name: string, slug: string, visibility = 'private'): Promise<string> {
  await page.getByRole('button', { name: '新建空间', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '新建工作空间', exact: true });
  await modal.getByLabel('空间名称', { exact: true }).fill(name);
  await expect(modal.getByRole('combobox', { name: '下载可见性', exact: true })).toHaveValue('private');
  await modal.getByRole('combobox', { name: '下载可见性', exact: true }).selectOption(visibility);
  await modal.getByLabel('下载地址标识（可选）', { exact: true }).fill(slug);
  await modal.getByRole('button', { name: '创建空间', exact: true }).click();
  await expect(modal).not.toBeVisible();
  return new URL(page.url()).searchParams.get('workspaceId')!;
}
async function upload(page: Page, id: string, name: string): Promise<Node> {
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(`original policy fixture bytes: ${name}`) });
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  const listing = await (await page.request.get(`/api/v1/files?workspaceId=${id}&limit=200`)).json();
  return listing.data.items.find((item: {name: string}) => item.name === name);
}
async function policy(page: Page): Promise<ReturnType<Page['getByRole']>> {
  await page.getByRole('button', { name: '下载设置', exact: true }).click();
  return page.getByRole('dialog', { name: '空间下载设置', exact: true });
}

test('public canonical paths authorize anonymous downloads and policy edits enforce IP rules and connection rate', async ({ page, playwright }, testInfo) => {
  await login(page);
  const id = await create(page, '公开下载验收', 'public-download-check', 'public');
  const node = await upload(page, id, '公开说明.txt');
  expect(node.downloadRequiresToken).toBe(false);
  expect(node.downloadUrl).toBe(`http://127.0.0.1:17310/d/public-download-check/${encodeURIComponent('公开说明.txt')}`);
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: '公开说明.txt', exact: true }) });
  await expect(row).toContainText('公开文件 · 无需登录');
  const anonymous = await playwright.request.newContext();
  try {
    const allowed = await anonymous.get(node.downloadUrl);
    expect(allowed.status()).toBe(200);
    expect(allowed.headers()['x-accel-redirect']).toContain(node.sha256);
    // Nginx byte transmission is asserted separately by the real HTTP suite.
    const dialog = await policy(page);
    await dialog.getByLabel('每连接下载限速（KiB/s）', { exact: true }).fill('128');
    await dialog.getByLabel('IP 黑名单（每行一个 IP 或 CIDR）', { exact: true }).fill('192.0.2.0/24\n2001:db8::/32');
    await page.screenshot({ path: testInfo.outputPath('space-download-policy.png'), fullPage: true });
    await dialog.getByRole('button', { name: '保存下载设置', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    const limited = await anonymous.get(node.downloadUrl);
    expect(limited.status()).toBe(200); expect(limited.headers()['x-accel-limit-rate']).toBe('131072');
    const reopened = await policy(page);
    await expect(reopened.getByLabel('每连接下载限速（KiB/s）', { exact: true })).toHaveValue('128');
    await reopened.getByLabel('IP 黑名单（每行一个 IP 或 CIDR）', { exact: true }).fill('127.0.0.0/8');
    await reopened.getByRole('button', { name: '保存下载设置', exact: true }).click();
    await expect(reopened).not.toBeVisible();
    const blocked = await anonymous.get(node.downloadUrl);
    expect(blocked.status()).toBe(403); expect((await blocked.json()).error.code).toBe('IP_BLOCKED');
    const clear = await policy(page);
    await clear.getByLabel('IP 黑名单（每行一个 IP 或 CIDR）', { exact: true }).fill('invalid-ip');
    await clear.getByRole('button', { name: '保存下载设置', exact: true }).click();
    await expect(clear.getByRole('alert')).toContainText('IPv4');
    await expect(clear.getByLabel('IP 黑名单（每行一个 IP 或 CIDR）', { exact: true })).toHaveValue('invalid-ip');
    await clear.getByLabel('IP 黑名单（每行一个 IP 或 CIDR）', { exact: true }).fill('');
    await clear.getByRole('button', { name: '保存下载设置', exact: true }).click();
    await expect(clear).not.toBeVisible(); expect((await anonymous.get(node.downloadUrl)).status()).toBe(200);
    const management = await anonymous.get('http://127.0.0.1:6173/api/v1/files'); expect(management.status()).toBe(401);
  } finally { await anonymous.dispose(); }
});

test('private file copy issues a 24 hour file token, viewer can use and revoke it without policy access', async ({ page, context, playwright }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);
  const id = await create(page, '私有下载验收', 'private-download-check');
  const node = await upload(page, id, '私有说明.txt');
  expect(node.downloadRequiresToken).toBe(true);
  await page.getByRole('button', { name: '退出登录', exact: true }).click(); await login(page, true);
  await page.getByLabel('选择工作空间').selectOption(id);
  await expect(page.getByRole('button', { name: '下载设置', exact: true })).toHaveCount(0);
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: '私有说明.txt', exact: true }) });
  const issued = page.waitForResponse(response => response.url().endsWith(`/workspaces/${id}/download-tokens`) && response.request().method() === 'POST');
  await row.getByRole('button', { name: '复制私有说明.txt 的URL', exact: true }).click();
  const receipt = (await (await issued).json()).data;
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(receipt.url);
  await expect(row).toContainText('链接到期：');
  const lifetime = Date.parse(receipt.expiresAt) - Date.now(); expect(lifetime).toBeGreaterThan(86300 * 1000); expect(lifetime).toBeLessThanOrEqual(86400 * 1000);
  const anonymous = await playwright.request.newContext();
  try {
    expect((await anonymous.get(node.downloadUrl)).status()).toBe(401);
    const tokenDownload = await anonymous.get(receipt.url); expect(tokenDownload.status()).toBe(200); expect(tokenDownload.headers()['x-accel-redirect']).toContain(node.sha256);
    expect((await page.request.get(node.downloadUrl)).status()).toBe(401); // Cookie alone does not authorize canonical private downloads.
    await page.getByRole('button', { name: '下载令牌', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '空间下载令牌', exact: true });
    await expect(dialog.getByRole('button', { name: '创建空间下载令牌', exact: true })).toHaveCount(0);
    const token = dialog.getByRole('row').filter({ hasText: '文件分享：私有说明.txt' });
    await expect(token).toContainText('单文件'); await token.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(token).toContainText('已撤销'); expect((await anonymous.get(receipt.url)).status()).toBe(401);
    const listing = await (await page.request.get(`/api/v1/workspaces/${id}/download-tokens`)).json();
    expect(listing.data.items[0].token).toBeUndefined();
  } finally { await anonymous.dispose(); }
});

test('space token is shown once and visibility changes invalidate it while preserving a friendly slug', async ({ page, playwright }) => {
  await login(page);
  const id = await create(page, '令牌与可见性切换', 'visibility-check');
  const node = await upload(page, id, '模式切换.txt');
  await page.getByRole('button', { name: '下载令牌', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '空间下载令牌', exact: true });
  await modal.getByLabel('令牌标签', { exact: true }).fill('空间脚本下载');
  const issued = page.waitForResponse(response => response.url().endsWith(`/workspaces/${id}/download-tokens`) && response.request().method() === 'POST');
  await modal.getByRole('button', { name: '创建空间下载令牌', exact: true }).click();
  const receipt = (await (await issued).json()).data;
  await expect(modal.locator('.secret-box')).toHaveText(receipt.token);
  await modal.getByRole('button', { name: '已保存，隐藏明文', exact: true }).click(); await expect(modal.locator('.secret-box')).toHaveCount(0);
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  const fileUrl = new URL(node.downloadUrl); fileUrl.searchParams.set('token', receipt.token);
  const anonymous = await playwright.request.newContext();
  try {
    expect((await anonymous.get(fileUrl.href)).status()).toBe(200);
    const open = await policy(page); await open.getByRole('combobox', { name: '下载可见性', exact: true }).selectOption('public');
    await expect(open).toContainText('全部现有文件可通过下载地址匿名访问');
    await open.getByRole('button', { name: '保存下载设置', exact: true }).click(); await expect(open).not.toBeVisible();
    expect((await anonymous.get(node.downloadUrl)).status()).toBe(200);
    const close = await policy(page); await expect(close.getByLabel('下载地址标识（slug）', { exact: true })).toHaveValue('visibility-check');
    await close.getByRole('combobox', { name: '下载可见性', exact: true }).selectOption('private'); await close.getByRole('button', { name: '保存下载设置', exact: true }).click(); await expect(close).not.toBeVisible();
    expect((await anonymous.get(fileUrl.href)).status()).toBe(401);
    await page.getByRole('button', { name: '下载令牌', exact: true }).click(); await expect(modal.getByRole('row').filter({ hasText: '空间脚本下载' })).toContainText(/已撤销|已失效/);
    await expect(modal.locator('.secret-box')).toHaveCount(0);
  } finally { await anonymous.dispose(); }
});

test('bulk copying reports a file deleted during selection and still copies the remaining generated link', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);
  const id = await create(page, '批量链接错误验收', 'partial-copy-check');
  const deleted = await upload(page, id, '选择后被删除.txt');
  const remaining = await upload(page, id, '继续复制.txt');
  await page.getByLabel('选择 选择后被删除.txt', { exact: true }).check();
  await page.getByLabel('选择 继续复制.txt', { exact: true }).check();
  const user = await (await page.request.get('/api/v1/auth/me')).json();
  const node = await (await page.request.get(`/api/v1/files/${deleted.id}`)).json();
  const removed = await page.request.delete(`/api/v1/files/${deleted.id}`, { headers: { Origin: 'http://127.0.0.1:6173', 'X-CSRF-Token': user.data.csrfToken }, data: { expectedRevision: node.data.revision } });
  expect(removed.status()).toBe(200);
  await page.getByRole('button', { name: '复制所选 URL', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('1 项未复制：选择后被删除.txt');
  await expect(page.getByRole('alert')).toContainText('已复制 1 项');
  const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(copied.origin + copied.pathname).toBe(remaining.downloadUrl); expect(copied.searchParams.get('token')).toBeTruthy();
});

