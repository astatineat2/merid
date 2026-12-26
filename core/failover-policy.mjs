import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,readlink} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {redact,redactData} from './redactor.mjs';
const execA=promisify(execFile);
export async function readWorktreeHash(repo){
  if(!repo)return null;
  try{
    const g=a=>execA('git',['-C',repo,...a],{encoding:'buffer',maxBuffer:16<<20}).then(r=>r.stdout),h=createHash('sha256');
    for(const a of [['rev-parse','HEAD'],['status','--porcelain=v1','-z','-uall'],['diff','--cached','--binary'],['diff','--binary']]){h.update(await g(a));h.update('\0');}
    for(const rel of (await g(['ls-files','--others','--exclude-standard','-z'])).toString('utf8').split('\0').filter(Boolean).sort()){
      const p=join(repo,rel),st=await lstat(p);
      if(st.isFile()&&st.size>(4<<20))return null;
      h.update(rel);h.update('\0');h.update(st.isSymbolicLink()?await readlink(p):st.isFile()?await readFile(p):'dir');h.update('\0');
    }
    return h.digest('hex');
  }catch{return null;}
}

export const MODEL_RANK=Object.freeze({
  'gpt-6.2-astra':3,'gpt-6.2-sol':2,'gpt-6.2-mini':1,
  'claude-opus':3,'claude-sonnet':2,'claude-haiku':1,
  'deepseek-v4.1-pro':3,'deepseek-v4.1-flash':1,
  'gemini-4-pro':3,'gemini-4-neon-high':3,'gemini-4-neon-flash':1,
});
export const EFFORT_RANK=Object.freeze({'':2,none:0,minimal:0,low:1,medium:2,high:3,xhigh:4,max:5});
export const getModelRank=m=>{
  if(typeof m!=='string')return null;
  const id=m.toLowerCase().replaceAll(' ','-').replace(/^(claude-(?:opus|sonnet|haiku))(?:-\d+)+$/,'$1');
  return Object.hasOwn(MODEL_RANK,id)?MODEL_RANK[id]:null;
};
export const modelHealthKey=({agent,model,effort=''})=>JSON.stringify([agent,model,effort]);
const mk=modelHealthKey,f400=m=>Object.assign(new Error(m),{status:400});

const stopSignals=[
  ['cancelled',/\bcancel(?:l?ed|lation)\b|\babort(?:ed|error)\b/i],
  ['bad_request',/\b400\b|bad[ _]request|invalid[ _]request|context_length_exceeded/i],
  ['logic_or_review_reject',/review[ _-]reject(?:ed)?|(?:test|lint)s?[ _-]fail(?:ed|ure)?/i],
];
const retrySignals=[
  ['auth_or_billing',/\b(?:401|402|403)\b|billing|insufficient_quota/i],
  ['rate_limit',/\b429\b|rate[ _-]?limit|quota/i],
  ['upstream_unavailable',/\b(?:500|502|503|504)\b|overloaded|service[ _]unavailable|model_not_found|deprecated/i],
  ['network_or_timeout',/ECONNREFUSED|ETIMEDOUT|ECONNRESET|timeout|timed out|network|fetch failed/i],
  ['process_crash',/\bcrash(?:ed)?\b|\bexit(?:ed)? (?:non[- ]zero|(?:with )?(?:code |status )?[1-9]\d*\b)/i],
];
export function classifyFailure(x){
  const res=(c,ok=false,amb=false)=>({category:c,failoverEligible:ok,ambiguousStop:amb,reason:c});
  if(x?.notSent===true&&!x.unknownSubmission)return res('not_sent'); // 已确定没有发出，不属于状态不明
  for(const r of [x,x?.error]){
    if(r?.unknownSubmission||r?.status==='unknownSubmission'||r?.budgetPending)return res('unknown_submission');
    if(r?.cancelled||r?.canceled||r?.userStopped||['cancelled','canceled','interrupted'].includes(r?.status))return res('cancelled');
    if(r?.retryable===false||r?.code==='BUDGET_DENIED')return res('retry_denied');
    if(r?.executed===true||r?.workObserved||(typeof r?.answer==='string'&&r.answer.trim()))return res('work_observed');
  }
  const f=e=>[e?.status,e?.httpStatus,e?.statusCode,e?.code,e?.type,e?.name,e?.message,e?.reason,e?.stderr];
  const t=[x,x?.error,...f(x),...f(x?.error),x?.response?.status,x?.error?.response?.status,...f(x?.cause),...f(x?.error?.cause)].filter(v=>typeof v==='string'||typeof v==='number').join(' ');
  if(stopSignals[0][1].test(t)||/手动停止|用户停止|用户取消|人工停止|已取消/.test(t))return res('cancelled');
  if(x?.refusal||x?.structuredRefusal||x?.error?.refusal||/\b(?:refusal|request refused)\b/i.test(t))return res('refusal');
  if(stopSignals[2][1].test(t))return res('logic_or_review_reject');
  const code=[x?.status,x?.httpStatus,x?.statusCode,x?.error?.status,x?.error?.httpStatus,x?.error?.statusCode,x?.response?.status].find(v=>typeof v==='number');
  const amb=x?.timedOut===true||x?.error?.timedOut===true||/\b(?:408|504)\b|ETIMEDOUT|timeout|timed[ _-]?out|超时|ECONNRESET|ECONNREFUSED|\bnetwork\b|fetch failed/i.test(t);
  if(x?.reviewCollision===true&&!amb)return res('review_collision',true,false);
  if(code===400)return res('bad_request');
  if(code===401||code===402||code===403)return res('auth_or_billing',true,amb);
  if(code===429)return res(/billing|insufficient_quota/i.test(t)?'auth_or_billing':'rate_limit',true,amb);
  if(code===500||code===502||code===503||code===504)return res('upstream_unavailable',true,code===504||amb);
  if(stopSignals[1][1].test(t))return res('bad_request');
  for(const [c,p] of retrySignals)if(p.test(t))return res(c,true,c==='network_or_timeout'||amb);
  if(amb)return res('network_or_timeout',true,true);
  return Number.isInteger(x?.exitCode)&&x.exitCode!==0?res('process_crash',true):res('unknown');
}

// Local process exit and an unchanged tree cannot prove upstream non-execution.
const uncertainExecution='无法确认上游请求未执行，已阻止重复派发';
const rankUpgradeReason='模型升档需确认';
export function evaluateFailoverGate({primary,previous=primary,candidate,trustLevel='L2',preTreeHash=null,postTreeHash=null,
  workObserved=false,oldWorkerStopped=false,unknownSubmission=false,requireTreeHash=false,failure}){
  const blk=r=>({action:'block',reason:r,lockedAskReason:null}),ask=r=>({action:'ask',reason:r,lockedAskReason:r});
  if(unknownSubmission||!failure?.failoverEligible)return blk('状态不明或不可切换');
  if(failure.ambiguousStop)return blk(uncertainExecution);
  if(oldWorkerStopped!==true)return blk('原进程未确认停止');
  if(workObserved)return blk('已有产出');
  if(requireTreeHash&&(!preTreeHash||!postTreeHash))return blk('缺少工作树哈希');
  if(preTreeHash&&postTreeHash&&preTreeHash!==postTreeHash)return blk('工作树已变更');
  const next=getModelRank(candidate.model),prior=getModelRank(primary.model),last=getModelRank(previous.model);
  if(next!==null&&[prior,last].some(rank=>rank!==null&&next>rank))return ask(rankUpgradeReason);
  if(candidate.agent!==primary.agent)return ask('跨代理备用必须确认');
  if(candidate.costGuard!=='auto')return ask('费用策略需确认');
  if(trustLevel==='L1')return ask('L1 切换需确认');
  if(next===null||prior===null||last===null)return ask('模型档位未知或升档');
  const er=(v,d)=>Object.hasOwn(EFFORT_RANK,v??'')?EFFORT_RANK[v??'']:d;
  if(er(candidate.effort,99)>er(primary.effort,2))return ask('思考程度升档');
  return {action:'auto',reason:'同代理且未升档',lockedAskReason:null};
}
function reviewModels(role){
  return [role.model,role.observedModel].filter(model=>typeof model==='string')
    .map(model=>model.trim().toLowerCase()).filter(model=>model&&model!=='auto');
}
const brandOf=agent=>String(agent??'').trim().toLowerCase().replace(/_desktop$/,'');
export function checkReviewIndependence({builder,reviewer}){
  const rb=brandOf(reviewer?.agent),bb=brandOf(builder?.agent);
  if(rb==='host')return 'hostSelf';
  const models=reviewModels(builder);
  if(reviewModels(reviewer).some(model=>models.includes(model)))return 'sameModel';
  return rb&&rb===bb?'sameBrand':'full';
}

const hFile=h=>join(h,'model-health.json'),dFile=h=>join(h,'failover-decisions.json'),sFile=h=>join(h,'failover-state.json');
const closed={state:'closed',openUntil:null,consecutiveFailures:0,lastError:''};
export async function readModelHealth(h,{now=Date.now()}={}){
  const m=await readJson(hFile(h),{});
  for(const r of Object.values(m))r.state=r.openUntil==null?'closed':now<r.openUntil?'open':'half_open';
  return m;
}
const updH=(h,e,fn)=>{const p=hFile(h),k=mk(e);return withLock(p+'.lock',async()=>{const m=await readJson(p,{});m[k]={...(m[k]??{}),...fn(m[k]??{})};await atomicJson(p,m);return m[k];});};
export const recordModelFailure=(h,e,{reason='',cooldownMinutes=10,now=Date.now()}={})=>updH(h,e,r=>({state:'open',openUntil:now+cooldownMinutes*60000,consecutiveFailures:(r.consecutiveFailures??0)+1,lastFailureAt:now,lastError:redact(reason).slice(0,512)}));
export const recordModelSuccess=(h,e,{now=Date.now()}={})=>updH(h,e,()=>({...closed,lastSuccessAt:now}));
export const restorePrimary=(h,e,{now=Date.now()}={})=>updH(h,e,()=>({...closed,restoredAt:now}));
export function selectFailoverCandidate({primary,fallbacks=[],health={},failure,context={}}){
  const c=fallbacks.find(x=>health[mk(x)]?.state!=='open');
  if(!c)return {decision:'none',candidate:null,gate:null,reason:'无可用备用'};
  const g=evaluateFailoverGate({...context,primary,candidate:c,failure});
  return {decision:g.action,candidate:c,gate:g,reason:g.reason};
}

export const normScope=s=>{
  if(s==null||s==='')return null;
  const v=String(s).trim().replaceAll('\\','/').replace(/\/+$/,'');
  return process.platform==='win32'&&/^[a-z]:\//i.test(v)?v.toLowerCase():v;
};
const emptyState=()=>({approvals:{},takeovers:{}});
export const readFailoverDecisions=h=>readJson(dFile(h),[]);
export const readFailoverState=h=>readJson(sFile(h),emptyState());
const editState=(h,fn)=>{const p=sFile(h);return withLock(p+'.lock',async()=>{const cur=await readJson(p,emptyState()),next=await fn({approvals:{...(cur.approvals??{})},takeovers:{...(cur.takeovers??{})}});await atomicJson(p,next);return next;});};
export const recordFailoverDecision=(h,d)=>{
  const p=dFile(h),e=redactData({...d,at:Date.now()});
  return withLock(p+'.lock',async()=>{await atomicJson(p,[...(await readFailoverDecisions(h)).slice(-49),e]);return e;});
};

export async function clearActiveTakeover(h,{lane=null,entry=null}={}){
  const tk=entry?mk(entry):null;
  return editState(h,st=>{
    for(const [k,v] of Object.entries(st.takeovers))if((lane&&v?.lane===lane)||(tk&&v?.from&&mk(v.from)===tk))delete st.takeovers[k];
    for(const [k,v] of Object.entries(st.approvals))if((lane&&v?.lane===lane)||(tk&&v?.from&&mk(v.from)===tk))delete st.approvals[k];
    return st;
  });
}

export async function decidePendingFailover(h,{approvalId=null,lane=null,scopeKey,decision,candidate,reason,validate=null,now=Date.now()}){
  let out=null;
  const state=await editState(h,st=>{
    const wantSk=scopeKey!==undefined?normScope(scopeKey):undefined;
    const rows=Object.values(st.approvals).filter(a=>a?.status==='pending'&&((approvalId?a.id===approvalId:(!lane||a.lane===lane))&&(wantSk===undefined||(a.scopeKey??null)===wantSk)));
    if(rows.length>1)throw f400('存在多条待确认记录，请指定 approvalId');
    const pend=rows[0]??null;
    if(!pend||(decision==='approve'&&(!candidate||!pend.candidate||mk(pend.candidate)!==mk(candidate)))||(decision==='reject'&&candidate&&pend.candidate&&mk(pend.candidate)!==mk(candidate)))throw f400('缺少匹配待确认记录');
    if(validate)validate(pend);
    if(decision==='approve'||decision==='host'){
      const to=decision==='approve'?candidate:{agent:'host',model:'auto',effort:''};
      st.approvals[pend.id]=redactData({...pend,status:'approved',mode:decision==='approve'?'approved':'host',to,reason:reason||(decision==='approve'?'用户批准':'主控接管'),decidedAt:now});
    }else{
      delete st.approvals[pend.id];
    }
    out={id:pend.id,lane:pend.lane,scopeKey:pend.scopeKey??null,from:pend.from,candidate:candidate??pend.candidate,isMutating:Boolean(pend.isMutating),taskKey:pend.taskKey??null};
    return st;
  });
  return {...out,state};
}

function isStopped(r,e,f,mutating=false){
  if(f?.ambiguousStop||r?.status==='running'||r?.workerStopped===false||e?.workerStopped===false)return false;
  if(mutating)return r?.workerStopped===true||e?.workerStopped===true;
  return Boolean(e||r?.status==='failed'||r?.status==='cancelled');
}

export async function runWithFailover({home,autoEligible,lane='default',scopeKey=null,primary,fallbacks=[],failoverConfig=null,trustLevel='L2',
  isMutating=false,confirmMutating=false,taskKey=null,preTreeHash=null,readTreeHash=null,builder=null,builders:extraBuilders=[],builderTakenOver=false,allowHost=true,dispatch,now=null}){
  const ts=()=>now??Date.now(),cfg=failoverConfig??{enabled:false,cooldownMinutes:10,maxSwitchesPerRun:3,unattended:'stop'},cd=cfg.cooldownMinutes??10,sk=normScope(scopeKey);
  if(!home||!cfg.enabled)return dispatch(primary);
  const failOut=(r,e,f,mode,extra)=>({...r??{status:'failed',error:redact(e?.message||f.reason)},failover:{switched:false,mode,lane,from:primary,...extra}});
  const health=await readModelHealth(home,{now:ts()});
  const builders=lane==='review'?[builder,...extraBuilders].filter(Boolean):[];
  const reviewWeak=c=>lane==='review'&&builders.some(b=>checkReviewIndependence({builder:b,reviewer:c})!=='full');

  // 1. Atomic single-use claim of an explicitly approved 1-shot failover for this exact task & tree state.
  const hasTree=Boolean(isMutating&&readTreeHash);
  let pre=preTreeHash,claimed=null,staleApproval=false;
  await editState(home,async st=>{
    const cur=hasTree?await readTreeHash():pre;
    if(hasTree){if(cur==null)return st;pre=cur;}
    const matches=Object.values(st.approvals).filter(a=>a?.status==='approved'&&a.lane===lane&&(a.scopeKey??null)===sk&&(a.taskKey??null)===(taskKey??null)&&Boolean(a.isMutating)===Boolean(isMutating)&&(!hasTree||a.treeHash===pre)&&a.from&&mk(a.from)===mk(primary));
    if(!matches.length)return st;
    const hit=matches.find(a=>a.to?.agent==='host'?allowHost&&lane!=='review':
      a.to&&fallbacks.some(f=>mk(f)===mk(a.to))&&health[mk(a.to)]?.state!=='open');
    // Never reuse an approval after the task has been assigned, including competing approvals.
    for(const a of matches)delete st.approvals[a.id];
    if(!hit){staleApproval=true;return st;}
    claimed=hit;return st;
  });
  if(staleApproval)return failOut(null,null,{reason:'approval_stale'},'block',{reason:'已批准的备用不再满足当前限制，未重新派发'});
  if(claimed){
    const target=claimed.to;
    if(target.agent==='host')return {status:'host_takeover',agent:'host',model:'auto',failover:{switched:true,mode:'host',lane,from:primary,to:target,reason:claimed.reason||'主控接管'}};
    let res;
    try{res=await dispatch(target,{allowSameModel:Boolean(claimed.allowSameModel)});}catch(e){const f=classifyFailure(e);if(f.failoverEligible&&isStopped(null,e,f,isMutating))await recordModelFailure(home,target,{reason:e?.message||f.reason,cooldownMinutes:cd,now:ts()}).catch(()=>{});throw e;}
    if(res?.status==='answered'||res?.status==='running'){
      if(res.status==='answered')await recordModelSuccess(home,target,{now:ts()}).catch(()=>{});
      await editState(home,st=>{st.takeovers[lane+'@'+(sk??'')]=redactData({lane,scopeKey:sk,from:primary,to:{...target,model:res?.observedModel||target.model},mode:claimed.mode||'approved',reason:claimed.reason||'用户批准切换',at:ts()});return st;}).catch(()=>{});
    }else if(res?.status==='failed'||res?.error){const f=classifyFailure(res);if(f.failoverEligible&&isStopped(res,null,f,isMutating))await recordModelFailure(home,target,{reason:res.error||f.reason,cooldownMinutes:cd,now:ts()}).catch(()=>{});}
    return {...res,failover:{switched:true,mode:claimed.mode||'approved',lane,from:primary,to:target,reason:claimed.reason||'用户批准切换'}};
  }

  // 2. Primary execution vs circuit-open skip.
  let lr=null,le=null,lf=null,stopped=false,post=null,previous=primary;
  const obs=()=>Boolean(lr?.workObserved||le?.workObserved),unk=()=>Boolean(lr?.unknownSubmission||le?.unknownSubmission);
  const tryExec=async t=>{
    lr=null;le=null;
    try{
      lr=await dispatch(t);
      if(['answered','running','host_takeover'].includes(lr?.status)&&!lr?.error&&!lr.unknownSubmission){if(lr?.status==='answered')await recordModelSuccess(home,t,{now:ts()}).catch(()=>{});return true;}
      lf=classifyFailure(lr);
    }catch(e){le=e;lf=classifyFailure(e);}
    previous={...t,model:lr?.observedModel||t.model};
    stopped=isStopped(lr,le,lf,isMutating);
    return false;
  };
  if(lane==='review'&&builderTakenOver&&reviewWeak(primary)){
    lf={category:'review_collision',failoverEligible:true,reason:'实现接管与主审查同模型，已阻止自审'};stopped=true;post=pre;
  }else if(health[mk(primary)]?.state==='open'){
    lf={category:'circuit_open',failoverEligible:true,reason:'主模型冷却中'};stopped=true;post=pre;
  }else{
    await editState(home,st=>{
      for(const [k,a] of Object.entries(st.approvals))if(a?.status==='pending'&&a.lane===lane&&(a.scopeKey??null)===sk&&(a.taskKey??null)===(taskKey??null))delete st.approvals[k];
      return st;
    }).catch(()=>{});
    if(await tryExec(primary)){
      if(lr?.status==='answered')await editState(home,st=>{delete st.takeovers[lane+'@'+(sk??'')];return st;}).catch(()=>{});
      return lr;
    }
    if(!lf.failoverEligible){if(le)throw le;return lr;}
    if(lf.ambiguousStop)return failOut(lr,le,lf,'block',{reason:uncertainExecution});
    post=hasTree?await readTreeHash():null;
    if(!stopped||obs()||unk()||(hasTree&&(!pre||!post||pre!==post))){
      return failOut(lr,le,lf,'block',{reason:!stopped?'原进程未确认停止':hasTree?'工作树已变更':'已有产出'});
    }
    if(lf.category!=='review_collision')await recordModelFailure(home,primary,{reason:le?.message||lr?.error||lf.reason,cooldownMinutes:cd,now:ts()}).catch(()=>{});
  }

  // 3. Evaluate fallbacks (mutating with confirmMutating or missing tree hash always asks user to confirm).
  const canHost=()=>allowHost&&cfg.unattended==='host'&&lane!=='review'&&stopped&&!obs()&&!unk()&&(!isMutating||(!confirmMutating&&hasTree&&Boolean(pre&&post&&pre===post)));
  const rem=[...fallbacks];
  let hMap=await readModelHealth(home,{now:ts()}),switches=0,connectivityBlocked=false;
  for(const limit=Math.max(1,cfg.maxSwitchesPerRun??3);rem.length&&switches<limit;){
    const pick=selectFailoverCandidate({primary,fallbacks:rem,health:hMap,failure:lf,context:{
      previous,trustLevel,oldWorkerStopped:stopped,workObserved:obs(),unknownSubmission:unk(),
      preTreeHash:pre,postTreeHash:post,requireTreeHash:hasTree,
    }});
    if(!pick.candidate)break;
    rem.splice(rem.indexOf(pick.candidate),1);
    let dec=pick.decision,reason=pick.reason,connectivityAsk=false;
    if(dec==='auto'&&isMutating&&(confirmMutating||!hasTree)){dec='ask';reason='可写任务切换需核对工作树并确认';}
    if(dec==='auto'&&reviewWeak(pick.candidate)){dec='ask';reason='审查降级需确认';}
    if(dec==='auto'&&autoEligible&&!await autoEligible(pick.candidate.agent)){dec='ask';connectivityAsk=true;connectivityBlocked=true;reason='代理连通性未验证或已过期，请复测或手动确认';}
    if(dec==='ask'){
      if(!connectivityAsk&&pick.gate?.lockedAskReason!==rankUpgradeReason&&canHost())return {status:'host_takeover',agent:'host',model:'auto',failover:{switched:true,mode:'unattended_host',lane,from:primary,to:{agent:'host',model:'auto',effort:''},reason:'无人值守主控接管'}};
      const approvalId=randomUUID(),pRec=redactData({id:approvalId,status:'pending',lane,scopeKey:sk,from:primary,candidate:pick.candidate,isMutating:Boolean(isMutating),allowSameModel:Boolean(lane==='review'&&reviewWeak(pick.candidate)),taskKey,treeHash:post??pre??null,reason,at:ts()});
      await editState(home,st=>{
        const keys=Object.keys(st.approvals);if(keys.length>=40)delete st.approvals[keys[0]];
        st.approvals[approvalId]=pRec;return st;
      });
      await recordFailoverDecision(home,{...pRec,decision:'pending'}).catch(()=>{});
      return failOut(lr,le,lf,'ask',{approvalId,candidate:pick.candidate,reason});
    }
    if(dec==='block')return failOut(lr,le,lf,'block',{candidate:pick.candidate,reason});
    switches++;
    if(await tryExec(pick.candidate)){
      await editState(home,st=>{st.takeovers[lane+'@'+(sk??'')]=redactData({lane,scopeKey:sk,from:primary,to:{...pick.candidate,model:lr?.observedModel||pick.candidate.model},mode:'auto',reason,at:ts()});return st;}).catch(()=>{});
      return {...lr,failover:{switched:true,mode:'auto',lane,from:primary,to:pick.candidate,reason}};
    }
    if(!lf.failoverEligible){if(le)throw le;return lr;}
    if(lf.ambiguousStop)return failOut(lr,le,lf,'block',{reason:uncertainExecution});
    post=hasTree?await readTreeHash():null;
    if(!stopped||obs()||unk()||(hasTree&&(!pre||!post||pre!==post)))return failOut(lr,le,lf,'block',{reason:!stopped?'备用进程未确认停止':'已有产出或工作树变更'});
    if(lf.category!=='review_collision')await recordModelFailure(home,pick.candidate,{reason:le?.message||lr?.error||lf.reason,cooldownMinutes:cd,now:ts()}).catch(()=>{});
    hMap=await readModelHealth(home,{now:ts()});
  }
  if(!connectivityBlocked&&canHost())return {status:'host_takeover',agent:'host',model:'auto',failover:{switched:true,mode:'unattended_host',lane,from:primary,to:{agent:'host',model:'auto',effort:''},reason:'无人值守主控接管'}};
  if(le)throw le;
  return failOut(lr,le,lf,'none',{reason:'无可用备用'});
}

export async function handleFailoverAction(home,wf,args,{validateAssignment,normalizeFallback}){
  if(args.action==='failover_status'){
    const [modelHealth,st,recentDecisions]=await Promise.all([readModelHealth(home),readFailoverState(home),readFailoverDecisions(home)]);
    const pendingDecisions=Object.values(st.approvals??{}).filter(a=>a?.status==='pending');
    return redactData({failover:wf.failover,modelHealth,activeTakeovers:st.takeovers??{},pendingDecisions,recentDecisions});
  }
  if(args.action==='failover_restore_primary'){
    if(!args.agent||args.agent==='host')throw f400('无效代理');
    const e=validateAssignment({agent:args.agent,model:args.model,effort:args.effort??''});
    await restorePrimary(home,e);const st=await clearActiveTakeover(home,{entry:e});
    return redactData({restored:true,key:mk(e),modelHealth:await readModelHealth(home),activeTakeovers:st.takeovers??{}});
  }
  if(!['approve','reject','host'].includes(args.decision))throw f400('无效决定');
  if(args.lane!==undefined&&!['master','advisor1','advisor2','builder','review'].includes(args.lane))throw f400('无效岗位');
  if((args.reason!==undefined&&(typeof args.reason!=='string'||args.reason.length>2048))||(args.scopeKey!=null&&(typeof args.scopeKey!=='string'||args.scopeKey.length>512)))throw f400('无效参数');
  const cand=args.candidate===undefined?undefined:normalizeFallback(args.candidate);
  const res=await decidePendingFailover(home,{approvalId:args.approvalId??null,lane:args.lane??null,scopeKey:args.scopeKey,decision:args.decision,candidate:cand,reason:args.reason,validate:pend=>{
    const lp=pend.lane==='review'?wf.delivery.review:wf.lanes[pend.lane];
    if(args.decision==='approve'&&(!cand||(pend.lane==='review'&&!['codex','claude','dsh'].includes(cand.agent))||!(lp?.fallbacks??[]).some(f=>mk(f)===mk(cand))))throw f400('无效备用');
    if(args.decision==='host'&&pend.lane==='review')throw f400('审查不可主控接管');
  }});
  const entry=await recordFailoverDecision(home,{approvalId:res.id,lane:res.lane,decision:args.decision,candidate:res.candidate,scopeKey:res.scopeKey,isMutating:res.isMutating,reason:args.reason});
  return redactData({ok:true,entry,activeTakeovers:res.state.takeovers??{},recentDecisions:await readFailoverDecisions(home)});
}

export async function settleAsyncFailover(home,meta,res,{failoverConfig,trustLevel='L2',now=null}={}){
  if(!home||!meta||!res||res.status==='running')return res;
  const ts=()=>now??Date.now(),cd=failoverConfig?.cooldownMinutes??10,sk=normScope(meta.scopeKey);
  if(res.status==='answered'){
    await recordModelSuccess(home,meta.executed,{now:ts()}).catch(()=>{});
    await editState(home,st=>{
      const tkKey=meta.lane+'@'+(sk??'');
      if(mk(meta.executed)===mk(meta.primary))delete st.takeovers[tkKey];
      else st.takeovers[tkKey]=redactData({lane:meta.lane,scopeKey:sk,from:meta.primary,to:{...meta.executed,model:res.observedModel||meta.executed.model},mode:meta.mode||'auto',at:ts()});
      return st;
    }).catch(()=>{});
    return res;
  }
  if(res.status!=='failed'||meta.userStopped||meta.uncertain)return res;
  const f=classifyFailure(res),stopped=isStopped(res,null,f,meta.isMutating);
  if(f.ambiguousStop)return {...res,failover:{switched:false,mode:'block',lane:meta.lane,from:meta.executed,reason:uncertainExecution}};
  if(!f.failoverEligible||!stopped||res.workObserved||res.unknownSubmission)return res;
  const post=meta.isMutating&&meta.readTreeHash?await meta.readTreeHash():null;
  if(meta.isMutating&&(!meta.readTreeHash||!meta.preTreeHash||!post||meta.preTreeHash!==post))return res;
  await recordModelFailure(home,meta.executed,{reason:res.error||f.reason,cooldownMinutes:cd,now:ts()}).catch(()=>{});
  if(!failoverConfig?.enabled||!meta.fallbacks?.length)return res;
  const rem=meta.fallbacks.filter(x=>mk(x)!==mk(meta.executed));
  const pick=selectFailoverCandidate({primary:meta.primary,fallbacks:rem,health:await readModelHealth(home,{now:ts()}),failure:f,context:{previous:{...meta.executed,model:res.observedModel||meta.executed.model},trustLevel,oldWorkerStopped:true,workObserved:false,unknownSubmission:false,preTreeHash:meta.preTreeHash??null,postTreeHash:post,requireTreeHash:Boolean(meta.isMutating)}});
  if(!pick.candidate||pick.decision==='block')return res;
  const approvalId=randomUUID(),reason=pick.gate?.lockedAskReason===rankUpgradeReason?rankUpgradeReason:meta.isMutating?'后台可写任务失败，请核对工作树后确认切换':'后台任务失败，需确认切换备用';
  const pRec=redactData({id:approvalId,status:'pending',lane:meta.lane,scopeKey:sk,from:meta.primary,candidate:pick.candidate,isMutating:Boolean(meta.isMutating),allowSameModel:false,taskKey:meta.taskKey??null,treeHash:post??meta.preTreeHash??null,reason,at:ts()});
  await editState(home,st=>{if(meta.userStopped||meta.uncertain)return st;const keys=Object.keys(st.approvals);if(keys.length>=40)delete st.approvals[keys[0]];st.approvals[approvalId]=pRec;return st;});
  if(meta.userStopped||meta.uncertain)return res;
  await recordFailoverDecision(home,{...pRec,decision:'pending'}).catch(()=>{});
  return {...res,failover:{switched:false,mode:'ask',approvalId,lane:meta.lane,from:meta.primary,candidate:pick.candidate,reason}};
}

export const taskFingerprint=args=>createHash('sha256').update(JSON.stringify([
  args.scope||'',args.agent||'',args.lane||'',args.slot||'',args.mode||'',args.model||'',args.effort||'',Boolean(args.readOnly),
  args.prompt||'',args.ir||null,args.title||'',args.conversationRef||null,args.repoPath||'',args.gitDir||'',args.cwd||'',args.addDirs||[],args.permissionMode||'',args.profile||'',args.worktreePath||'',
  ...(args.failoverPolicy||args.budget?[args.failoverPolicy,args.budget]:[]),
])).digest('hex').slice(0,24);
