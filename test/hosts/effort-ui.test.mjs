import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import * as ui from '../../hosts/mcp-app/src/workflow.js';

const catalog={codex:{entries:[{id:'one',efforts:['low','high'],defaultEffort:'low'}],families:[{versions:[{id:'two',efforts:['high'],defaultEffort:'high'}]}]}};
test('effort picker uses per-agent and per-model metadata, with an explicit default option',()=>{
  for(const agent of ['host','gemini','codex'])assert.deepEqual(ui.resolveEffortOptions(agent,'one',{codex:{effortSupport:'none'}}),
    {supported:false,levels:[],defaultEffort:null,disabledLabel:'由型号决定'});
  assert.deepEqual(ui.resolveEffortOptions('dsh','auto',{}).levels,['none','low','high','max']);
  assert.deepEqual(ui.resolveEffortOptions('claude','auto',{}).levels,['low','medium','high','xhigh','max']);
  const cli=ui.resolveEffortOptions('claude','auto',{claude:{efforts:['low'],defaultEffort:'low'}});
  assert.deepEqual(cli.levels,['low']);assert.equal(cli.defaultEffort,'low');
  assert.deepEqual(ui.resolveEffortOptions('codex','one',catalog).levels,['low','high']);
  const two=ui.resolveEffortOptions('codex','two',catalog);
  assert.deepEqual(two.levels,['high']);assert.equal(ui.defaultEffortLabel(two),'默认 (high)');
  const fallback=ui.resolveEffortOptions('codex','custom',catalog);
  assert.ok(fallback.levels.includes('medium'));assert.equal(ui.defaultEffortLabel(fallback),'默认');
});
test('switching agent clears effort; switching model retains only supported levels',()=>{
  const options=ui.resolveEffortOptions('codex','two',catalog);
  assert.equal(ui.nextEffort('high',options,true),'');
  assert.equal(ui.nextEffort('high',options,false),'high');
  assert.equal(ui.nextEffort('low',options,false),'');
  assert.equal(ui.nextEffort('high',ui.resolveEffortOptions('host','auto',{}),false),'');
});
test('draft probes send the effective backend pair and explicitly clear removed roles',()=>{
  const host={agent:'host',model:'auto'},w={lanes:{master:host,advisor1:host,advisor2:{agent:'dsh',model:'auto',effort:'high'},
    builder:{agent:'codex',model:'gpt-builder',effort:'low'}},nodes:{backend:{overrideModel:'gpt-backend',overrideEffort:'high'}},
    delivery:{review:{agent:'codex',model:'gpt-review',effort:'xhigh'}}};
  assert.deepEqual(ui.draftProbeOptions(w),{models:{codex:'gpt-backend',claude:'auto',dsh:'auto'},efforts:{codex:'high',claude:'',dsh:'high'}});
  // Different overrideModel without explicit overrideEffort must not inherit builder's effort.
  w.nodes.backend.overrideEffort='';
  assert.deepEqual(ui.draftProbeOptions(w).efforts,{codex:'',claude:'',dsh:'high'});
  w.lanes.builder.effort='';w.lanes.advisor2=host;
  assert.deepEqual(ui.draftProbeOptions(w).efforts,{codex:'',claude:'',dsh:''});
});
test('console probes keep each selected model and effort together, including auto and explicit clears',async t=>{
  const home=await mkdtemp(join(tmpdir(),'effort-ui-'));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const seen={};
  const adapters=Object.fromEntries(['codex','claude','dsh'].map(agent=>[agent,{run:async(_scope,{model,effort})=>{
    seen[agent]=[model,effort];return {status:'answered',answer:'WARP-OK'};
  }}]));
  const workflow={lanes:{master:{agent:'host',model:'auto'},advisor1:{agent:'claude',model:'auto',effort:'low'},advisor2:{agent:'claude',model:'claude-selected',effort:'max'},builder:{agent:'codex',model:'gpt-builder',effort:'medium'}},nodes:{backend:{overrideEffort:'high'}},delivery:{review:{agent:'dsh',model:'auto',effort:'none'}}};
  const probe=consoleOperations({home,config:{telemetryHome:home},adapters,callTool:async(_,a)=>a.action==='get_pipeline'?{pipeline:{workflow}}:{}}).get('connectivity_probe');
  await probe({});assert.deepEqual(seen,{claude:['claude-selected','max'],codex:['gpt-builder','high'],dsh:[undefined,'none']});
  workflow.lanes.advisor2.effort='';workflow.nodes.backend.overrideModel='gpt-backend';
  await probe({models:{codex:'gpt-backend',dsh:'different'}});
  assert.deepEqual(seen,{claude:['claude-selected',undefined],codex:['gpt-backend','high'],dsh:['different',undefined]});
  await probe({models:{codex:'gpt-different'},efforts:{claude:'high',dsh:''}});
  assert.deepEqual(seen,{claude:['claude-selected','high'],codex:['gpt-different',undefined],dsh:[undefined,undefined]});
  await probe({models:{codex:'gpt-different',dsh:'auto'},efforts:{codex:'minimal'}});
  assert.deepEqual(seen.codex,['gpt-different','minimal']);assert.deepEqual(seen.dsh,[undefined,'none']);
});
