import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeWorkflow, validateWorkflow, compileWorkflowPlan, detectWorkflowWarnings} from '../../core/workflow-engine.mjs';

const primary={agent:'codex',model:'gpt-6.2-astra',effort:'high'};
const candidate={agent:'codex',model:'gpt-6.2-sol',effort:'medium',costGuard:'auto'};
const host={agent:'host',model:'auto'};
const builder=fallbacks=>({lanes:{builder:{...primary,fallbacks}}});

test('legacy lanes and review gain defaults; object fallbacks round-trip without path normalization',()=>{
  const legacy=normalizeWorkflow(); delete legacy.failover;
  for(const lane of [...Object.values(legacy.lanes),legacy.delivery.review])delete lane.fallbacks;
  const w=normalizeWorkflow(legacy);
  assert.deepEqual(w.failover,{enabled:true,cooldownMinutes:10,maxSwitchesPerRun:3,unattended:'stop'});
  for(const lane of [...Object.values(w.lanes),w.delivery.review])assert.deepEqual(lane.fallbacks,[]);
  const list=[candidate,host];const normalized=normalizeWorkflow(builder(list));
  assert.deepEqual(normalized.lanes.builder.fallbacks,[candidate,{...host,effort:'',costGuard:'ask'}]);
  list[0]={};assert.deepEqual(normalizeWorkflow(normalized),normalized);
  assert.throws(()=>normalizeWorkflow({delivery:{review:{protectedPaths:[candidate]}}}));
});
test('reject malformed, duplicate, misplaced host and primary fallbacks',()=>{
  for(const value of [{},null,['x'],[null],[new Date()],[Object.assign(Object.create({}),candidate)],
    [{...candidate,other:1}],[{...candidate,agent:'constructor'}],[{...candidate,model:''}],
    [{...candidate,effort:null}],[{...host,effort:'high'}],[{...candidate,costGuard:'yes'}],
    [candidate,{...candidate,costGuard:'ask'}],[primary],[host,candidate]])assert.throws(()=>normalizeWorkflow(builder(value)));
  assert.throws(()=>normalizeWorkflow(builder(Array(4).fill(candidate))),/每个岗位最多配置 3 个备用模型/);
  assert.throws(()=>normalizeWorkflow({lanes:{master:{fallbacks:[candidate]}}}));
  for(const lane of ['master','advisor1','advisor2','builder'])assert.throws(()=>normalizeWorkflow({lanes:{[lane]:{fallbacks:[{}]}}}));
  assert.throws(()=>normalizeWorkflow({delivery:{review:{fallbacks:[{}]}}}));
});
test('failover limits and review overlap warning survive a degraded dry run',async()=>{
  for(const failover of [{enabled:1},{cooldownMinutes:0},{cooldownMinutes:121},{cooldownMinutes:1.5},{maxSwitchesPerRun:0},{maxSwitchesPerRun:11},{unattended:'auto'}])assert.throws(()=>normalizeWorkflow({failover}));
  const failover={enabled:false,cooldownMinutes:120,maxSwitchesPerRun:10,unattended:'host'};
  const w=normalizeWorkflow({failover,lanes:{master:{...primary,fallbacks:[host]}},delivery:{review:{fallbacks:[primary]}}});
  assert.deepEqual(w.failover,failover);assert.match(detectWorkflowWarnings(w).join(' '),/备用/);
  const warnings=[];assert.deepEqual(validateWorkflow(w,{warnings}),w);assert.match(warnings.join(' '),/备用/);
  const plan=await compileWorkflowPlan(w,{availability:{agents:{codex:{status:'fail'}}}});
  assert.match(plan.warnings.join(' '),/备用/);
});
