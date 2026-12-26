// Local, read-only audit of a recorded delegated echo. Never a send or a workflow transition.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {getWorkflowRun} from '../core/workflow-run.mjs';
import {TaskStore,readJson} from '../core/task-store.mjs';
import {TurnEvidence} from '../core/turn-evidence.mjs';
import {localPath} from '../core/project-settings.mjs';
import {redactData} from '../core/redactor.mjs';
import {canonicalRepoKey} from '../core/execution-route.mjs';
import {verifyDesktopIdentity} from '../core/native-project.mjs';
import {desktopProjectAction} from '../adapters/codex-desktop-ipc/projects.mjs';
import {desktopToolResult,desktopReadFailure} from '../adapters/codex-desktop-ipc/tool-results.mjs';
import {receiptDigest} from '../adapters/codex-desktop-ipc/desktop-client.mjs';
import {desktopTaskId} from '../adapters/codex-desktop-ipc/index.mjs';
import {confirmedInput} from '../adapters/codex-desktop-ipc/delegation.mjs';

const present=s=>typeof s==='string'&&s.trim()&&!/\p{Cc}/u.test(s);
const check=ok=>{if(!ok)throw Error('Unverified desktop receipt')};
const targetMismatch=Symbol('desktop receipt target mismatch');
function unique(rows,match){
  const found=rows.filter(match);
  check(found.length===1);
  return found[0];
}

async function binding(home,{runId,nodeId,conversationId}){
  const run=await getWorkflowRun(home,runId,{conversationId});
  const exec=run?.execution;
  check(run?.conversationId===conversationId&&present(exec?.previewId)&&!exec.desktopReuse&&
    localPath(run.repoPath)&&present(exec.desktopProjectId));
  const step=unique(run.steps,s=>s.nodeId===nodeId);
  const b=step.desktopBinding,obs=step.observation;
  check(step.actualAgent==='codex_desktop'&&['degraded','succeeded'].includes(step.status)&&
    b?.role==='development'&&b.status==='answered'&&b.promptVerified===true&&present(b.jobId)&&
    b.jobId===step.jobId&&b.projectId===exec.desktopProjectId&&present(b.turnId)&&
    present(b.threadId)&&b.threadId!==conversationId&&present(b.headDigest)&&
    obs?.answered===true&&obs.channel==='codex_desktop'&&obs.jobId===b.jobId&&obs.originalJobId===b.jobId);
  check(!run.steps.some(s=>s!==step&&(s.jobId===b.jobId||
    (s.desktopBinding?.threadId===b.threadId&&s.desktopBinding.turnId===b.turnId))));
  const root=step.dynamic?unique(run.steps,s=>s.nodeId===step.parentNodeId):step;
  const placement=unique(exec.placements,p=>p.nodeId===root.nodeId);
  check(placement.agent==='codex'&&placement.location==='desktop'&&placement.lane==='builder');
  // TaskStore.get() can perform redo recovery. Never acquire a write lock or replay a pending write here.
  const store=new TaskStore(home),idx=await readJson(store.index);
  check(idx?.pending===null);
  const job=await store.readTask(b.jobId),w=job?.workflow;
  check(job?.scope===conversationId&&job.delegatedBy===conversationId&&job.transport==='codex-app-tools'&&
    job.status==='answered'&&job.promptVerified===true&&job.selectionVerified===true&&
    job.slot===b.role&&job.turnId===b.turnId&&job.threadId===b.threadId&&job.headDigest===b.headDigest&&
    (!job.acknowledgedTurnId||job.acknowledgedTurnId===b.turnId)&&
    w?.nodeId===nodeId&&w.runId===runId&&w.projectId===b.projectId&&w.role===b.role&&
    !w.worktreePath&&w.repoPath===run.repoPath&&w.projectKey===job.projectKey&&present(job.projectKey)&&
    isDeepStrictEqual(w.identity,exec.desktopIdentity));
  check(present(job.expectedModel)&&job.expectedModel!=='auto'&&present(job.expectedEffort)&&
    [obs.model,step.observedModel,b.lockedModel,job.observedModel,job.model].every(m=>m===job.expectedModel)&&
    [obs.effort,job.observedEffort].every(e=>e===job.expectedEffort)&&
    (!root.configuredModel||root.configuredModel===job.expectedModel)&&
    (!root.configuredEffort||root.configuredEffort===job.expectedEffort));
  check(Array.isArray(job.baselineTurns)&&!job.baselineTurns.includes(b.turnId)&&
    job.requestKey.startsWith(runId+':'+nodeId+':'));
  const target=job.createdForWorkflow===true?
    {createTarget:{type:'project',projectId:b.projectId,environment:{type:'local'}}}:{threadId:b.threadId};
  check(desktopTaskId(conversationId,job.requestKey,target)===b.jobId);
  if(job.createdForWorkflow===true){
    check(!step.dynamic&&job.controller===conversationId&&!job.baselineTurns.length);
  }else{
    const parent=root.desktopBinding;
    check(step.dynamic&&root!==step&&parent?.threadId===b.threadId&&parent.projectId===b.projectId&&
      parent.role===b.role&&present(parent.turnId)&&job.baselineTurns.includes(parent.turnId));
  }
  return {job,step,root,placement,version:run.version};
}

const reads=['list_projects','list_threads','read_thread'];
function reader(tools,job){
  return {async call(name,args){
    check(reads.includes(name));
    const result=await tools['mcp__codex_app__'+name](args);
    const data=desktopToolResult(name,result);
    check(!result.truncated&&!data.truncated);
    if(name==='list_threads')check(data.threads.filter(t=>t.id===job.threadId).length<=1);
    return data;
  }};
}
async function membership(client,job){
  const {repoPath:projectPath,projectId,identity}=job.workflow;
  await verifyDesktopIdentity(identity,projectPath);
  const result=await desktopProjectAction(client,{action:'project_verify',projectPath,projectId,threadId:job.threadId});
  if(result.status==='thread_mismatch')throw targetMismatch;
  check(result.status==='verified');
  await verifyDesktopIdentity(identity,projectPath);
}

// One turn per page. Never assemble partial item pages or fall back to the latest turn.
async function findTurn(client,job){
  const {threadId,workflow:w}=job,seen=new Set(),cursors=new Set();
  let cursor;
  for(let n=0;n<50;n++){
    const {thread,turns,page}=await client.call('read_thread',{threadId,hostId:'local',turnLimit:1,
      includeOutputs:true,itemLimit:100,maxOutputCharsPerItem:20000,...(cursor?{cursor}:{})});
    if(present(thread.id)&&thread.id!==threadId||
      present(thread.hostId)&&thread.hostId!=='local'||
      present(thread.projectId)&&thread.projectId!==w.projectId||
      localPath(thread.cwd)&&canonicalRepoKey(thread.cwd)!==canonicalRepoKey(w.repoPath))throw targetMismatch;
    check(thread.id===threadId&&thread.hostId==='local'&&thread.kind==='codex'&&
      (thread.projectId==null||thread.projectId===w.projectId)&&localPath(thread.cwd)&&
      canonicalRepoKey(thread.cwd)===canonicalRepoKey(w.repoPath)&&page?.order==='newest_first'&&
      !page.truncated&&turns.length===1);
    const turn=turns[0];
    check(present(turn.id)&&!seen.has(turn.id)&&!job.baselineTurns.includes(turn.id));
    if(turn.id===job.turnId)return structuredClone(turn);
    seen.add(turn.id);
    cursor=page.nextCursor;
    check(page.hasMore===true&&present(cursor)&&!cursors.has(cursor));
    cursors.add(cursor);
  }
  throw Error('Desktop history limit');
}

function checkContent({job,step},turn,method,nativeToolCall){
  check(turn.status==='completed'&&!turn.error&&!turn.truncated&&!turn.nextItemCursor&&
    Array.isArray(turn.items)&&turn.items.length>=2&&turn.items.every(i=>i&&!i.truncated&&!i.textTruncated));
  check(nativeToolCall?
    turn.items.slice(1,-1).every(i=>i.type==='reasoning'||i.type==='mcpToolCall'||
      (i.type==='agentMessage'&&i.phase==='commentary')):
    turn.items.length===2);
  const input=turn.items[0],answer=turn.items.at(-1);
  check(input.type==='functionCallOutput'&&input.output?.truncated===false&&!input.output.textTruncated&&
    answer.type==='agentMessage'&&answer.phase==='final_answer'&&typeof answer.text==='string'&&
    answer.text.trim()&&answer.text===job.answer);
  const prompt=confirmedInput(turn,job.scope,method);
  check(prompt.trim()&&createHash('sha256').update(prompt).digest('hex')===job.promptSignature&&
    receiptDigest(turn)===job.headDigest);
  check([step.startedAt,step.finishedAt,turn.startedAt,turn.completedAt].every(Number.isSafeInteger)&&
    turn.startedAt>=Math.floor(step.startedAt/1000)&&turn.completedAt>=turn.startedAt&&
    turn.completedAt*1000<=step.finishedAt);
  return prompt;
}

// Only the trusted host supplies directories and read callbacks. Query accepts identifiers alone.
export async function auditDesktopReceipt(context,query){
  return verify(context,query);
}

const fields=['conversationId','repoPath','runId','nodeId','jobId','turnId'];
const valid=o=>localPath(o?.repoPath)&&fields.every(k=>present(o[k])&&(k==='repoPath'||o[k].length<=256));
const pending=reason=>({receipt:'unverified',dispatch:'blocked',reason});
const toolFields=['id','server','tool'];
const knownToolFields=o=>o&&toolFields.every(k=>Object.hasOwn(o,k)&&present(o[k])&&o[k].length<=256);
export function receiptToolTarget(value){
  if(!knownToolFields(value)||Object.keys(value).length!==toolFields.length)return null;
  return Object.fromEntries(toolFields.map(k=>[k,value[k]]));
}
const toolPending=reason=>({...pending(reason),verification:
  ['tool_target','target_mismatch'].includes(reason)?'target_mismatch':'insufficient_evidence'});

// Programmatic capability for one server. A host supplies native read callbacks,
// exact targets and a lifetime. None are taken from HTTP, hostName or settings.
// An explicit but unusable capability must never fall back to ambient access.
export function createReceiptReader(rt,host){
  if(host===undefined)return args=>consoleDesktopReceipt(rt,args);
  const denied=()=>pending('host_required');
  const key=o=>JSON.stringify(fields.map(k=>o[k]));
  const targets=new Map(),signal=host?.signal;
  if(!(signal instanceof AbortSignal)||!Array.isArray(host.targets))return denied;
  for(const row of host.targets){
    if(!valid(row)||!present(row.threadId)||row.threadId.length>256||targets.has(key(row)))return denied;
    const nativeToolCall=Object.hasOwn(row,'nativeToolCall')?receiptToolTarget(row.nativeToolCall):null;
    if(Object.hasOwn(row,'nativeToolCall')&&!nativeToolCall)return denied;
    targets.set(key(row),{threadId:row.threadId,nativeToolCall});
  }
  const tools={};
  for(const name of reads){
    const id='mcp__codex_app__'+name,call=host.tools?.[id];
    if(typeof call!=='function')return denied;
    tools[id]=async params=>{
      signal.throwIfAborted();
      const result=await call(params);
      signal.throwIfAborted();
      return result;
    };
  }
  return async args=>{
    if(!valid(args))return denied();
    const target=targets.get(key(args));
    if(!target||signal.aborted)return denied();
    const result=await readForDisplay(rt,args,(name,params)=>tools['mcp__codex_app__'+name](params),target);
    return signal.aborted?denied():result;
  };
}

// Only an explicit workbench request can ask for text. The displayed IDs are
// preconditions on the stored binding, never selectors for native reads.
export async function consoleDesktopReceipt(rt,args){
  if(!valid(args))return pending('request');
  const client=rt.desktopClient;
  if(typeof client?.call!=='function')return pending('unavailable');
  return readForDisplay(rt,args,async(name,params)=>({structuredContent:await client.call(name,params)}));
}

async function readForDisplay(rt,{conversationId,runId,nodeId,jobId,turnId,repoPath},read,target){
  let failure;
  const tools=Object.fromEntries(reads.map(name=>['mcp__codex_app__'+name,async params=>{
    try{return await read(name,params)}
    catch(error){failure=desktopReadFailure(error)==='rejected'?'host_required':'unavailable';throw error}
  }]));
  const result=await verify({home:rt.home,tools,sessions:rt.desktopReceiptSessions},
    {conversationId,runId,nodeId},{jobId,turnId,repoPath,...target});
  return failure?(target?.nativeToolCall?toolPending(failure):pending(failure)):result;
}

async function verify(context,query,display){
  let reason='request';
  const nativeToolCall=display?.nativeToolCall;
  try{
    const {home,tools,sessions}=context;
    check((sessions===undefined||localPath(sessions))&&
      reads.every(name=>typeof tools?.['mcp__codex_app__'+name]==='function'));
    check(localPath(home)&&isDeepStrictEqual(Object.keys(query).sort(),['conversationId','nodeId','runId']));
    const scope=structuredClone(query);
    check([scope.conversationId,scope.runId,scope.nodeId].every(present));
    reason='binding';
    const saved=await binding(home,scope),{job,step}=saved;
    if(display){
      if(nativeToolCall)reason='target_mismatch';
      check(display.jobId===job.id&&display.turnId===job.turnId&&display.repoPath===job.workflow.repoPath&&
        (display.threadId===undefined||display.threadId===job.threadId));
    }
    const method=job.createdForWorkflow===true?'create_thread':'send_message_to_thread';
    const client=reader(tools,job);
    reason='project';
    await membership(client,job);
    reason='history';
    const turn=await findTurn(client,job);
    if(nativeToolCall){
      reason='tool_receipt';
      check(turn.status==='completed'&&!turn.error&&!turn.truncated&&!turn.nextItemCursor&&Array.isArray(turn.items));
      const calls=turn.items.filter(i=>i?.type==='mcpToolCall');
      check(calls.length===1&&knownToolFields(calls[0])&&!calls[0].truncated&&!calls[0].textTruncated);
      reason='tool_target';
      check(toolFields.every(k=>calls[0][k]===nativeToolCall[k]));
      reason='tool_receipt';
      check(calls[0].status==='completed'&&!calls[0].error);
    }
    reason='content';
    const prompt=checkContent(saved,turn,method,nativeToolCall);
    reason='model';
    const seen=await new TurnEvidence(sessions).read(job.threadId,job.turnId),at=Date.parse(seen?.timestamp);
    check(seen?.turnId===job.turnId&&seen.model===job.expectedModel&&seen.effort===job.expectedEffort&&
      step.startedAt<=at&&at<=step.finishedAt&&turn.startedAt*1000<=at&&at<(turn.completedAt+1)*1000);
    reason='changed';
    // Re-read by exact ID from a fresh cursor. A later unrelated turn is harmless.
    check(isDeepStrictEqual(turn,await findTurn(client,job)));
    await membership(client,job);
    check(isDeepStrictEqual(saved,await binding(home,scope)));
    const result={receipt:'matched',method,dispatch:'blocked'};
    if(!display)return result;
    return redactData({...result,...(nativeToolCall?{verification:'verified',nativeToolCallVerified:true}:{}),
      jobId:job.id,turnId:job.turnId,model:seen.model,effort:seen.effort,
      checkedAt:Date.now(),prompt,answer:job.answer});
  }catch(error){
    if(nativeToolCall&&error===targetMismatch)reason='target_mismatch';
    return nativeToolCall?toolPending(reason):pending(reason);
  }
}
