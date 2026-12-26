import {randomUUID} from 'node:crypto';import {realpath,stat} from 'node:fs/promises';import {join,resolve,relative,isAbsolute} from 'node:path';
import {inferProjectKey,projectStateHome} from '../../core/project-settings.mjs';
import {AgentAdapter,Jobs,NotInstalledError,seconds,stateHome} from '../adapter-contract.mjs';import {locateBinary} from './binary-locator.mjs';import {RpcClient} from './rpc-client.mjs';import {assessAnswer} from '../../core/verifier.mjs';import {HandoffBoard} from '../../core/handoff-board.mjs';import {safeId} from '../../core/task-store.mjs';import {redact} from '../../core/redactor.mjs';import {createWorktree,worktreeMarker,handoffToDesktop as protectWorktree} from '../../core/worktree.mjs';
import {dispatchIdentity} from '../../core/execution-route.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {resolveWorkspaceLayout,ensureDir,ensureSafeDir} from '../../core/workspace-layout.mjs';
import {effortReceipt,validateEffort} from '../../core/effort.mjs';
import {acquireSlot,listSlots,releaseSlot as returnSlot,retireSlot} from '../../core/slot-pool.mjs';
import {safeWriteTaskArchive} from '../../core/archive-writer.mjs';
import {registerWorkerPid,unregisterWorkerPid} from '../../core/worker-guard.mjs';
export class AppServerAdapter extends AgentAdapter{
 constructor({config={},connect,desktop,routeForRepo,ledger=new RunLedger(stateHome(config)),board=new HandoffBoard(stateHome(config)),releaseWriter,protect=protectWorktree,now=Date.now}={}){super('codex-app-server',{cancel:true,models:true});this.config=config;this.connect=connect??(async({retryInitialize}={})=>{const p=await this.health();if(!p.available)throw new NotInstalledError(p.nextStep);const windowsSandbox=this.config.codexWindowsSandbox!==undefined?this.config.codexWindowsSandbox:(process.platform==='win32'?'unelevated':null);return RpcClient.open(p.bin,{windowsSandbox,retryInitialize})});Object.assign(this,{desktop,board,ledger,routeForRepo,releaseWriter,protect,now});this.jobs=new Jobs();this.threads=new Map();this.byTurn=new Map();this.pendingStarts=new Map()}
 health(){return locateBinary('codex',{custom:this.config.codexBin})}
 async rpc(options){if(!this.connection)this.connection=Promise.resolve().then(()=>this.connect(options)).then(async c=>{const home=stateHome(this.config),pid=c.child?.pid;if(Number.isInteger(pid)&&pid>0)await registerWorkerPid(home,pid,{agent:'codex'}).catch(()=>{});c.on('notification',m=>this.event(m));c.once('disconnect',e=>{if(Number.isInteger(pid)&&pid>0)void unregisterWorkerPid(home,pid).catch(()=>{});this.connection=null;this.quotaCache=null;for(const r of this.jobs.rows.values())if(r.status==='running')this.finish(r,'unknownSubmission',{error:e.message})});return c}).catch(e=>{this.connection=null;throw e});return this.connection}
 async models(){return (await (await this.rpc()).call('model/list',{})).data}
 async quota({fresh=false}={}){if(!fresh&&this.quotaCache&&this.now()<this.quotaCache.until)return this.quotaCache.value;const value=await (await this.rpc()).call('account/rateLimits/read',{});this.quotaCache={value,until:this.now()+60000};return value}
 event({method,params:p={}}){const id=p.turnId??p.turn?.id;const row=this.byTurn.get(id);if(!row){const waiting=this.pendingStarts.get(p.threadId);if(waiting&&id&&waiting.length<2048)waiting.push({method,params:p});return}if(row.status!=='running'||p.threadId!==row.threadId)return;
 row.observedEffort=p.turn?.effort??p.turn?.reasoningEffort??row.observedEffort;
 if(method==='item/agentMessage/delta'){row.partial=(row.partial??'')+(p.delta??'');return}
 if(method==='thread/tokenUsage/updated')row.tokens=p.tokenUsage?.last?.totalTokens??row.tokens;
 row.trace.push({type:method,itemType:p.item?.type});if(method==='item/completed'&&p.item?.type==='agentMessage')row.final=p.item.text;
 if(method==='turn/completed'){row.observedModel=p.turn.model??row.observedModel;row.tokens=p.turn.usage?.totalTokens??row.tokens;row.costUsd=p.turn.costUsd??null;const answer=redact(row.final??row.partial??'');this.finish(row,p.turn.status==='completed'?assessAnswer(answer,{prompt:row.prompt}).status:p.turn.status==='interrupted'?'cancelled':'failed',{answer,error:p.turn.error?.message});this.byTurn.delete(id)}}
 running(thread){return this.pendingStarts.has(thread)||[...this.jobs.rows.values()].some(r=>r.threadId===thread&&r.status==='running')}
 active(thread){return this.running(thread)||[...this.jobs.rows.values()].some(r=>r.threadId===thread&&r.status==='unknownSubmission')}
 async run(scope,args){
   if(typeof scope!=='string'||!scope.trim())throw Error('Explicit scope required');
   if(!args.prompt?.trim())throw Error('Prompt required');
   const meta=this.threads.get(args.threadId);
   if(args.threadId&&(!meta||meta.scope!==scope||meta.released||meta.releasing||meta.protected||meta.failedSetup))throw Error('Thread not owned by this scope/workspace');
   if(meta&&(meta.starting||this.active(args.threadId)))throw Error('Thread already busy or uncertain');
   if(meta)meta.starting=true; // Reserve before any await (including unarchive/resume).
   try{return await this.startTurn(scope,args,meta);}finally{if(meta)meta.starting=false;}
 }
 async startTurn(scope,args,previous){
 const ephemeral=args.ephemeral??['ask','review'].includes(args.mode);
 const {prompt,project,threadId}=args,wait=seconds(args.syncWaitSec),settings=this.config.codexChannelA??{};
 const effort=validateEffort(args.effort,'codex');
 if(previous&&args.effort===''&&previous.effort)throw Error('Codex cannot reset effort on resume; start a new session');
 const reqRepo=args.repo??args.repoPath;
 if(previous&&reqRepo&&previous.repoPath&&relative(resolve(previous.repoPath),resolve(reqRepo))!=='')throw Error('Thread not owned by this repository');
 const repoPath=previous?previous.repoPath:reqRepo,layout=resolveWorkspaceLayout({repoPath,config:this.config});
 // The connection is shared. An individual cancellation must not abort another caller's handshake.
 args.signal?.throwIfAborted();
 const rpc=await this.rpc({retryInitialize:true});
 args.signal?.throwIfAborted();
 const jobId=args.jobId??randomUUID();let worktree=previous?previous.worktree:args.worktree,cwd,slotLease,thread=threadId;
 if(previous){
   if(args.worktree&&(!worktree||relative(worktree.path,args.worktree.path)!==''))throw Error('Thread not owned by this workspace');
   if(args.mode==='coding'&&!worktree)throw Error('Coding requires a linked worktree');
   if(worktree&&args.project&&args.project!==previous.project)throw Error('Thread not owned by this project');
   cwd=await realpath(previous.cwd);
   if(relative(previous.cwd,cwd)!==''||(worktree&&!(await stat(join(cwd,'.git'))).isFile()))throw Error('Thread workspace changed');
   if(previous.slotLease){
     const lease=previous.slotLease,held=(await listSlots({...lease,agent:'codex'})).find(s=>s.slotIndex===lease.slotIndex);
     if(held?.status!=='busy'||held.retired||held.handedOff||held.jobId!==lease.jobId||relative(held.worktreePath,cwd)!==''){
       previous.released=true;throw Error('Thread no longer owns this slot lease');
     }
   }
 }else if(args.mode==='coding'&&!worktree&&args.repo&&!settings.worktreeDir){
   const slot=await acquireSlot({repo:args.repo,project,branch:args.branch,ref:args.ref,jobId,config:this.config});
   worktree=slot.worktree;cwd=worktree.path;slotLease={repo:worktree.repo,slotIndex:slot.slotIndex,worktreePath:cwd,jobId,home:stateHome(this.config)};
 }else if(worktree||args.mode==='coding'){
   const name=safeId(project);const base=resolve(settings.worktreeDir||join(stateHome(this.config),'legacy-worktrees'));await ensureDir(base);const actualBase=await realpath(base);
   const group=join(actualBase,name);await ensureDir(group);const root=await realpath(group);if(relative(actualBase,root)!==name)throw Error('Project group redirects outside configured directory');
   if(!worktree){if(!args.repo)throw Error('Coding requires an explicit repository or a linked worktree');worktree=await createWorktree({repo:args.repo,path:join(root,randomUUID()),branch:args.branch??null})}
   cwd=await realpath(worktree.path);if(!(await stat(join(cwd,'.git'))).isFile())throw Error('Coding requires a linked Git worktree');const r=relative(root,cwd);if(r.startsWith('..')||isAbsolute(r))throw Error('Worktree outside project group');
   if(args.worktree){
     const marker=await worktreeMarker(cwd).catch(e=>{if(e.code!==128)throw e;});
     if(marker?.pooled||marker?.handedOffToDesktop)throw Error('Explicit worktree is pooled or handed off');
   }
 }else{
   const root=settings.desktopProjectRoot&&resolve(settings.desktopProjectRoot);
   cwd=await realpath(settings.groupDir?await ensureDir(resolve(settings.groupDir)):
     root&&(await stat(root).catch(()=>null))?.isDirectory()?root:await ensureSafeDir(layout.workspaceRoot,layout.codexHub));
 }
 const sandboxPolicy=worktree?{type:'workspaceWrite',writableRoots:[cwd],networkAccess:false}:{type:'readOnly'};
 if(previous){
   await previous.archiveDone;
   args.signal?.throwIfAborted();
   if(previous.archived){await rpc.call('thread/unarchive',{threadId});previous.archived=false;}
   if(previous.rpc!==rpc){await rpc.call('thread/resume',{threadId,cwd,sandbox:worktree?'workspace-write':'read-only',approvalPolicy:'never'});previous.rpc=rpc;}
 }else{
   try{
     args.signal?.throwIfAborted();
     const result=await rpc.call('thread/start',{cwd,ephemeral,sandbox:worktree?'workspace-write':'read-only',approvalPolicy:'never'});
     thread=result.thread.id;
     this.threads.set(thread,{scope,cwd,ephemeral,worktree,project,rpc,repoPath,slotLease,starting:true,model:result.model??null});
     if(!ephemeral){const name=redact(args.title?.trim().split(/\r?\n/)[0]||project||'Review').slice(0,80);await rpc.call('thread/name/set',{threadId:thread,name:'[AGY] '+name});}
   }catch(e){if(thread){const m=this.threads.get(thread);m.starting=false;m.failedSetup=true;if(!slotLease)m.released=true;}if(slotLease){await returnSlot(slotLease);if(thread)this.threads.get(thread).released=true;}throw e;}
 }
 const row=this.jobs.begin(scope,jobId),meta=this.threads.get(thread);
 const rawTitle=args.title?.trim()||prompt.trim().split(/\r?\n/)[0];
 Object.assign(row,{threadId:thread,prompt,submitting:true,started:Date.now(),cwd,repoPath,role:args.role??(worktree?'builder':undefined),archiveThread:settings.archiveThreadOnDone!==false&&!meta.ephemeral&&args.keepOpen!==true,model:args.model??meta.model,slot:args.slot?.trim()||args.mode||'codex',title:redact(rawTitle).slice(0,80)});
 if(meta.slotLease)Object.assign(row,{slotIndex:meta.slotLease.slotIndex,worktreePath:cwd});
 const pending=[];this.pendingStarts.set(thread,pending);if(!previous)meta.starting=false;
 const builder=!['review','ask'].includes(args.mode)&&(args.mode==='coding'||args.role==='builder');
 try{
   const repoPath=builder?(worktree?.repo??args.repo??args.repoPath??cwd):args.repoPath;
   row.effort=effort;
   const binding=builder&&!args.routeId&&repoPath?await this.routeForRepo?.(repoPath):args;
   await this.ledger.append(row.jobId,{type:'dispatch',agent:'codex',threadId:thread,...(builder?{role:'builder'}:{}),...await dispatchIdentity(repoPath,binding??{})})}catch(e){this.pendingStarts.delete(thread);this.finish(row,'failed',{error:e.message});if(slotLease){meta.failedSetup=true;await returnSlot(slotLease);meta.released=true;}throw e}
 // Setup and the dispatch ledger can outlive the caller's connection deadline.
 if(args.signal?.aborted){
   this.pendingStarts.delete(thread);
   row.submitting=false;
   this.finish(row,'cancelled',{error:'已在发送前停止'});
   if(slotLease){meta.failedSetup=true;await returnSlot(slotLease);meta.released=true;}
   return this.poll(row,wait);
 }
 const dispatch=async()=>{try{row.effortSent=true;const res=await rpc.call('turn/start',{threadId:thread,...(effort?{effort}:{}),...(args.model===undefined?{}:{model:args.model}),cwd,sandboxPolicy,approvalPolicy:'never',input:[{type:'text',text:prompt,text_elements:[]}]});if(effort)meta.effort=effort;row.observedEffort=res.turn.effort??res.turn.reasoningEffort;row.turnId=res.turn.id;row.submitting=false;this.byTurn.set(row.turnId,row);for(const event of pending)this.event(event)}catch(e){row.effortRejected=e.rpcRejected;this.finish(row,e.rpcRejected?'failed':'unknownSubmission',{error:e.message})}finally{this.pendingStarts.delete(thread)}};void dispatch();
 if(wait===0)await Promise.race([new Promise(ok=>setImmediate(ok)),row.done]);
 return this.poll(row,wait)}
 status(scope,id,{waitSec=0,...page}={}){return this.poll(this.jobs.get(scope,id),waitSec,page)}
 finish(row,status,fields){
   if(row.status!=='running')return;
   const meta=this.threads.get(row.threadId);
   if(status==='answered'&&row.archiveThread&&!meta.released&&!meta.releasing){
     meta.archiveDone=(async()=>{try{await meta.rpc.call('thread/archive',{threadId:row.threadId});meta.archived=true;}catch{/* optional RPC */}})();
   }
   const archive=this.config.archiveEnabled!==false&&(this.config.workspaceRoot||row.repoPath)?safeWriteTaskArchive({...row,...fields,config:this.config,agent:'codex',status,durationMs:Date.now()-row.started}):null;
   const archiveWait=meta.archiveDone?Promise.race([meta.archiveDone,new Promise(ok=>{const t=setTimeout(ok,250);t.unref?.();})]):null;
   row.persist=Promise.all([archive,archiveWait,this.ledger.append(row.jobId,{type:'stage',agent:'codex',slot:row.slot??'codex',status,...(fields?.error?{error:redact(fields.error).slice(0,300)}:{}),durationMs:Date.now()-row.started,
     ...this.receipt(row),
     threadId:row.threadId,cwd:row.cwd,observedModel:row.observedModel??null,title:redact(row.title).slice(0,80),model:row.model??null,tokens:row.tokens??null,costUsd:row.costUsd??null})]).catch(e=>{row.persistError=e});
   this.jobs.end(row,status,fields);
 }
 receipt(row){return effortReceipt(row.effort,row.observedEffort,!row.effortSent||row.effortRejected);}
 async poll(row,wait,page){const result=await this.jobs.poll(row,wait,page);if(result.status!=='running'){await row.persist;if(row.persistError)throw row.persistError}return {...result,...this.receipt(row)}}
 async cancel(scope,id){const j=this.jobs.get(scope,id);if(j.status!=='running'||!j.turnId)throw Error('No active confirmed turn');await (await this.rpc()).call('turn/interrupt',{threadId:j.threadId,turnId:j.turnId});return {requested:true}}
 async releaseSlot(threadIdOrWorktree,{scope,force=false,repoPath}={}){
   const path=typeof threadIdOrWorktree==='string'?threadIdOrWorktree:threadIdOrWorktree?.path;
   const entry=this.threads.has(threadIdOrWorktree)?[threadIdOrWorktree,this.threads.get(threadIdOrWorktree)]:[...this.threads].find(([,m])=>m.slotLease&&!m.released&&m.scope===scope&&path&&relative(m.cwd,path)==='');
   const [id,m]=entry??[];
   if(!m&&force&&path){
     const home=stateHome(this.config),slots=await listSlots({repo:repoPath,agent:'codex',home});
     const orphan=slots.find(s=>s.status==='busy'&&!s.retired&&!s.handedOff&&relative(s.worktreePath,path)==='');
     if(orphan)return retireSlot({repo:orphan.repo,agent:'codex',slotIndex:orphan.slotIndex,worktreePath:orphan.worktreePath,jobId:orphan.jobId,reason:'postRestartForce',home});
   }
   if(!m?.slotLease||m.scope!==scope||m.releasing||m.released||m.protected)throw Error('Slot not owned by this thread/scope');
   const uncertain=this.active(id)&&!this.running(id);
   if(m.starting||(force?this.running(id):this.active(id)))throw Error('Stop and reconcile active writer first');
   m.releasing=true;try{await m.archiveDone;const slot=uncertain?await retireSlot({...m.slotLease,reason:'uncertainWriter'}):await returnSlot(m.slotLease);m.released=true;return slot;}finally{m.releasing=false;}
 }
 async handoffToDesktop(threadId,{scope,card,repoPath,cwd,gitDir}={}){const m=this.threads.get(threadId);if(!m||m.scope!==scope||m.releasing||m.released||!this.desktop)throw Error('Desktop handoff unavailable');if(m.starting||this.active(threadId))throw Error('Stop and reconcile active writer first');
 m.releasing=true;try{
 // Do not hand ownership to another writer before completed turns are durable.
 for(const r of this.jobs.rows.values())if(r.threadId===threadId){await r.persist;if(r.persistError)throw r.persistError}
 const key=await inferProjectKey(repoPath,m.repoPath,m.worktree?.repo,cwd,gitDir,m.cwd,m.gitDir);
 const board=key?new HandoffBoard(projectStateHome(stateHome(this.config),key)):this.board;
 const rpc=await this.rpc();let target=threadId;
 if(m.archived){try{await rpc.call('thread/unarchive',{threadId});m.archived=false;}catch{/* optional RPC */}}
 if(m.ephemeral){target=(await rpc.call('thread/fork',{threadId,ephemeral:false,cwd:m.cwd})).thread.id;await rpc.call('thread/name/set',{threadId:target,name:'[AGY] Desktop handoff'})}
 if(m.worktree&&!m.protected){await this.protect(m.worktree);m.protected=true;}
 // Drop the app-server subscription before the desktop is allowed to become the writer.
 await rpc.call('thread/unsubscribe',{threadId});if(target!==threadId)await rpc.call('thread/unsubscribe',{threadId:target});
 if(m.worktree&&this.releaseWriter)await this.releaseWriter(m.worktree);else if(m.slotLease)await retireSlot(m.slotLease);m.released=true;
 const saved=await board.publish(card,{codexThreadId:target});await this.desktop.call('navigate_to_codex_page',{threadId:target},{mutation:true});return {threadId:target,card:saved,writerReleased:true};}finally{m.releasing=false}}
}
