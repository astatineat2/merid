import {verifyDesktopIdentity} from '../core/native-project.mjs';
import {conversationDigest} from '../adapters/codex-desktop-ipc/desktop-client.mjs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {atomicJson,readJson,safeId} from '../core/task-store.mjs';

const inFlight=new Set(['sending','submitted','running','unknownSubmission']);
const settled=new Set(['answered','failed','noResult','notExecuted']);
const hasId=value=>typeof value==='string'&&value.trim().length>0;
const missingHead='无法核对最新会话内容，请重连并人工确认';
const changedHead='会话内容尚未核对，请核对后交还主控';

function incomplete(item){
  if(!hasId(item?.type)||item.truncated||item.textTruncated||item.contentTruncated)return true;
  if(item.namespace==='codex_app'&&['create_thread','send_message_to_thread'].includes(item.name))
    return item.output?.truncated||!hasId(item.output?.text);
  if(!['userMessage','agentMessage'].includes(item.type))return false;
  if(item.content!=null&&(!Array.isArray(item.content)||item.content.some(part=>
    !hasId(part?.type)||part.truncated||part.textTruncated||part.contentTruncated||
    (['text','inputText','outputText'].includes(part.type)&&typeof part.text!=='string'))))return true;
  return typeof item.text!=='string'&&!item.content?.length;
}

export async function readDesktopHead(client,threadId,projectId){
  const raw=typeof client.readControlHead==='function'
    ?await client.readControlHead(threadId):await client.read(threadId);
  const turn=raw?.turns?.[0],activity=raw?.thread?.status;
  if(raw?.thread?.id!==threadId||(raw.thread.projectId!=null&&raw.thread.projectId!==projectId)||
    (raw.page?.order&&raw.page.order!=='newest_first')||!hasId(turn?.id)||
    (activity&&!['idle','ready','notLoaded'].includes(activity.type??activity))||activity?.activeFlags?.length||
    !['completed','failed','interrupted'].includes(turn.status)||turn.nextItemCursor||turn.truncated||
    !Array.isArray(turn.items)||!turn.items.length||turn.items.some(incomplete))throw Error(missingHead);
  return {turnId:turn.id,digest:conversationDigest(turn)};
}

// All access, including dispatch, is serialized by the same per-run desktop lock.
// Store binding identity and a digest of the visible head. Never store message bodies.
export function desktopControl(home,client) {
  const file=run=>join(home,'workflow-runs',safeId(run.runId)+'.controls.json');
  function moduleFor(run,nodeId) {
    const step=run.steps.find(s=>s.nodeId===nodeId);
    if(!step)throw Error('工作流节点不存在');
    const key=step.dynamic?step.parentNodeId:step.nodeId;
    if(!run.execution?.placements.some(p=>p.nodeId===key && p.location==='desktop'))throw Error('仅桌面节点可接管');
    const members=run.steps.filter(s=>(s.dynamic?s.parentNodeId:s.nodeId)===key);
    // A preflight failure has no native turn. It must not displace the
    // last verified conversation as the target for a manual hand-back.
    const latest=members.findLast(s=>s.desktopBinding?.threadId&&s.desktopBinding.retryable!==true)?.desktopBinding;
    return {key,members,latest,selected:step.desktopBinding?.retryable?latest:step.desktopBinding??latest};
  }
  async function inspect(run,nodeId,operation='status',version,acknowledged=false) {
    const {key,latest,selected,members}=moduleFor(run,nodeId);
    const path=file(run), all=await readJson(path,{}), slot='module:'+key;
    let record=all[slot]??{mode:'auto',version:0,reason:null};
    const knownBinding=Boolean(latest||record.knownBinding||record.head||record.seenTurn);
    const save=async(mode,reason,head,requiresAcknowledgement=false)=>{
      record={mode,reason,head,requiresAcknowledgement,knownBinding,
        ...(mode==='manual'||record.takenOver?{takenOver:true}:{}),version:record.version+1,updatedAt:Date.now()};
      all[slot]=record; await atomicJson(path,all);
    };
    const needsReview=()=>record.mode==='attention'||record.requiresAcknowledgement===true;
    const reviewTarget=members.findLast(s=>s.desktopBinding===latest);
    const hasInFlight=members.some(s=>inFlight.has(s.desktopBinding?.status));
    const view=()=>({reviewNodeId:latest?reviewTarget?.nodeId:null,reviewThreadId:latest?.threadId??null,mode:record.mode,requiresAcknowledgement:needsReview(),version:record.version,reason:record.reason,threadId:selected?.threadId??null,
      inFlight:hasInFlight});
    if(operation==='status')return view();
    const projectId=run.execution.desktopProjectId;
    async function verify(binding) {
      if(binding.projectId!==projectId || !projectId)throw Error('会话项目归属未确认');
      if(run.execution.desktopIdentity){
        const path=run.execution.desktopReuse?.projectPath??run.repoPath;
        await verifyDesktopIdentity(run.execution.desktopIdentity,run.repoPath,path);
        await client.workflowProject(projectId,path);
      }
      await client.verifyWorkflowThread(binding.threadId,projectId);
    }
    if(operation==='open') {
      if(!selected?.threadId)throw Error('当前节点没有桌面对话');
      await verify(selected);
      const ack=await client.call('navigate_to_codex_page',{threadId:selected.threadId},{mutation:true});
      return {...view(),opened:ack?.opened===true || ack?.navigated===true};
    }
    if(!['running','blocked'].includes(run.status))throw Error('流程已结束，可以打开会话继续交流');
    async function readHead() {
      if(!latest) {
        if(knownBinding||members.some(s=>s.desktopBinding&&s.desktopBinding.retryable!==true))throw Error(missingHead);
        return null;
      }
      await verify(latest);
      if(!hasId(latest.turnId)||!hasId(latest.jobId))throw Error(missingHead);
      const {turnId,digest}=await readDesktopHead(client,latest.threadId,projectId);
      return {threadId:latest.threadId,jobId:latest.jobId,boundTurnId:latest.turnId,turnId,digest};
    }
    async function observe() {
      try { return await readHead(); } catch { return undefined; }
    }
    if(operation==='beforeSend') {
      if(record.mode!=='auto')return view();
      if(hasInFlight||members.some(s=>s.nodeId!==nodeId && s.desktopBinding && !settled.has(s.desktopBinding.status)))
        return {...view(),mode:'attention',reason:'同模块存在未核实任务'};
      const current=await observe();
      if(current===undefined)await save('attention',missingHead,undefined,true);
      else if((current!==null||record.head!=null)&&!isDeepStrictEqual(record.head,current)){
        // Only the first verified reply of a new job establishes a baseline.
        // Never refresh one from the live head or overwrite a human decision.
        const verified=current&&record.head?.jobId!==current.jobId&&latest.promptVerified===true&&
          latest.status==='answered'&&current.turnId===current.boundTurnId&&latest.headDigest===current.digest;
        if(!verified)await save('attention',changedHead,current,true);
      }
      return view();
    }
    if(!['takeover','release'].includes(operation) || version!==record.version)throw Error('接管状态已变化，请刷新后再试');
    if(operation==='takeover') {
      if(record.mode!=='manual'){
        const current=await observe();
        // Explicit first takeover can establish a baseline for the original bound turn.
        const firstTakeover=record.mode==='auto'&&(record.version===0||record.head===null)&&
          current?.turnId===current?.boundTurnId&&(!latest?.headDigest||latest.headDigest===current?.digest);
        const needsAcknowledgement=needsReview()||current===undefined||
          (!firstTakeover&&!isDeepStrictEqual(record.head,current));
        await save('manual','人工接管中，已提交的任务仍可能继续',current,needsAcknowledgement);
      }
    } else {
      if(record.mode==='auto')throw Error('该模块已交还主控');
      if(latest&&(selected?.threadId!==latest.threadId||selected?.jobId!==latest.jobId))
        throw Error('请在该模块最新的桌面会话中核对并交还主控');
      if(hasInFlight)throw Error('同模块存在未核实任务，请等待原任务回执后交还主控');
      const current=await observe();
      if(current===undefined){
        if(record.head!==undefined||record.reason!==missingHead)
          await save(record.mode,missingHead,undefined,true);
        throw Error(missingHead);
      }
      if(!isDeepStrictEqual(record.head??null,current)){
        await save(record.mode,changedHead,current,true);
        throw Error('会话已更新，请重新核对');
      }
      if(needsReview()&&acknowledged!==true)throw Error('请先核对会话内容');
      await save('auto',null,current);
    }
    return view();
  }
  return {inspect,moduleFor};
}
