import {createHash,randomUUID} from 'node:crypto';
import {realpath,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {atomicJson,readJson,safeId,withLock,LockBusyError} from '../core/task-store.mjs';
import {localPath,projectKey} from '../core/project-settings.mjs';
import {canonicalRepoKey} from '../core/execution-route.mjs';
import {DispatchJournal} from '../core/dispatch-journal.mjs';
import {RunLedger} from '../core/run-ledger.mjs';
import {registered,worktreeGit} from '../core/worktree.mjs';
import {getWorkflowRun} from '../core/workflow-run.mjs';
import {makeHandoff,receiveHandoff,receiveLinkedHandoff} from '../core/handoff-protocol.mjs';

const hash=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const required=['test','review'];
const bindingWaitMs=15000;
class DeliveryError extends Error {}
const check=(ok,message='交接来源与本地交付记录不一致')=>{if(!ok)throw new DeliveryError(message)};
const location=(home,id)=>join(home,'handoff-protocol','bindings',safeId(id)+'.json');
const pipeline=(home,id)=>join(home,'pipeline-runs',safeId(id)+'.json');
const fields=['repoPath','worktreePath','runId','goalRoot','conversationId'];
const referenceFields=['requirements','constraints','decisions'];
const strictKeys=(value,allowed)=>check(value&&Object.keys(value).every(k=>allowed.includes(k)),'不支持的交接字段');
const git=async(path,...args)=>(await worktreeGit(path,['--no-replace-objects',...args])).trim();

async function scope({repoPath,worktreePath,goalRoot,conversationId}){
  check([repoPath,worktreePath,goalRoot].every(localPath)&&typeof conversationId==='string'&&
    /^[a-zA-Z0-9_-]{1,128}$/.test(conversationId),'需要主仓、交付工作树、目标根和会话标识');
  const [repo,path,root]=await Promise.all([repoPath,worktreePath,goalRoot].map(p=>realpath(p)));
  check((await stat(root)).isDirectory());
  const projectRef=hash('goal',canonicalRepoKey(root));
  return {repo,path,root,projectRef,sessionRef:hash(projectRef,conversationId)};
}

// Only local WARP records determine the evidence. Neither the packet nor a legacy card
// can select a repository, change the required checks or assert an outcome.
async function evidence(home,s,identity){
  const {repo,path}=identity;
  const ref=s.dispatch?.ref;
  check(s.status==='succeeded'&&s.phase==='done'&&!s.supersededBy&&s.commits?.length===1&&
    s.repo===repo&&s.path===path&&ref?.taskId===s.id&&ref.projectKey===s.key&&
    ref.agent==='codex'&&ref.role==='builder'&&s.key===await projectKey(repo,{strictGit:true})&&
    s.key===await projectKey(path,{strictGit:true}));
  const {record}=await registered({repo,path});
  check(!record.pooled&&!record.handedOffToDesktop&&record.branch===s.branch&&record.base===s.worktree.base&&
    await git(path,'symbolic-ref','HEAD')==='refs/heads/'+record.branch);
  const row=await new DispatchJournal(home).inspect(ref);
  check(row?.status==='answered'&&row.jobId===ref.requestId&&row.threadId&&row.threadId===s.threadId);
  const [commit,treeHash,baseTree,...parents]=(await git(path,'rev-parse','HEAD','HEAD^{tree}','HEAD^^{tree}','HEAD^@')).split(/\r?\n/);
  const {test,review}=s;
  check(parents.length===1&&parents[0]===record.base&&commit===s.commits[0]&&treeHash===s.tree&&
    test?.treeHash===treeHash&&review?.treeHash===treeHash&&review.baseTreeHash===baseTree&&
    localPath(review.repoPath)&&canonicalRepoKey(review.repoPath)===canonicalRepoKey(path)&&review.passed===true&&!review.pendingReview);
  const latest=await new RunLedger(home).findReviewReceipt({repoPath:path,treeHash,baseTreeHash:baseTree});
  check(latest?.runId==='guard'&&latest.passed===true);
  // 回执自 5.7.14 起自带 at，账本读取也会补 at。两侧都去掉这两个登记字段再比较。
  const facts=({runId,at,...rest})=>rest;
  check(isDeepStrictEqual(facts(latest),facts(review)));
  const passed=test.status==='passed'&&s.trustTests===true&&test.exitCode===0&&test.configured===true&&
    typeof test.commandHash==='string'&&/^[0-9a-f]{64}$/.test(test.commandHash);
  check(passed||test.status==='skipped');
  return {
    repoRef:hash('repo',s.key,canonicalRepoKey(repo)),worktreeRef:hash('worktree',canonicalRepoKey(path),record.branch),
    taskId:hash('task',s.id,s.task,s.runId??null,s.node??null,row.version,row.requestedThreadId,row.threadId),runId:s.id,requestId:row.jobId,
    generation:row.generation,treeHash,commit,
    checks:[{id:'test',outcome:passed?'passed':'not_run',evidenceRef:hash(s.id,test)},
      {id:'review',outcome:'passed',evidenceRef:hash(s.id,latest)}]
  };
}

// Pipeline lock first, matching pipeline.run. A linked workflow may be cancelled
// concurrently, so hold its writer lock across the last check and receipt.
async function withDelivery(home,input,fn){
  const file=pipeline(home,input.runId);
  return withLock(file+'.lock',async()=>{
    const s=await readJson(file);
    check(s?.id===input.runId);
    const identity=await scope(input);
    const proof=await evidence(home,s,identity);
    const finish=async()=>{
      let stopped=s.manualStop===true||!!await readJson(file+'.stop');
      if(s.runId){
        const run=await getWorkflowRun(home,s.runId,{conversationId:input.conversationId,projectKey:s.key});
        const card=run?.steps.find(x=>x.nodeId===s.id+':delivery');
        check(s.boardLinked&&['running','blocked','cancelled','failed','succeeded','degraded'].includes(run?.status)&&
          card?.pipelineId===s.id&&card.parentNodeId===s.node&&card.summary===proof.commit&&
          card.status===(s.test.status==='passed'?'succeeded':'degraded'));
        stopped ||= ['cancelled','failed'].includes(run.status);
      }
      return fn({...proof,projectRef:identity.projectRef,sessionRef:identity.sessionRef},stopped,identity.root);
    };
    return s.runId?withLock(join(home,'workflow-runs','index.lock'),finish):finish();
  });
}

// Local operator only. A delivery cannot be rebound or given a new expiry by a retry.
export async function registerDelivery(home,input){
  strictKeys(input,[...fields,'goalRevision','ttlMs','links',...referenceFields]);
  const links=input.links===undefined?{}:(await import('./codex-handoff.mjs')).parseLinks(input.links);
  const file=location(home,input.runId);
  return withLock(file+'.lock',async()=>{
    const missing=Symbol();
    check(await readJson(file,missing)===missing,'该运行已经登记');
    check(Number.isSafeInteger(input.ttlMs)&&input.ttlMs>0,'请指定交接有效期（毫秒）');
    return withDelivery(home,input,async(proof,stopped)=>{
      const issuedAt=Date.now();
      const packet=makeHandoff({...proof,bindingId:randomUUID(),epoch:1,goalRevision:input.goalRevision,
        issuedAt,expiresAt:issuedAt+input.ttlMs,...Object.fromEntries(referenceFields.map(k=>[k,input[k]??[]]))});
      await atomicJson(file,{packet,revision:packet.goalRevision,stopped,authorized:true,links});
      return {bindingId:packet.bindingId,eventId:packet.eventId,expiresAt:packet.expiresAt};
    });
  });
}

export async function controlDelivery(home,id,command,revision){
  const file=location(home,id);
  return withLock(file+'.lock',async()=>{
    const state=await readJson(file);
    check(state?.authorized===true&&state.packet.runId===id,'交接未登记或已撤权');
    if(command==='revoke')state.authorized=false;
    else if(command==='stop')state.stopped=true;
    else if(command==='unlink'&&['goal','session'].includes(revision)&&state.links?.[revision])delete state.links[revision];
    else if(command==='advance'&&Number.isSafeInteger(revision)&&revision>state.revision)state.revision=revision;
    else throw Error('无效交接操作或目标版本未增加');
    await atomicJson(file,state);
    return {authorized:state.authorized,stopped:state.stopped,revision:state.revision};
  },{waitMs:bindingWaitMs}).catch(e=>{
    if(!(e instanceof LockBusyError))throw e;
    const message=command==='revoke'
      ?'交接记录正忙，本次撤权未生效，原授权可能仍有效，请稍后重试并核对结果'
      :'交接记录正忙，本次控制操作未生效，请稍后重试并核对结果';
    throw Object.assign(new DeliveryError(message),{code:'HANDOFF_CONTROL_BUSY'});
  });
}

export async function deliveryAction(home,args){
  try{return await verifiedAction(home,args)}
  catch(e){
    if(e instanceof LockBusyError&&args?.action==='handoff_receive')
      throw Object.assign(new DeliveryError('交接来源正忙，等待超时，请稍后用原交接包重试'),{code:'HANDOFF_SOURCE_BUSY'});
    if(e instanceof DeliveryError||/^HANDOFF_|^INVALID_HANDOFF$/.test(e.code))throw e;
    throw new DeliveryError('交接核验失败，请检查本地记录与仓库状态');
  }
}

async function verifiedAction(home,args){
  const receive=args.action==='handoff_receive';
  check(receive||args.action==='handoff_export');
  strictKeys(args,['action','bindingId',...fields,...(receive?['packet']:[])]);
  return withVerified(home,args,({expected,context})=>{
    if(receive)return receiveHandoff(home,args.packet,context);
    check(context.now>=expected.issuedAt&&context.now<expected.expiresAt,'交接已过期或尚未生效');
    return {packet:expected,stopped:context.stopped,stale:context.revision!==expected.goalRevision};
  });
}

async function withVerified(home,args,fn){
  const file=location(home,args.runId);
  // Receivers and control operations share a wait budget. Re-read authorization,
  // evidence and expiry under lock, including after a delayed acquisition.
  const receive=args.action==='handoff_receive';
  let acquired=false;
  return withLock(file+'.lock',async()=>{
    acquired=true;
    const state=await readJson(file);
    check(state?.authorized===true&&state.packet.runId===args.runId&&state.packet.bindingId===args.bindingId,'交接未登记或已撤权');
    const {version,digest,eventId,...pinned}=state.packet;
    check(typeof state.stopped==='boolean'&&Number.isSafeInteger(state.revision)&&state.revision>=pinned.goalRevision);
    return withDelivery(home,args,(proof,stopped,root)=>{
      const expected=makeHandoff({...pinned,...proof});
      check(isDeepStrictEqual(expected,state.packet),'交接归属或交付证据发生变化');
      const context={expected,required,revision:state.revision,stopped:state.stopped||stopped,
        enabled:true,authorized:state.authorized,now:Date.now()};
      return fn({expected,context,root,state,file});
    });
  },receive?{waitMs:bindingWaitMs}:undefined).catch(e=>{
    if(receive&&!acquired&&e instanceof LockBusyError)
      throw Object.assign(new DeliveryError('交接记录正忙，等待超时，请稍后用原交接包重试'),{code:'HANDOFF_BUSY'});
    throw e;
  });
}

// Only the local CLI may explicitly sync. Keep the same locks as normal receipt
// through both destinations so that stop/revoke/unlink are serialized with writes.
export async function syncDelivery(home,input,plugins){
  strictKeys(input,['bindingId',...fields,'packet','targets']);
  check(Array.isArray(input.targets)&&input.targets.length>0&&
    input.targets.every(name=>name==='goal'||name==='session'),'请明确选择联动目标');
  const {deliverLinks,parseLinks}=await import('./codex-handoff.mjs');
  return withVerified(home,input,async({expected,context,root,state,file})=>{
    const links=parseLinks(state.links??{});
    check(input.targets.every(name=>Object.hasOwn(links,name)),'联动未登记或已停用');
    const {receipt,targets}=receiveLinkedHandoff(home,input.packet,context,input.targets);
    const done=state.delivered??{};
    const results=await deliverLinks({links,targets,done,projectRoot:root,sessionId:input.conversationId,
      packet:expected,decision:receipt.receipt?.decision??receipt.decision,plugins});
    let changed=false;
    for(const [name,result] of Object.entries(results)){
      if(!done[name]&&['applied','already_applied'].includes(result.status)){
        done[name]={...result,status:'already_applied'};
        changed=true;
      }
    }
    if(changed)await atomicJson(file,{...state,delivered:done});
    const complete=input.targets.every(name=>done[name]&&results[name]);
    return {receipt,results,complete};
  });
}
