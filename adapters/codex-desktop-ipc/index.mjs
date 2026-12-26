import {verifyDesktopIdentity} from '../../core/native-project.mjs';
import {confirmedInput} from './delegation.mjs';
import {realpath} from 'node:fs/promises';
import {canonicalRepoKey,resolveRepoIdentity,resolveGitTop} from '../../core/execution-route.mjs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {AgentAdapter,stateHome} from '../adapter-contract.mjs';import {TaskStore,withLock} from '../../core/task-store.mjs';import {taskId,transition,validateRetry} from '../../core/idempotency.mjs';import {TurnEvidence} from '../../core/turn-evidence.mjs';import {assessAnswer,resolveSelection,validateSelection} from '../../core/verifier.mjs';import {DesktopClient,recordedMode,receiptDigest} from './desktop-client.mjs';
const signature=(text,exact=false)=>createHash('sha256').update(exact?text:text.trim()).digest('hex');
export function desktopTaskId(scope,requestKey,{threadId,createTarget}){
 return taskId(scope,requestKey,threadId??'create:'+JSON.stringify(createTarget));
}
// A native acknowledgement pins a plain userMessage to one exact turn.
// Without that id only the target's full, source-tagged delegation is enough.
function matchesCreation(job,t){
 const items=t.items??[];
 const inputs=items.filter(i=>i.type==='userMessage'||(i.namespace==='codex_app'&&
   ['create_thread','send_message_to_thread'].includes(i.name)));
 if(inputs.length!==1||t.truncated||t.nextItemCursor)return false;
 const [input]=inputs;
 if(input.type==='userMessage'){
   if(!job.acknowledgedTurnId||job.acknowledgedTurnId!==t.id||input.truncated||input.textTruncated||
     inputSignature(input,true)!==job.promptSignature)return false;
 }else{
   try{if(signature(confirmedInput(t,job.controller,'create_thread'),true)!==job.promptSignature)return false}
   catch{return false}
 }
 const finals=items.filter(i=>i.type==='agentMessage'&&i.phase==='final_answer');
 return t.status!=='completed'||(finals.length===1&&!finals[0].textTruncated&&!finals[0].truncated);
}
function matchesReuse(job,t){
 if(!Array.isArray(job.baselineTurns)||job.baselineTurns.includes(t.id)||!Array.isArray(t.items))return false;
 const delegated=t.items.some(i=>i.namespace==='codex_app'&&i.name==='send_message_to_thread');
 if(delegated){
   try{if(signature(confirmedInput(t,job.scope),true)!==job.promptSignature)return false;}
   catch{return false;}
 }else{
   const inputs=t.items.filter(i=>i.type==='userMessage');
   if(!job.acknowledgedTurnId||job.acknowledgedTurnId!==t.id||inputs.length!==1||
     inputs[0].truncated||inputs[0].textTruncated||inputSignature(inputs[0],true)!==job.promptSignature)return false;
 }
 const finals=t.items.filter(i=>i.type==='agentMessage'&&i.phase==='final_answer');
 return t.status!=='completed'||(finals.length===1&&!finals[0].truncated&&!finals[0].textTruncated);
}
async function assertWorkflowThread(raw,threadId,workflow,client){
 if(workflow.worktreePath){
  const tree=await realpath(workflow.worktreePath);
  if(canonicalRepoKey(tree)!==canonicalRepoKey(workflow.worktreePath)||
    canonicalRepoKey(await resolveGitTop(tree))!==canonicalRepoKey(tree)||
    await resolveRepoIdentity(tree,{strictGit:true})!==workflow.projectKey)
    throw Error('派活工作树已变化');
  await client.workflowProject(workflow.projectId,workflow.repoPath);
 }
 const t=raw?.thread;
 if(t?.id!==threadId||t.kind!=='codex'||t.hostId!=='local'||!t.cwd||
   (t.projectId!=null&&t.projectId!==workflow.projectId)||
   canonicalRepoKey(await realpath(t.cwd))!==canonicalRepoKey(workflow.repoPath))
   throw Error('原生会话与所选本地 Codex 项目不匹配');
}
function inputSignature(item,exact){let text;if(item.type==='userMessage')text=item.text??item.content?.filter(c=>c.type==='text'||c.type==='inputText').map(c=>c.text).join('');
 else if(item.type==='functionCallOutput'&&item.namespace==='codex_app'&&['send_message_to_thread','create_thread'].includes(item.name)){
 if(item.output?.truncated)return null;
 const content=item.output?.text??'';if(content.trimStart().startsWith('<codex_delegation>'))text=content.match(/<input>([\s\S]*)<\/input>/)?.[1]?.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
 }return typeof text==='string'?signature(text,exact):null}
const targetLock=(home,id)=>join(home,'locks',taskId('desktop','target',id));
function snapshot(r){const s=r?.thread?.status,active=r?.turns?.find(t=>t.status==='inProgress');const type=typeof s==='string'?s:s?.type;if(!Array.isArray(r?.turns)||!['active','running','idle','ready','notLoaded'].includes(type))throw Error('Unknown desktop activity; refusing submission');return {busy:!!active||['active','running'].includes(type),active,needsInput:!!s?.activeFlags?.length,latestTurnId:r.turns[0]?.id}}
export class DesktopAdapter extends AgentAdapter{
 constructor({home=stateHome(),client=new DesktopClient(),evidence=new TurnEvidence()}={}){super('codex-desktop',{cancel:'transport-dependent',models:true});Object.assign(this,{home,client,evidence,store:new TaskStore(home)})}
 health(){return this.client.health()} models(){return this.client.models()}
 async owned(scope,id){const r=await this.store.get(id);if(!r||r.scope!==scope)throw Error('Unknown scoped task');return r}
 async run(scope,args){const {threadId,requestKey,prompt,busyPolicy='reject',createTarget,workflow}=args;if(!prompt?.trim()||!['reject','steer'].includes(busyPolicy)||(!threadId&&!createTarget)||(threadId&&createTarget))throw Error('Invalid desktop request');const target=threadId??'create:'+JSON.stringify(createTarget);const id=desktopTaskId(scope,requestKey,{threadId,createTarget});
 return withLock(targetLock(this.home,target),async()=>{const old=await this.store.get(id);if(old)return old;let conn,attempted=false;
 let job={id,scope,threadId,requestKey,status:'queued',workObserved:false,promptSignature:signature(prompt,!!workflow),successVerified:false,...(workflow?{workflow,projectKey:workflow.projectKey,slot:workflow.role,model:args.model}:{}),};
 try{if(!workflow)conn=await this.client.transport();const ipc=conn?.ipc;const useTools=!ipc||!threadId;
 if(workflow&&threadId)await this.client.verifyWorkflowThread(threadId,workflow.projectId);
 if(workflow&&createTarget&&(createTarget.type!=='project'||createTarget.environment?.type!=='local'||createTarget.projectId!==workflow.projectId))
   throw Error('工作流需要原生本地项目目标');const evidence=threadId?await this.evidence.read(threadId):null;
 const selection=resolveSelection(args,args.binding??{},evidence?{model:evidence.model,thinking:evidence.effort}:null);let {model,thinking}=selection;
 if(model||thinking){if(!await this.client.verified())throw Error('Desktop build not locally verified');validateSelection(model,thinking,await this.models())}
 const owner=!useTools?(await ipc.owner(threadId)).handledByClientId:null;if(!useTools&&!owner)throw Error('Desktop owner unavailable');
 let collaborationMode;
 if(!useTools&&(model||thinking)){const settings=await ipc.modelSettings(threadId,owner);const mode=settings?.collaborationMode??await recordedMode(this.evidence,threadId,evidence?.turnId);
 if(!settings?.model||!mode?.settings||!mode.mode||mode.mode!==settings.mode)throw Error('Cannot safely preserve desktop collaboration mode for an override');
 collaborationMode={...mode,settings:{...mode.settings,model:model??settings.model,reasoning_effort:thinking??(model===settings.model?mode.settings.reasoning_effort:null)}};}
 const raw=threadId?await this.client.read(threadId):null;
 if(workflow&&threadId)await assertWorkflowThread(raw,threadId,workflow,this.client);
 const s=raw?snapshot(raw):{busy:false,needsInput:false};
 if(s.needsInput||s.busy&&(busyPolicy!=='steer'||useTools||!s.active||model||thinking))throw Error('Desktop busy or needs input; nothing sent');
 if(args.parentTaskId){const p=await this.owned(scope,args.parentTaskId);if(p.threadId!==threadId)throw Error('Retry target differs');const check=validateRetry(p,{requestKey,successorId:await this.store.successor(p.id),...s});if(!check.ok)throw Error('Retry refused: '+check.failedGates.join(','));job.parentTaskId=p.id}
 // Host identity and advertised tool are checked before crossing the uncertain-send boundary.
 const method=threadId?'send_message_to_thread':'create_thread';if(useTools){if(!this.client.pipe)await this.client.discover();if(!this.client.tools.some(t=>t.name===method)||!this.client.controllerThreadId||!this.client.controllerTurnId)throw Error('Authorized desktop caller or target tool unavailable')}
 if(workflow){
   const checked=await this.client.workflowProject(workflow.projectId,workflow.repoPath);
   if(checked?.projectId!==workflow.projectId||!checked.repoPath||
      canonicalRepoKey(await realpath(checked.repoPath))!==canonicalRepoKey(await realpath(workflow.repoPath)))
     throw Error('桌面项目核对失败');
   if(createTarget){
     if(typeof workflow.runId!=='string'||!workflow.runId)throw Error('缺少运行编号');
     job.controller=this.client.controllerThreadId;job.createdForWorkflow=true;
   }
   await verifyDesktopIdentity(workflow.identity,workflow.worktreePath??workflow.repoPath,workflow.repoPath);
 }
 const nativeArgs=useTools?{...(threadId?{threadId,...(workflow?{hostId:'local'}:{})}:{target:createTarget,
    ...(workflow?{title:'经纬 · '+workflow.nodeId+' · '+workflow.runId.slice(0,8)}:{})}),prompt,...(model?{model}:{}),...(thinking?{thinking}:{})}:null;
 let sendApproved;
 if(workflow&&this.client.authorizeWorkflow){
   if(!useTools||typeof args.beforeMutation!=='function')throw Error('缺少工作流发送前核对');
   sendApproved=await this.client.authorizeWorkflow({method,args:nativeArgs,workflow,scope,jobId:id});
   if(typeof sendApproved!=='function')throw Error('宿主未批准本次桌面操作');
   // Authorization may have yielded to a user. Recheck project identity
   // and membership before the existing final conversation/run checks.
   await verifyDesktopIdentity(workflow.identity,workflow.worktreePath??workflow.repoPath,workflow.repoPath);
   await this.client.workflowProject(workflow.projectId,workflow.repoPath);
   if(threadId)await this.client.verifyWorkflowThread(threadId,workflow.projectId);
   job.delegatedBy=this.client.controllerThreadId;
 }
 job={...transition(job,'begin'),transport:useTools?'codex-app-tools':'codex-ipc',cancelSupported:!useTools,expectedModel:selection.expectedModel,expectedEffort:selection.expectedEffort,baselineTurns:raw?.turns.map(t=>t.id)??[]};await this.store.put(job);
 // The host holds the module lock. Recheck after native discovery, history,
 // project verification and the durable write, immediately before mutation.
 if(workflow&&args.beforeMutation){
   try{await args.beforeMutation();}
   catch(error){
     return this.store.put({...job,status:'failed',controlBlocked:true,
       requiresNewPreview:error?.requiresNewPreview===true,error:error.message});
   }
 }
 attempted=true;
 const opts={ownerId:owner,model,thinking,collaborationMode,cwd:raw?.thread?.cwd,clientUserMessageId:id};const result=sendApproved?await sendApproved():useTools?await this.client.call(method,nativeArgs,{mutation:true}):await (s.busy?ipc.steerTurn(threadId,prompt,opts):ipc.startTurn(threadId,prompt,opts));
 if(workflow&&((!threadId&&!result?.threadId)||(threadId&&result?.threadId&&result.threadId!==threadId)))
   throw Error('原生桌面回执未确认目标会话');
 return await this.store.put({...transition(job,'ack'),...(workflow?{acknowledgedTurnId:result.turnId??null}:{}),threadId:result.threadId??threadId??null,turnId:result.turnId??null,clientThreadId:result.clientThreadId??null});
 }catch(e){if(!attempted&&args.parentTaskId)throw e;return this.store.put({...job,status:attempted?'unknownSubmission':'failed',error:e.message})}finally{conn?.ipc?.close()}})}
 async status(scope,id){const initial=await this.owned(scope,id);return withLock(targetLock(this.home,initial.threadId??id),async()=>{const job=await this.owned(scope,id);if(!job.threadId||job.status==='failed')return job;const uncertain=()=>{
   const view={...job,status:'unknownSubmission',answer:undefined,promptVerified:false,
     selectionVerified:false,error:'原生会话、派活原文或答复尚未核实，未重新发送'};
   return job.status==='answered'&&job.promptVerified?view:this.store.put(view);
 };
 let raw;
 try{
   if(job.workflow?.identity){
     const w=job.workflow;
     await verifyDesktopIdentity(w.identity,w.worktreePath??w.repoPath,w.repoPath);
     await this.client.workflowProject(w.projectId,w.repoPath);
   }
   raw=await this.client.readTask(job);
   if(job.workflow)await assertWorkflowThread(raw,job.threadId,job.workflow,this.client);
 }catch(e){if(job.workflow)return uncertain();throw e;}
 if(job.workflow?.worktreePath&&!Array.isArray(job.baselineTurns))return uncertain();
 const turns=raw.turns??[], boundary=turns.findIndex(t=>job.baselineTurns?.includes(t.id));
 // A truncated window is not evidence that a matching old message belongs to this send.
 const newer=boundary>=0?turns.slice(0,boundary):job.baselineTurns?.length?[]:turns;
 const matches=newer.filter(t=>t.items?.some(i=>inputSignature(i,!!job.workflow)===job.promptSignature));const t=job.turnId?raw.turns?.find(t=>t.id===job.turnId):matches.length===1?matches[0]:null;
 if(job.delegatedBy&&!t&&matches.length>1)return uncertain();
 if(job.delegatedBy&&t){
   const inputs=t.items?.filter(i=>i.type==='userMessage'||(i.namespace==='codex_app'&&['create_thread','send_message_to_thread'].includes(i.name)));
   if(inputs?.length!==1||t.truncated||t.nextItemCursor||inputs[0].truncated||inputs[0].output?.truncated)return uncertain();
   try{
     const method=job.createdForWorkflow?'create_thread':'send_message_to_thread';
     if(signature(confirmedInput(t,job.delegatedBy,method),true)!==job.promptSignature)return uncertain();
   }catch{return uncertain()}
   if(!job.createdForWorkflow&&!matchesReuse(job,t))return uncertain();
 }
 if(job.createdForWorkflow){
   if(!t&&!turns.length&&job.status==='submitted')return job;
   if(!t||!matchesCreation(job,t))return uncertain();
 }
 if(job.workflow?.worktreePath&&((t&&!matchesReuse(job,t))||(!t&&(job.turnId||matches.length>1))))return uncertain();
 if(!t)return job.status==='sending'||(job.workflow&&job.turnId)?this.store.put({...job,status:'unknownSubmission'}):job;
 if(job.workflow&&!t.items?.some(i=>inputSignature(i,true)===job.promptSignature))
   return this.store.put({...job,status:'unknownSubmission',error:'桌面回读未核实派活原文'});
 if(job.workflow)job.promptVerified=true;
 const seen=await this.evidence.read(job.threadId,t.id);const items=t.items??[],msgs=items.filter(i=>i.type==='agentMessage'&&i.phase!=='commentary'), finals=msgs.filter(i=>i.phase==='final_answer'),answer=(finals.length?finals:msgs).map(i=>i.text).join('\n');const status=t.status==='completed'?assessAnswer(answer,{prompt:items.find(i=>i.type==='userMessage')?.text??''}).status:['failed','interrupted'].includes(t.status)?'failed':raw.thread?.status?.activeFlags?.length?'needsInput':'running';return this.store.put({...job,status,turnId:t.id,answer,...(job.workflow?{error:null,
   ...(status==='answered'&&!Object.hasOwn(job,'headDigest')?{headDigest:receiptDigest(t)}:{})}:{}),workObserved:job.workObserved||items.some(i=>/Execution|fileChange|ToolCall|functionCall|webSearch/i.test(i.type)),observedModel:seen?.model??null,observedEffort:seen?.effort??null,selectionVerified:!!seen&&(!job.expectedModel||seen.model===job.expectedModel)&&(!job.expectedEffort||seen.effort===job.expectedEffort)})})}
 async cancel(scope,id){const j=await this.owned(scope,id);if(!j.cancelSupported)return {supported:false,transport:j.transport};if(!j.turnId)throw Error('Exact turn ID required');const c=await this.client.transport();try{if(!c.ipc)return {supported:false,transport:c.transport};const owner=await c.ipc.owner(j.threadId);return await c.ipc.interruptTurn(j.threadId,j.turnId,owner.handledByClientId)}finally{c.ipc?.close()}}
}
