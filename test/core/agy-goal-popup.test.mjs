import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HOST_PROFILES} from '../../scripts/hooks/codecs.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import * as advisor from '../../core/collab-advisor.mjs';
import {computeHookAdvice} from '../../core/collab-hook-core.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {startWorkflowRun} from '../../core/workflow-run.mjs';

const defaults={enabled:true,minBatches:3,clipboard:true};
const settings=cfg=>({longRun:{hosts:{antigravity:cfg}}});
const workflow=normalizeWorkflow({});
const suggest=opts=>advisor.evaluateLongRunSuggestion({workflow,hostKey:'antigravity',...opts});

test('only Antigravity declares /goal; legacy workflows inherit validated defaults',()=>{
  const cap=HOST_PROFILES.antigravity.capabilities.longRun;
  assert.equal(cap.command,'/goal');assert.equal(cap.clipboard,true);assert.ok(cap.prefixRe.test('/GOAL now'));
  for(const id of ['claude','codex'])assert.equal(HOST_PROFILES[id].capabilities.longRun,null);
  assert.deepEqual(workflow.longRun.hosts.antigravity,defaults);
  for(const cfg of [{enabled:1},{clipboard:'yes'},...[0,21,1.5,'3'].map(minBatches=>({minBatches}))])
    assert.throws(()=>normalizeWorkflow(settings(cfg)));
  for(const minBatches of [1,20])assert.equal(normalizeWorkflow(settings({minBatches})).longRun.hosts.antigravity.minBatches,minBatches);
});

test('long-run signal, minimum, prefix, config and host gates',()=>{
  for(const opts of [{userText:'Batch 1–5'},{stage:'pre_build',batchCount:3},{activeRoute:{batches:[{},{},{}]}}]){
    const s=suggest(opts);assert.equal(s.host,'antigravity');assert.equal(s.command,'/goal');assert.ok(s.mergedIntoPreBuild&&s.clipboard&&s.reason);
  }
  for(const opts of [{declined:true},{userText:'/GOAL 推进多批'},{hostKey:'claude'},{hostKey:'codex'},
    {workflow:settings({...defaults,enabled:false})},{userText:'开工',stage:'pre_build',batchCount:2}])assert.equal(suggest({userText:'全部批次',...opts}),null);
});

async function fixture(t,copyClipboard){
  const home=await mkdtemp(join(tmpdir(),'warp-long-run-'));t.after(()=>rm(home,{force:true,recursive:true}));
  await writeFile(join(home,'config.json'),JSON.stringify({stateHome:home}));
  const rt=await createMcpRuntime({config:{stateHome:home},configDir:home,copyClipboard});
  const decide=(opts={})=>rt.callTool('agent_orchestrate',{action:'route_decide',conversationId:'one',repoPath:home,hostKey:'antigravity',...opts});
  const hook=(opts={})=>computeHookAdvice({conversationId:'one',cwd:home,configDir:home,env:{},hostProfile:HOST_PROFILES.antigravity,userText:'开工，推进全部批次',...opts});
  return {home,rt,decide,hook};
}

test('one pre-build route question; declined suggestions stay silent for that conversation',async t=>{
  const {home,decide,hook}=await fixture(t,()=>assert.fail('skip must not copy'));
  assert.match((await hook({conversationId:'count',userText:'开始实现',batchCount:3})).text,/选项 1：\/goal/);
  assert.match((await hook({conversationId:'recent',userText:'行，Batch 0 开始',recentUserTexts:['按计划分 3 个批次交付']})).text,/选项 1：\/goal.*batches/);
  const first=await hook();assert.equal(first.kind,'route');assert.match(first.text,/\/goal/);assert.match(first.text,/longRun="skip"/);
  const declined=await decide({longRun:'skip',routeMode:'formation'});assert.equal(declined.longRunDeclined,true);
  await decide({routeMode:'clear'});
  // Clear ordinary cooldown independently of the conversation's long-run opt-out.
  await writeFile(join(home,'pipeline.json'),JSON.stringify({workflow:{collabAdvice:{level:5}}}));
  const later=await hook({userText:'开始实现整个方案'});assert.equal(later.kind,'route');assert.doesNotMatch(later.text,/\/goal/);
  assert.match((await hook({conversationId:'two',userText:'一口气推进全部批次'})).text,/\/goal/);
});

test('route command copies literal batch ids, excludes done batches and handles clipboard failure',async t=>{
  const calls=[];let fail=false;
  const {home,rt,decide,hook}=await fixture(t,async text=>{calls.push(text);if(fail)throw Error('denied');return true});
  const tail='末批 $x & "结束"';
  const route=await decide({longRun:'goal',batches:['done','当前',tail].map((id,i)=>({id,mode:'formation',status:i?'pending':'done'}))});
  assert.match(route.goalCommand,/^\/goal /);assert.ok(route.goalCommand.includes(route.routeId.slice(0,8)));assert.ok(route.goalCommand.includes(`当前 → ${tail}`));assert.deepEqual(calls,[route.goalCommand]);assert.equal(route.copied,true);
  await startWorkflowRun(home,{conversationId:'one',goal:'verify silent hook'});
  assert.deepEqual(await hook({userText:'/GOAL 自主推进全部批次'}),{silent:true});
  fail=true;const failed=await decide({longRun:'goal'});assert.equal(failed.copied,false);assert.equal(failed.routeId,route.routeId);
  await writeFile(join(home,'pipeline.json'),JSON.stringify({workflow:settings({clipboard:false})}));
  assert.equal((await decide({longRun:'goal'})).copied,false);assert.equal(calls.length,2);
  rt.hostClient.kind='codex';await assert.rejects(decide({longRun:'goal'}));
});

test('workflow source retains six levels and exposes DOM-only Antigravity controls',async()=>{
  const src=await readFile(new URL('../../hosts/mcp-app/src/workflow.js',import.meta.url),'utf8');
  assert.doesNotMatch(src,/innerHTML/);
  assert.deepEqual([...src.matchAll(/\{level:(\d),name:/g)].map(m=>Number(m[1])),[0,1,2,3,4,5]);
  for(const s of ['minBatches','长任务自动建议 /goal 续跑','最少批次数','自动复制指令到剪贴板','复制 /goal 指令','copyTextWithFallback','collabLevels'])assert.ok(src.includes(s),s);
});
