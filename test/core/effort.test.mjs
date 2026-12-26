import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeEffortList,parseClaudeHelpEfforts,validateEffort} from '../../core/effort.mjs';
import {normalizeWorkflow,compileWorkflowPlan} from '../../core/workflow-engine.mjs';
import {discoverModelCatalog,saveCustomModel,readCachedModelCatalog} from '../../core/model-discovery.mjs';
import {computeAgentAvailability,probeConnectivity,resolveEffectiveLanes} from '../../core/agent-availability.mjs';

test('effort vocabulary and help are narrow and fail closed',()=>{
  for(const agent of ['host','gemini']) {
    assert.equal(validateEffort(undefined,agent),'');
    assert.equal(validateEffort('',agent),'');
    assert.throws(()=>validateEffort('high',agent),/不支持独立设置 effort/);
  }
  for(const bad of [null,'ultra','HIGH',{}])assert.throws(()=>validateEffort(bad,'codex'),/无效思考程度/);
  assert.throws(()=>validateEffort('medium','dsh'),/DSH 仅支持/);
  assert.throws(()=>validateEffort('xhigh','dsh'),/DSH 仅支持/);
  assert.equal(validateEffort('none','dsh'),'none');
  assert.equal(validateEffort('max','dsh'),'max');
  assert.deepEqual(normalizeEffortList(['medium',{effort:'medium'},{reasoningEffort:'xhigh'},null,'other']),['medium','xhigh']);
  assert.equal(normalizeEffortList({}),null);
  assert.deepEqual(parseClaudeHelpEfforts(`  --effort <level>  Effort (choices: "high",
                      "low", "max")
  --mode (medium)`),['high','low','max']);
  assert.deepEqual(parseClaudeHelpEfforts('--mode (high)'),[]);
});

test('old workflows inherit defaults; degradation wins over overrides without changing config',async()=>{
  const w=normalizeWorkflow({activePreset:'triple_parallel'});
  assert.equal(w.lanes.builder.effort,''); assert.equal(w.nodes.backend.overrideEffort,'');
  assert.throws(()=>normalizeWorkflow({lanes:{master:{effort:'high'}}}),/不支持独立/);
  assert.throws(()=>normalizeWorkflow({lanes:{builder:{agent:'gemini'}},nodes:{backend:{overrideEffort:'low'}}}),/不支持独立/);
  w.lanes.builder.effort='medium'; w.lanes.advisor1.effort='low'; Object.assign(w.delivery.review,{agent:'codex',model:'gpt-6.2-sol',effort:'high'});
  const build=p=>p.phases.find(x=>x.id==='build_dispatch');
  assert.equal(build(await compileWorkflowPlan(w)).effort,'medium');
  w.nodes.backend.overrideEffort='xhigh';const original=structuredClone(w);
  const normal=await compileWorkflowPlan(w);
  assert.equal(build(normal).effort,'xhigh');assert.equal(normal.phases.find(p=>p.id==='propose').advisors[0].effort,'low');
  assert.equal(normal.phases.at(-1).steps.find(x=>x.id==='review').effort,'high');
  const fallback=await compileWorkflowPlan(w,{availability:{agents:{codex:{status:'fail'}}}});
  assert.equal(build(fallback).effort,'');assert.equal(fallback.phases.at(-1).steps.find(x=>x.id==='review').effort,'');
  assert.match(fallback.warnings.join(' '),/effort/);assert.deepEqual(w,original);
});

async function temp(t){
  const dir=await mkdtemp(join(tmpdir(),'warp-effort-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return dir;
}

test('catalog merges cache and RPC formats; display priority and cached rebuilds preserve capabilities',async t=>{
  const home=await temp(t),dir=join(home,'.codex');await mkdir(dir);
  await writeFile(join(dir,'models_cache.json'),JSON.stringify({models:[{slug:'gpt-8',supported_reasoning_levels:[{effort:'high'},{effort:'low'}],default_reasoning_level:'low'}]}));
  const adapters={codex:{models:async()=>[{id:'gpt-9',supportedReasoningEfforts:[{reasoningEffort:'minimal'},'max','ultra'],defaultReasoningEffort:'max'}]}};
  const options={stateHome:home,telemetryHome:home,adapters};
  const fresh=await discoverModelCatalog({...options,refresh:true});await saveCustomModel(home,{agent:'codex',model:'gpt-8'});
  for(const c of [fresh,await readCachedModelCatalog(home),await discoverModelCatalog(options)]){
    assert.deepEqual(Object.fromEntries(Object.entries(c.agents).map(([id,a])=>[id,a.effortSupport])),{host:'none',gemini:'none',claude:'cli',codex:'per-model',dsh:'patch'});
    const a=c.agents.codex;
    for(const rows of [a.entries,a.families.flatMap(f=>f.versions)])for(const [id,levels,def] of [['gpt-8',['high','low'],'low'],['gpt-9',['minimal','max'],'max']]){
      const r=rows.find(v=>v.id===id);assert.deepEqual(r.efforts,levels);assert.equal(r.defaultEffort,def);
    }
  }
});

test('probeConnectivity validates effort map before dispatch and isolates effort failures from base availability', async t => {
  const home = await temp(t);
  const sent = [];
  const okAdapter = { run: async (_s, opts) => { sent.push(opts); return { status: 'answered', answer: 'WARP-OK', observedModel: 'claude-opus-5-5' }; } };
  for (const bad of [null, [], { host: 'high' }, { dsh: 'ultra' }, { codex: null }]) {
    await assert.rejects(probeConnectivity({ home, agents: ['codex'], adapters: { codex: okAdapter }, efforts: bad }), e => e.status === 400);
  }
  assert.equal(sent.length, 0);
  await probeConnectivity({ home, adapters: { claude: okAdapter }, agents: ['claude'], now: 1000 });
  const calls = [];
  const badEffortAdapter = { run: async (_s, opts) => { calls.push(opts.effort); if (opts.effort) throw Error('当前 Claude CLI 不支持 --effort xhigh（未发送）'); return { status: 'answered', answer: 'WARP-OK' }; } };
  const r2 = await probeConnectivity({ home, adapters: { claude: badEffortAdapter }, agents: ['claude'], efforts: { claude: 'xhigh' }, now: 2000 });
  assert.deepEqual(calls, ['xhigh']);
  assert.equal(r2.expectedCalls, 1);
  assert.equal(r2.availability.agents.claude.effortCheck.model, null);
  assert.equal(r2.results.claude.ok, false);
  assert.equal(r2.results.claude.effortRejected, true);
  assert.equal(r2.availability.agents.claude.status, 'ok');
  assert.equal(r2.availability.agents.claude.checkedAt, 1000);
  assert.equal(r2.availability.agents.claude.effortCheck?.ok, false);
  assert.equal(r2.availability.agents.claude.effortCheck?.effort, 'xhigh');
  assert.equal(r2.availability.agents.claude.effortCheck?.checkedAt, 2000);
  const resolved = resolveEffectiveLanes(normalizeWorkflow({ lanes: { advisor1: { agent: 'claude', model: 'claude-opus-5-5', effort: '' } } }), r2.availability);
  assert.equal(resolved.lanes.advisor1.degraded, false);
  assert.equal(resolved.lanes.advisor1.effectiveAgent, 'claude');
});

for (const reachable of [true, false]) {
  test(`opaque effort failure with ${reachable ? 'successful' : 'failed'} bare verification`, async t => {
    const home = await temp(t), model = 'claude-opus-5-5';
    const options = { home, agents: ['claude'], models: { claude: model } };
    const success = { status: 'answered', answer: 'WARP-OK', observedModel: model };
    await probeConnectivity({ ...options, now: 1000, adapters: { claude: { run: async () => success } } });
    const calls = [], qualifiedError = 'Selected level unavailable', baseError = 'Connection lost';
    const adapter = { run: async (_scope, opts) => {
      calls.push(opts);
      if ('effort' in opts) return { status: 'failed', error: qualifiedError };
      return reachable ? success : { status: 'failed', error: baseError };
    } };
    const { results, expectedCalls, availability } = await probeConnectivity({ ...options, now: 2000,
      efforts: { claude: 'max' }, adapters: { claude: adapter } });
    assert.equal(expectedCalls, 2);
    assert.deepEqual(calls.map(o => o.model), [model, model]);
    assert.equal(calls[0].effort, 'max');
    assert.equal('effort' in calls[1], false);
    const result = results.claude, agent = availability.agents.claude;
    assert.equal(result.ok, false);
    assert.equal(result.effortRejected, false);
    assert.equal(agent.status, reachable ? 'ok' : 'fail');
    assert.equal(agent.checkedAt, 2000);
    assert.deepEqual(agent.effortCheck, { effort: 'max', model, ok: false, error: qualifiedError, checkedAt: 2000 });
    const stored = JSON.parse(await readFile(join(home, 'connectivity.json'), 'utf8')).agents.claude;
    assert.equal('baseProbe' in stored, false);
    assert.equal('effortError' in stored, false);
    assert.equal(stored.error, reachable ? null : baseError);
    if (reachable) {
      assert.equal(result.baseProbe.ok, true);
      assert.equal(agent.observedModel, model);
      assert.equal(agent.latencyMs, result.baseProbe.latencyMs);
    }
    const workflow = normalizeWorkflow({ lanes: { advisor1: { agent: 'claude', model } } });
    const lane = resolveEffectiveLanes(workflow, availability).lanes.advisor1;
    assert.equal(lane.degraded, !reachable);
    assert.equal(lane.effectiveAgent, reachable ? 'claude' : 'host');
  });
}

test('probe marks effort mismatch / rejected effortStatus as failed effortCheck while confirming base connectivity', async t => {
  const home = await temp(t);
  let calls = 0;
  const adapter = { run: async () => { calls++; return { status: 'answered', answer: 'WARP-OK', observedModel: 'gpt-6.2-astra', effortStatus: 'rejected', observedEffort: 'low' }; } };
  const r = await probeConnectivity({ home, agents: ['codex'], models: { codex: 'gpt-6.2-astra' }, efforts: { codex: 'high' }, adapters: { codex: adapter }, now: 5000 });
  assert.equal(calls, 1);
  assert.equal(r.results.codex.ok, false);
  assert.equal(r.results.codex.effortRejected, true);
  assert.equal(r.availability.agents.codex.status, 'ok');
  assert.equal(r.availability.agents.codex.checkedAt, 5000);
  assert.equal(r.availability.agents.codex.effortCheck.ok, false);
  assert.equal(r.availability.agents.codex.effortCheck.effort, 'high');
  assert.equal(r.availability.agents.codex.effortCheck.model, 'gpt-6.2-astra');
  assert.match(r.availability.agents.codex.effortCheck.error, /请求 high，实际 low/);
});

test('availability expires effort checks independently and hides them for uninstalled agents', () => {
  const effortCheck = { effort: 'high', model: 'gpt-8', ok: true, error: null, checkedAt: 1000 };
  const connectivity = { ttlMs: 100, agents: { codex: { ok: true, checkedAt: 1100, effortCheck } } };
  const agent = (now, health) => computeAgentAvailability({ now, health, connectivity }).agents.codex;
  assert.deepEqual(agent(1100).effortCheck, effortCheck);
  assert.equal(agent(1101).status, 'ok');
  assert.equal('effortCheck' in agent(1101), false);
  assert.equal('effortCheck' in agent(1100, { codex: { available: false } }), false);
});
