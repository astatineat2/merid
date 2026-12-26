import {dirname,join} from 'node:path';
import {lstat,stat,realpath} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {desktopTaskId} from '../adapters/codex-desktop-ipc/index.mjs';
import {desktopRelayStore} from '../core/desktop-relay-store.mjs';
import {canonicalRepoKey,resolveGitTop,resolveRepoIdentity} from '../core/execution-route.mjs';
import {localPath} from '../core/project-settings.mjs';
import {getWorkflowRun,workflowDispatchPlacement} from '../core/workflow-run.mjs';
import {createWorkflowDesktop} from './workflow-desktop.mjs';

const sourceKinds=new Set(['claude','antigravity']);
const cancellable=new Set(['waiting','timed_out','accepting']);
const recoverable=new Set(['sending','submission_unknown','submitted','running','needsInput']);
const renewable=row=>!row.jobId&&['timed_out','interrupted'].includes(row.status);
const dispatchOptions={
  relay_inbox:['projectId'],
  relay_inspect:['relayId'],
  relay_request:['runId','nodeId','requestKey','prompt','readOnly','timeoutMs'],
  relay_status:['relayId','waitMs'],
  relay_renew:['relayId','timeoutMs'],
  relay_cancel:['relayId'],
  relay_accept:['relayId'],
  relay_reconcile:['relayId'],
};
export const desktopRelayActions=Object.freeze(Object.keys(dispatchOptions));
const validId=(s,max=256)=>typeof s==='string'&&s.trim()&&s.length<=max&&!/\p{Cc}/u.test(s);
async function workspace(path){
  const dir=await realpath(path);
  if(!localPath(dir)||!(await stat(dir)).isDirectory())throw Error('桌面项目需要本地目录');
  let projectKey;
  try{projectKey=await resolveRepoIdentity(dir,{strictGit:true});}
  catch(error){
    if(error.code!==128||!/^fatal: not a git repository \(or any (?:of the )?parent/i.test(error.stderr??''))throw error;
    // A damaged repository must never become a folder binding.
    for(let p=dir;;p=dirname(p)){
      const marker=await lstat(join(p,'.git')).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(marker)throw error;
      if(dirname(p)===p)break;
    }
    return {repoPath:dir,projectKey:canonicalRepoKey(dir)};
  }
  const repoPath=await realpath(await resolveGitTop(dir));
  if(!localPath(repoPath)||await resolveRepoIdentity(repoPath,{strictGit:true})!==projectKey)
    throw Error('桌面项目身份发生变化');
  return {repoPath,projectKey};
}
const samePath=(left,right)=>canonicalRepoKey(left)===canonicalRepoKey(right);
const same=(row,expected)=>row.revision===expected.revision&&row.status===expected.status;
const unchanged=(row,changes)=>Object.entries(changes).every(([key,value])=>row[key]===value)?row:{...row,...changes};

function duration(value,fallback,min,max){
  const ms=value??fallback;
  if(!Number.isSafeInteger(ms)||ms<min||ms>max)throw Error('桌面转交等待时间超出范围');
  return ms;
}

// Only the embedding host supplies this contract. JSON-RPC clientInfo, tool
// arguments and the legacy configured desktop caller IDs cannot activate it.
// A source provides {kind, conversationId, repoPath}. A desktop provides
// {kind:'codex', controllerThreadId, controllerTurnId, authorize(request)}.
// authorize returns an explicit decision for the exact request and operation.
export function createDesktopRelay({home,host,client,desktop,policy={},now=Date.now}){
  const store=desktopRelayStore(home,{now});
  const sourcePath=host?.repoPath;
  const origin=sourceKinds.has(host?.kind)&&validId(host.conversationId)&&localPath(sourcePath)
    ?{kind:host.kind,conversationId:host.conversationId,workspace:canonicalRepoKey(sourcePath)}:null;
  const receiver=host?.kind==='codex'&&validId(host.controllerThreadId)&&validId(host.controllerTurnId)
    &&typeof host.authorize==='function'?{
      threadId:host.controllerThreadId,turnId:host.controllerTurnId,authorize:host.authorize.bind(host),
    }:null;
  const workflow=createWorkflowDesktop({home,client,desktop,policy});
  const deadline=ms=>duration(ms,30000,1,900000);
  const update=(expected,edit)=>store.update(expected.relayId,null,(row,time)=>same(row,expected)?edit(row,time):row);

  function view(row,reason=row.reason??null){
    const {runId,nodeId,projectId,origin}=row.request;
    const status=row.status==='sending'&&row.expiresAt<=now()?'submission_unknown':row.status;
    return {relayId:row.relayId,runId,nodeId,sourceHost:origin.kind,projectId,jobId:row.jobId??null,
      threadId:row.threadId??null,turnId:row.turnId??null,status,reason:reason??(status==='submission_unknown'
        ?'desktop_submission_unknown':null),promptVerified:row.promptVerified===true,expiresAt:row.expiresAt,
      canRenew:renewable(row),canCancel:cancellable.has(status)||renewable(row),
      canReconcile:!!row.jobId&&recoverable.has(status),
      manualCheck:status==='submission_unknown'||(status==='interrupted'&&!!row.jobId),
      successVerified:false,...(status==='answered'&&row.promptVerified&&row.turnId&&typeof row.answer==='string'
        ?{answer:row.answer,observedModel:row.observedModel??null}:{})};
  }

  function workflowContext(request){
    const {runId,nodeId,projectKey,repoPath,origin}=request;
    return {runId,nodeId,projectKey,conversationId:origin.conversationId,directories:[repoPath]};
  }

  async function loadRequestRun(request){
    const run=await getWorkflowRun(home,request.runId,workflowContext(request));
    const current=localPath(run?.repoPath)?await workspace(run.repoPath):null;
    const source=await workspace(request.origin.workspace);
    if(!current||!run?.execution?.previewId||run.execution.previewId!==request.previewId||
       run.execution.desktopProjectId!==request.projectId||!localPath(run.repoPath)||
       !samePath(current.repoPath,request.repoPath)||current.projectKey!==request.projectKey||
       !samePath(source.repoPath,request.repoPath)||source.projectKey!==request.projectKey)
      throw Error('桌面转交的已确认运行、项目或工作区不匹配');
    return run;
  }

  async function request(args){
    const {runId,nodeId,requestKey,prompt,readOnly=false,timeoutMs}=args;
    if(!validId(runId)||!validId(nodeId,80)||!validId(requestKey)||typeof prompt!=='string'||
       !prompt.trim()||prompt.includes('\0')||Buffer.byteLength(prompt)>65536||typeof readOnly!=='boolean')
      throw Error('桌面转交需要运行、节点、请求键和不超过 64 KiB 的原始提示');
    const timeout=deadline(timeoutMs);
    const input={origin,requestKey,runId,nodeId,prompt,readOnly:readOnly||nodeId!=='backend'};
    const previous=await store.find(origin,requestKey);
    if(previous){
      if(Object.entries(input).some(([key,value])=>key!=='origin'&&previous.request[key]!==value))
        throw Error('转交幂等键已绑定其他请求');
      return view(previous);
    }
    const {repoPath,projectKey}=await workspace(sourcePath);
    const run=await getWorkflowRun(home,runId,{projectKey,conversationId:origin.conversationId});
    if(!run?.execution?.previewId||!run.execution.desktopProjectId||!localPath(run.repoPath)||
       !samePath((await workspace(run.repoPath)).repoPath,repoPath))throw Error('桌面转交需要当前宿主工作区内已确认的原生项目与运行');
    // Enqueueing is side-effect free at the desktop. L1 is enforced again
    // with the receiving host's per-request confirmation before dispatch.
    if(workflowDispatchPlacement(run,nodeId,'codex',true).location!=='desktop')throw Error('节点未确认使用 Codex 桌面');
    return view(await store.create({...input,repoPath,projectKey,previewId:run.execution.previewId,
      projectId:run.execution.desktopProjectId},timeout));
  }

  async function status(id,waitMs){
    const until=Date.now()+duration(waitMs,0,0,5000);
    let row=await store.get(id,origin);
    while(Date.now()<until&&['waiting','accepting','sending','submitted','running'].includes(view(row).status)){
      await delay(Math.min(100,Math.max(0,until-Date.now())));
      row=await store.get(id,origin);
    }
    return view(row);
  }

  async function recordResult(attempt,result){
    let changes={status:'submission_unknown',reason:'desktop_submission_unknown'};
    if(!attempt.jobId){
      changes={status:'blocked',reason:result?.jobId?'desktop_node_already_bound':result?.reason??'desktop_dispatch_blocked'};
    }else if(!result?.workflowRunWarning&&result?.jobId===attempt.jobId&&result.projectId===attempt.request.projectId){
      const status=result.submissionStatus;
      if(status==='failed'&&!result.threadId&&!attempt.threadId){
        changes={status:'failed',reason:result.reason??'desktop_failed'};
      }else if(['submitted','running','needsInput','answered','failed','noResult','notExecuted','blocked'].includes(status)&&
             validId(result.threadId)&&(!attempt.threadId||result.threadId===attempt.threadId)&&
             (!attempt.turnId||result.turnId===attempt.turnId)&&
             (status!=='answered'||(result.promptVerified===true&&validId(result.turnId)&&typeof result.answer==='string'))){
        try{
          await client.verifyWorkflowThread(result.threadId,attempt.request.projectId);
          changes={status,reason:result.reason??null,threadId:result.threadId,turnId:result.turnId??null,
            promptVerified:attempt.promptVerified===true||result.promptVerified===true,
            ...(status==='answered'?{answer:result.answer,observedModel:result.observedModel??null}:{})};
        }catch{/* Keep any previously verified references and allow read-only reconciliation. */}
      }
    }
    return view(await update(attempt,row=>unchanged(row,changes)));
  }

  async function accept(row,approval,details){
    if(row.status!=='waiting')return view(row);
    const run=await loadRequestRun(row.request);
    const step=run.steps.find(s=>s.nodeId===row.request.nodeId);
    const model=step?.configuredModel;
    if(!model||model!==details.model||(step.configuredEffort??null)!==details.effort||
       run.execution.trustLevel!==details.trustLevel)throw Error('待接收模型或授权设置已变化，请重新核对');
    const context={...workflowContext(row.request),dispatchConfirmed:approval.dispatchConfirmed===true};
    if(workflowDispatchPlacement(run,context.nodeId,'codex',context.dispatchConfirmed).location!=='desktop')
      throw Error('节点未确认使用 Codex 桌面');
    if(run.steps.find(step=>step.nodeId===context.nodeId)?.desktopBinding)
      return view(await update(row,old=>({...old,status:'blocked',reason:'desktop_node_already_bound'})));
    let connected;
    try{connected=await client.discover();}catch{/* The request can still wait for a connection. */}
    if(connected!==true){
      const current=await store.get(row.relayId);
      return current.status==='waiting'?view(current,'desktop_disconnected'):view(current);
    }

    let acquired=false;
    const claim=await update(row,old=>{
      acquired=true;
      return {...old,status:'accepting',reason:null};
    });
    return acquired?dispatchClaim(claim,context,model,details.effort):view(claim);
  }

  async function dispatchClaim(claim,context,model,effort){
    let attempt=claim;
    const request=claim.request;
    const dispatch=createWorkflowDesktop({home,client,
      policy:{...policy,async beforeSend(details){
        const latest=await loadRequestRun(request);
        if(latest.steps.find(step=>step.nodeId===context.nodeId)?.desktopBinding)
          return {allowed:false,reason:'节点已有桌面任务，转交不得接用已有回执'};
        const gate=policy.beforeSend?await policy.beforeSend(details):{allowed:true};
        if(!same(await store.get(claim.relayId),claim))return {allowed:false,reason:'桌面转交已取消或过期'};
        return gate;
      }},
      desktop:{
        status:(scope,id)=>desktop.status(scope,id),
        async run(scope,options){
          const jobId=desktopTaskId(scope,options.requestKey,options);
          const native=options.workflow;
          const latest=await loadRequestRun(request);
          const binding=latest.steps.find(step=>step.nodeId===context.nodeId)?.desktopBinding;
          if(!['running','blocked'].includes(latest.status)||binding?.jobId!==jobId||
             binding.status!=='sending'||scope!==context.conversationId||options.prompt!==request.prompt||
             (options.thinking??'')!==(effort??'')||options.model!==(model==='auto'?undefined:model)||
             native?.projectId!==request.projectId||native.projectKey!==request.projectKey||
             native.runId!==request.runId||native.nodeId!==request.nodeId)
            return {id:jobId,status:'failed',error:'桌面转交和即将派发的工作流任务不匹配'};
          attempt=await update(claim,old=>({...old,status:'sending',jobId}));
          if(attempt.status!=='sending'||attempt.jobId!==jobId)
            return {id:jobId,status:'failed',error:'桌面转交在发送前已取消或过期'};
          return desktop.run(scope,options);
        },
      }});
    let result;
    try{result=await dispatch.dispatch(context,{prompt:request.prompt,readOnly:request.readOnly,lockModel:!!model&&model!=='auto'});}
    catch{/* The persisted job ID distinguishes a blocked preflight from a possibly submitted task. */}
    if(!['accepting','sending'].includes(attempt.status))return view(attempt);
    return recordResult(attempt,result);
  }

  function requireReceiver(){
    if(!receiver||client.controllerThreadId!==receiver.threadId||client.controllerTurnId!==receiver.turnId)
      throw Error('桌面转交受阻：缺少与授权 Codex 桌面宿主匹配的接收端');
  }

  async function inbox(projectId){
    requireReceiver();
    if(!validId(projectId))throw Error('领取箱需要明确的桌面项目');
    const decision=await receiver.authorize({operation:'inbox',projectId});
    if(decision?.accepted!==true||!localPath(decision.repoPath))throw Error('桌面宿主未授权该项目领取箱');
    const {repoPath,projectKey}=await workspace(decision.repoPath);
    const rows=await store.pending(({request,status})=>request?.projectId===projectId&&
      request.projectKey===projectKey&&samePath(request.repoPath,repoPath)&&
      (['waiting','accepting'].includes(status)||recoverable.has(status)));
    return {items:rows.map(row=>view(row))};
  }

  async function receive(action,id){
    requireReceiver();
    const row=await store.get(id);
    const operation={relay_inspect:'inspect',relay_accept:'accept',relay_reconcile:'reconcile'}[action];
    const run=await getWorkflowRun(home,row.request.runId,workflowContext(row.request));
    const step=run?.steps.find(s=>s.nodeId===row.request.nodeId);
    const details={...structuredClone(row.request),relayId:id,expiresAt:row.expiresAt,revision:row.revision,
      status:view(row).status,model:step?.configuredModel??null,effort:step?.configuredEffort??null,
      trustLevel:run?.execution?.trustLevel??null};
    const approval=await receiver.authorize({...structuredClone(details),operation});
    if(operation==='inspect'){
      if(approval?.accepted!==true)throw Error('桌面宿主未授权查看转交原文');
      if(!same(row,await store.get(id)))throw Error('转交状态已变化，请刷新');
      return details;
    }
    // Declining or deferring a late duplicate does not grant access to an answer.
    const summary=current=>{
      const {answer,observedModel,...status}=view(current);
      return status;
    };
    if(action==='relay_accept'&&approval?.decision==='defer')return summary(await store.get(id));
    if(action==='relay_accept'&&approval?.accepted===false){
      // A rejection may race an approval, but must never cancel a submitted task.
      return summary(await store.update(id,null,current=>{
        const claiming=row.status==='waiting'&&current.status==='accepting'&&current.revision===row.revision+1;
        if((!same(row,current)&&!claiming)||!['waiting','accepting'].includes(current.status))return current;
        return {...current,status:'rejected',reason:'rejected_by_receiver'};
      }));
    }
    if(approval?.accepted!==true)throw Error('Codex 桌面宿主尚未明确接受该转交操作');
    if(action==='relay_accept')return accept(row,approval,details);
    if(!row.jobId||!recoverable.has(row.status))return view(await store.get(id));
    let result;
    try{
      await loadRequestRun(row.request);
      result=await workflow.status({...workflowContext(row.request),jobId:row.jobId});
    }catch{/* No new send is attempted by reconciliation. */}
    return recordResult(row,result);
  }

  return async args=>{
    const {action,relayId}=args;
    if(!desktopRelayActions.includes(action)||Object.keys(args).some(key=>key!=='action'&&!dispatchOptions[action].includes(key)))
      throw Error('无效的桌面转交操作或参数');
    if(action==='relay_inbox')return inbox(args.projectId);
    if(['relay_accept','relay_reconcile','relay_inspect'].includes(action))return receive(action,relayId);
    if(!origin)throw Error('桌面转交受阻：缺少可信的 Claude Code 或 Antigravity 发起宿主绑定');
    switch(action){
      case 'relay_request':return request(args);
      case 'relay_status':return status(relayId,args.waitMs);
      case 'relay_renew':{
        const timeoutMs=deadline(args.timeoutMs);
        return view(await store.update(relayId,origin,(row,time)=>{
          if(row.status==='waiting')return row;
          if(!renewable(row))throw Error('只有未越过发送边界且已超时或中断的转交可以续等');
          return {...row,status:'waiting',reason:null,expiresAt:time+timeoutMs};
        }));
      }
      case 'relay_cancel':return view(await store.update(relayId,origin,row=>{
        if(row.status==='cancelled')return row;
        if(!cancellable.has(row.status)&&!renewable(row))throw Error('转交已越过发送边界或已结束，无法通过转交入口取消');
        return {...row,status:'cancelled',reason:'cancelled_by_source'};
      }));
    }
  };
}
