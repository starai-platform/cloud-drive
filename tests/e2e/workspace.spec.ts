import {test,expect,type Page} from '@playwright/test';
import {createHash} from 'node:crypto';
const login=async(page:Page,username='e2eadmin',password='e2e-only-password'):Promise<void>=>{
  await page.goto('/login');await page.getByLabel('账号',{exact:true}).fill(username);await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录工作空间'}).click();await expect(page.getByRole('heading',{name:'空间概览',exact:true})).toBeVisible();
};
test('folder lifecycle, keyboard dialog, search and trash restoration',async({page})=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await login(page);await page.getByRole('link',{name:'全部文件',exact:true}).first().click();
  await page.getByRole('button',{name:'新建文件夹',exact:true}).click();const dialog=page.getByRole('dialog',{name:'新建文件夹'});await dialog.getByLabel('名称',{exact:true}).fill('验收资料');await dialog.getByRole('button',{name:'保存',exact:true}).click();
  const row=page.getByRole('row').filter({has:page.getByRole('button',{name:'验收资料',exact:true})});await expect(row).toBeVisible();await row.getByRole('button',{name:'改名',exact:true}).click();await page.getByRole('dialog').getByLabel('名称',{exact:true}).fill('项目资料');await page.getByRole('dialog').getByRole('button',{name:'保存',exact:true}).click();
  await page.getByLabel('搜索团队文件').fill('项目');await page.getByRole('button',{name:'搜索',exact:true}).click();await expect(page.getByRole('button',{name:'项目资料',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'将 项目资料 移入回收站'}).click();await expect(page.getByRole('button',{name:'项目资料',exact:true})).toHaveCount(0);await page.getByRole('link',{name:'回收站',exact:true}).click();await page.getByRole('button',{name:'恢复',exact:true}).first().click();
  await page.getByRole('link',{name:'全部文件',exact:true}).first().click();await expect(page.getByRole('button',{name:'项目资料',exact:true})).toBeVisible();expect(errors).toEqual([]);
});
test('real multipart upload reaches a verified receipt and survives refresh',async({page},testInfo)=>{
  await login(page);await page.goto('/files');const bytes=Buffer.alloc(10*1024*1024+17,71);const digest=createHash('sha256').update(bytes).digest('hex');
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles({name:'e2e-fixture.zip',mimeType:'application/zip',buffer:bytes});await page.getByRole('link',{name:/^传输列表(?: \d+)?$/}).click();
  const transfer=page.locator('.transfer-row').filter({hasText:'e2e-fixture.zip'});await expect(transfer.locator('.badge')).toHaveText('已完成',{timeout:45000});await expect(transfer).toContainText(digest);
  await page.reload();await expect(page.locator('.transfer-row').filter({hasText:'e2e-fixture.zip'}).locator('.badge')).toHaveText('已完成');
  const result=await page.request.get('/api/v1/files?parentId=root');expect(result.ok()).toBe(true);const files=await result.json();expect(files.data.items.find((item:{name:string})=>item.name==='e2e-fixture.zip').sha256).toBe(digest);
  await page.goto('/files');await page.screenshot({path:testInfo.outputPath('web-desktop.png'),fullPage:true});
  await page.getByRole('button',{name:'退出登录',exact:true}).click();await login(page,'e2eviewer','e2e-view-password');await page.goto('/transfers');await expect(page.locator('.transfer-row')).toHaveCount(0);
});
test('viewer has read access and write controls are absent',async({page})=>{
  await login(page,'e2eviewer','e2e-view-password');await page.goto('/files');await expect(page.getByRole('heading',{name:'全部文件',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'新建文件夹',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'上传文件',exact:true})).toHaveCount(0);
  await page.goto('/traffic');await expect(page.getByRole('heading',{name:'流量统计',exact:true})).toBeVisible();
});
test('interrupted upload resumes after refresh and rejects the wrong original file',async({page})=>{
  await login(page);await page.goto('/files');const bytes=Buffer.alloc(20*1024*1024+5,93);
  let release:()=>void=()=>undefined;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(/\/api\/v1\/uploads\/[^/]+\/parts\/[12]$/,async route=>{await gate;await route.continue().catch(()=>undefined);});
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles({name:'e2e-resume.zip',mimeType:'application/zip',buffer:bytes});await page.getByRole('link',{name:/^传输列表(?: \d+)?$/}).click();
  let transfer=page.locator('.transfer-row').filter({hasText:'e2e-resume.zip'});try{await expect(transfer.locator('.transfer-meta')).toContainText('8.39 MB',{timeout:15000});await transfer.getByRole('button',{name:'暂停',exact:true}).click();await expect(transfer.locator('.badge')).toHaveText('已暂停');}finally{release();}
  await page.reload();await page.unrouteAll({behavior:'ignoreErrors'});transfer=page.locator('.transfer-row').filter({hasText:'e2e-resume.zip'});await expect(transfer.locator('.badge')).toHaveText('请重新选择原文件');
  const choose=async(buffer:Buffer):Promise<void>=>{const chooser=page.waitForEvent('filechooser');await transfer.getByRole('button',{name:'选择原文件',exact:true}).click();await(await chooser).setFiles({name:'e2e-resume.zip',mimeType:'application/zip',buffer});};
  await choose(Buffer.alloc(bytes.length,94));await expect(transfer).toContainText('所选文件摘要与原文件或制品清单不一致');await choose(bytes);await expect(transfer.locator('.badge')).toHaveText('已完成',{timeout:45000});
  const result=await(await page.request.get('/api/v1/files?parentId=root')).json();expect(result.data.items.find((item:{name:string})=>item.name==='e2e-resume.zip').sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
});
test('token is displayed once, can be revoked and backup completes',async({page})=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await login(page);await page.goto('/settings');await page.getByRole('button',{name:'创建令牌',exact:true}).click();const dialog=page.getByRole('dialog',{name:'创建服务令牌'});await dialog.getByLabel('标签',{exact:true}).fill('浏览器验收令牌');await dialog.getByRole('button',{name:'创建并显示令牌'}).click();const secret=page.getByRole('dialog',{name:'请保存服务令牌'});await expect(secret.locator('.secret-box')).toHaveText(/^[A-Za-z0-9_-]{43}$/);await secret.getByRole('button',{name:'已保存，关闭'}).click();await expect(secret).not.toBeVisible();await expect(page.locator('.secret-box')).toHaveText('');
  const row=page.getByRole('row').filter({hasText:'浏览器验收令牌'});await expect(row).toContainText('artifact:write');await row.getByRole('button',{name:'吊销',exact:true}).click();await page.getByRole('dialog',{name:'吊销服务令牌'}).getByRole('button',{name:'吊销此令牌'}).click();await expect(row).toContainText('已吊销');
  await page.getByRole('button',{name:'创建一致备份',exact:true}).click();await expect.poll(async()=>{await page.getByRole('button',{name:'刷新状态',exact:true}).click();return page.locator('p').filter({hasText:'任务状态：'}).innerText();},{timeout:15000}).toContain('已完成');expect(errors).toEqual([]);
});
test('artifact manifest uploads original bytes and local verification keeps the batch as draft',async({page})=>{
  await login(page);await page.goto('/artifacts');await page.getByRole('button',{name:'创建批次',exact:true}).click();const dialog=page.getByRole('dialog',{name:'创建更新制品批次'});await dialog.getByLabel('修订号',{exact:true}).fill('e2e-revision');
  const bytes=Buffer.from('original artifact fixture');const sha256=createHash('sha256').update(bytes).digest('hex');
  await dialog.getByLabel('制品清单 JSON',{exact:true}).fill(JSON.stringify([{objectKey:'general/win/ui-e2e.zip',role:'ui-full',size:bytes.length,sha256,required:true}]));await dialog.getByRole('button',{name:'创建批次',exact:true}).click();
  await expect(page).toHaveURL(/\/artifacts\/[a-f0-9-]+$/);const chooser=page.waitForEvent('filechooser');await page.getByRole('button',{name:'上传',exact:true}).first().click();await(await chooser).setFiles({name:'ui-e2e.zip',mimeType:'application/zip',buffer:bytes});
  await expect(page.getByRole('row').filter({hasText:'general/win/ui-e2e.zip'}).first()).toContainText('摘要匹配 · 已落盘',{timeout:15000});await page.getByRole('button',{name:'本地摘要校验',exact:true}).click();
  await expect.poll(async()=>{await page.getByRole('button',{name:'刷新校验状态',exact:true}).click();return page.locator('body').innerText();}).toContain('校验任务：已完成');
  const batchId=page.url().split('/').pop();const batch=await(await page.request.get(`/api/v1/artifacts/batches/${batchId}`)).json();expect(batch.data.state).toBe('draft');expect(batch.data.items[0].sha256).toBe(sha256);
  const assets=await(await page.request.get('/api/v1/artifacts/assets')).json();const asset=assets.data.items.find((item:{objectKey:string})=>item.objectKey==='general/win/ui-e2e.zip');
  const node=await(await page.request.get(`/api/v1/files/${asset.nodeId}`)).json();const caps=await(await page.request.get('/api/v1/capabilities')).json();
  const publicUrl=`${caps.data.downloadOrigin}/general/win/ui-e2e.zip`;expect(node.data.publicUrl).toBe(publicUrl);
  await page.goto(`/files/${node.data.parentId}`);const row=page.getByRole('row').filter({has:page.getByRole('button',{name:'ui-e2e.zip',exact:true})});await expect(row).toContainText('私有文件');await expect(row.getByRole('button',{name:'复制ui-e2e.zip 的URL',exact:true})).toHaveAttribute('title',node.data.downloadUrl);
  await row.getByRole('button',{name:'ui-e2e.zip',exact:true}).click();await expect(page.getByRole('dialog',{name:'文件详情'})).toContainText('将空间设为私有不会撤回原制品 URL');
});
