import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {startWorkflowRun,updateWorkflowStep,finishWorkflowRun} from '../../core/workflow-run.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';

const model='gpt-6.2-sol',alt='gpt-6.2-mini';
const options={enabled:true,autoApply:true,difficulty:'medium',preference:'quality'};
async function fixture(t){
 const home=await mkdtemp(join(tmpdir(),'warp-suggest-'));
 t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:80}));
 const repoPath=join(home,'repo');await mkdir(repoPath);
 const workerCalls=[];
 const codex={run:async(_,o)=>{workerCalls.push(o);return {jobId:o.jobId,observedModel:o.model,status:'answered',answer:'result'}}};
 const runtime=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{codex}});
 const workflow=normalizeWorkflow({lanes:{builder:{agent:'codex',model,effort:'medium',fallbacks:[
   {agent:'codex',model:alt,effort:'medium',costGuard:'auto'}]}}});
 const file=join(home,'pipeline.json');
 const saved=JSON.stringify({workflow,trustLevel:'L3',maxReviewRounds:2});await writeFile(file,saved);
 const proof=async (ok=true,checkedAt=Date.now())=>writeFile(join(home,'model-probes-codex.json'),
   JSON.stringify([{requestedModel:alt,observedModel:alt,checkedAt,ok}]));
 await proof();
 await writeFile(join(home,'connectivity.json'),JSON.stringify({agents:{codex:{ok:true,checkedAt:Date.now()}}}));
 const args={repoPath,goal:'use existing workflow',conversationId:'test',visibility:'background'};
 const call=(fields={},app=false)=>runtime.callTool(app?'app_console_action':'agent_orchestrate',{
    action:'workflow_run',runAction:'preview',...args,...fields});
 const seed=async()=>{
  for(const m of [model,alt])for(let i=0;i<5;i++){
    const {runId,requiredNodeIds}=await startWorkflowRun(home,{repoPath,workflow,goal:'old',conversationId:'archive'});
    const jobId=m+i;
    const update=fields=>updateWorkflowStep(home,{runId,nodeId:'backend',...fields});
    await update({source:'adapter',status:'running',jobId});
    await update({source:'adapter',status:'degraded',jobId,actualAgent:'codex',observedModel:m,
      adapterResult:{observedEffort:'medium',status:'answered'}});
    await update({jobId,status:'succeeded',summary:'checked',assessment:{difficulty:'medium',reworkCount:m===model&&i<3?1:0}});
    for(const nodeId of requiredNodeIds)if(nodeId!=='backend')await update({nodeId,status:'succeeded'});
    await finishWorkflowRun(home,{runId,status:'succeeded'});
  }
 };
 return {home,repoPath,workflow,seed,proof,runtime,call,workerCalls,unchanged:async()=>assert.equal(await readFile(file,'utf8'),saved)};
}

test('off preserves legacy preview exactly, invalid settings fail, missing history cannot switch',async t=>{
 const {call,unchanged,workerCalls}=await fixture(t);
 const regular=await call();
 assert.deepEqual(await call({recommendation:{enabled:false}}),regular);
 for(const v of [null,{...options,autoApply:'true'},{...options,enabled:false},{...options,groups:[]},{...options,difficulty:'other'}])
    await assert.rejects(call({recommendation:v}));
 const r=(await call({recommendation:options},true)).preview.recommendation;
 assert.equal(r.applied,false);assert.equal(r.winner,null);assert.equal(r.rows[0].samples,0);
 assert.equal(workerCalls.length,0);await unchanged();
});
test('suggestions require explicit application, fresh eligibility and a newly confirmed preview',async t=>{
 const f=await fixture(t);await f.seed();
 const {call,workflow,proof,workerCalls}=f;
 const suggest={...options,autoApply:false};
 const connectivity=join(f.home,'connectivity.json');
 await writeFile(connectivity,JSON.stringify({agents:{codex:{ok:true,checkedAt:1}}}));
 assert.equal((await call({recommendation:suggest})).preview.recommendation.winner,null);
 await writeFile(connectivity,JSON.stringify({agents:{codex:{ok:true,checkedAt:Date.now()}}}));
 const advisory=await call({recommendation:suggest},true);
 const a=advisory.preview.recommendation;assert.equal(a.rows[a.winner].model,alt);
 assert.equal(a.applied,false);assert.equal(a.rows[1].denominator,5);
 const {preview}=await call({recommendation:options});
 assert.notEqual(preview.id,advisory.preview.id);assert.equal(preview.recommendation.applied,true);
 for(const fields of [{trustLevel:'L1'},{failoverPolicy:{lockModel:true}},{failoverPolicy:{minimumRank:2}},
   {visibility:'desktop'},{workflow:{nodes:{backend:{overrideModel:model}}}},{workflow:{lanes:{builder:{
     ...workflow.lanes.builder,fallbacks:[{...workflow.lanes.builder.fallbacks[0],costGuard:'ask'}]}}}}]){
   const p=(await call({recommendation:options,...fields})).preview;assert.equal(p.recommendation.applied,false,JSON.stringify(fields));
 }
 const confirm={recommendation:options,runAction:'start',confirmation:'confirmed',previewId:preview.id};
 await writeFile(join(f.home,'model-probes-codex.json'),'{}');
 assert.equal((await call({recommendation:options})).preview.recommendation.reason,'unavailable');
 await proof(false);
 assert.equal((await call(confirm)).reason,'preview_changed');
 await proof(true,1);
 assert.equal((await call(confirm)).reason,'preview_changed');
 await proof();
 const fresh=(await call({recommendation:options})).preview;
 const {run}=await call({...confirm,previewId:fresh.id},true);
 assert.equal(run.execution.recommendation.applied,true);
 assert.equal(run.steps.find(s=>s.nodeId==='backend').configuredModel,alt);
 assert.equal(workerCalls.length,0);await f.unchanged();
 const node={runId:run.runId,nodeId:'backend',repoPath:f.repoPath,conversationId:'test',prompt:'example'};
 const send=opts=>f.runtime.callTool('codex_worker_run',{...node,mode:'coding',...opts});
 await assert.rejects(send({model}));
 await assert.rejects(f.runtime.callTool('agent_orchestrate',{...node,action:'dispatch_agent',agent:'codex',slot:'backend',failoverPolicy:{minimumRank:2}}));
 await proof(false);await assert.rejects(send({}));assert.equal(workerCalls.length,0);
 await proof();
 await send({});assert.equal(workerCalls[0].model,alt);assert.equal(workerCalls[0].effort,'medium');await f.unchanged();
});
test('automatic selection cannot bypass project budget or independent review; agent dispatch honors the selected model',async t=>{
 const f=await fixture(t);await f.seed();
 const {runtime,call,repoPath,workerCalls}=f;
 const request={recommendation:options};
 for(const [fields,why] of [
   [{budget:{requestId:'example',bound:1}},'budget'],
   [{recommendation:{...options,locked:true}},'locked'],
   [{workflow:{deliveryEnabled:{review:true},delivery:{review:{agent:'codex',model:alt}}}},'review_collision'],
   [{failoverPolicy:{allowedAgents:['claude']}},'policy']]){
    const {recommendation}= (await call({...request,...fields})).preview;
    assert.equal(recommendation.applied,false);assert.equal(recommendation.reason,why);
 }
 async function run(conversationId){
  const {preview}=await call({...request,conversationId});
  const {run}=await call({...request,conversationId,confirmation:'confirmed',previewId:preview.id,runAction:'start'});
  return {action:'dispatch_agent',agent:'codex',slot:'backend',repoPath,runId:run.runId,nodeId:'backend',conversationId,prompt:'example'};
 }
 const a=await run('one');
 await runtime.callTool('agent_orchestrate',a);
 assert.equal(workerCalls[0].model,alt);
 const b=await run('two');
 await runtime.callTool('app_console_action',{action:'budget_configure',repoPath,policy:{mode:'strict',limit:2,basis:'cc_usd'},acknowledged:true});
 await assert.rejects(runtime.callTool('agent_orchestrate',b),/invalid_request_id/);
 assert.equal(workerCalls.length,1);await f.unchanged();
});
