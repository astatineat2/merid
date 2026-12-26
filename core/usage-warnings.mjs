import {recordNotice} from './workflow-notices.mjs';

// Display thresholds only. The ledger and subscription pools remain authoritative for dispatch.
const low=(available,limit)=>Number.isFinite(limit)&&limit>0&&available<=limit/5;
const criticalFirst=(a,b)=>Number(b.level==='critical')-Number(a.level==='critical');

const agingMs=3600000;
export function budgetWarnings(snapshot,now=Date.now()){
  const alerts=[];
  function check(scope,row,name,location={}){
    if(!row)return;
    const emit=(code,level,message)=>alerts.push({scope,...location,code,level,message:name+message});
    if(row.incomparableCount||row.unboundedCount||
       (Number.isFinite(row.limit)&&!Number.isFinite(row.remaining))){
      emit('budget_unknown','critical','余额无法核实，请检查计费口径和未结请求');
    }else if(Number.isFinite(row.limit)){
      if(row.remaining<=0)emit('budget_exhausted','critical','额度已用完或已预留，请核对账单和限额');
      else if(low(row.remaining,row.limit))emit('budget_low','warning','剩余额度不超过 20%，请核对在途预留');
    }
  }
  check('project',snapshot,'项目');
  check('global',snapshot.global,'全局');
  for(const [task,row] of Object.entries(snapshot.tasks??{}))check('task',row,'任务 '+task+' 的常规',{task});
  for(const [model,row] of Object.entries(snapshot.models??{}))check('model',row,'型号 '+model+' 的常规',{model});
  const starts=new Map();
  for(const event of snapshot.history??[])if(event.kind==='reserve')starts.set(event.requestId,Date.parse(event.at));
  for(const {requestId,task,model,unknown,unbounded,inFlight} of snapshot.requests??[]){
    if(unknown||unbounded)alerts.push({scope:'request',code:'receipt_unknown',level:'warning',requestId,task,model,
      message:(task?'任务 '+task+' 的':'')+'请求 '+requestId+' 费用待核对，请保留预留并核实账单'});
    else if(inFlight&&now-starts.get(requestId)>=agingMs)
      alerts.push({scope:'request',code:'receipt_aging',level:'warning',requestId,task,model,
        message:(task?'任务 '+task+' 的':'')+'请求 '+requestId+' 预留已满 1 小时，请核实进度和账单'});
  }
  return alerts.sort(criticalFirst);
}

export function poolWarnings(pool,now=Date.now()){
  const result=[];
  const add=(code,message,window,level='critical')=>result.push({scope:'pool',poolId:pool.id,level,code,
    ...(window?{window:window.name}:{}),message:(window?window.name+' · ':'')+message});
  if(pool.failed)add('query_failed','查询失败，额度未知，请重新查询或手动更新');
  if(pool.stale)add('snapshot_stale','快照已过期，额度未知，请更新全部适用周期');
  for(const {requestId,reservedAt,finishedAt} of pool.holds??[]){
    if(finishedAt==null&&Number.isFinite(reservedAt)&&now-reservedAt>=agingMs)
      result.push({scope:'pool',poolId:pool.id,code:'hold_aging',level:'warning',requestId,
        message:'请求 '+requestId+' 预留已满 1 小时，请核实原任务状态'});
  }
  if(pool.failed||pool.stale)return result;
  if(!pool.windows?.length)add('quota_unknown','尚无有效快照，请先登记各周期额度');
  for(const w of pool.windows??[]){
    if(!Number.isFinite(w.available))add('quota_unknown','额度未知，请核实周期、单位和预留',w);
    else if(w.available<=0)add('window_exhausted','可用额度耗尽，请等待重置并刷新快照',w);
    else if(low(w.available,w.limit))add('window_low','可用额度不超过 20%，请检查共享池预留',w,'warning');
  }
  return result.sort(criticalFirst);
}

// Mutation paths only. Never forward an untrusted error, prompt or account label to notifications.
export async function usageNotice(home,{project='@default',poolId,task,requestId,code,revision}){
  const pool=Boolean(poolId);
  const projectKey=pool||project==='@default'?'@global':project;
  const subject=pool?'共享池 '+poolId:task?'任务 '+task:'项目预算';
  const detail=({query_failed:'查询失败，额度未知',stale_snapshot:'快照已过期',unknown_quota:'额度未知',
    insufficient_quota:'可用额度不足',project_limit:'项目预算不足',task_limit:'任务预算不足',
    model_limit:'模型预算不足',global_limit:'全局预算不足',flex_limit:'机动额度不足'})[code]??'预算检查未通过';
  try{
    await recordNotice(home,{projectKey,runId:pool?'subscription':'budget',nodeId:null,kind:'budget',
      eventId:JSON.stringify(['usage',poolId,task,requestId,code,revision]),
      message:subject+' · '+detail+'，请在用量页核对'});
  }catch{/* A notification failure must never alter the reservation or trigger another dispatch. */}
}
