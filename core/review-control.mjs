import {randomUUID,createHash} from 'node:crypto';
import {join} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {checkReviewIndependence,classifyFailure,evaluateFailoverGate} from './failover-policy.mjs';
import {redact} from './redactor.mjs';
const key=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const path=(home,scope,id)=>join(home,'review-attempts',key(scope,id)+'.json');
export function roleOf(args){
  const review=args.action==='review_staged'||args.nodeId==='delivery:review'||args.slot==='review'||args.lane==='review';
  if(review&&((args.lane&&args.lane!=='review')||(args.slot&&args.slot!=='review')||
    (args.nodeId&&args.nodeId!=='delivery:review')))throw Error('审查岗位冲突，请核对 slot、lane 与工作流节点');
  return review?'review':null;
}
export function outcome(r){
  const failure=classifyFailure(r);
  if(failure.category==='cancelled'||r?.cancelled)return 'cancelled';
  if(r?.unknownSubmission||failure.ambiguousStop||!['answered','failed','noResult'].includes(r?.status))return 'unknown';
  if(r.truncated||['length','max_tokens','max_output_tokens'].includes(r.stopReason??r.finishReason))return 'truncated';
  if(r.status==='answered')return 'answered';
  return failure.category;
}
export function charge(r){
  const usd=r?.costUsd,units=r?.subscriptionUnits;
  return {source:['metered','subscription'].includes(r?.billingSource)?r.billingSource:'unknown',
    usd:Number.isFinite(usd)&&usd>=0?usd:null,units:Number.isFinite(units)&&units>=0?units:null};
}
export async function attempt(home,scope,jobId,fields,result){
  const file=path(home,scope,jobId);
  return withLock(file+'.lock',async()=>{
    const old=await readJson(file);
    if(!old&&!fields)return null;
    if(old?.outcome==='cancelled')return old;
    const row={...old,...fields,jobId,at:Date.now()};
    if(result)Object.assign(row,{status:result.status??'unknown',outcome:outcome(result),
      observed:result.observedModel?redact(String(result.observedModel)).slice(0,128):old?.observed??null,
      billing:charge(result)});
    await atomicJson(file,row);
    return row;
  });
}
export const lookupAttempt=(home,scope,id)=>readJson(path(home,scope,id));
// Reserve before invoking a worker. Lost responses only authorize a lookup of that exact job.
export async function recoverReview({home,scope,id,tree,primary,candidate,builder,policy,lookup,dispatch}){
  const file=path(home,scope,id);
  return withLock(file+'.lock',async()=>{
    const old=await readJson(file);
    if(!old||old.lane!=='review'||old.tree!==tree||!tree||old.agent!==primary.agent||old.model!==primary.model||
      old.outcome==='cancelled'||old.blocked||old.fallback)return {state:'stopped'};
    if(old.recovery)return {state:'reserved',...old.recovery};
    const original=await lookup(id).catch(()=>null);
    if(!original||original.jobId!==id||original.workerStopped!==true)return {state:'unknown'};
    const reason=outcome(original);
    if(reason==='cancelled'){await atomicJson(file,{...old,outcome:reason});return {state:'stopped'}}
    if(!policy?.enabled||!candidate||!builder||checkReviewIndependence({builder,reviewer:candidate})!=='full'||
      !['truncated','process_crash','upstream_unavailable','rate_limit'].includes(reason))return {state:'stopped'};
    const failure=reason==='truncated'?{failoverEligible:true}:classifyFailure(original);
    const gate=evaluateFailoverGate({primary,candidate,failure,trustLevel:policy.trustLevel,oldWorkerStopped:true,
      requireTreeHash:true,preTreeHash:old.tree,postTreeHash:tree});
    if(gate.action!=='auto'||!policy.sameBilling||!policy.samePlacement)return {state:'ask'};
    const next={jobId:randomUUID(),agent:candidate.agent,model:candidate.model,reason};
    await atomicJson(file,{...old,recovery:next});
    const fields={lane:'review',tree,agent:next.agent,model:next.model,fallback:true,original:id,reason};
    await attempt(home,scope,next.jobId,fields);
    const r=await dispatch(candidate,next.jobId);
    if(r?.jobId!==next.jobId)return {state:'unknown',...next};
    await attempt(home,scope,next.jobId,null,r);
    return {state:'sent',...next,result:r};
  });
}
export function reconcileStep(step,evidence){
  if(step.status!=='running'||!step.jobId||step.jobId!==evidence?.jobId||
    evidence.status!=='succeeded'||!evidence.tree||evidence.tree!==step.tree||
    evidence.artifactVerified!==true)return step;
  return {...step,status:'succeeded',reconciled:true};
}
