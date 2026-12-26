import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {controller} from '../../scripts/controller.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {claimWorkflowRun,workflowDispatchPlacement,updateWorkflowStep,getWorkflowRun} from '../../core/workflow-run.mjs';
import {cost,effectiveStatus,controllerLabel} from '../../hosts/mcp-app/src/run-ui.js';

async function setup(t,{enabled=true,adapters={},initRepo,builder={agent:'codex',model:'gpt-6.2-sol'}}={}){
  const home=await mkdtemp(join(tmpdir(),'warp-handoff-'));
  const repoPath=join(home,'repo');await mkdir(repoPath);await initRepo?.(repoPath);
  const conversationId='test-claim';
  const old=process.env.CODEX_THREAD_ID;process.env.CODEX_THREAD_ID=conversationId;
  t.after(async()=>{
    if(old===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=old;
    await rm(home,{recursive:true,force:true,maxRetries:10});
  });
  const config={stateHome:home,telemetryHome:home,controllerHandoff:enabled};
  const rt=await createMcpRuntime({configDir:home,config,adapters});
  const api=consoleOperations(rt).get('workflow_run');
  const args={conversationId,repoPath,goal:'handoff',visibility:'background',trustLevel:'L3',
    workflow:{stepsEnabled:{multiPropose:false,gate:false,design:false,auditPlan:false,build:true},
      lanes:{builder}}};
  const {preview}=await api({...args,runAction:'preview'});
  const start=()=>api({...args,runAction:'start',previewId:preview.id,confirmation:'confirmed'});
  const {run}=await start();
  const {runId}=run,claim={conversationId,repoPath,runId,version:1,previewId:preview.id};
  const cli=(op,v,input,dir=repoPath)=>controller(rt,op,runId,v,input,dir);
  return {home,run,runId,claim,cli,start,api,rt};
}
test('workbench enrollment stays idle until one claim wins; duplicate registration and claims never dispatch',async t=>{
  const {home,run,runId,claim,cli,start,api}=await setup(t);
  assert.equal(run.controller.state,'pending');assert.equal(run.activeNodeId,null);
  assert.equal((await start()).run.runId,runId);
  assert.equal((await getWorkflowRun(home,runId,{now:Date.now()+9999999})).stale,false);
  assert.throws(()=>workflowDispatchPlacement(run,'backend','codex',true),/尚未领取/);
  await assert.rejects(updateWorkflowStep(home,{runId,nodeId:'intake',status:'succeeded'}),/尚未领取/);
  assert.throws(()=>api({runAction:'claim',conversationId:'test-claim'}),/仅支持/);
  await assert.rejects(cli('claim',2,claim),/版本/);
  await assert.rejects(cli('claim',1,{previewId:'changed'}),/不匹配/);
  await assert.rejects(cli('claim',1,claim,home),/目录/);
  await assert.rejects(claimWorkflowRun(home,{...claim,conversationId:'another'}),/不符/);
  const both=await Promise.all([cli('claim',1,claim),cli('claim',1,claim)]);
  assert.equal(both.filter(x=>x.ignored).length,1);
  assert.ok(both.every(x=>x.run.version===2&&x.run.activeNodeId==='intake'));
  await assert.rejects(cli('step',1,{nodeId:'intake',status:'succeeded',summary:'ok'}),/版本/);
  await assert.rejects(cli('finish',2,{status:'succeeded',summary:'no'}),/尚未完成/);
});
test('cancel before claim, worker and cross-conversation isolation, legacy runs',async t=>{
  const {cli,claim}=await setup(t);
  process.env.CODEX_THREAD_ID='other';
  await assert.rejects(cli('inspect'),/没有/);
  process.env.CODEX_THREAD_ID=claim.conversationId;
  const old=process.env.WARP_WORKER;process.env.WARP_WORKER='1';
  try{await assert.rejects(cli('claim',1,claim),/主控/)}
  finally{if(old===undefined)delete process.env.WARP_WORKER;else process.env.WARP_WORKER=old}
  const closed=await cli('finish',1,{status:'cancelled',summary:'stop'});
  assert.equal(closed.run.status,'cancelled');
  await assert.rejects(cli('claim',1,claim));
  const legacy=await setup(t,{enabled:false});
  assert.equal(legacy.run.controller,undefined);assert.equal(legacy.run.activeNodeId,'intake');
  await assert.rejects(legacy.cli('claim',1,legacy.claim));
});
test('bound adapter, concurrent dispatch, real receipt required and review text retained',async t=>{
  let calls=0;
  const codex={async run(scope,args){calls++;return {jobId:args.jobId,status:'answered',answer:'original',costUsd:0}}};
  const {cli,claim,run}=await setup(t,{adapters:{codex}});
  let v=(await cli('claim',1,claim)).run.version;
  const request={nodeId:'backend',confirmed:true,prompt:'sample'};
  await assert.rejects(cli('dispatch',v,request),/前置/);
  await assert.rejects(cli('step',v,{...request,status:'succeeded',summary:'fake'}),/真实/);
  for(const step of run.steps.slice(0,run.steps.findIndex(s=>s.nodeId==='backend')).filter(s=>s.status!=='skipped')){
    v=(await cli('step',v,{nodeId:step.nodeId,status:'succeeded',summary:'ready',confirmed:true})).run.version;
  }
  const outcomes=await Promise.allSettled([cli('dispatch',v,request),cli('dispatch',v,request)]);
  assert.equal(calls,1,JSON.stringify(outcomes));
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  const after=(await cli('inspect')).run,s=after.steps.find(s=>s.nodeId==='backend');
  assert.equal(s.status,'degraded');assert.equal(s.observation.estimate,0);
  const patch={nodeId:'backend',summary:'verified',status:'succeeded'};
  await assert.rejects(cli('step',after.version,patch),/任务编号/);
  const final=await cli('step',after.version,{...patch,jobId:s.jobId});
  assert.equal(final.run.steps.find(s=>s.nodeId==='backend').agentSummary,'original');
  await assert.rejects(cli('dispatch',final.run.version,request),/原记录/);
});
test('uncertain submissions cannot be cleared or resent',async t=>{
  const {home,runId,cli,claim}=await setup(t);await cli('claim',1,claim);
  const step={runId,nodeId:'backend',source:'adapter',jobId:'job'};
  await updateWorkflowStep(home,{...step,status:'running'});
  const blocked=await updateWorkflowStep(home,{...step,status:'blocked',reason:'unknown_submission'});
  for(const status of ['succeeded','running','pending'])
    await assert.rejects(cli('step',blocked.version,{...step,status,summary:'retry'}),/禁止重发/);
  await assert.rejects(cli('dispatch',blocked.version,{...step,prompt:'retry',confirmed:true}));
});
test('failed agent receipts stay failed even if an answer exists',async t=>{
  const {home,runId,cli,claim}=await setup(t);await cli('claim',1,claim);
  const step={runId,nodeId:'backend',source:'adapter',jobId:'job'};
  await updateWorkflowStep(home,{...step,status:'running'});
  const failed=await updateWorkflowStep(home,{...step,status:'failed',adapterResult:{status:'answered'}});
  for(const status of ['succeeded','degraded'])
    await assert.rejects(cli('step',failed.version,{...step,status,summary:'incorrect'}),/失败节点/);
  await assert.rejects(cli('finish',failed.version,{status:'succeeded',summary:'incomplete'}),/尚未完成/);
});
test('history distinguishes pending, closed and cost evidence',()=>{
  const pending={controller:{state:'pending'}};
  for(const status of ['running','blocked']){
    assert.equal(effectiveStatus({...pending,status}),status==='blocked'?'blocked':'awaiting');
    assert.doesNotMatch(controllerLabel({...pending,status}),/已领取/);
  }
  assert.match(controllerLabel({...pending,status:'cancelled'}),/未领取/);
  assert.match(cost({jobId:'a',observation:{jobId:'a',estimate:0}}),/0\.000000/);
  assert.match(cost({jobId:'a',observation:{jobId:'a',estimate:123456}}),/0\.123456/);
  for(const observation of [undefined,{jobId:'b',estimate:1},{jobId:'a',estimate:null},{jobId:'a',estimate:-1}])
    assert.match(cost({jobId:'a',observation}),/未知/);
});

test('claimed agy build calls CLI exactly once in a linked worktree and leaves original checkout unchanged',async t=>{
  const {AgyAdapter}=await import('../../adapters/agy-cli.mjs');
  const {worktreeGit}=await import('../../core/worktree.mjs');
  const {readFile,writeFile}=await import('node:fs/promises');
  let sent=0;
  const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake',version:'1.6.1'}),
    invoke:async(_bin,args,{cwd,env})=>{
      sent++;assert.ok(args.includes('--no-server'));assert.equal(env.GIT_DIR,undefined);
      assert.equal(args[args.indexOf('--model')+1],'gemini-4-neon-low');
      assert.equal(await readFile(join(cwd,'a.txt'),'utf8'),'clean');
      await writeFile(join(cwd,'a.txt'),'fixture output');
      return JSON.stringify({status:'SUCCESS',response:'fixture completed'});
    }});
  const initRepo=async repo=>{
    await worktreeGit(repo,['init','-q']);
    await writeFile(join(repo,'a.txt'),'clean');
    await worktreeGit(repo,['add','a.txt']);
    await worktreeGit(repo,['-c','user.name=Test','-c','user.email=test@localhost','commit','-qm','fixture']);
  };
  const {cli,claim,run,home}=await setup(t,{initRepo,adapters:{agy},builder:{agent:'gemini',model:'gemini-4-neon-low'}});
  agy.config.stateHome=home;
  const repo=claim.repoPath;
  let v=(await cli('claim',1,claim)).run.version;
  for(const step of run.steps.slice(0,run.steps.findIndex(s=>s.nodeId==='backend')).filter(s=>s.status!=='skipped')){
    v=(await cli('step',v,{nodeId:step.nodeId,status:'succeeded',summary:'ready',confirmed:true})).run.version;
  }
  const input={nodeId:'backend',prompt:'implement',confirmed:true};
  const {result,run:after}=await cli('dispatch',v,input);
  assert.equal(result.status,'answered',JSON.stringify(result));
  assert.equal(after.steps.find(s=>s.nodeId==='backend').status,'degraded');
  assert.equal(await readFile(join(result.worktreePath,'a.txt'),'utf8'),'fixture output');
  assert.equal(await readFile(join(repo,'a.txt'),'utf8'),'clean');
  await assert.rejects(cli('dispatch',after.version,input));
  assert.equal(sent,1);
});
