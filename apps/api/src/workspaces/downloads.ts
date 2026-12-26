import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { fail } from '../http.js';
import { sendBlob } from '../downloads.js';
import { authorizeNode, validateName } from '../files/shared.js';
import { getWorkspace, type WorkspaceRow } from './shared.js';
import { enforceDownloadPolicy, fileDownloadUrl, slugValue } from './policy.js';
import { downloadCredential, verifyDownloadToken } from './tokens.js';

interface DownloadNode {id:string;name:string;kind:'file'|'folder';workspace_id:string;blob_sha256:string|null;deleted_at:number|null}

async function workspaceBlob(ctx:AppContext,workspace:WorkspaceRow,node:DownloadNode,request:FastifyRequest,reply:FastifyReply,policyApplied=false):Promise<FastifyReply> {
  if(!policyApplied)enforceDownloadPolicy(ctx,workspace,request,reply);
  if(!node.blob_sha256||node.kind!=='file')fail(404,'NOT_FOUND','文件不存在');
  return sendBlob(request,reply,ctx,node.blob_sha256,node.name,false);
}

export async function sendWorkspaceNode(ctx:AppContext,id:string,request:FastifyRequest,reply:FastifyReply):Promise<FastifyReply> {
  const node=ctx.db.prepare('SELECT id,name,kind,workspace_id,blob_sha256,deleted_at FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as DownloadNode|undefined;
  if(!node)fail(404,'NOT_FOUND','文件不存在');
  const workspace=getWorkspace(ctx,node.workspace_id);
  enforceDownloadPolicy(ctx,workspace,request,reply);
  if(workspace.visibility==='private'){
    const credential=downloadCredential(request);
    if(typeof request.query==='object'&&request.query!==null&&'token' in request.query)verifyDownloadToken(ctx,workspace,node.id,credential);
    else {
      try {const actor=ctx.auth(request,'file:read');authorizeNode(ctx,actor,node.id);}
      catch(error){if(!credential)throw error;verifyDownloadToken(ctx,workspace,node.id,credential);}
    }
  }
  return workspaceBlob(ctx,workspace,node,request,reply,true);
}

function decodedCanonicalSegments(request:FastifyRequest):{slug:string;segments:string[]} {
  const raw=(request.raw.url??'').split('?')[0]??'';
  const parts=raw.split('/');
  if(parts[0]!==''||parts[1]!=='d'||parts.length<4||parts.some((part,index)=>index>1&&!part))fail(404,'NOT_FOUND','下载路径无效');
  const decoded=parts.slice(2).map(part=>{
    let value:string;try{value=decodeURIComponent(part);}catch{return fail(400,'INVALID_DOWNLOAD_PATH','下载路径编码无效');}
    // Decode exactly once: literal names such as report%20.txt remain literal.
    // Canonical round-trip and name validation reject encoded separators/dot traversal.
    if(/[\\/\u0000-\u001f\u007f]/.test(value)||value!==value.normalize('NFC')||encodeURIComponent(value)!==part)fail(400,'INVALID_DOWNLOAD_PATH','下载路径不是规范的单次编码路径');
    return value;
  });
  const slug=slugValue(decoded[0]);if(slug!==decoded[0])fail(400,'INVALID_DOWNLOAD_PATH','空间URL名称不是规范格式');
  const segments=decoded.slice(1);segments.forEach(name=>validateName(name));
  if(Buffer.byteLength(segments.join('/'))>1024)fail(400,'INVALID_DOWNLOAD_PATH','下载路径过长');
  return {slug,segments};
}

export async function registerWorkspaceDownloads(app:FastifyInstance,ctx:AppContext):Promise<void> {
  app.route<{Params:{slug:string;'*':string}}>({method:['GET','HEAD'],url:'/d/:slug/*',handler:async(request,reply)=>{
    const {slug,segments}=decodedCanonicalSegments(request);
    const workspace=ctx.db.prepare('SELECT * FROM workspaces WHERE slug=?').get(slug) as WorkspaceRow|undefined;
    if(!workspace)fail(404,'NOT_FOUND','文件不存在');
    enforceDownloadPolicy(ctx,workspace,request,reply);
    const credential=workspace.visibility==='private'?downloadCredential(request):undefined;
    if(workspace.visibility==='private'){
      const scope=verifyDownloadToken(ctx,workspace,undefined,credential);
      if(scope.nodeId!==null){
        const live=ctx.db.prepare("SELECT 1 FROM nodes WHERE id=? AND workspace_id=? AND kind='file' AND deleted_at IS NULL").get(scope.nodeId,workspace.id);
        const requested=(request.raw.url??'').split('?')[0];
        if(!live||new URL(fileDownloadUrl(ctx,workspace,scope.nodeId)).pathname!==requested)fail(401,'DOWNLOAD_TOKEN_INVALID','下载令牌不适用于该文件');
      }
    }
    let parentId=workspace.root_id;let result:DownloadNode|undefined;
    for(const [index,name] of segments.entries()){
      result=ctx.db.prepare('SELECT id,name,kind,workspace_id,blob_sha256,deleted_at FROM nodes WHERE workspace_id=? AND parent_id=? AND name=? AND deleted_at IS NULL').get(workspace.id,parentId,name) as DownloadNode|undefined;
      if(!result||(index<segments.length-1&&result.kind!=='folder'))fail(404,'NOT_FOUND','文件不存在');
      parentId=result.id;
    }
    if(!result||result.kind!=='file')fail(404,'NOT_FOUND','文件不存在');
    if(workspace.visibility==='private')verifyDownloadToken(ctx,workspace,result.id,credential);
    return workspaceBlob(ctx,workspace,result,request,reply,true);
  }});
}
