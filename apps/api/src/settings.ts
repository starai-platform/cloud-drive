import type {FastifyInstance} from 'fastify';
import type {AppContext} from './context.js';
import {fail,objectBody,revisionValue,send} from './http.js';
const bounds:Record<string,[number,number]>={minFreeDiskBytes:[0,Number.MAX_SAFE_INTEGER],minFreeDiskPercent:[0,90],trashRetentionDays:[1,3650],monthlyTransferBudgetBytes:[0,Number.MAX_SAFE_INTEGER]};
export function applyStoredSettings(ctx:AppContext):void {
  const row=ctx.db.prepare("SELECT value_json FROM settings WHERE key='runtime'").get() as {value_json:string}|undefined;
  if(row)Object.assign(ctx.config,JSON.parse(row.value_json) as Record<string,number>);
}
export async function registerSettings(app:FastifyInstance,ctx:AppContext):Promise<void> {
  app.get('/api/v1/capabilities',async(request,reply)=>{ctx.auth(request);return send(request,reply,{
    maxUploadBytes:ctx.config.maxUploadBytes,rawArtifactMaxBytes:ctx.config.rawArtifactMaxBytes,chunkSize:ctx.config.uploadPartBytes,
    maxConcurrency:ctx.config.uploadPartConcurrency,globalConcurrency:ctx.config.uploadGlobalConcurrency,
    uploadPartBytes:ctx.config.uploadPartBytes,uploadPartConcurrency:ctx.config.uploadPartConcurrency,uploadGlobalConcurrency:ctx.config.uploadGlobalConcurrency,
    artifactEditions:ctx.config.artifactEditions,artifactPlatforms:ctx.config.artifactPlatforms,downloadOrigin:ctx.config.downloadOrigin,
    trashRetentionDays:ctx.config.trashRetentionDays,
    clientIpStatus:request.headers['x-cloud-drive-client-ip-status']==='unverified-proxy'?'unverified-proxy':'direct'
  });});
  app.get('/api/v1/settings',async(request,reply)=>{ctx.auth(request,'admin');const row=ctx.db.prepare("SELECT revision FROM settings WHERE key='runtime'").get() as {revision:number}|undefined;return send(request,reply,{revision:row?.revision??1,values:{minFreeDiskBytes:ctx.config.minFreeDiskBytes,minFreeDiskPercent:ctx.config.minFreeDiskPercent,trashRetentionDays:ctx.config.trashRetentionDays,monthlyTransferBudgetBytes:ctx.config.monthlyTransferBudgetBytes},adminOrigin:ctx.config.adminOrigin,downloadOrigin:ctx.config.downloadOrigin,backupLocalDir:ctx.config.backupLocalDir});});
  app.put('/api/v1/settings',async(request,reply)=>{
    const actor=ctx.auth(request,'admin');const body=objectBody(request.body);const revision=revisionValue(body.expectedRevision);const values=objectBody(body.values);
    const current=Object.fromEntries(Object.keys(bounds).map(key=>[key,ctx.config[key as keyof typeof ctx.config]]));
    for(const [key,value] of Object.entries(values)){
      const bound=bounds[key];if(!bound||typeof value!=='number'||!Number.isSafeInteger(value)||value<bound[0]||value>bound[1])fail(400,'INVALID_REQUEST','设置项或范围不正确');current[key]=value;
    }
    ctx.db.transaction(()=>{const row=ctx.db.prepare("SELECT revision FROM settings WHERE key='runtime'").get() as {revision:number}|undefined;if((row?.revision??1)!==revision)fail(409,'REVISION_CONFLICT','设置已更新，请刷新后重试');
      ctx.db.prepare("INSERT INTO settings(key,value_json,revision,updated_at) VALUES ('runtime',?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=excluded.revision,updated_at=excluded.updated_at").run(JSON.stringify(current),revision+1,Date.now());
    }).immediate();Object.assign(ctx.config,current);ctx.audit(actor,'settings.update','settings','runtime',request.id);return send(request,reply,{revision:revision+1,values:current});
  });
}
