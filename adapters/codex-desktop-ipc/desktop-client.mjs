import {resolveNativeProject} from '../../core/native-project.mjs';
import {desktopReadAccess,desktopReadiness} from './tool-results.mjs';
import {desktopProjects} from './projects.mjs';
import {readdir,open} from 'node:fs/promises';import {createHash,randomUUID} from 'node:crypto';
import {DesktopIpc,requireDesktopPlatform,desktopPlatformHint} from './desktop-ipc.mjs';import {pipeRpc,unwrap} from './native-pipe.mjs';import {capture,localConfig} from '../adapter-contract.mjs';
export function modelCatalog(tools){const catalog=new Map();for(const name of ['create_thread','send_message_to_thread']){
 const spec=tools.find(t=>t.namespace==='codex_app'&&t.name===name)?.inputSchema?.properties?.model;
 for(const m of (spec?.description??'').matchAll(/([\w.-]*\d[\w.-]*)\s*\(([^()]*)\)/gi)){const efforts=m[2].match(/efforts?:\s*([a-z,\s]+)$/i)?.[1]?.split(',').map(x=>x.trim()).filter(Boolean)??[];if(!catalog.has(m[1]))catalog.set(m[1],efforts)}for(const id of spec?.enum??[])if(!catalog.has(id))catalog.set(id,[]);
 }return catalog}
// Retrieve only the exact collaboration mode, never persist it or expose it in receipts.
export async function recordedMode(evidence,threadId,turnId){
 if(!turnId||!evidence.locate)return null;const file=await evidence.locate(threadId);if(!file)return null;
 const f=await open(file,'r');let session=null,mode=null;try{for await(const line of f.readLines({autoClose:false})){if(!line.includes('session_meta')&&!line.includes('turn_context'))continue;let r;try{r=JSON.parse(line)}catch{continue}
 if(r.type==='session_meta')session=r.payload?.id;
 if(r.type==='turn_context'&&r.payload?.turn_id===turnId){mode=r.payload.collaboration_mode;break}}
 return session===threadId?mode:null;}finally{await f.close()}
}
export async function installedVersion(){requireDesktopPlatform();return (await capture('powershell.exe',['-NoProfile','-NonInteractive','-Command',"(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).Version.ToString()"],{timeout:10000})).trim()}
export function conversationDigest(turn) {
  const json=JSON.stringify({status:turn.status,items:turn.items},(_key,value)=>
    value&&typeof value==='object'&&!Array.isArray(value)
      ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value);
  return createHash('sha256').update(json).digest('hex');
}

export function receiptDigest(turn){
 const inputs=turn.items.filter(i=>i.type==='userMessage'||(i.type==='functionCallOutput'&&
   i.namespace==='codex_app'&&['create_thread','send_message_to_thread'].includes(i.name)));
 if(turn.status!=='completed'||inputs.length!==1||inputs[0].output?.truncated)return null;
 return conversationDigest(turn);
}
export class DesktopClient{
 constructor({platform=process.platform,rpc=pipeRpc,ipcFactory=()=>{requireDesktopPlatform(platform);return new DesktopIpc()},discoverPipes,version=installedVersion,config=localConfig,hostTools,controllerThreadId,controllerTurnId}={}){
  Object.assign(this,{rpc,ipcFactory,version,config,hostTools,controllerThreadId,controllerTurnId,platform});this.tools=[];
  this.discoverPipes=discoverPipes??(async()=>{
    requireDesktopPlatform(platform);
    return (await readdir('\\\\.\\pipe\\')).filter(n=>/^codex-app-tools-[\da-f-]{36}$/i.test(n)).map(n=>'\\\\.\\pipe\\'+n);
  });
 }
 async discover(){this.pipe=null;this.tools=[];const paths=await this.discoverPipes();for(const path of paths){try{const r=await this.rpc(path,'tools/list',{threadStartKind:'all'},1200);const tools=(r.tools??[]).filter(t=>t.namespace==='codex_app');if(!tools.some(t=>t.name==='read_thread'))continue;this.pipe=path;this.tools=tools;return true}catch{/* try another local instance before any mutation */}}return false}
 async models(){
  if(!this.pipe&&!await this.discover())return new Map();
  const live=modelCatalog(this.tools);if(live.size)return live;
  // A host can enrich tools/list with its current, local-host descriptions.
  if(this.hostTools){const enriched=modelCatalog(await this.hostTools());if(enriched.size)return enriched;}
  // Some 26.1120 pipes publish only generic descriptions. Never invent a catalog:
  // in that case expose only individual pairs recorded by a successful local acceptance.
  const [version,cfg]=await Promise.all([this.version(),this.config()]);if(!cfg.verifiedDesktopBuilds?.includes(version))return live;
  for(const pair of cfg.verifiedDesktopSelections?.[version]??[]){if(typeof pair.model!=='string'||typeof pair.effort!=='string')continue;const efforts=live.get(pair.model)??[];if(!efforts.includes(pair.effort))efforts.push(pair.effort);live.set(pair.model,efforts)}return live;
 }
 async verified(){const [v,c]=await Promise.all([this.version(),this.config()]);return Array.isArray(c.verifiedDesktopBuilds)&&c.verifiedDesktopBuilds.includes(v)}
 async call(tool,args,{mutation=false,timeoutMs=20000}={}){if(!this.pipe&&!await this.discover())throw Error('Desktop app tools unavailable');if(!this.tools.some(x=>x.name===tool))throw Error('Desktop tool not advertised: '+tool);
 if(mutation&&(!this.controllerThreadId||!this.controllerTurnId))throw Error('A host-provided caller thread and turn are required');
 const pipe=this.pipe;
 try{return unwrap(await this.rpc(pipe,'tools/call',{namespace:'codex_app',tool,arguments:args,callerSource:'codex',callId:randomUUID(),hostId:'local',threadId:this.controllerThreadId,turnId:this.controllerTurnId},timeoutMs));}
 catch(e){
  if(this.pipe===pipe&&['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE'].includes(e.code)){this.pipe=null;this.tools=[];}
  if(e.name==='DesktopRpcError'&&e.message==='Invalid app tool request'&&tool==='list_projects')
    throw Error('桌面拒绝项目读取，请在已连接的 Codex 宿主中刷新项目清单，待办已保留',{cause:e});
  throw e;
 }}
 async workflowProjects(){
  return (await desktopProjects(this).listProjects()).map(({id,path,label})=>({projectId:id,path,label}));
 }
 async workflowProject(projectId,repoPath){
  if(!projectId||!repoPath)throw Error('Missing native project reference');
  const info=await resolveNativeProject(desktopProjects(this),{path:repoPath,projectId});
  if(info.status!=='linked')throw Error('Desktop project mismatch: '+info.status);
  return {projectId,repoPath:info.path};
 }
 async verifyWorkflowThread(threadId,projectId){
  const ref=await desktopProjects(this).locate(threadId);
  if(!projectId || ref?.projectId!==projectId)throw Error('Desktop thread project mismatch');
 }
 read(threadId,cursor){return this.call('read_thread',{threadId,hostId:'local',turnLimit:10,includeOutputs:false,...(cursor?{cursor}:{})})}
 async readControlHead(threadId){
  const fetchPage=options=>this.call('read_thread',{threadId,hostId:'local',includeOutputs:true,
    maxOutputCharsPerItem:20000,itemLimit:100,...options});
  const page=await fetchPage({turnLimit:1}),turn=page.turns?.[0];
  if(!turn?.id||page.thread?.id!==threadId||!Array.isArray(turn.items))throw Error('Missing desktop head');
  const seen=new Set(),items=[...turn.items];
  let itemCursor=turn.nextItemCursor;
  while(itemCursor){
    if(seen.has(itemCursor)||seen.size>=50)throw Error('Incomplete desktop head');
    seen.add(itemCursor);
    const prev=await fetchPage({itemCursor}),part=prev.turns?.find(t=>t.id===turn.id);
    if(prev.thread?.id!==threadId||!part||part.truncated||!part.items?.length||
      (part.status&&part.status!==turn.status))throw Error('Desktop head changed during pagination');
    items.unshift(...part.items);itemCursor=part.nextItemCursor;
  }
  if(seen.size){
    const check=await fetchPage({turnLimit:1}),head=check.turns?.[0];
    if(check.thread?.id!==threadId||check.thread.projectId!==page.thread.projectId||
      (check.page?.order&&check.page.order!=='newest_first')||head?.id!==turn.id||head.truncated||
      !head.nextItemCursor||conversationDigest(head)!==conversationDigest(turn))
      throw Error('Desktop head changed during pagination');
    page.thread=check.thread;
  }
  // Only delegated inputs require tool output. Discard unrelated payloads.
  const visible=items.map(item=>{
    if(item.namespace==='codex_app'&&['create_thread','send_message_to_thread'].includes(item.name))return item;
    const {output,...rest}=item;return rest;
  });
  return {...page,turns:[{...turn,items:visible,nextItemCursor:null}]};
 }
 async readTask(job){
  if(job.workflow)await this.verifyWorkflowThread(job.threadId,job.workflow.projectId);
  const turns=[],seen=new Set();let page,cursor;
  // Delegated inputs are function outputs. Ordinary history queries keep outputs disabled.
  const fetchItems=options=>this.call('read_thread',{threadId:job.threadId,hostId:'local',
    includeOutputs:true,maxOutputCharsPerItem:20000,itemLimit:100,...options});
  do {
   page=job.workflow?await fetchItems({turnLimit:1,...(cursor?{cursor}:{})}):await this.read(job.threadId,cursor);
   if(job.workflow&&(page.thread?.id!==job.threadId || (page.page?.order&&page.page.order!=='newest_first')))
    throw Error('Desktop history identity or order changed');
   for(const row of page.turns??[]){
    const turn={...row};
    if(job.workflow && !job.baselineTurns?.includes(turn.id) && (!job.turnId||job.turnId===turn.id)){
     const items=[...(turn.items??[])],pages=new Set();let itemCursor=turn.nextItemCursor;
     while(itemCursor){
      if(pages.has(itemCursor)||pages.size>=50)throw Error('Incomplete desktop item history');
      pages.add(itemCursor);
      const earlier=await fetchItems({itemCursor});
      const prev=earlier.turns?.find(t=>t.id===turn.id);
      if(earlier.thread?.id!==job.threadId||!prev||prev.truncated||(prev.status&&prev.status!==turn.status))throw Error('Desktop turn changed during pagination');
      items.unshift(...(prev.items??[]));itemCursor=prev.nextItemCursor;
     }
     // Discard unrelated tool output after reading this page. Never store it in a receipt.
     delete turn.nextItemCursor;
     turn.items=items.map(item=>{
      if(!('output' in item) || item.namespace==='codex_app' && ['create_thread','send_message_to_thread'].includes(item.name))return item;
      const {output,...meta}=item;return meta;
     });
    }
    turns.push(turn);
    if(job.workflow&&(turn.id===job.turnId||job.baselineTurns?.includes(turn.id)))return {...page,turns};
   }
   if(!job.workflow&&turns.some(t=>t.id===job.turnId||job.baselineTurns?.includes(t.id)))break;
   cursor=page.page?.nextCursor;
   if(!cursor)break;
   if(seen.has(cursor)||seen.size>=50){
    if(!job.workflow)break;
    throw Error('Incomplete desktop turn history');
   }
   seen.add(cursor);
  }while(true);
  return {...page,turns};
 }

 async transport(){const ipc=this.ipcFactory();try{await ipc.connect();return {transport:'codex-ipc',ipc,cancelSupported:true}}catch(e){ipc.close();if(!['ENOENT','ECONNREFUSED'].includes(e.code))throw e;
 if(!this.pipe&&!await this.discover())throw Error('Neither desktop pipe available');return {transport:'codex-app-tools',cancelSupported:false}}}
 async health(){
  if(this.platform!=='win32'&&this.ipcFactory&&this.rpc===pipeRpc)return {available:false,ipcConnected:false,error:desktopPlatformHint};
  const [h,i,v]=await Promise.allSettled([this.discover(),(async()=>{
    if(!this.ipcFactory)return false;
    const ipc=this.ipcFactory();try{await ipc.connect();return true}finally{ipc.close()}
  })(),this.version()]);
  const names=h.status==='fulfilled'?this.tools.map(t=>t.name):[];
  const access=await desktopReadAccess(names,(name,args)=>this.call(name,args,{timeoutMs:2500}));
  const workflowHost={binding:'unbound'};
  return {...access,workflowHost,readiness:desktopReadiness({...access,workflowHost},{}),toolsDiscovered:names.length>0,ipcConnected:i.value===true,desktopVersion:v.value??null,
    ipcError:i.reason?.message,tools:names,advertisedModelCount:modelCatalog(this.tools).size,cancelSupported:i.value===true};
 }
}
