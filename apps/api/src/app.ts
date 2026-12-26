import {randomUUID} from 'node:crypto';
import type Database from 'better-sqlite3';
import Fastify, {LogController,type FastifyInstance} from 'fastify';
import cookie from '@fastify/cookie';
import {loadConfig,type Config} from './config.js';
import {openDatabase,migrateDatabase,verifyDatabaseMigrations} from './db.js';
import {authenticate,registerAuth} from './auth.js';
import type {AppContext} from './context.js';
import {fail,send} from './http.js';
import {registerFiles} from './files.js';
import {initializeStorage} from './storage.js';
import {registerUploads} from './uploads.js';
import {registerArtifacts} from './artifacts.js';
import {registerDownloads} from './downloads.js';
import {registerOperations} from './operations.js';
import {registerJobs} from './jobs.js';
import {applyStoredSettings,registerSettings} from './settings.js';
import {registerWorkspaces} from './workspaces.js';

export async function createApp(options:{config?:Config;db?:Database.Database;logger?:boolean;migrate?:boolean}={}):Promise<FastifyInstance> {
  const config=options.config??loadConfig();const db=options.db??openDatabase(config);
  if(options.migrate??config.nodeEnv!=='production')migrateDatabase(db);
  else {const initialized=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();if(!initialized)throw new Error('Run npm run db:migrate before starting production');verifyDatabaseMigrations(db);}
  await initializeStorage(config.dataRoot);
  const app=Fastify({bodyLimit:1048576,trustProxy:config.trustProxy,requestTimeout:900000,genReqId:()=>randomUUID(),logController:new LogController({disableRequestLogging:true}),
    logger:options.logger===false?false:{level:config.logLevel,redact:['req.headers.authorization','req.headers.cookie','req.body.password','req.body.currentPassword','req.body.newPassword','res.headers["set-cookie"]']}});
  if(!options.db)app.addHook('onClose',async()=>{db.close();});
  const requestIps=new Map<string,string>();
  const rememberIp=(id:string,ip:string):void=>{requestIps.set(id,ip);if(requestIps.size>5000){const oldest=requestIps.keys().next().value;if(oldest!==undefined)requestIps.delete(oldest);}};
  const ctx:AppContext={db,config,auth:(request,scope,key)=>authenticate(ctx,request,scope,key),audit:(principal,action,resourceType,resourceId,requestId,details={})=>{
    const result=details.result==='denied'?'denied':details.result==='failure'?'failure':'success';
    db.prepare('INSERT INTO audit_events(actor_id,actor_type,action,resource_type,resource_id,result,request_id,ip,details_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(principal?.tokenId??principal?.id??null,principal?.kind??'anonymous',action,resourceType,resourceId,result,requestId,requestIps.get(requestId)??null,JSON.stringify(details),Date.now());
  }};
  applyStoredSettings(ctx);
  await app.register(cookie);
  app.addContentTypeParser('application/octet-stream',(_request,payload,done)=>done(null,payload));
  app.addHook('onRequest',async(request,reply)=>{
    reply.header('X-Request-ID',request.id).header('X-Content-Type-Options','nosniff').header('Cache-Control','no-store');
    rememberIp(request.id,request.ip);
    const host=request.headers.host?.toLowerCase();const route=request.url.split('?')[0]??'/';
    const adminHost=new URL(config.adminOrigin).host.toLowerCase();const downloadHost=new URL(config.downloadOrigin).host.toLowerCase();
    if(route.startsWith('/api/v1/')){
      const monitor=route==='/api/v1/health/ready'||route==='/api/v1/health/live';
      if(host!==adminHost&&!(monitor&&host===new URL(`http://${config.host.includes(':')?'[::1]':config.host}:${config.port}`).host))fail(404,'NOT_FOUND','资源不存在');
      if(request.headers.origin&&request.headers.origin!==config.adminOrigin)fail(403,'CSRF_INVALID','请求来源不可信');
    }else if(host!==downloadHost)fail(404,'NOT_FOUND','资源不存在');
  });
  app.addHook('onResponse',async(request)=>{requestIps.delete(request.id);});
  app.setErrorHandler((error,request,reply)=>{
    const value=error as Error & {statusCode?:number;code?:string;retryable?:boolean};
    const unique=value.code==='SQLITE_CONSTRAINT_UNIQUE';const foreign=value.code==='SQLITE_CONSTRAINT_FOREIGNKEY';
    const conflict=unique?(/users\.username_key/.test(value.message)?{code:'USERNAME_CONFLICT',message:'账号名称已存在'}:/workspaces\.name_key/.test(value.message)?{code:'WORKSPACE_NAME_CONFLICT',message:'空间名称已存在'}:/workspaces\.slug/.test(value.message)?{code:'WORKSPACE_SLUG_CONFLICT',message:'空间URL名称已被占用'}:{code:'NAME_CONFLICT',message:'目标目录已有同名文件或资源'}):undefined;
    const status=unique||foreign?409:value.statusCode&&value.statusCode>=400&&value.statusCode<600?value.statusCode:500;
    const code=conflict?.code??(foreign?'FILE_REFERENCED':status===500?'INTERNAL_ERROR':value.code??'INVALID_REQUEST');
    const message=conflict?.message??(foreign?'资源仍有引用，无法执行操作':status===500?'服务暂时不可用':value.code?.startsWith('FST_')?'请求格式不正确':value.message);
    if(status>=500)app.log.error({requestId:request.id,code},'请求处理失败');
    if(status===429)reply.header('Retry-After','60');
    if(request.method==='PUT'&&request.headers['content-type']==='application/octet-stream'&&!request.raw.complete)reply.header('Connection','close');
    reply.code(status).header('Cache-Control','no-store').send({ok:false,error:{code,message,retryable:value.retryable??status>=500},requestId:request.id});
  });
  app.setNotFoundHandler((request,reply)=>reply.code(404).send({ok:false,error:{code:'NOT_FOUND',message:'资源不存在',retryable:false},requestId:request.id}));
  app.get('/api/v1/health/live',async(request,reply)=>send(request,reply,{status:'ok'}));
  await registerAuth(app,ctx);await registerSettings(app,ctx);await registerWorkspaces(app,ctx);await registerFiles(app,ctx);await registerUploads(app,ctx);await registerArtifacts(app,ctx);await registerDownloads(app,ctx);await registerOperations(app,ctx);await registerJobs(app,ctx);
  return app;
}
