import {getActiveWorkflowRun} from '../core/workflow-run.mjs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {atomicJson,readJson,withLock} from '../core/task-store.mjs';
import {redactData} from '../core/redactor.mjs';
import {isProcessAlive} from '../core/worker-guard.mjs';
import {canonicalRepoKey} from '../core/execution-route.mjs';
import {boundProject,projectStateHome,localPath} from '../core/project-settings.mjs';
import {normalizeWorkflow,assertReviewRoles} from '../core/workflow-engine.mjs';
import {inspectStagedDiff,readReviewDiff} from '../core/git-guard.mjs';
import {quickReviewSnapshot} from '../core/staged-review.mjs';

// Only the local console can redeem its own short-lived, single-use preview.
// The caller supplies neither a patch nor an agent nor an arbitrary prompt.
export function registerQuickReview(rt,post){
  const previews=new Map(),unsaved=new Map();
  async function recover(file){
    const row=unsaved.get(file);
    if(!row)return;
    await withLock(file+'.lock',async()=>{
      const task=await readJson(file);
      if(task?.id===row.id&&!task.result)await atomicJson(file,row);
      if(unsaved.get(file)===row)unsaved.delete(file);
    });
  }
  const fileFor=path=>join(projectStateHome(rt.home,canonicalRepoKey(path)),'quick-review.json');
  function progress(task){
    if(task.result)return task.result;
    if(!isProcessAlive(task.pid))
      return {status:'blocked',orphan:task.id,reason:'原审查进程已退出，结果未确认。请按任务号核对原任务，未重新派发。'+task.id};
    return {status:'running',jobId:task.id};
  }
  // Last local receipt only. No Git snapshot, preview token or dispatch on dashboard reads.
  post('quick_review_latest',['repoPath'],async a=>{
    const {repoPath}=await boundProject(rt.config,a.repoPath);
    await recover(fileFor(repoPath));
    const task=await readJson(fileFor(repoPath));
    if(!task||task.closed)return {latest:null};
    const result=progress(task);
    return {latest:{jobId:task.id,treeHash:task.treeHash,status:result.status==='running'?'running':
      result.type!=='review_receipt'||result.pendingReview?'unknown':result.passed===true?'passed':result.passed===false?'failed':'unknown'}};
  });
  post('quick_review_status',['repoPath','jobId'],async a=>{
    if(!localPath(a.repoPath)||typeof a.jobId!=='string')throw Error('请选择与审查匹配的项目。');
    const {repoPath}=await boundProject(rt.config,a.repoPath);
    await recover(fileFor(repoPath));
    const task=await readJson(fileFor(repoPath));
    if(!task||task.id!==a.jobId)throw Error('找不到原任务，请重新预览核对历史回执。');
    return progress(task);
  });
  post('quick_review',['repoPath','previewId','acknowledged','jobId'],async a=>{
    const {repoPath,key}=await boundProject(rt.config,a.repoPath);
    const file=fileFor(repoPath);
    await recover(file);
    if(a.jobId!==undefined){
      if(!a.jobId||a.acknowledged!==true||a.previewId!==undefined)throw Error('请明确核对原审查任务。');
      return withLock(file+'.lock',async()=>{
        const old=await readJson(file);
        if(!old||old.id!==a.jobId||old.result||isProcessAlive(old.pid))throw Error('任务状态已变化或原进程仍在运行，请刷新。');
        const result={status:'blocked',reason:'已记录人工核对，未重新派发。需要再次审查时请重新预览。'};
        await atomicJson(file+'.'+old.id+'.closed.json',{...old,closedAt:Date.now()});
        await atomicJson(file,{...old,result,closed:true});
        return result;
      });
    }
    if(a.previewId!==undefined||a.acknowledged!==undefined){
      const expected=previews.get(a.previewId);
      if(a.acknowledged!==true||!expected||expected.path!==repoPath||expected.until<=Date.now())
        throw Error('请重新预览暂存区并确认审查。');
      previews.delete(a.previewId);
      // Reserve the request across panels and processes. A different window may
      // have completed a review after this preview was shown.
      const task=await withLock(file+'.lock',async()=>{
        const latest=await readJson(file);
        if(latest?.id!==expected.lastId||latest&&!latest.result)
          throw Error('已有其他窗口发起审查，请重新查看原任务。');
        const receipt=await rt.ledger.findReviewReceipt(expected);
        if(receipt?.pendingReview||receipt?.at!==expected.lastReceipt)
          throw Error('原审查记录已变化，请重新核对回执。');
        const row={id:randomUUID(),pid:process.pid,treeHash:expected.treeHash};
        await atomicJson(file,row);
        return row;
      });
      const finish=async result=>{
        const row={...task,result:redactData(result)};
        try{await atomicJson(file,row)}catch{unsaved.set(file,row)}
      };
      rt.callTool('agent_orchestrate',{action:'review_staged',repoPath,dispatchConfirmed:true,
        [quickReviewSnapshot]:expected}).then(finish,err=>finish({
          status:'blocked',reason:err.message||'审查结果未确认，请核对原任务。'
        })).catch(()=>{/* Keep the original reservation if writing the result failed. */});
      return progress(task);
    }
    const prior=await readJson(file);
    if(prior&&!prior.result)return progress(prior);
    if(await getActiveWorkflowRun(rt.home,{projectKey:key}))
      throw Error('当前项目有活跃工作流，请在工作流内审查或结束后重新预览。');
    const {pipeline}=await rt.callTool('agent_orchestrate',{action:'get_pipeline',repoPath});
    const w=normalizeWorkflow(pipeline.workflow),review=w.delivery.review;
    if(!w.deliveryEnabled.review||!['codex','claude','dsh'].includes(review.agent))
      throw Error('请在交付设置中启用独立审查并选择外部主审。');
    assertReviewRoles(w);
    const s=await inspectStagedDiff(repoPath,review);
    if(!s.totalFiles)throw Error('暂存区为空。请先在 Git 暂存需要审查的改动。');
    const diff=await readReviewDiff(s.repoPath,s.treeHash,s.baseTreeHash,s.protectedHits);
    if(diff.truncated||diff.hasBinary)throw Error('包含二进制或补丁过大，请分批暂存。');
    if(!diff.text.trim())throw Error('过滤构建产物和测试文件后没有可审查的正文。');
    const previous=await rt.ledger.findReviewReceipt(s);
    const current=await readJson(file);
    if(current&&!current.result)return progress(current);
    if(current?.id!==prior?.id)throw Error('审查记录已变化，请重新查看。');
    if(previous?.pendingReview)return previous;
    const previewId=randomUUID();
    for(const [id,p] of previews)if(p.until<=Date.now())previews.delete(id);
    if(previews.size>=32)previews.delete(previews.keys().next().value);
    previews.set(previewId,{...s,path:repoPath,lastId:prior?.id,lastReceipt:previous?.at,policy:JSON.stringify([w,pipeline.trustLevel]),until:Date.now()+120000});
    return {...(rt.reviewTrial?.demo?{demo:true}:{}),previewId,repoPath,treeHash:s.treeHash,baseTreeHash:s.baseTreeHash,totalFiles:s.totalFiles,
      effectiveLines:s.effectiveLines,builderAgent:w.lanes.builder.agent,agent:review.agent,model:review.model,
      previous:previous?.baseCommit===s.baseCommit?previous:null};
  });
}
