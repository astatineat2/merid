import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {evaluateCollabAdvice} from '../../core/collab-advisor.mjs';
import {normalizeWorkflow,detectWorkflowWarnings} from '../../core/workflow-engine.mjs';

const collision={delivery:{review:{agent:'codex',model:'gpt-6.2-sol'}}};
async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'warp-quick-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const repoPath=join(home,'example');await mkdir(repoPath);
  const git=(...args)=>execFileSync('git',['-C',repoPath,...args],{windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q');
  const calls=[];
  const adapter={run:async(_,args)=>{
    calls.push(args);
    return {status:'answered',jobId:args.jobId,observedModel:'reported-model',answer:JSON.stringify({passed:true,findings:[],summary:'fixture'})};
  }};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,projectBindings:[{repoPath}]},
    adapters:{dsh:adapter,codex:adapter,claude:adapter}});
  const quick=(a={})=>rt.callTool('app_console_action',{action:'quick_review',repoPath,...a});
  const start=p=>quick({acknowledged:true,previewId:p.previewId});
  const status=jobId=>rt.callTool('app_console_action',{action:'quick_review_status',repoPath,jobId});
  const wait=async first=>{
    for(let i=0;i<300;i++){
      const r=await status(first.jobId);
      if(r.status==='blocked')throw Error(r.reason);
      if(r.status!=='running')return r;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('timeout');
  };
  const run=async p=>wait(await start(p));
  const call=(action,args={})=>rt.callTool('agent_orchestrate',{action,...args});
  const stage=async text=>{await writeFile(join(repoPath,'example.txt'),text);git('add','example.txt')};
  const other=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,projectBindings:[{repoPath}]},
    adapters:{dsh:adapter,codex:adapter,claude:adapter}});
  const peer=(a={})=>other.callTool('app_console_action',{action:'quick_review',repoPath,...a});
  return {home,repoPath,calls,quick,run,start,status,wait,stage,call,git,peer};
}
test('global and project conflicts are repairable but cannot be saved or dispatched',async t=>{
  const {home,repoPath,calls,quick,stage,call}=await setup(t);
  assert.equal(normalizeWorkflow().delivery.review.agent,'dsh');
  assert.ok(detectWorkflowWarnings(collision).some(x=>x.includes('更换型号')));
  for(const scope of [{},{repoPath}])await assert.rejects(call('update_workflow',{...scope,workflow:collision}),/开发与独立主审/);
  for(const name of ['pipeline.json','project-settings.json'])await assert.rejects(readFile(join(home,name)),{code:'ENOENT'});
  await writeFile(join(home,'pipeline.json'),JSON.stringify({workflow:collision}));
  await stage('one');
  await assert.rejects(quick(),/开发与独立主审/);
  const blocked=await call('review_staged',{repoPath});
  assert.equal(blocked.passed,false);assert.match(blocked.reason,/同一代理/);assert.equal(calls.length,0);
  await call('update_workflow',{workflow:{delivery:{review:{agent:'dsh'}}}});
  assert.equal((await quick()).agent,'dsh');
});
test('only a bound project, saved policy and unchanged staged tree can redeem a preview once',async t=>{
  const {repoPath,calls,quick,run,start,status,wait,stage,call,git,peer}=await setup(t);
  await assert.rejects(quick({repoPath:tmpdir()}),/绑定/);
  await assert.rejects(quick(),/暂存区为空/);
  await stage('one');
  const first=await quick();
  await assert.rejects(quick({previewId:first.previewId}),/确认/);
  await stage('two');
  await assert.rejects(run(first),/暂存区或基线/);
  const second=await quick();
  await call('update_workflow',{workflow:{},trustLevel:'L1'});
  await assert.rejects(run(second),/工作流或分工/);
  await writeFile(join(repoPath,'example.txt'),'unstaged');
  const p=await quick();assert.equal(calls.length,0);
  const otherPanel=await peer();
  const firstRun=await start(p);
  assert.equal(firstRun.status,'running');
  await assert.rejects(status('wrong-id'),/原任务/);
  assert.equal((await peer()).jobId,firstRun.jobId);
  const receipt=await wait(firstRun);
  assert.equal(receipt.passed,true,receipt.reason);
  assert.equal(receipt.agent,'dsh');assert.equal(receipt.builderAgent,'codex');
  assert.equal(receipt.observedReviewModel,'reported-model');assert.equal(receipt.configuredModel,'deepseek-v4.1-flash');
  assert.ok(Number.isFinite(Date.parse(receipt.at)));
  assert.equal(receipt.testEvidence,'not_run');assert.equal(receipt.treeHash,git('write-tree'));
  assert.equal(calls[0].permissionMode,'read-only');assert.doesNotMatch(calls[0].prompt,/unstaged/);
  await assert.rejects(run(p),/确认/);
  await assert.rejects(peer({acknowledged:true,previewId:otherPanel.previewId}),/其他窗口/);
  assert.equal((await quick()).previous.jobId,receipt.jobId);
  assert.equal(calls.length,1);
});
test('a negative instruction suppresses auto advice, not a requested read-only review',()=>{
  const suggest=userText=>evaluateCollabAdvice({userText,workflow:{collabAdvice:{level:5}}}).recommend;
  for(const phrase of ['不要再调用其他智能体','无需多模型协同','仅由主控回答','本次只读','只看不改','do not spawn subagents','不要邀请其他模型']){
    assert.equal(suggest(phrase+'，帮我设计架构'),'none',phrase);
  }
  assert.notEqual(suggest('请邀请其他模型，只读审查这个方案'),'none');
});

test('another conversation blocks standalone review, including a run started after preview',async t=>{
  const {home,repoPath,quick,stage,run,calls}=await setup(t);
  const {startWorkflowRun}=await import('../../core/workflow-run.mjs');
  await stage('example');
  const preview=await quick();
  await startWorkflowRun(home,{conversationId:'named',repoPath,goal:'other session'});
  await assert.rejects(quick(),/活跃工作流/);
  await assert.rejects(run(preview),/旧工作流|活跃流程/);
  assert.equal(calls.length,0);
});
test('only explicitly acknowledged orphan can be archived, never triggers dispatch',async t=>{
  const {home,repoPath,quick,stage,calls}=await setup(t);
  const {projectStateHome}=await import('../../core/project-settings.mjs');
  const {canonicalRepoKey}=await import('../../core/execution-route.mjs');
  const {atomicJson}=await import('../../core/task-store.mjs');
  const file=join(projectStateHome(home,canonicalRepoKey(repoPath)),'quick-review.json');
  await stage('example');
  await atomicJson(file,{id:'original',pid:process.pid});
  await assert.rejects(quick({jobId:'original',acknowledged:true}),/仍在运行/);
  await atomicJson(file,{id:'original',pid:0});
  assert.equal((await quick()).orphan,'original');
  await assert.rejects(quick({jobId:'original'}));
  await assert.rejects(quick({jobId:'other',acknowledged:true}));
  await quick({jobId:'original',acknowledged:true});
  assert.ok((await quick()).previewId);
  assert.equal(calls.length,0);
});
