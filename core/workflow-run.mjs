import {backendAssignment} from './effort.mjs';
import {reconcileStep} from './review-control.mjs';
import {inspectStagedDiff} from './git-guard.mjs';
import {observation,assessStep} from './performance-evidence.mjs';
import {isDeepStrictEqual} from 'node:util';
import {recordNotice} from './workflow-notices.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {unlink} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {atomicJson, readJson, safeId, withLock} from './task-store.mjs';
import {redact} from './redactor.mjs';
import {normalizeWorkflow,validateWorkflowPolicy} from './workflow-engine.mjs';
import {canonicalRepoKey,resolveRepoIdentity} from './execution-route.mjs';

const terminal = new Set(['succeeded','degraded','skipped','failed']);
export const STEP_STATUSES = Object.freeze(['pending','running','blocked',...terminal]);
export const FINISH_STATUSES = Object.freeze(['succeeded','degraded','failed','cancelled']);
export const WORKFLOW_VISIBILITIES=Object.freeze(['desktop','hybrid','background']);
export const WORKFLOW_CONFIRMATIONS=Object.freeze(['confirmed','cancelled']);
const active = r => r?.status === 'running' || r?.status === 'blocked';
const runsDir = home => join(home,'workflow-runs');
const file = (dir,id) => join(dir,safeId(id)+'.json');
const text = value => value == null ? null : redact(value);
const clock = now => typeof now === 'function' ? now() : now;
// A redacted display label is not a conversation identity. Keep the lookup key in the index only.
const conversationKey = id => createHash('sha256').update(id).digest('hex');
const MAX_RUNS = 20, MAX_TOTAL_RUNS = MAX_RUNS * 10, MAX_STEPS = 60;
export {MAX_RUNS as WORKFLOW_WINDOW};
const identity=repoPath=>repoPath==null?null:resolveRepoIdentity(repoPath);
async function matchesProject(row,projectKey,dir){
  if(projectKey===undefined)return true;
  if(!row)return false;
  const key=row.projectKey===undefined?await identity((await readJson(file(dir,row.runId)))?.repoPath):row.projectKey;
  return key===projectKey;
}
export async function workflowProjectCounts(home){
  const dir=runsDir(home),rows=await readJson(join(dir,'index.json'),[]),counts=new Map();
  for(const row of rows){
    const run=await readJson(file(dir,row.runId));
    if(run?.repoPath)counts.set(run.repoPath,(counts.get(run.repoPath)??0)+Number(active(run)));
  }
  return [...counts].map(([repoPath,activeRuns])=>({repoPath,activeRuns}));
}

function newStep(nodeId,title,lane,assignment,status,ts) {
  return {nodeId,title:redact(title).slice(0,160),lane:redact(lane),agent:text(assignment?.agent),configuredModel:text(assignment?.model),
    configuredEffort:assignment?.effort??'',actualAgent:null,observedModel:null,status,dynamic:false,parentNodeId:null,jobId:null,blockReason:null,degradedReason:null,
    summary:null,error:null,startedAt:null,updatedAt:ts,finishedAt:null,authoritativeSource:null,events:[]};
}
function materialize(w,ts) {
  const s=w.stepsEnabled, audit=w.extraAdvisorMode==='audit' && s.auditPlan;
  const topology=[['intake','master'],['masterPlan','master'],['adv1Plan','advisor1',s.multiPropose],
    ['adv2Plan','advisor2',s.multiPropose && w.extraAdvisorMode==='parallel'],['synth1','master',s.multiPropose],
    ['auditNode','advisor2',audit],['revisePlan','master',audit],['gate','user',s.gate],['design','master',s.design],
    ['designRev','advisor1',s.design],['spec','master',s.build],['backend','builder',s.build],['verify','master',s.build]];
  const steps=topology.map(([id,lane,enabled=true])=>{
    const node=w.nodes[id], assignment=w.lanes[lane];
    return newStep(id,node.title,lane,id==='backend'?backendAssignment(assignment,node):assignment,enabled?'pending':'skipped',ts);
  });
  for(const [key,config] of Object.entries(w.delivery))steps.push(newStep('delivery:'+key,config.title,'delivery',config,w.deliveryEnabled[key]?'pending':'skipped',ts));
  for(const step of steps)if(step.status==='skipped')step.skipReason='disabled_by_workflow';
  return steps;
}

export function workflowLocation(nodeId,agent,visibility){
  const visible=visibility==='desktop'||(visibility==='hybrid'&&['backend','delivery:review'].includes(nodeId));
  return agent==='codex'?(visible?'desktop':'background'):agent==='host'?'host':agent?'background':'manual';
}
function executionFor(steps,{visibility,trustLevel,desktopProjectId=null,desktopIdentity,desktopReuse,recommendation,maxReviewRounds=2,previewId=null}){
  if(!WORKFLOW_VISIBILITIES.includes(visibility))throw Error('无效的工作流可见性');
  validateWorkflowPolicy(trustLevel,maxReviewRounds);
  if(desktopProjectId!==null&&(typeof desktopProjectId!=='string'||!desktopProjectId.trim()||
    desktopProjectId.length>128||/\p{Cc}/u.test(desktopProjectId)))throw Error('无效的 Codex 项目 ID');
  const placements=steps.filter(s=>s.status!=='skipped').map(({nodeId,title,lane,agent})=>{
    const location=workflowLocation(nodeId,agent,visibility);
    return {nodeId,title,lane,agent,location};
  });
  const result={visibility,trustLevel,maxReviewRounds,desktopProjectId,placements,previewId};
  if(desktopIdentity)result.desktopIdentity=desktopIdentity;
  if(recommendation)result.recommendation=recommendation;
  if(desktopReuse!==undefined){
    const {threadId,projectPath,promptHash,transport}=desktopReuse??{};
    const model=steps.find(s=>s.nodeId==='backend')?.configuredModel;
    if(!model||model==='auto')throw Error('复用桌面会话需要明确开发型号');
    if(!desktopProjectId||!placements.some(p=>p.nodeId==='backend'&&p.location==='desktop')||
      typeof projectPath!=='string'||!isAbsolute(projectPath)||/^[\\/]{2}|\p{Cc}/u.test(projectPath)||
      typeof threadId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)||
      typeof promptHash!=='string'||!/^[a-f0-9]{64}$/.test(promptHash)||!['native','host'].includes(transport)||
      !isDeepStrictEqual(desktopReuse,{threadId,projectPath,promptHash,transport}))throw Error('无效的桌面开发会话绑定');
    result.desktopReuse={threadId,projectPath,promptHash,transport};
  }
  return result;
}

export function previewWorkflowExecution({workflow,conversationId,goal,repoPath=null,projectKey=null,
  preset=null,supersede=false,startNodeId='intake',...options}){
  if(typeof goal!=='string'||!goal.trim())throw Error('A non-empty workflow goal is required');
  const normalized=normalizeWorkflow(workflow);
  if(options.desktopReuse?.threadId===conversationId&&conversationId)throw Error('不能复用主控会话');
  const execution=executionFor(materialize(normalized,0),options);
  const id=createHash('sha256').update(JSON.stringify([conversationId,goal,repoPath,projectKey,
    preset,supersede,startNodeId,normalized,execution])).digest('hex');
  const {previewId,...fields}=execution;
  return {id,...fields,repoPath:text(repoPath)};
}

export function workflowDispatchPlacement(run,nodeId,agent,dispatchConfirmed){
  requireActive(run);
  requireClaim(run);
  if(!run.execution)throw Error('旧工作流仅可记录状态。请在宿主确认新的工作流后派活');
  const step=run.steps.find(s=>s.nodeId===nodeId);
  if(!step||step.status==='skipped')throw Error('节点没有已确认的派活位置');
  const placement=run.execution.placements.find(p=>p.nodeId===(step.dynamic?step.parentNodeId:nodeId));
  if(!placement||(agent==='codex')!==(placement.agent==='codex')||placement.location==='manual')
    throw Error('派活代理与已确认的节点位置不符');
  if(run.execution.trustLevel==='L1'&&dispatchConfirmed!==true)throw Error('L1 派活需要用户单独确认');
  return placement;
}

function workflowEvent(previous,run){
  if(!active(run))return {kind:run.status==='failed'?'blocked':'completed',nodeId:null,
    message:({succeeded:'工作流已完成',degraded:'工作流已降级完成',cancelled:'工作流已取消',failed:'工作流失败'})[run.status]};
  const changed=run.steps.find(step=>step.status!==previous.get(step.nodeId)&&
    !['pending','skipped'].includes(step.status));
  if(!changed)return null;
  const {nodeId,title,status,blockReason}=changed;
  if(status==='blocked'||status==='failed'){
    const kind=['budget','budget_exceeded'].includes(blockReason)?'budget':
      (nodeId==='gate'||['approval','ask_question'].includes(blockReason))?'decision':'blocked';
    return {nodeId,kind,message:title+({budget:' · 费用预警',decision:' · 等待确认',blocked:' · 需要处理'})[kind]};
  }
  if(status==='running'&&nodeId==='gate')return {nodeId,kind:'decision',message:title+' · 等待确认'};
  return {nodeId,kind:!changed.dynamic&&status==='succeeded'?'stage':'log',message:title+
    ({running:' · 进行中',succeeded:' · 已完成',degraded:' · 已降级'}[status]??'')};
}

// One lock order across processes: index, then run. This also makes check-and-start
// atomic and prevents a concurrent step writer from resurrecting a pruned run.
async function transaction(home,operation) {
  const dir=runsDir(home), indexPath=join(dir,'index.json');
  return withLock(join(dir,'index.lock'),async()=>{
    let index=await readJson(indexPath,[]);
    async function change(id,edit,key,projectKey) {
      const path=file(dir,id);
      return withLock(join(dir,id+'.lock'),async()=>{
        const current=await readJson(path);
        if(current && current.runId!==id)throw Error('Invalid workflow runId');
        const before=new Map(current?.steps.map(s=>[s.nodeId,s.status]));
        const result=await edit(current);
        if(result.ignored)return result;
        const {runId,conversationId,status,updatedAt,startedAt}=result;
        const previous=index.find(row=>row.runId===id);
        const lookup=key??previous?.conversationKey;
        const repoKey=projectKey===undefined?(previous?.projectKey??await identity(result.repoPath)):projectKey;
        if(!lookup)throw Error('Workflow run no longer indexed');
        const sorted=[{runId,conversationId,conversationKey:lookup,projectKey:repoKey,status,updatedAt,startedAt},...index.filter(i=>i.runId!==id)]
          .sort((a,b)=>b.updatedAt-a.updatedAt || b.startedAt-a.startedAt);
        const projectRows=[];
        for(const row of sorted)if(await matchesProject(row,repoKey,dir))projectRows.push(row);
        const keepFinished=Math.max(0,MAX_RUNS-projectRows.filter(active).length);
        const pruned=new Set(projectRows.filter(r=>!active(r)).slice(keepFinished).map(r=>r.runId));
        const kept=sorted.filter(r=>!pruned.has(r.runId));
        const keepGlobalFinished=Math.max(0,MAX_TOTAL_RUNS-kept.filter(active).length);
        for(const row of kept.filter(r=>!active(r)).slice(keepGlobalFinished))pruned.add(row.runId);
        index=kept.filter(r=>!pruned.has(r.runId));
        await atomicJson(path,result);
        await atomicJson(indexPath,index);
        const notice=workflowEvent(before,result);
        if(notice){
          // The workflow has already committed. A failed notice must never
          // trigger another execution of the underlying action.
          try{await recordNotice(home,{...notice,projectKey:repoKey??'@global',runId,
            eventId:runId+'-'+result.version});}
          catch{result.noticeWarning='通知未保存，请以运行记录为准';}
        }
        for(const old of pruned)await unlink(file(dir,old)).catch(()=>{});
        return result;
      });
    }
    return operation(index,change);
  });
}
function requireActive(run) {
  if(!run)throw Error('Workflow run not found');
  if(!active(run))throw Error('Workflow run already finished');
}
// Resolve the current delivery under the same lock as finish. Older runs have
// no snapshot. Only untouched configuration skips are implicit on those runs.
function checkCompletion(run) {
  const byId=new Map(run.steps.map(s=>[s.nodeId,s]));
  const required=new Set(run.requiredNodeIds??run.steps.filter(s=>!s.dynamic &&
    (s.status!=='skipped'||s.authoritativeSource!=null)).map(s=>s.nodeId));
  const incomplete=[];
  for(const id of required)if(!byId.has(id))incomplete.push(`${id}=missing`);
  const failures=[];
  for(const s of run.steps){
    if(s.status==='skipped'&&!required.has(s.nodeId)&&(!s.dynamic||s.skipReason))continue;
    if(s.status==='succeeded'||s.status==='degraded')continue;
    if(s.status==='failed'){
      const replacement=byId.get(s.supersededBy);
      if(s.dynamic&&replacement?.dynamic&&replacement.status==='succeeded'&&
        replacement.parentNodeId===s.parentNodeId&&replacement.pipelineId&&
        (replacement.pipelineId===s.pipelineId||replacement.replacedPipelines?.includes(s.pipelineId)))continue;
      failures.push(s.nodeId);
    }else incomplete.push(`${s.nodeId}=${s.status}`);
  }
  if(incomplete.length)throw Error('工作流尚未完成: '+incomplete.join(', '));
  if(failures.length)return '工作流节点失败: '+failures.join(', ');
  return null;
}
function finish(run,status,summary,error,ts) {
  requireActive(run);
  if(status==='succeeded'||status==='degraded'){
    const failure=checkCompletion(run);
    if(failure){status='failed';summary=null;error=failure;}
  }
  if(status==='cancelled'||status==='failed'){
    const settleErr=status==='cancelled'?'工作流已取消':'工作流已终止';
    for(const s of run.steps){
      if(s.status!=='running' && s.status!=='blocked')continue;
      Object.assign(s,{status:'failed',blockReason:null,finishedAt:ts,updatedAt:ts,error:s.error||settleErr});
    }
  }
  run.degraded ||= status==='degraded';
  return Object.assign(run,{status:status==='succeeded' && run.degraded?'degraded':status,activeNodeId:null,
    summary:text(summary),error:text(error),finishedAt:ts,updatedAt:ts,version:run.version+1});
}
export async function startWorkflowRun(home,{conversationId,repoPath=null,goal,workflow,preset=null,supersede=false,startNodeId='intake',execution=null,handoff=false,now=Date.now}) {
  if(typeof conversationId!=='string' || !conversationId.trim() || conversationId.length>256)throw Error('Invalid conversationId');
  if(typeof goal!=='string' || !goal.trim())throw Error('A non-empty workflow goal is required');
  const w=normalizeWorkflow(workflow), key=conversationKey(conversationId), dir=runsDir(home),projectKey=await identity(repoPath);
  return transaction(home,async(index,change)=>{
    let previous=null;
    for(const row of index){
      if(row.conversationKey!==key || !active(row) || !await matchesProject(row,projectKey,dir))continue;
      const disk=await readJson(file(dir,row.runId));
      if(!disk || !active(disk)){
        row.status=disk?.status??'cancelled';
        row.updatedAt=disk?.updatedAt??row.updatedAt;
      }else if(!previous){
        if(execution?.previewId&&disk.execution?.previewId===execution.previewId)return disk;
        previous=row;
      }
    }
    if(previous && supersede!==true)throw Error('Active workflow run already exists for this conversation');
    if(!previous&&index.filter(active).length>=MAX_TOTAL_RUNS)throw Error('活跃工作流运行已达全局上限');
    const ts=clock(now), steps=materialize(w,ts), runId=randomUUID();
    const selection=execution==null?null:executionFor(steps,execution);
    const pending=handoff&&selection?.visibility==='background'&&selection.previewId&&repoPath&&startNodeId==='intake';
    const first=pending?null:steps.find(s=>s.nodeId===startNodeId && s.status!=='skipped');
    if(first)Object.assign(first,{status:'running',startedAt:ts});
    if(previous)await change(previous.runId,r=>finish(r,'cancelled',null,null,ts));
    return change(runId,()=>({runId,conversationId:redact(conversationId),repoPath:text(repoPath),goal:redact(goal),preset:text(preset??w.activePreset),
      status:'running',activeNodeId:first?.nodeId??null,degraded:false,version:1,startedAt:ts,updatedAt:ts,finishedAt:null,summary:null,error:null,steps,
      ...(pending?{controller:{state:"pending"}}:{}),...(selection?{execution:selection}:{}),requiredNodeIds:steps.filter(s=>s.status!=='skipped').map(s=>s.nodeId)}),key,projectKey);
  });
}
function requireClaim(run,version){
  if(run.controller&&run.controller.state!=='claimed')throw Error('工作流尚未领取');
  if(version!==undefined&&version!==run.version)throw Error('运行版本已变化，请重新核对');
}

// Claim is a state transition only. Reopening a claimed plan never schedules work.
export async function claimWorkflowRun(home,{runId,conversationId,repoPath,previewId,version,now=Date.now}){
  safeId(runId);
  if(!conversationId||!repoPath||!previewId||!Number.isSafeInteger(version))throw Error('领取信息不完整');
  return transaction(home,async(index,change)=>{
    const row=index.find(x=>x.runId===runId);
    if(row?.conversationKey!==conversationKey(conversationId)||!active(row)||
      !await matchesProject(row,await identity(repoPath),runsDir(home)))throw Error('会话或项目与登记不符');
    return change(runId,run=>{
      requireActive(run);
      if(!run.controller||run.execution?.visibility!=='background'||run.execution.previewId!==previewId||
        canonicalRepoKey(run.repoPath)!==canonicalRepoKey(repoPath))throw Error('交接信息不匹配');
      if(run.controller.state==='claimed')return {ignored:true,reason:'already_claimed',run};
      const first=run.steps.find(s=>s.nodeId==='intake');
      if(run.version!==version||run.controller.state!=='pending'||first?.status!=='pending')
        throw Error('运行版本或状态已变化');
      const ts=clock(now);
      Object.assign(first,{status:'running',startedAt:ts,updatedAt:ts});
      return Object.assign(run,{controller:{state:'claimed',claimedAt:ts},activeNodeId:first.nodeId,
        version:run.version+1,updatedAt:ts});
    });
  });
}

export async function updateWorkflowStep(home,{runId,expectedVersion,conversationId=null,nodeId,status,title,lane,parentNodeId,dynamic=false,agent,actualAgent,observedModel,
  jobId,replaceJobId=null,summary,error,event,degradedReason,reason,source='master',projectKey,pipelineId,deliveryVerified=false,replacedPipelines=[],dispatch,desktopBinding,assessment,adapterResult,originalJobId,now=Date.now}) {
  safeId(runId);
  if(typeof nodeId!=='string' || !/^[\p{L}\p{N}_:-][\p{L}\p{N}_.:-]{0,79}$/u.test(nodeId))throw Error('Invalid workflow nodeId');
  nodeId=redact(nodeId);
  if(!STEP_STATUSES.includes(status))throw Error('Invalid workflow step status');
  if(!['master','adapter'].includes(source))throw Error('Invalid workflow step source');
  return transaction(home,async(index,change)=>{
    const row=index.find(r=>r.runId===runId);
    if(conversationId!=null&&(!row||row.conversationKey!==conversationKey(conversationId)))throw Error('Workflow run does not belong to this conversation');
    if(!await matchesProject(row,projectKey,runsDir(home)))throw Error('工作流运行不属于此项目');
    return change(runId,run=>{
      requireActive(run);
      requireClaim(run,expectedVersion);
      if(dispatch)workflowDispatchPlacement(run,nodeId,dispatch.agent,dispatch.confirmed);
      const ts=clock(now);
      let step=run.steps.find(s=>s.nodeId===nodeId);
      if(!step){
        if(dynamic!==true && !parentNodeId && !lane)throw Error('Unknown workflow nodeId; dynamic step not requested');
        if(run.steps.length>=MAX_STEPS)throw Error('Workflow step limit reached');
        step=newStep(nodeId,title||nodeId,lane??'master',null,'pending',ts);
        Object.assign(step,{dynamic:true,parentNodeId:text(parentNodeId)});run.steps.push(step);
      }
      const location=run.execution?.placements.find(p=>p.nodeId===(step.dynamic?step.parentNodeId:nodeId))?.location;
      if(location==='desktop'&&source==='master'&&['succeeded','degraded'].includes(status)&&
        step.desktopBinding?.status!=='answered')throw Error('桌面节点需要先回读真实答复');
      if(step.desktopBinding && source==='master' && terminal.has(status) &&
        !['answered','failed','noResult','notExecuted'].includes(step.desktopBinding.status))
        throw Error('桌面任务结果尚未核实');
      if(step.desktopBinding&&source==='master'&&jobId!==undefined&&jobId!==step.desktopBinding.jobId)
        throw Error('桌面任务关联由原生回执维护');
      if(desktopBinding){
        if(step.desktopBinding?.jobId&&step.desktopBinding.jobId!==desktopBinding.jobId&&step.desktopBinding.retryable!==true)
          throw Error('桌面节点已有派活记录，请查证原任务');
        if(desktopBinding.threadId&&(desktopBinding.threadId===conversationId||
          run.steps.some(s=>s!==step&&s.desktopBinding?.threadId===desktopBinding.threadId&&s.desktopBinding.role!==desktopBinding.role)))
          throw Error('桌面工作流不能复用主控或其他岗位的会话');
        step.desktopBinding=desktopBinding;
      }
      if(step.pipelineId&&step.pipelineId!==pipelineId)throw Error('流水线状态仅能由所属流水线更新');
      const nextJobId=jobId!==undefined?text(jobId):undefined;
      if(source==='adapter' && status==='running' && (step.status==='running' || step.status==='blocked') && step.jobId && nextJobId &&
        step.jobId!==nextJobId && step.jobId!==text(replaceJobId))throw Error('Workflow step already has an active bound job');
      if(run.controller&&source==='master'&&step.status==='failed')
        throw Error('失败节点不可改写，请核对原任务');
      if(run.controller&&source==='master'&&step.agent&&step.agent!=='host'&&
        ['succeeded','degraded'].includes(status)&&!step.jobId)
        throw Error('代理节点需要真实任务回执');
      if(run.controller&&source==='master'&&step.jobId&&
        (!terminal.has(step.status)||!terminal.has(status)||step.observation?.answered!==true||
         step.observation.jobId!==step.jobId||(jobId!==undefined&&jobId!==step.jobId)))
        throw Error('已有派发记录，请核对原任务回执，禁止重发');
      const masterCorrection=source==='master'&&step.authoritativeSource==='adapter'&&terminal.has(step.status);
      if(terminal.has(step.status)&&!masterCorrection)return {ignored:true,reason:'terminal_immutable',run};
      if(source==='adapter' && terminal.has(status) && step.jobId && nextJobId && step.jobId!==nextJobId)
        return {ignored:true,reason:'job_mismatch',run};

      if(run.controller&&masterCorrection&&step.summary)step.agentSummary=step.summary;
      if(assessment!==undefined)assessStep(step,{assessment,source,status,jobId,summary});
      if(source==='adapter'&&adapterResult&&nextJobId&&terminal.has(status)){
        if(adapterResult.roleReceipt)step.roleReceipt=adapterResult.roleReceipt;
        step.observation=observation({jobId:nextJobId,originalJobId,agent:actualAgent,model:observedModel,
          effort:adapterResult.observedEffort,costUsd:adapterResult.costUsd,
          answered:adapterResult.status==='answered',at:ts});
      }
      if(status==='skipped'){
        if(!step.dynamic||step.pipelineId||pipelineId||source!=='master'||typeof reason!=='string'||!reason.trim())
          throw Error(`不能跳过必需节点或缺少跳过原因: ${nodeId}`);
        step.skipReason=redact(reason.trim()).slice(0,200);
      }
      // These fields are internal to the CLI. A later ordinary success may
      // never erase failed attempts from another pipeline or module.
      if(pipelineId!=null){
        if(!step.dynamic||!nodeId.startsWith(pipelineId+':')||!pipelineId||
           (step.pipelineId!=null&&step.pipelineId!==pipelineId))throw Error('Invalid pipeline reference');
        step.pipelineId=pipelineId;
        if(deliveryVerified&&status==='succeeded'&&nodeId===pipelineId+':delivery'){
          const replaced=new Set(replacedPipelines);
          step.replacedPipelines=run.steps.filter(x=>x.dynamic&&x.parentNodeId===step.parentNodeId&&
            replaced.has(x.pipelineId)&&x.nodeId===x.pipelineId+':delivery'&&!terminal.has(x.status))
            .map(x=>x.pipelineId);
          for(const old of run.steps){
            if(!old.dynamic||old.parentNodeId!==step.parentNodeId)continue;
            if(step.replacedPipelines.includes(old.pipelineId)){
              if(!terminal.has(old.status))Object.assign(old,{status:'failed',finishedAt:ts,updatedAt:ts,
                error:'原流水线已被接管',blockReason:null});
            }else if(old.pipelineId!==pipelineId)continue;
            if(old.status==='failed')old.supersededBy=nodeId;
          }
        }
      }
      if(source==='master' && terminal.has(status) && step.desktopBinding?.status==='answered' &&
        status==='succeeded' && (typeof summary!=='string'||!summary.trim()))
        throw Error('桌面任务需要独立核验摘要');
      if(source==='master' && (status==='running' || terminal.has(status))){
        for(const other of run.steps){
          if(other===step || other.status!=='blocked' || other.blockReason!=='ask_question' || other.nodeId==='gate')continue;
          other.blockReason=null;other.updatedAt=ts;other.status='running';other.startedAt??=ts;
        }
      }
      Object.assign(step,{status,updatedAt:ts,authoritativeSource:source,blockReason:status==='blocked'?redact(reason||'approval').slice(0,200):null});
      for(const [key,value] of Object.entries({agent,actualAgent,observedModel,jobId,summary,error}))if(value!==undefined)step[key]=text(value);
      if(status==='running'){
        step.startedAt??=ts;
        if(masterCorrection&&jobId===undefined)step.jobId=null;
      }
      if(terminal.has(status))step.finishedAt=ts;
      else if(masterCorrection)step.finishedAt=null;
      if(status==='degraded'){run.degraded=true;step.degradedReason=text(degradedReason??reason);}
      else if(masterCorrection){step.degradedReason=null;run.degraded=run.steps.some(s=>s.status==='degraded');}
      if(event){step.events.push({at:ts,text:redact(event).slice(0,300)});step.events=step.events.slice(-10);}
      const blocked=status==='blocked'?step:run.steps.find(s=>s.status==='blocked');
      const current=blocked??(status==='running'?step:run.steps.find(s=>s.status==='running'));
      return Object.assign(run,{status:blocked?'blocked':'running',activeNodeId:current?.nodeId??null,updatedAt:ts,version:run.version+1});
    });
  });
}
export async function finishWorkflowRun(home,{runId,expectedVersion,conversationId=null,status='succeeded',summary=null,error=null,projectKey,now=Date.now}) {
  safeId(runId);
  if(!FINISH_STATUSES.includes(status))throw Error('Invalid workflow finish status');
  return transaction(home,async(index,change)=>{
    const row=index.find(r=>r.runId===runId);
    if(conversationId!=null&&(!row||row.conversationKey!==conversationKey(conversationId)))throw Error('Workflow run does not belong to this conversation');
    if(!await matchesProject(row,projectKey,runsDir(home)))throw Error('工作流运行不属于此项目');
    return change(runId,r=>{
      if(status!=='cancelled')requireClaim(r,expectedVersion);
      else if(expectedVersion!==undefined&&r.version!==expectedVersion)throw Error('运行版本已变化');
      return finish(r,status,summary,error,clock(now));
    });
  });
}

// readJson gives each reader a private snapshot. Lease projections never reach change().
// A step backed by a job is judged by job liveness plus a short lease; a host-run step (no jobId, e.g. an
// independent review that may wait up to 10 minutes) gets a longer lease. A running run with no running
// step is idle (waiting for the user between batches), not lost.
export const HOST_STEP_LEASE_MS=15*60*1000;
export async function getWorkflowRun(home,runId,{conversationId=null,projectKey,activeJobIds=[],staleLeaseMs=300000,hostLeaseMs=Math.max(staleLeaseMs,HOST_STEP_LEASE_MS),now=Date.now}={}) {
  if(conversationId!=null||projectKey!==undefined){
    const dir=runsDir(home),index=await readJson(join(dir,'index.json'),[]),row=index.find(x=>x.runId===runId);
    if(!row||(conversationId!=null&&row.conversationKey!==conversationKey(conversationId))||!await matchesProject(row,projectKey,dir))return null;
  }
  const r=await readJson(file(runsDir(home),runId));
  if(!r || r.runId!==runId)return null;
  const step=r.steps.find(s=>s.nodeId==='backend'&&s.status==='running'&&s.jobId);
  if(r.status==='running'&&step&&r.repoPath){
    try{
      const proof=await readJson(join(home,'backend-results',safeId(runId)+'.json'));
      if(proof?.runId===runId&&proof.jobId===step.jobId){
        const {treeHash}=await inspectStagedDiff(r.repoPath);
        const view=reconcileStep({...step,tree:treeHash},proof);
        if(view.reconciled)Object.assign(step,{status:view.status,reconciled:true});
      }
    }catch{/* Missing evidence leaves the recorded state unchanged. */}
  }
  const live=new Set(activeJobIds), ts=clock(now), hasJob=s=>s.jobId!=null && live.has(s.jobId);
  for(const s of r.steps){
    s.stale=r.status==='running' && s.status==='running' && ts-s.updatedAt>(s.jobId!=null?staleLeaseMs:hostLeaseMs) && !hasJob(s);
    s.derivedStatus=s.stale?'stale':s.status;
  }
  r.stale=r.status==='running' && r.steps.some(s=>s.stale) && !r.steps.some(hasJob);
  r.derivedStatus=r.stale?'stale':r.status;
  return r;
}
async function entries(home,conversationId,projectKey) {
  const dir=runsDir(home),index=await readJson(join(dir,'index.json'),[]);
  const rows=conversationId==null?index:index.filter(r=>r.conversationKey===conversationKey(conversationId));
  if(projectKey===undefined)return rows;
  const matches=await Promise.all(rows.map(row=>matchesProject(row,projectKey,dir)));
  return rows.filter((_,i)=>matches[i]);
}
export async function listWorkflowRuns(home,{conversationId=null,limit=MAX_RUNS,...lease}={}) {
  const rows=(await entries(home,conversationId,lease.projectKey)).slice(0,Math.max(0,Math.min(MAX_RUNS,limit)));
  return (await Promise.all(rows.map(r=>getWorkflowRun(home,r.runId,lease)))).filter(Boolean);
}
export async function getActiveWorkflowRun(home,{conversationId,...lease}={}) {
  for(const row of await entries(home,conversationId,lease.projectKey))if(active(row)){
    const r=await getWorkflowRun(home,row.runId,lease);if(active(r))return r;
  }
  return null;
}
export async function pollWorkflowRun(home,{conversationId=null,runId=null,sinceRunId=null,sinceVersion=null,sinceStale=null,...lease}={}) {
  const run=runId!=null?await getWorkflowRun(home,runId,{conversationId,...lease}):await getActiveWorkflowRun(home,{conversationId,...lease})??
    (await listWorkflowRuns(home,{conversationId,limit:1,...lease}))[0];
  if(!run)return {changed:false,activeRunId:null,version:0,run:null};
  const staleSig=`${run.stale?1:0}:${run.steps.filter(s=>s.stale).map(s=>s.nodeId).join(',')}`;
  const receipt={activeRunId:run.runId,version:run.version,...(sinceStale!=null||staleSig!=='0:'?{staleSig}:{})};
  const sameRun=runId!=null || (sinceRunId!=null && sinceRunId===run.runId);
  const staleUnchanged=sinceStale!=null?sinceStale===staleSig:staleSig==='0:';
  return sameRun && sinceVersion!=null && sinceVersion===run.version && staleUnchanged?{changed:false,...receipt}:{changed:true,...receipt,run};
}

// A host readback is evidence, not acceptance. Never revive a closed run.
// Serialize ownership of a desktop turn with every other workflow update.
export async function recordHostReceipt(home,{runId,conversationId,projectKey,version,receipt,observedEffort}){
  return transaction(home,async(index,change)=>{
    const dir=runsDir(home);
    const row=index.find(r=>r.runId===runId);
    if(!row||row.conversationKey!==conversationKey(conversationId)||!await matchesProject(row,projectKey,dir))
      throw Error('工作流归属已变化');
    for(const other of index){
      if(other.runId===runId)continue;
      const run=await readJson(file(dir,other.runId));
      if(run?.steps.some(s=>s.desktopBinding?.threadId===receipt.threadId&&s.desktopBinding.turnId===receipt.turnId))
        throw Error('该轮次已关联其他工作流');
    }
    const result=await change(runId,run=>{
      const step=run?.steps.find(s=>s.nodeId==='backend');
      if(!step||run.version!==version)throw Error('工作流版本已变化');
      if(step.desktopBinding){
        if(!isDeepStrictEqual(step.desktopBinding,receipt))throw Error('已有不同的桌面回执');
        return {ignored:true};
      }
      const history=receipt.origin==='historical';
      if(step.jobId||(history?run.status!=='failed'||step.status!=='failed':run.status!=='running'||step.status!=='running'))
        throw Error('不能覆盖已有任务或结束状态');
      const ts=Date.now();
      const note='已核对桌面对话 '+receipt.threadId+'，轮次 '+receipt.turnId;
      Object.assign(step,{desktopBinding:receipt,actualAgent:'codex_desktop',observedModel:receipt.observedModel,
        jobId:receipt.jobId,summary:[step.summary,note].filter(Boolean).join('\n')});
      step.events.push({at:ts,text:note});
      step.events=step.events.slice(-10);
      if(!history){
        step.observation=observation({jobId:receipt.jobId,agent:'codex_desktop',model:receipt.observedModel,
          effort:observedEffort??step.configuredEffort,answered:true,at:ts});
        Object.assign(step,{status:'degraded',authoritativeSource:'adapter',finishedAt:ts,updatedAt:ts,
          degradedReason:'已回读桌面答复，待独立核验'});
        run.degraded=true;
        run.activeNodeId=run.steps.find(s=>s.status==='running')?.nodeId??null;
        run.updatedAt=ts;
      }
      run.version++;
      return run;
    });
    return {replayed:!!result.ignored,receipt,successVerified:false};
  });
}
