import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {normalizeWorkflow,compileWorkflowPlan,detectWorkflowWarnings} from '../../core/workflow-engine.mjs';
import {checkReviewIndependence,runWithFailover} from '../../core/failover-policy.mjs';
import {reviewStaged} from '../../core/staged-review.mjs';
import {computeAgentAvailability,CONNECTIVITY_TTL_MS,probeConnectivity} from '../../core/agent-availability.mjs';
import {generateHandoffDraft} from '../../core/handoff-draft.mjs';
import {writeTaskArchive} from '../../core/archive-writer.mjs';
import {DispatchReceipts} from '../../core/dispatch-receipt.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import * as ui from '../../hosts/mcp-app/src/workflow.js';

async function temporary(context){
  const home=await mkdtemp(join(tmpdir(),'warp-batch2-'));
  context.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
  return home;
}

test('topology never grants or revokes explicit delivery permissions',()=>{
  for(const activePreset of ['supervised_full','triple_parallel']){
    const {deliveryEnabled}=normalizeWorkflow({activePreset});
    assert.deepEqual([deliveryEnabled.release,deliveryEnabled.prodCheck],[false,false]);
    assert.equal(normalizeWorkflow({activePreset},{deliveryEnabled:{release:true}}).deliveryEnabled.release,true);
  }
});

test('builder changes invalidate both overrides, including effort-only edits',()=>{
  for(const [from,to] of [['codex','claude'],['host','codex'],['claude','host']]){
    const backend={overrideModel:from==='claude'?'':'old',overrideEffort:'high'};
    ui.resetBuilderOverrides(backend,from,to);
    assert.deepEqual(backend,{overrideModel:'',overrideEffort:''});
  }
});

test('preview inherits effort only on the same model and rejects stale foreign overrides',async()=>{
  const builder={agent:'claude',model:'claude-opus-5-5',effort:'high'};
  for(const [overrideModel,overrideEffort,model,effort] of [
    ['gpt-6.2-astra','low',builder.model,'high'],['custom','', 'custom',''],
    ['custom','low','custom','low'],[builder.model,'',builder.model,'high'],['','low',builder.model,'low']]){
    const plan=await compileWorkflowPlan({lanes:{builder},nodes:{backend:{overrideModel,overrideEffort}}});
    const build=plan.phases.find(phase=>phase.id==='build_dispatch');
    assert.deepEqual([build.model,build.effort],[model,effort]);
  }
});

test('review identity compares concrete configured and observed models across agents',()=>{
  const builder={agent:'codex',model:'Shared'};
  const level=reviewer=>checkReviewIndependence({builder,reviewer});
  assert.equal(level({agent:'host',model:'shared'}),'hostSelf');
  assert.equal(level({agent:'claude',model:' SHARED '}),'sameModel');
  assert.equal(level({agent:'dsh',model:'auto',observedModel:'shared'}),'sameModel');
  assert.equal(checkReviewIndependence({builder:{agent:'codex_desktop',model:'gpt-6.2-astra',observedModel:'gpt-6.2-sol'},reviewer:{agent:'codex',model:'gpt-6.2-mini'}}),'sameBrand');
  for(const model of ['','auto','AUTO'])assert.equal(checkReviewIndependence({builder:{...builder,model},reviewer:{agent:'claude',model}}),'full');
  for(const review of [{agent:'host',model:'auto'},{agent:'dsh',model:'shared'}]){
    assert.match(detectWorkflowWarnings({lanes:{builder},delivery:{review}}).join(' '),/不能作为独立审查/);
  }
});

test('review does not accept a positive verdict from the builder model without failover',async context=>{
  const repo=await temporary(context);
  const git=(...args)=>execFileSync('git',args,{cwd:repo});
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','base');
  await writeFile(join(repo,'source.mjs'),'export const value=1;');
  git('add','source.mjs');
  for(const [model,observedModel,expected] of [['shared',null,false],['auto','SHARED',false],['other','other',true]]){
    const result=await reviewStaged({repo,scope:'batch2',ledger:{append:async()=>{}},builder:{agent:'codex',model:'shared'},
      config:{agent:'dsh',model},adapters:{dsh:{run:async()=>({status:'answered',jobId:'review',observedModel,answer:JSON.stringify({passed:true,findings:[]})})}}});
    assert.equal(result.passed,expected,result.reason);
  }
});

test('missing proposals abstain rather than manufacture a quorum',async()=>{
  for(const missing of [0,1,2]){
    const agents=Object.fromEntries(['claude','dsh'].slice(0,missing).map(agent=>[agent,{status:'fail'}]));
    const plan=await compileWorkflowPlan({activePreset:'triple_parallel'},{availability:{agents}});
    assert.deepEqual(plan.proposalSummary,{planned:3,independent:3-missing,delegatedToHost:missing,abstained:missing,masterDegraded:false,quorumMet:missing<2});
    assert.equal(plan.phases.find(phase=>phase.id==='propose').advisors.filter(advisor=>advisor.deBiased).length,2-missing);
  }
  const masterDown=await compileWorkflowPlan(
    {activePreset:'triple_parallel',lanes:{master:{agent:'codex',model:'gpt-6.2-astra'}}},
    {availability:{agents:{codex:{status:'fail'},claude:{status:'fail'},dsh:{status:'ok'}}}});
  assert.deepEqual(masterDown.proposalSummary,{planned:3,independent:1,delegatedToHost:2,abstained:1,masterDegraded:true,quorumMet:false});
});

test('expired connectivity remains selectable but not verified or auto-dispatchable',()=>{
  const health={codex:{available:true}},connectivity={agents:{codex:{checkedAt:1,ok:true}}};
  for(const [now,expected] of [[CONNECTIVITY_TTL_MS+1,true],[CONNECTIVITY_TTL_MS+2,false]]){
    const {agents}=computeAgentAvailability({health,connectivity,now});
    assert.deepEqual([agents.codex.selectable,agents.codex.verified,agents.codex.autoDispatchEligible],[true,expected,expected]);
    assert.equal(agents.dsh.autoDispatchEligible,false);
  }
});

test('archive body opt-in is strict and independent of restart recovery',async context=>{
  const home=await temporary(context),prompt='private request',answer='private reply';
  for(const archiveIncludeBody of [undefined,'true',true]){
    const file=await writeTaskArchive({agent:'codex',workspaceRoot:home,config:{archiveIncludeBody},prompt,answer});
    const text=await readFile(file,'utf8');
    for(const body of [prompt,answer])assert.equal(text.includes(body),archiveIncludeBody===true);
  }
  const receipts=new DispatchReceipts(home);
  await receipts.open('batch2',{scope:'test',agent:'codex',prompt});
  await receipts.settle('batch2',{status:'answered',answer});
  assert.equal((await new DispatchReceipts(home).find('test','codex','batch2')).answer,answer);
});

test('automatic failover stops for confirmation without verified connectivity',async context=>{
  const primary={agent:'codex',model:'gpt-6.2-astra',effort:'high'};
  const candidate={...primary,model:'gpt-6.2-sol',costGuard:'auto'};
  for(const unattended of ['stop','host']){
    const home=await temporary(context),calls=[];
    const result=await runWithFailover({home,lane:'advisor1',primary,fallbacks:[candidate],failoverConfig:{enabled:true,unattended},
      autoEligible:async()=>false,dispatch:async target=>{calls.push(target.model);return {status:'failed',error:'HTTP 503'}}});
    assert.equal(result.failover.mode,'ask',`unattended=${unattended} must stop for confirmation`);
    assert.notEqual(result.status,'host_takeover');
    assert.deepEqual(calls,[primary.model]);
  }
});

test('probe cap includes optional effort diagnostics, not just agents',async context=>{
  assert.equal(ui.probeCallLimit({agents:['codex','dsh','claude','gemini'],efforts:{codex:'high',dsh:'low',claude:'max'}}),7);
  assert.equal(ui.probeCallLimit({agents:['claude'],efforts:{codex:'high'}}),1);
  const home=await temporary(context);
  const probe=await probeConnectivity({home,agents:['codex','dsh'],efforts:{codex:'high',dsh:''},adapters:{
    codex:{run:async(_s,o)=>o.effort?{status:'failed',error:'temporary'}:{status:'answered',answer:'WARP-OK',observedModel:'gpt-6.2-astra'}},
    dsh:{run:async()=>({status:'answered',answer:'WARP-OK',observedModel:'deepseek-v4.1-flash'})},
  }});
  assert.equal(probe.maxCalls,3);
  assert.equal(probe.expectedCalls,3);
  assert.ok(probe.expectedCalls<=probe.maxCalls);
});

test('draft failure never silently resends a real excerpt to another agent',async()=>{
  const calls=[],excerpt='private conversation';
  const adapters={dsh:{run:async()=>{calls.push('dsh');throw Error(excerpt)}},codex:{run:async()=>{
    calls.push('codex');return {status:'answered',answer:JSON.stringify({goal:'Draft',next_action:'Read'})};
  }}};
  await assert.rejects(generateHandoffDraft({adapters,excerpt}),error=>{
    assert.match(error.message,/dsh/);assert.ok(!error.message.includes(excerpt));return true;
  });
  assert.deepEqual(calls,['dsh']);
  const {meta}=await generateHandoffDraft({adapters,excerpt,agent:'codex'});
  assert.deepEqual([meta.targetAgent,meta.excerptChars,meta.maxCalls],['codex',excerpt.length,1]);
  assert.deepEqual(calls,['dsh','codex']);
});

test('switching builder agent via normalizeWorkflow and MCP update_workflow clears stale custom models and overrides',async context=>{
  const home=await temporary(context);
  const initial=normalizeWorkflow({
    lanes:{builder:{agent:'codex',model:'my-custom-codex',effort:'high'}},
    nodes:{backend:{overrideModel:'my-custom-override',overrideEffort:'high'}},
  });
  const switched=normalizeWorkflow({
    ...initial,
    lanes:{...initial.lanes,builder:{...initial.lanes.builder,agent:'claude'}},
  },initial);
  assert.equal(switched.lanes.builder.agent,'claude');
  assert.notEqual(switched.lanes.builder.model,'my-custom-codex');
  assert.equal(switched.lanes.builder.effort,'');
  assert.deepEqual([switched.nodes.backend.overrideModel,switched.nodes.backend.overrideEffort],['','']);

  // Explicit new overrideModel/overrideEffort on builder switch must be preserved (even if effort matches old value).
  const explicitNew=normalizeWorkflow({
    lanes:{builder:{agent:'claude'}},
    nodes:{backend:{overrideModel:'claude-sonnet-5-5',overrideEffort:'high'}},
  },initial);
  assert.deepEqual([explicitNew.nodes.backend.overrideModel,explicitNew.nodes.backend.overrideEffort],['claude-sonnet-5-5','high']);
  const partialEffort=normalizeWorkflow({
    lanes:{builder:{agent:'claude'}},
    nodes:{backend:{overrideEffort:'low'}},
  },initial);
  assert.deepEqual([partialEffort.nodes.backend.overrideModel,partialEffort.nodes.backend.overrideEffort],['','low']);
  const clearedModelSameEffort=normalizeWorkflow({
    lanes:{builder:{agent:'claude'}},
    nodes:{backend:{overrideModel:'',overrideEffort:'high'}},
  },initial);
  assert.deepEqual([clearedModelSameEffort.nodes.backend.overrideModel,clearedModelSameEffort.nodes.backend.overrideEffort],['','high']);

  const rt=await createMcpRuntime({configDir:home,config:{stateHome:join(home,'state')}});
  const saved=await rt.callTool('agent_orchestrate',{action:'update_workflow',workflow:{
    lanes:{builder:{agent:'codex',model:'my-custom-codex',effort:'high'}},
    nodes:{backend:{overrideModel:'my-custom-override',overrideEffort:'high'}},
  }});
  const updated=await rt.callTool('agent_orchestrate',{action:'update_workflow',workflow:{
    ...saved.workflow,
    lanes:{...saved.workflow.lanes,builder:{...saved.workflow.lanes.builder,agent:'claude'}},
  }});
  assert.equal(updated.workflow.lanes.builder.agent,'claude');
  assert.notEqual(updated.workflow.lanes.builder.model,'my-custom-codex');
  assert.equal(updated.workflow.nodes.backend.overrideModel,'');
  assert.equal(updated.workflow.nodes.backend.overrideEffort,'');
});

test('sameBrand review failover requires confirmation and triggers workflow warning',async context=>{
  const home=await temporary(context);
  const warnings=detectWorkflowWarnings({
    lanes:{builder:{agent:'codex',model:'gpt-6.2-astra'}},
    delivery:{review:{agent:'dsh',model:'deepseek-v4.1-flash',fallbacks:[{agent:'codex',model:'gpt-6.2-mini',costGuard:'auto'}]}},
  });
  assert.ok(warnings.some(w=>w.includes('失去独立审查视角')));
  const result=await runWithFailover({
    home,lane:'review',builder:{agent:'codex',model:'gpt-6.2-astra'},
    primary:{agent:'dsh',model:'deepseek-v4.1-flash',effort:''},
    fallbacks:[{agent:'codex',model:'gpt-6.2-mini',effort:'',costGuard:'auto'}],
    failoverConfig:{enabled:true,unattended:'stop'},
    dispatch:async()=>({status:'failed',error:'HTTP 503'}),
  });
  assert.equal(result.failover.mode,'ask');
});

test('MCP dispatch_agent review rejects observedModel collision against backend step and review_staged persists builder model snapshot',async context=>{
  const home=await temporary(context),repo=join(home,'repo');
  const git=(...args)=>execFileSync('git',args,{cwd:repo});
  await (await import('node:fs/promises')).mkdir(repo,{recursive:true});
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','base');
  await writeFile(join(repo,'app.mjs'),'export const ok=true;\n');
  git('add','app.mjs');

  const rt=await createMcpRuntime({
    configDir:home,
    config:{stateHome:join(home,'state')},
    adapters:{
      codex:{run:async()=>({status:'answered',jobId:'b-1',observedModel:'shared-secret-model',answer:'done'})},
      dsh:{run:async()=>({status:'answered',jobId:'r-1',observedModel:'SHARED-SECRET-MODEL',answer:JSON.stringify({passed:true,findings:[]})})},
    },
  });
  const preview=await rt.callTool('agent_orchestrate',{action:'workflow_run',runAction:'preview',conversationId:'c1',repoPath:repo,goal:'verify review collision',visibility:'background'});
  const started=await rt.callTool('agent_orchestrate',{action:'workflow_run',runAction:'start',conversationId:'c1',repoPath:repo,goal:'verify review collision',visibility:'background',confirmation:'confirmed',previewId:preview.preview.id});
  const runId=started.run.runId;
  await rt.callTool('agent_orchestrate',{action:'workflow_run',runAction:'step',conversationId:'c1',repoPath:repo,runId,nodeId:'backend',stepStatus:'succeeded',actualAgent:'codex',observedModel:'shared-secret-model'});
  const direct=await rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'dsh',slot:'review',nodeId:'delivery:review',runId,conversationId:'c1',repoPath:repo,readOnly:true,prompt:'review'});
  assert.equal(direct.status,'failed');
  assert.equal(direct.reviewCollision,true);
  // Mutate workflow config mid-run; review_staged must still use the backend step snapshot.
  await rt.callTool('agent_orchestrate',{action:'update_workflow',workflow:{lanes:{builder:{agent:'claude',model:'other-model'}}}});
  const staged=await rt.callTool('agent_orchestrate',{action:'review_staged',repoPath:repo,conversationId:'c1'});
  assert.equal(staged.passed,false);
  assert.equal(staged.builderAgent,'codex');
  assert.equal(staged.builderObservedModel,'shared-secret-model');
});
