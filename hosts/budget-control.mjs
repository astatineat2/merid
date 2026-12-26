import {performanceKey} from '../core/performance-evidence.mjs';
import {budgetWarnings,usageNotice} from '../core/usage-warnings.mjs';
import {classifyFailure} from '../core/failover-policy.mjs';
import {homedir} from 'node:os';
import {resolveBillReceipt} from '../core/bill-ownership.mjs';
import {withPools} from './subscriptions.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {statSync} from 'node:fs';
import {join} from 'node:path';
import {projectKey,optionalRepoPath} from '../core/project-settings.mjs';
import {BudgetLedger} from '../core/budget-ledger.mjs';

const context=new AsyncLocalStorage();
export const withBudgetContext=(args,fn)=>context.run(args,fn);
export const budgetSchema={type:'object',additionalProperties:false,properties:{
  poolId:{type:'string'},units:{type:'object',additionalProperties:{type:'number',exclusiveMinimum:0}},requestId:{type:'string',maxLength:128},task:{type:'string',maxLength:128},
  bound:{type:'number',exclusiveMinimum:0},basis:{enum:['cc_usd','provider','cny']},reason:{type:'string',maxLength:256},
}};
const id=value=>typeof value==='string'&&/^[\p{L}\p{N}_.:@/-]{1,128}$/u.test(value)?value:undefined;
export const scopeFor=async path=>await projectKey(optionalRepoPath(path))??'@default';
export function withLedger(home,fn){
  const ledger=new BudgetLedger(home);
  try{return fn(ledger)}finally{ledger.close()}
}
const blocked=reason=>{throw Object.assign(Error('预算拒发 · '+reason),{code:'BUDGET_DENIED',status:409})};

// All billable paths end at adapter.run. Keep budget metadata outside prompts,
// adapter arguments and workflow receipts. Never infer a paid receipt from status.
export function budgetAdapter(home,agent,adapter,config={}){
  const pending=new Map();
  function note(entry,receipt){
    if(receipt?.status==='running'&&receipt.jobId){
      // Only the volatile lookup is bounded. No timeout or eviction releases a durable hold.
      if(pending.size>=1024&&!pending.has(receipt.jobId)){
        const oldest=pending.keys().next().value;
        const previous=pending.get(oldest);
        pending.delete(oldest);
        if(!previous.waitingForReceipt)note(previous,null);
      }
      pending.set(receipt.jobId,entry);
      return;
    }
    if(entry.poolId){
      if(['answered','completed','succeeded'].includes(receipt?.status)){
        try{withPools(home,p=>p.finish(entry.poolId,entry.requestId))}catch{/* keep hold for manual verification */}
      }
      return;
    }
    const amount=receipt?.costUsd;
    const estimate=entry.basis==='cc_usd'&&Number.isFinite(amount)&&amount>=0;
    try{
      withLedger(home,book=>book.reconcile({requestId:entry.requestId,kind:estimate?'estimate':'unknown',
        ...(estimate?{amount}:{}),usage:{basis:entry.basis,source:'adapter',agent,observedModel:id(receipt?.observedModel)}}));
    }catch{
      // A submitted job must never appear safe to retry on an accounting failure.
      // The original hold remains durable until an explicit reconciliation.
      if(receipt&&Object.isExtensible(receipt))receipt.budgetPending=true;
    }
  }
  async function run(scope,options,...rest){
    const send=()=>adapter.run(scope,options,...rest);
    const args=context.getStore()??{},budget=args.budget??{};
    // A pool label alone cannot turn a metered adapter into a subscription.
    // Only a locally verified subscription-only route can skip cash accounting.
    const channel=agent==='agy'?'gemini':agent;
    const route=config.subscriptionRoutes?.[channel];
    if(route||budget.poolId!==undefined){
      if(!route||route.subscriptionOnly!==true||route.poolId!==budget.poolId||!id(budget.requestId))blocked('unverified_subscription_route');
      const entry={poolId:route.poolId,requestId:budget.requestId};
      const result=withPools(home,p=>p.reserve({id:entry.poolId,channel,requestId:entry.requestId,units:budget.units}));
      if(!result.ok){
        await usageNotice(home,{poolId:entry.poolId,requestId:entry.requestId,code:result.reason});
        blocked(result.reason);
      }
      const receipt=await send();note(entry,receipt);return receipt;
    }
    if(!statSync(join(home,'budget-ledger.sqlite'),{throwIfNoEntry:false}))return send();
    const path=options.workflow?.repoPath??options.repoPath??options.repo??args.repo??args.repoPath??args.gitDir??args.cwd;
    const project=await scopeFor(path);
    const task=id(options.workflow?.nodeId??args.nodeId??budget.task??options.slot??options.mode);
    const entry=withLedger(home,book=>{
      if(!book.isEnabled(project)){
        if(project==='@default'&&book.hasPolicies())blocked('project_required');
        return null;
      }
      const requested=options.model??options.binding?.model;
      const model=requested==='auto'?undefined:id(requested);
      const result=book.reserve({project,model,task,
        workflowKey:performanceKey(args.runId,args.nodeId,options.jobId),
        requestId:id(budget.requestId),bound:budget.bound>0?budget.bound:undefined,
        basis:budget.basis??'cc_usd',reason:typeof budget.reason==='string'?budget.reason.slice(0,256):undefined});
      return result;
    });
    if(!entry)return send();
    if(!entry.ok){
      await usageNotice(home,{project,task,requestId:id(budget.requestId),code:entry.reason});
      blocked(entry.reason);
    }
    let result;
    try{return result=await send()}finally{note(entry,result)}
  }
  async function status(scope,jobId,...rest){
    const result=await adapter.status(scope,jobId,...rest);
    if(pending.has(jobId)&&result?.status!=='running'){
      const entry=pending.get(jobId);
      const uncertain=!result?.status||result.status==='unknownSubmission'||result.unknownSubmission||
        (result.status==='failed'&&classifyFailure(result).ambiguousStop);
      if(uncertain){
        // Keep the hold and the association. A later verified response may still carry the cost.
        if(!entry.waitingForReceipt)note(entry,null);
        entry.waitingForReceipt=true;
      }else if(!entry.waitingForReceipt||['answered','completed','succeeded','cancelled'].includes(result.status)){
        pending.delete(jobId);note(entry,result);
      }
    }
    return result;
  }
  return new Proxy(adapter,{get(target,prop){
    const value=Reflect.get(target,prop,target);
    if(typeof value!=='function')return value;
    if(prop==='run')return run;
    if(prop==='status')return status;
    return value.bind(target);
  }});
}

function present(book,project){
  const snapshot=book.snapshot(project);
  return {...snapshot,warnings:budgetWarnings(snapshot)};
}
export function registerBudgetOperations(rt,post){
  post('budget_snapshot',['repoPath'],async a=>{
    const project=await scopeFor(a.repoPath);
    return withLedger(rt.home,book=>present(book,project));
  });
  post('budget_configure',['repoPath','policy','acknowledged','reauthorize'],async a=>{
    if(a.acknowledged!==true)throw Error('须确认预算设置');
    const project=await scopeFor(a.repoPath);
    return withLedger(rt.home,book=>{
      const existing=book.snapshot(project);
      if(existing.global&&existing.global.basis!==a.policy?.basis)throw Error('全局与项目预算口径不符');
      book.configure(project,a.policy,{reauthorize:a.reauthorize===true});return present(book,project);
    });
  });
  post('budget_reconcile',['repoPath','bill','acknowledged'],async a=>{
    const bill=a.bill??{};
    if(a.acknowledged!==true||!id(bill.requestId)||!['actual','release'].includes(bill.kind)||
      (bill.kind==='actual'&&!id(bill.billId)))throw Error('须确认对应请求的账单或未执行证据');
    const project=await scopeFor(a.repoPath);
    // A label from the caller cannot change the identity of a real receipt.
    const explicitCc=bill.kind==='actual'&&bill.source==='cc-switch';
    const receipt=bill.kind==='actual'&&resolveBillReceipt(
      rt.config?.telemetryHome??homedir(),bill.billId,rt.config?.billOwnershipHome);
    if((explicitCc&&!receipt)||(receipt&&bill.basis!=='cc_usd'))throw Error('未找到唯一且已计价的 CC Switch 账单');
    return withLedger(rt.home,book=>{
      const snapshot=book.snapshot(project);
      const row=snapshot.requests.find(r=>r.requestId===bill.requestId&&r.basis===bill.basis);
      if(!row)throw Error('请求与项目或口径不符');
      if(bill.kind==='release'&&(row.unknown||row.estimate!==null))throw Error('执行状态不明或已有估算，请核对并录入实际扣费');
      if(receipt&&row.model&&![receipt.usage.model,receipt.usage.requestModel].includes(row.model))throw Error('账单型号不符');
      const result=book.reconcile({requestId:bill.requestId,kind:bill.kind,amount:receipt?.amount??bill.amount,
        billId:receipt?.billId??bill.billId,usage:receipt?.usage??{basis:bill.basis,source:'manual'}},
      {ownership:receipt?.ownership});
      if(!result.ok)throw Error(result.reason);
      return present(book,project);
    });
  });
}
