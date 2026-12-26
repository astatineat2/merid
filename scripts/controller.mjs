// One command per explicit controller action. Never evaluate a plan as a shell command.
import {realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createMcpRuntime} from '../hosts/mcp-server.mjs';
import {claimWorkflowRun,getWorkflowRun} from '../core/workflow-run.mjs';
import {canonicalRepoKey} from '../core/execution-route.mjs';
import {projectKey} from '../core/project-settings.mjs';
import {isInsideWarpWorker} from '../core/worker-guard.mjs';
import {redact} from '../core/redactor.mjs';

export async function controller(rt,op,runId,version,input={},cwd=process.cwd()){
  const conversationId=process.env.CODEX_THREAD_ID;
  if(rt.config.controllerHandoff!==true||!conversationId?.trim()||await isInsideWarpWorker(rt.home))
    throw Error('需要已开启交接的本地主控会话');
  const run=await getWorkflowRun(rt.home,runId,{conversationId});
  if(!run?.controller||run.execution?.visibility!=='background'||!run.execution.previewId)
    throw Error('当前会话没有该后台交接计划');
  if(op==='inspect')return {run};
  const repoPath=run.repoPath;
  if(canonicalRepoKey(await realpath(cwd))!==canonicalRepoKey(await realpath(repoPath))||
    !await getWorkflowRun(rt.home,runId,{conversationId,projectKey:await projectKey(repoPath)}))
    throw Error('请在登记的原项目目录操作');
  const base={conversationId,runId,repoPath};
  if(op==='claim'){
    const result=await claimWorkflowRun(rt.home,{...base,version,previewId:input.previewId});
    return result.ignored?result:{run:result};
  }
  if(version!==run.version||!['running','blocked'].includes(run.status))throw Error('请重新核对运行版本或终态');
  if(run.controller.state!=='claimed'&&!(op==='finish'&&input.status==='cancelled'))throw Error('请先领取');
  const call=(args,name='agent_orchestrate')=>rt.callTool(name,{...base,scope:conversationId,expectedVersion:version,...args});
  const {nodeId,status,summary,reason,prompt,confirmed}=input;
  const step=run.steps.find(s=>s.nodeId===nodeId);
  if(op==='finish'||op==='step'){
    if(typeof summary!=='string'||!summary.trim()||!status)throw Error('回传需要状态和核验摘要');
    if(op==='step'&&(!step||step.status==='skipped'))throw Error('无此启用节点');
    if(op==='step'&&step.jobId&&['degraded','succeeded'].includes(status)&&input.jobId!==step.jobId)
      throw Error('请核对并提供原任务编号');
    if(nodeId==='gate'&&['succeeded','degraded'].includes(status)&&confirmed!==true)throw Error('缺少人工确认');
    return call({action:'workflow_run',runAction:op,nodeId,stepStatus:status,status,summary,reason});
  }
  if(op!=='dispatch'||!step||step.jobId||step.status!=='pending'||run.status!=='running'||
    confirmed!==true||typeof prompt!=='string'||!prompt.trim())throw Error('需确认未派发的待执行节点，已有任务请查询原记录');
  const {agent,configuredModel:model,configuredEffort:effort}=step;
  const build=nodeId==='backend';
  const placement=run.execution.placements.find(p=>p.nodeId===nodeId);
  const supported=build?['codex','gemini']:['codex','dsh','claude'];
  if(!supported.includes(agent)||placement?.agent!==agent||placement.location!=='background')
    throw Error('该岗位不支持本机后台派发');
  const prior=run.steps.slice(0,run.steps.indexOf(step));
  if(prior.some(s=>!['skipped','succeeded'].includes(s.status)))
    throw Error('请先完成并核验前置步骤');
  const args={nodeId,prompt,title:step.title,dispatchConfirmed:true,syncWaitSec:10,
    ...(model&&model!=='auto'?{model}:{}),...(effort?{effort}:{}),
    failoverPolicy:{lockModel:!!model&&model!=='auto',allowedAgents:[agent]}};
  let result;
  if(build&&agent==='codex')result=await call({...args,mode:'coding',ephemeral:true},'codex_worker_run');
  else if(build)result=await call({...args,action:'dispatch_agent',slot:'backend',agent});
  else result=await call({...args,action:'dispatch_agent',slot:'review',agent,readOnly:true});
  const jobId=result.jobId;
  while(result.status==='running'&&jobId){
    result=await call({action:'agent_status',agent,jobId,waitSec:30});
  }
  return {result,run:await getWorkflowRun(rt.home,runId,{conversationId})};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const [op,runId,version]=process.argv.slice(2);
    if(!['inspect','claim','step','dispatch','finish'].includes(op)||!runId)
      throw Error('controller.mjs inspect <运行编号> 或 claim|step|dispatch|finish <运行编号> <版本号>，写操作从标准输入读取 JSON');
    let raw='';
    if(op!=='inspect')for await(const chunk of process.stdin.setEncoding('utf8')){
      raw+=chunk;if(raw.length>65536)throw Error('输入过长');
    }
    const out=await controller(await createMcpRuntime(),op,runId,Number(version),raw?JSON.parse(raw):{});
    const dispatchError=op==='dispatch'&&(out.result?.status!=='answered'||out.result.workflowRunWarning);
    if(out.ignored||dispatchError||out.run?.status==='failed')process.exitCode=2;
    process.stdout.write(JSON.stringify(out)+'\n',()=>process.exit(process.exitCode??0));
  }catch(e){console.error(redact(e.message));process.exitCode=1}
}
