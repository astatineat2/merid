import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DEFAULT_WORKFLOW, normalizeWorkflow, validateWorkflow, detectWorkflowWarnings, compileWorkflowPlan, describeHostClient, resolveHostTier} from '../../core/workflow-engine.mjs';
import {createMcpRuntime, handleJsonRpc} from '../../hosts/mcp-server.mjs';

for (const [preset, mode, design] of [['daily','single',false],['dual','parallel_2',false],['triple_parallel','parallel_3',true],['supervised_full','parallel_2',true]]) {
  test(`workflow ${preset}: proposal mode, enabled delivery and phase order`, async () => {
    const workflow = normalizeWorkflow({activePreset:preset});
    assert.doesNotThrow(() => validateWorkflow(workflow));
    const {phases} = await compileWorkflowPlan(workflow,{goal:'原始需求',masterDraft:'不要转发此草案'});
    const proposal = phases.find(p => p.id === 'propose');
    assert.equal(proposal.mode,mode);
    assert.equal(proposal.advisors.length,mode === 'single' ? 0 : Number(mode.at(-1))-1);
    for(const a of proposal.advisors){assert.equal(a.deBiased,true);assert.match(a.prompt,/原始需求/);assert.doesNotMatch(a.prompt,/不要转发此草案/)}
    assert.deepEqual(phases.map(p=>p.id),['intake','propose',...(mode==='single'?[]:['synthesize']),...(preset==='supervised_full'?['supervise']:[]),'human_gate',...(design?['design_review']:[]),'build_dispatch','delivery']);
    if(preset==='supervised_full')assert.match(phases.find(p=>p.id==='supervise').prompt,/盲点.*可行性风险.*新思路/);
    assert.deepEqual(workflow.deliveryEnabled,DEFAULT_WORKFLOW.deliveryEnabled);
    assert.deepEqual(phases.at(-1).steps.map(step=>step.id),['review','check','merge']);
    assert.equal(phases.at(-1).steps.find(s=>s.id==='merge').askFirst,true);
  });
}
test('daily JSON defaults and independently editable drafts',async()=>{
  const config=JSON.parse(await readFile(new URL('../../config/pipeline.default.json',import.meta.url)));
  assert.deepEqual(DEFAULT_WORKFLOW,config.workflow);
  const a=normalizeWorkflow();a.nodes.gate.title='测试';assert.notEqual(normalizeWorkflow().nodes.gate.title,'测试');
});
test('rejects malformed nested drafts, unknown fields, and unsafe model strings',()=>{
  for(const patch of [null,{extraAdvisorMode:'unknown'},{activePreset:'constructor'},{lanes:{advisor1:{agent:'invalid_agent'}}},{nodes:{gate:{title:' '}}},{nodes:{backend:{overrideModel:'bad\n'}}},{delivery:{merge:{askOnL2:0}}},{stepsEnabled:{other:true}},{deliveryEnabled:{pr:1}},{unknown:1},...[[0,2],[1,4],[3,2],[1.5,2]].map(([defaultRounds,maxRounds])=>({auditRounds:{defaultRounds,maxRounds}}))])assert.throws(()=>normalizeWorkflow(patch));
  assert.doesNotThrow(()=>normalizeWorkflow({lanes:{builder:{model:'future 模型/1.7'}}}));
});
test('active same-brand and proxy master are warnings, not validation failures',()=>{
  const w=normalizeWorkflow({activePreset:'dual',lanes:{master:{agent:'claude',model:'other'}}});
  assert.doesNotThrow(()=>validateWorkflow(w));assert.equal(detectWorkflowWarnings(w).length,2);
  assert.deepEqual(detectWorkflowWarnings(normalizeWorkflow()),[]);
});
test('L3 gates, audit policy, model override, and disabled stages are faithfully compiled',async()=>{
  const w=normalizeWorkflow({activePreset:'supervised_full',stepsEnabled:{design:false},nodes:{backend:{overrideModel:'custom'}},auditRounds:{defaultRounds:2,maxRounds:2,askBeforeExtraRound:false}});
  const {phases}=await compileWorkflowPlan(w,{goal:'验收',trustLevel:'L3',maxReviewRounds:5});
  assert.deepEqual(phases.find(p=>p.id==='supervise').auditRounds,w.auditRounds);
  assert.equal(phases.find(p=>p.id==='human_gate').pauses,false);
  assert.ok(!phases.some(p=>p.id==='design_review'));
  const build=phases.find(p=>p.id==='build_dispatch');assert.equal(build.model,'custom');assert.equal(build.successVerified,false);
  assert.equal(phases.at(-1).steps.find(s=>s.id==='review').maxReviewRounds,5);assert.ok(phases.at(-1).steps.every(s=>!s.askFirst));
});
test('rehearsal operations drive call and confirmation counts, including explicit external master',async()=>{
 const workflow=normalizeWorkflow({activePreset:'dual'});const route=async(trustLevel,w=workflow)=>(await compileWorkflowPlan(w,{trustLevel})).phases.flatMap(p=>p.operations);
 const l2=await route('L2');assert.deepEqual(l2.filter(s=>s.pause).map(s=>s.title),['拍板','合并']);assert.equal(l2.filter(s=>s.callsModel).length,3);assert.equal(l2.filter(s=>s.blind).length,1);
 assert.ok((await route('L1')).every(s=>s.pause));assert.ok(!(await route('L3')).some(s=>s.pause));workflow.lanes.master={agent:'codex',model:'custom'};assert.ok((await route('L2')).filter(s=>s.callsModel).length>3);
});
test('host can cover every lane and review, keeping goal/context without a provider template',async()=>{
  const host={agent:'host',model:'auto'};
  const plan=await compileWorkflowPlan({activePreset:'supervised_full',lanes:{advisor1:host,advisor2:host,builder:host},delivery:{review:host}},{goal:'主控目标'});
  assert.match(plan.phases.find(p=>p.id==='propose').advisors[0].prompt,/主控目标/);assert.match(plan.phases.find(p=>p.id==='supervise').prompt,/可行性风险/);
  assert.ok(plan.warnings.some(w=>w.includes('主控自检')));assert.ok(!Object.hasOwn(plan,'degraded'));assert.ok(plan.phases.flatMap(p=>p.operations).every(o=>!o.callsModel));
});
test('single-host rehearsal uses effective models, not the unavailable builder override',async()=>{
  const availability={agents:Object.fromEntries(['codex','claude','dsh'].map(n=>[n,{status:'fail'}])),allExternalUnavailable:true};
  const p=await compileWorkflowPlan({activePreset:'supervised_full',nodes:{backend:{overrideModel:'external-only'}}},{availability});
  assert.ok(p.singleHostMode&&p.degraded);assert.match(p.degradationBanner,/单主控/);assert.equal(p.phases.find(p=>p.id==='build_dispatch').model,'auto');
  assert.equal(p.phases.at(-1).steps.find(s=>s.id==='review').agent,'host');assert.ok(p.phases.flatMap(s=>s.operations).every(o=>!o.callsModel));
});

test('Batch C: dynamic host detection, subagent tier auto-mapping and MCP initialize propagation',async t=>{
  assert.equal(describeHostClient({name:'antigravity-desktop'},{env:{}}).label,'Antigravity');
  assert.equal(describeHostClient({name:'Gemini CLI'},{env:{}}).kind,'generic');
  assert.equal(describeHostClient({name:'Gemini CLI'},{env:{}}).label,'Gemini CLI');
  assert.equal(describeHostClient(null,{env:{ANTIGRAVITY_LS_ADDRESS:'localhost:5387'}}).label,'Antigravity');
  const claudeHost=describeHostClient({name:'claude-code'},{env:{}});
  assert.equal(claudeHost.kind,'claude');assert.equal(claudeHost.label,'Claude Code');
  assert.deepEqual(resolveHostTier('pro','claude'),{tier:'pro',effective:'opus',subagentModel:'opus',mapped:true});
  assert.deepEqual(resolveHostTier('flash','antigravity'),{tier:'flash',effective:'flash',subagentModel:'flash',mapped:false});
  assert.deepEqual(resolveHostTier('pro','codex'),{tier:'pro',effective:'高档模型',subagentModel:'inherit',mapped:true});
  const plan=await compileWorkflowPlan({activePreset:'supervised_full',lanes:{advisor1:{agent:'host',model:'pro'},builder:{agent:'host',model:'flash'}},nodes:{backend:{overrideModel:'flash_lite'}}},{goal:'档位测试',hostInfo:claudeHost});
  const advOp=plan.phases.find(p=>p.id==='propose').operations.find(o=>o.role==='协同顾问');
  assert.equal(advOp.model,'pro → opus');assert.equal(advOp.subagentModel,'opus');assert.equal(advOp.tierMapped,true);
  assert.equal(plan.phases.find(p=>p.id==='design_review').reviewer.subagentModel,'opus');
  const buildPhase=plan.phases.find(p=>p.id==='build_dispatch');
  assert.equal(buildPhase.model,'flash_lite');assert.equal(buildPhase.subagentModel,'haiku');
  const legacyPlan=await compileWorkflowPlan({activePreset:'dual',lanes:{builder:{agent:'host',model:'flash'}},nodes:{backend:{overrideModel:'gpt-6.2-astra'}}},{goal:'旧覆盖隔离',hostInfo:claudeHost});
  assert.equal(legacyPlan.phases.find(p=>p.id==='build_dispatch').model,'flash');
  const home=await mkdtemp(join(tmpdir(),'warp-engine-'));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{codex:{health:async()=>({available:true,appServerAvailable:true}),models:async()=>[]},claude:{health:async()=>({available:true})},dsh:{health:async()=>({available:true,headlessAvailable:true})},desktop:{health:async()=>({historyConnected:false,ipcConnected:false})}}});
  await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method:'initialize',params:{clientInfo:{name:'antigravity-ide'}}});
  assert.equal(rt.hostClient.label,'Antigravity');
  await handleJsonRpc(rt,{jsonrpc:'2.0',id:2,method:'initialize',params:{clientInfo:{name:'Claude Code sk-secret'}}});
  assert.equal(rt.hostClient.label,'Claude Code');assert.doesNotMatch(rt.hostClient.rawName,/sk-secret/);
});
