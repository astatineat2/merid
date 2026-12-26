import {verifyDesktopIdentity} from '../core/native-project.mjs';
import {verifyReuse} from './desktop-receipt.mjs';
import {desktopControl,readDesktopHead} from './desktop-control.mjs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {desktopTaskId} from '../adapters/codex-desktop-ipc/index.mjs';
import {realpath} from 'node:fs/promises';
import {redactData} from '../core/redactor.mjs';
import {safeId,withLock} from '../core/task-store.mjs';
import {canonicalRepoKey,resolveGitTop,resolveRepoIdentity} from '../core/execution-route.mjs';
import {getWorkflowRun,updateWorkflowStep,workflowDispatchPlacement} from '../core/workflow-run.mjs';

const isActive=run=>['running','blocked'].includes(run?.status);
const reviewNodes=new Set(['delivery:review','designRev','auditNode']);
const roleFor=nodeId=>nodeId==='backend'?'development':reviewNodes.has(nodeId)?'review':'planning';

export function createWorkflowDesktop({home,desktop,client,policy={}}){
  const controls=desktopControl(home,client);
  const runLock=(runId,fn)=>withLock(join(home,'workflow-runs',safeId(runId)+'.desktop.lock'),fn);
  const load=({runId,conversationId,projectKey})=>getWorkflowRun(home,runId,{conversationId,projectKey});
  const stepFor=(run,nodeId)=>run?.steps.find(step=>step.nodeId===nodeId);
  const block=async(context,reason,error)=> {
    await updateWorkflowStep(home,{...context,source:'adapter',status:'blocked',reason,error});
    return redactData({status:'blocked',location:'desktop',reason,error});
  };

  function outcome(binding,receipt,{initial=false}={}){
    let state=receipt?.status;
    if(!['submitted','running','needsInput','answered','failed','noResult','notExecuted','blocked'].includes(state)||
      (state==='answered'&&receipt?.promptVerified!==true)||
      (state!=='failed'&&!receipt?.threadId))state='unknownSubmission';
    const lockProblem=state==='answered'&&binding.lockedModel&&binding.lockedModel!==receipt.observedModel
      ?(receipt.observedModel?'desktop_model_mismatch':'desktop_model_unverified'):null;
    if(lockProblem)state='blocked';
    const pending=['submitted','running'].includes(state);
    const answered=state==='answered';
    const reason=pending||answered?null:lockProblem??({
      unknownSubmission:'desktop_submission_unknown',
      failed:receipt?.controlBlocked?'desktop_control_blocked':initial?'desktop_unavailable':'desktop_failed',
      needsInput:'desktop_needs_input',
    }[state]??'desktop_result_blocked');
    const desktopBinding={...binding,
      ...(answered&&!Object.hasOwn(binding,'headDigest')?{headDigest:receipt.headDigest??null}:{}),threadId:receipt?.threadId??binding.threadId??null,turnId:receipt?.turnId??binding.turnId??null,
      status:state,retryable:initial&&state==='failed'&&!receipt?.requiresNewPreview,promptVerified:receipt?.promptVerified===true};
    const error=lockProblem?'无法核实桌面答复使用了锁定型号，请检查原对话，未重新派发':reason?(receipt?.error??(reason==='desktop_submission_unknown'?'桌面发送或回读结果未知，请查证原任务':'桌面任务需要处理')):null;
    return {desktopBinding,status:pending?'running':answered?'degraded':'blocked',reason,error,
      result:redactData({status:reason?'blocked':state,location:'desktop',reason,error,jobId:binding.jobId,
        threadId:desktopBinding.threadId,turnId:desktopBinding.turnId,submissionStatus:state,
        promptVerified:desktopBinding.promptVerified,answer:answered?receipt.answer:undefined,
        ...(binding.lockedModel?{requestedModel:binding.lockedModel}:{}),observedModel:receipt?.observedModel??null,projectId:binding.projectId,successVerified:false})};
  }

  async function settle(context,binding,receipt,options){
    const current=await load(context);
    if(receipt?.threadId&&(receipt.threadId===context.conversationId||receipt.threadId===client.controllerThreadId||
      current?.steps.some(step=>step.desktopBinding?.threadId===receipt.threadId&&step.desktopBinding.role!==binding.role)))
      receipt={status:'unknownSubmission',error:'桌面回执未确认与其他岗位独立的会话'};
    const {desktopBinding,status,reason,error,result}=outcome(binding,receipt,options);
    if(!isActive(current))return result;
    const step=stepFor(current,context.nodeId);
    if(step?.desktopBinding?.jobId!==binding.jobId)return result;
    try{
      await updateWorkflowStep(home,{...context,source:'adapter',status,reason,error,desktopBinding,adapterResult:receipt,
        jobId:binding.jobId,actualAgent:'codex_desktop',observedModel:receipt?.observedModel??null,
        summary:status==='degraded'?receipt.answer:undefined,
        degradedReason:status==='degraded'?'已回读桌面答复，待独立核验':undefined});
    }catch(e){
      return {...result,workflowRunWarning:e.message};
    }
    return result;
  }

  async function read(context,step){
    const binding=step?.desktopBinding;
    if(!binding||binding.jobId!==context.jobId)throw Error('桌面任务与当前工作流节点不匹配');
    if(binding.origin==='host'||binding.origin==='historical')
      return {status:'answered',location:'desktop',...binding,successVerified:false};
    let receipt;
    try{
      receipt=await desktop.status(context.conversationId,binding.jobId);
      if((receipt?.jobId??receipt?.id)!==binding.jobId)throw Error('桌面回读任务标识不匹配');
    }
    catch(e){
      if(binding.retryable)return outcome(binding,{status:'failed',error:e.message},{initial:true}).result;
      receipt={status:'unknownSubmission',error:e.message};
    }
    if(binding.retryable)return outcome(binding,receipt,{initial:true}).result;
    return settle(context,binding,receipt);
  }

  async function dispatch(context,options){
    return runLock(context.runId,async()=>{
      const run=await load(context);
      const placement=workflowDispatchPlacement(run,context.nodeId,'codex',context.dispatchConfirmed);
      if(placement.location!=='desktop')throw Error('节点没有确认使用桌面');
      const role=roleFor(placement.nodeId);
      if(options.review===true&&role!=='review')throw Error('独立审查须使用单独的审查节点');
      const step=stepFor(run,context.nodeId);
      if(step.desktopBinding&&!step.desktopBinding.retryable)return read({...context,jobId:step.desktopBinding.jobId},step);
      if(['succeeded','degraded','failed','skipped'].includes(step.status))throw Error('节点已经结算');
      if(typeof options.prompt!=='string'||!options.prompt.trim())throw Error('桌面派活需要原始 prompt');
      const ownership=await controls.inspect(run,step.nodeId,'beforeSend');
      if(ownership.mode!=='auto')return block(context,'desktop_control_blocked',ownership.reason);
      const planned=stepFor(run,placement.nodeId);
      const model=options.model??planned.configuredModel;
      const effort=options.effort??(model===planned.configuredModel?planned.configuredEffort:undefined);
      const {desktopProjectId:projectId}=run.execution;
      if(!projectId||!run.repoPath)return block(context,'desktop_project_unverified','缺少所选本地 Codex 项目 ID 或项目目录');
      const reuse=placement.nodeId==='backend'?run.execution.desktopReuse:null;
      if(reuse&&(reuse.transport!=='native'||step.nodeId!=='backend'))
        return {status:'blocked',reason:'desktop_reconcile_required',error:'请核对已确认的桌面会话，不重复派发'};
      let project,projectKey,threadId;
      try{
        await verifyDesktopIdentity(run.execution.desktopIdentity,run.repoPath,reuse?.projectPath);
        const repoPath=await realpath(await resolveGitTop(run.repoPath));
        for(const path of context.directories??[]){
          if(canonicalRepoKey(await realpath(await resolveGitTop(path)))!==canonicalRepoKey(repoPath))
            throw Error('派活目录与所选原生项目工作区不一致');
        }
        if(reuse){
          ({project,projectKey}=await verifyReuse(client,run,reuse,options.prompt,model));
          if(context.projectKey!==undefined&&context.projectKey!==projectKey)throw Error('派活工作树归属已变化');
          threadId=reuse.threadId;
          if(policy.verifyProject){
            const approved=await policy.verifyProject({projectId,repoPath:project.repoPath,worktreePath:repoPath});
            if(approved?.projectId!==projectId||canonicalRepoKey(await realpath(approved.repoPath))!==canonicalRepoKey(project.repoPath))
              throw Error('桌面项目未获确认');
          }
        }else{
          project=policy.verifyProject?await policy.verifyProject({projectId,repoPath}):await client.workflowProject(projectId,repoPath);
          projectKey=await resolveRepoIdentity(repoPath);
          if(project?.projectId!==projectId||!project.repoPath||canonicalRepoKey(await realpath(project.repoPath))!==canonicalRepoKey(repoPath))
            throw Error('未取得匹配的原生本地项目证据');
        }
        const prior=controls.moduleFor(run,step.nodeId).latest;
        const target=policy.resolveBinding?await policy.resolveBinding({runId:run.runId,nodeId:step.nodeId,role,projectId,repoPath})
          :(prior?.role===role && prior.status==='answered'?prior:null);
        if(target){
          if((reuse&&target.threadId!==reuse.threadId)||target.projectId!==projectId||typeof target.threadId!=='string'||!target.threadId.trim())
            throw Error('现有会话未绑定到所选 Codex 项目');
          threadId=target.threadId;
        }
      }catch(e){return block(context,'desktop_project_unverified',e.message);}
      if(threadId&&(threadId===context.conversationId||threadId===client.controllerThreadId||
        run.steps.some(other=>other.desktopBinding?.threadId===threadId&&other.desktopBinding.role!==role)))
        return block(context,'desktop_review_not_independent','主控、开发与审查需要独立会话');
      const readOnly=role!=='development'||options.readOnly===true;
      let gate,firstHead;
      try{
        if(threadId&&!controls.moduleFor(run,step.nodeId).latest)
          firstHead=await readDesktopHead(client,threadId,projectId);
        gate=await policy.beforeSend?.({runId:run.runId,nodeId:step.nodeId,role,projectId,threadId:threadId??null,readOnly});
      }catch(e){return block(context,'desktop_control_blocked',e.message);}
      if(policy.beforeSend&&gate?.allowed!==true)return block(context,'desktop_control_blocked',gate?.reason??'桌面任务等待控制权确认');
      if(readOnly&&gate?.readOnly!==true)
        return block(context,'desktop_read_only_unverified','桌面宿主尚未核实该岗位的只读执行环境');
      const createTarget=threadId?undefined:{type:'project',projectId,environment:{type:'local'}};
      const requestKey=run.runId+':'+step.nodeId+':'+randomUUID();
      const jobId=desktopTaskId(context.conversationId,requestKey,{threadId,createTarget});
      const binding={projectId,threadId:threadId??null,role,jobId,...(options.lockModel||reuse?{lockedModel:model}:{}),status:'sending',retryable:false};
      await updateWorkflowStep(home,{...context,source:'adapter',status:'running',jobId,
        replaceJobId:step.desktopBinding?.jobId,actualAgent:'codex_desktop',desktopBinding:binding,
        dispatch:{agent:'codex',confirmed:context.dispatchConfirmed}});
      // The original run identifies the last verified native turn. The fresh
      // run already contains this attempt's unverified sending reservation.
      async function beforeMutation(){
        if(threadId){
          if(firstHead){
            const head=await readDesktopHead(client,threadId,projectId).catch(()=>null);
            if(head?.turnId!==firstHead.turnId||head.digest!==firstHead.digest)
              throw Object.assign(Error('会话在准备发送期间已变化或无法核对，请重新预览并确认'),{requiresNewPreview:true});
          }else{
            const state=await controls.inspect(run,step.nodeId,'beforeSend');
            if(state.mode!=='auto'||state.reviewThreadId!==threadId||state.version!==ownership.version)
              throw Error(state.reason||'桌面会话或控制权已变化');
          }
        }
        const current=await load(context),active=stepFor(current,step.nodeId);
        if(!isActive(current)||active?.status!=='running'||active.desktopBinding?.jobId!==jobId||
          active.desktopBinding.status!=='sending')throw Error('工作流已停止或当前桌面任务已变化，未发送');
      }
      let receipt;
      try{
        receipt=await desktop.run(context.conversationId,{prompt:options.prompt,jobId,requestKey,threadId,createTarget,beforeMutation,
          model:model==='auto'?undefined:model,thinking:effort||undefined,
          workflow:{projectId,projectKey,identity:run.execution.desktopIdentity,repoPath:project.repoPath,...(reuse?{worktreePath:run.repoPath}:{}),runId:run.runId,nodeId:step.nodeId,role}});
      }catch(e){receipt={status:'unknownSubmission',error:e.message};}
      if((receipt?.jobId??receipt?.id)!==jobId)receipt={status:'unknownSubmission',error:receipt?.error??'桌面回执任务标识未知'};
      const result=await settle(context,binding,receipt,{initial:true});
      // Under the same run lock, query only the newly acknowledged job.
      // A pending reply is polled by ID; a lost acknowledgement is never retried.
      if(policy.readAfterSubmit!==true||result.status!=='submitted'||result.workflowRunWarning)return result;
      try{
        const updated=await load(context);
        if(!isActive(updated))return result;
        return await read({...context,jobId},stepFor(updated,step.nodeId));
      }catch{
        return {...result,workflowRunWarning:'已提交，回读中断，请使用原任务编号查询'};
      }
    });
  }
  const status=context=>runLock(context.runId,async()=>{
    const run=await load(context);
    return read(context,stepFor(run,context.nodeId));
  });
  const control=context=>runLock(context.runId,async()=>{
    if(!context.conversationId||!['status','takeover','release','open'].includes(context.operation))throw Error('Invalid desktop control context');
    const run=await load(context);
    if(!run)throw Error('Workflow unavailable');
    return controls.inspect(run,context.nodeId,context.operation,context.version,context.acknowledged);
  });
  return {dispatch,status,control};
}
