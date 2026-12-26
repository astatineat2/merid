import test from 'node:test';import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {foldStages,runPipeline,validateOwnership} from '../../core/pipeline-engine.mjs';
const stages=['codex','codex','dsh','codex'].map((agent,i)=>({agent,slot:'step'+i}));
const ir={goal:'go',context:'Bearer private'};const completed=async()=>({status:'completed'});
test('default policies and executable 2/4/6-stage presets',async()=>{
  const p=JSON.parse(await readFile(new URL('../../config/pipeline.default.json',import.meta.url)));assert.equal(p.defaultPreset,'p1');assert.equal(p.trustLevel,'L2');assert.equal(p.maxReviewRounds,2);
  assert.deepEqual(Object.values(p.presets).map(x=>x.length),[2,4,6]);for(const s of Object.values(p.presets)){foldStages(s);assert.ok(s.every(x=>x.onUnavailable==='stop_and_ask'));}
  for(const s of [[],[stages[0]],Array(7).fill(stages[0])])assert.throws(()=>foldStages(s));
});
test('folds only consecutive agents and hands off/compiles exactly at boundaries',async()=>{
  const dispatch=[],cards=[],compiled=[];
  const r=await runPipeline({ir,stages},{execute:async input=>{dispatch.push(input);return {status:'completed',anchors:['ghp_testtoken']};},handoff:async c=>cards.push(c),compile:async x=>{compiled.push(x);return {prompt:'compiled'};}});
  assert.equal(r.status,'completed');assert.deepEqual(dispatch.map(x=>x.stages.length),[2,1,1]);assert.deepEqual(dispatch.map(x=>x.prompt),[null,'compiled','compiled']);assert.equal(cards.length,2);assert.equal(compiled.length,2);
  assert.doesNotMatch(JSON.stringify({compiled,dispatch,cards}),/ghp_testtoken|Bearer private/);
  const same=await runPipeline({ir,stages:stages.slice(0,2)},{execute:completed,compile:assert.fail,handoff:assert.fail});assert.equal(same.trace.length,1);
});
test('multiwriter rejects overlapping and forbidden paths under Windows semantics',()=>{
  const a={agent:'A',owned_paths:['Src/UI'],forbidden_paths:['server']};assert.throws(()=>validateOwnership([a,{agent:'B',owned_paths:['src\\ui\\button.js']}]),/conflict/);
  assert.throws(()=>validateOwnership([{...a,owned_paths:['server/x']}]),/conflict/);assert.throws(()=>validateOwnership([{...a,owned_paths:['src/../outside']}]));
  assert.equal(validateOwnership([a,{agent:'B',owned_paths:['src/ui-new']}]),true);
});
test('unavailable or unapproved groups stop instead of silently downgrading',async()=>{
  const s=stages.slice(0,2);assert.equal((await runPipeline({ir,stages:s,trustLevel:'L1'},{execute:assert.fail})).status,'needsInput');
  assert.equal((await runPipeline({ir,stages:s},{execute:async()=>({status:'unavailable'})})).status,'stop_and_ask');
});
test('second rejection caps rework and offers exactly one proposal',async()=>{
  let fixes=0;const s=stages.slice(0,2),rejected=async()=>({status:'rejected'});
  const r=await runPipeline({ir,stages:s},{execute:rejected,rework:async()=>{fixes++;return completed();},review:rejected});
  assert.equal(fixes,1);assert.equal(r.reviewRounds,2);assert.equal(r.status,'review_limit');assert.equal(typeof r.proposal,'string');
  const corrected=await runPipeline({ir,stages:s},{execute:rejected,rework:completed,review:completed});assert.equal(corrected.status,'completed');assert.equal(corrected.proposal,null);
  assert.equal(typeof (await runPipeline({ir,stages:s,userRework:true},{execute:completed})).proposal,'string');
});

test('a cross-agent dispatch is refused without a handoff recorder',async()=>{
  let sent=0;const r=await runPipeline({ir,stages},{execute:async()=>{sent++;return completed();}});
  assert.equal(sent,1);assert.equal(r.status,'needsInput');assert.equal(r.reason,'handoff_unavailable');
});

test('first folded group compiles only for an external host and never writes a handoff card',async()=>{
  for(const hostAgent of ['gemini','codex',undefined]){
    const calls=[],prompts=[];
    const result=await runPipeline({stages:stages.slice(0,2),ir,hostAgent},{
      compile:async input=>{calls.push(input);return {prompt:'first dispatch'};},handoff:assert.fail,
      execute:async group=>{prompts.push(group.prompt);return completed();}
    });
    const external=hostAgent==='gemini';assert.equal(result.status,'completed');
    assert.deepEqual(prompts,[external?'first dispatch':null]);assert.equal(calls.length,external?1:0);
    if(external){assert.equal(calls[0].agent,'codex');assert.equal(calls[0].slot,'step0');assert.equal(calls[0].ir.context,'Bearer [REDACTED]');}
  }
});
