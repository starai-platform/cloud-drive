import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

async function login(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('账号', { exact: true }).fill('e2eadmin');
  await page.getByLabel('密码', { exact: true }).fill('e2e-only-password');
  await page.getByRole('button', { name: '登录工作空间' }).click();
  await expect(page.getByRole('heading', { name: '空间概览', exact: true })).toBeVisible();
}

test('space addresses, parallel multiple selection, automatic refresh and URL copying', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await login(page);
  await expect(page.getByRole('button', { name: '复制空间访问地址', exact: true })).toHaveAttribute('title', 'http://127.0.0.1:6173/files?workspaceId=default');
  const caps = await (await page.request.get('/api/v1/capabilities')).json();
  await expect(page.getByRole('button', { name: '复制制品下载根地址', exact: true })).toHaveAttribute('title', `${caps.data.downloadOrigin}/`);
  await page.getByRole('button', { name: '复制空间访问地址', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('http://127.0.0.1:6173/files?workspaceId=default');
  await page.goto('/files');
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeVisible();
  const arrivals = new Set<string>();
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/v1\/uploads\/[^/]+\/parts\/0$/, async route => {
    arrivals.add(route.request().url()); await gate; await route.continue().catch(() => undefined);
  });
  const fixtures = ['批量-alpha.txt', '批量-beta.txt', '批量-gamma.txt'].map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(`original bytes for ${name}`) }));
  try {
    await page.getByLabel('选择上传文件', { exact: true }).setInputFiles(fixtures);
    await expect(page.getByRole('region', { name: '当前上传进度' })).toContainText('本次上传 3 项');
    await expect.poll(() => arrivals.size, { timeout: 10000 }).toBe(2);
  } finally { release(); }
  for (const fixture of fixtures) await expect(page.getByRole('button', { name: fixture.name, exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('region', { name: '当前上传进度' })).toContainText('已完成 3 / 3');
  const listing = await (await page.request.get('/api/v1/files?parentId=root&limit=200')).json();
  const fixture = fixtures[0]!; const node = listing.data.items.find((item: { name: string }) => item.name === fixture.name);
  expect(node.sha256).toBe(createHash('sha256').update(fixture.buffer).digest('hex'));
  const url = node.downloadUrl;
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: fixture.name, exact: true }) });
  const copy = row.getByRole('button', { name: `复制${fixture.name} 的URL`, exact: true });
  await copy.hover(); await expect(copy).toHaveAttribute('title', url); await expect(row.getByRole('tooltip')).toHaveText(url);
  await copy.click();
  await expect.poll(async () => {
    const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    return copied.origin + copied.pathname;
  }).toBe(url);
  expect(new URL(await page.evaluate(() => navigator.clipboard.readText())).searchParams.get('token')).toBeTruthy();
  await expect(row).toContainText('链接到期：');
  for (const file of fixtures) await page.getByLabel(`选择 ${file.name}`, { exact: true }).check();
  await page.getByRole('button', { name: '复制所选 URL', exact: true }).click();
  await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).split('\n').length).toBe(3);
  await expect(copy).toContainText(url); await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('file-upload-experience.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('dropping multiple files anywhere on the file page uploads without navigation or manual refresh', async ({ page }) => {
  await login(page); await page.goto('/files');
  await expect(page.getByRole('region', { name: '文件拖拽上传区域' })).toBeVisible();
  const transfer = await page.evaluateHandle(() => {
    const value = new DataTransfer();
    value.items.add(new File(['dragged bytes alpha'], '拖拽-alpha.txt', { type: 'text/plain' }));
    value.items.add(new File(['dragged bytes beta'], '拖拽-beta.txt', { type: 'text/plain' }));
    return value;
  });
  await page.dispatchEvent('body', 'dragenter', { dataTransfer: transfer });
  await expect(page.getByText('松开鼠标，开始上传', { exact: true })).toBeVisible();
  await page.dispatchEvent('body', 'drop', { dataTransfer: transfer }); await transfer.dispose();
  for (const name of ['拖拽-alpha.txt', '拖拽-beta.txt']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveURL('/files?workspaceId=default'); await expect(page.getByRole('region', { name: '当前上传进度' })).toContainText('已完成 2 / 2');
});

test('directory selection preserves nested files and refreshes the right directory', async ({ page }, testInfo) => {
  const directory = testInfo.outputPath('资料包'); await mkdir(path.join(directory, '子目录'), { recursive: true });
  await writeFile(path.join(directory, '说明.txt'), 'directory root bytes'); await writeFile(path.join(directory, '子目录', '附件.txt'), 'nested original bytes');
  await login(page); await page.goto('/files');
  await page.getByLabel('选择上传文件夹', { exact: true }).setInputFiles(directory);
  await expect(page.getByRole('button', { name: '资料包', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '资料包', exact: true }).click();
  await expect(page.getByRole('button', { name: '说明.txt', exact: true })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: '子目录', exact: true }).click();
  await expect(page.getByRole('button', { name: '附件.txt', exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: '复制当前目录地址', exact: true })).toHaveAttribute('title', page.url());
});

test('a failed file does not prevent the remaining files in the same batch from completing', async ({ page }) => {
  await login(page); await page.goto('/files');
  const seed = { name: '重复文件.txt', mimeType: 'text/plain', buffer: Buffer.from('original immutable private bytes') };
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles(seed);
  await expect(page.getByRole('button', { name: seed.name, exact: true })).toBeVisible();
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles([seed, { name: '批量继续.txt', mimeType: 'text/plain', buffer: Buffer.from('this upload must continue') }]);
  await expect(page.getByRole('button', { name: '批量继续.txt', exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('region', { name: '当前上传进度' })).toContainText('1 项需要处理');
  const listing = await (await page.request.get('/api/v1/files?parentId=root&limit=200')).json();
  expect(listing.data.items.filter((item: { name: string }) => item.name === seed.name)).toHaveLength(1);
});

test('directory drop reads every entry after the browser first returns 100 and preserves empty folders', async ({ page }) => {
  await login(page); await page.goto('/files');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/uploads/selection.ts'; const { droppedFiles } = await import(modulePath);
    const data = new DataTransfer(); data.items.add(new File([], 'placeholder'));
    let reads = 0;
    const files = Array.from({ length: 205 }, (_, index) => ({ name: `file-${index}.txt`, isFile: true, isDirectory: false, file: (resolve: (file: File) => void) => resolve(new File([String(index)], `file-${index}.txt`)) }));
    const empty = { name: '空目录', isFile: false, isDirectory: true, createReader: () => ({ readEntries: (resolve: (items: unknown[]) => void) => resolve([]) }) };
    const children = [...files, empty];
    const root = { name: '大目录', isFile: false, isDirectory: true, createReader: () => {
      let offset = 0;
      return { readEntries: (resolve: (items: unknown[]) => void) => { reads += 1; const batch = children.slice(offset, offset + 100); offset += 100; resolve(batch); } };
    } };
    const prototype = Object.getPrototypeOf(data.items[0]);
    const original = Object.getOwnPropertyDescriptor(prototype, 'webkitGetAsEntry');
    Object.defineProperty(prototype, 'webkitGetAsEntry', { configurable: true, value: () => root });
    try {
      const selection = await droppedFiles(data);
      return { count: selection.files.length, directories: selection.directories, last: selection.files.at(-1)?.relativePath, reads };
    } finally { if (original) Object.defineProperty(prototype, 'webkitGetAsEntry', original); else delete prototype.webkitGetAsEntry; }
  });
  expect(result).toEqual({ count: 205, directories: ['大目录', '大目录/空目录'], last: '大目录/file-204.txt', reads: 4 });
});
