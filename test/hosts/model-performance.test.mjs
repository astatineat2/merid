import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'warp-performance-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoPath=join(home,'repo'),other=join(home,'other');
  await mkdir(repoPath);await mkdir(other);
  const worker={run:async(_,o)=>({jobId:o.prompt==='alias'?'worker-assigned':o.jobId,status:o.prompt==='fail'?'failed':'answered',
    answer:'private response',observedModel:'actual-6.2',observedEffort:'medium',costUsd:.15})};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{codex:worker}});
  const tool=(action,args={})=>rt.callTool('agent_orchestrate',{action,repoPath,...args});
  const app=(action,args={})=>rt.callTool('app_console_action',{action,repoPath,...args});
  const report=args=>tool('model_performance',args);
  const begin=async (prompt='work',requestId)=>{
    const draft={conversationId:'controller',goal:'private goal',visibility:'background',trustLevel:'L3',
      workflow:{activePreset:'daily',deliveryEnabled:{review:false},lanes:{builder:{agent:'codex',model:'gpt-6.2-sol',effort:'high'}}}};
    const {preview}=await tool('workflow_run',{...draft,runAction:'preview'});
    const {run}=await tool('workflow_run',{...draft,runAction:'start',confirmation:'confirmed',previewId:preview.id});
    const base={conversationId:draft.conversationId,runId:run.runId};
    const job=await rt.callTool('codex_worker_run',{...base,repoPath,mode:'coding',prompt,nodeId:'backend',
      ...(requestId?{budget:{requestId,bound:1}}:{})});
    const step=(nodeId,opts={})=>tool('workflow_run',{...base,runAction:'step',nodeId,stepStatus:'succeeded',...opts});
    async function finish(status){
      if(status==='succeeded'){
        for(const id of run.requiredNodeIds)if(id!=='backend')await step(id);
      }
      return tool('workflow_run',{...base,runAction:'finish',status});
    }
    return {step,finish,job};
  };
  return {app,rt,repoPath,other,report,begin};
}
const assessment={difficulty:'medium',reworkCount:0,manualIntervention:false};
test('statistics require an actual receipt, closing the run and a matching independent assessment',async t=>{
  const {begin,report,repoPath,other,rt}=await setup(t);
  const {step,finish,job}=await begin();
  assert.equal((await report()).groups.length,0);
  await assert.rejects(step('verify',{assessment,summary:'bad'}));
  const opts={assessment,summary:'verified',jobId:job.jobId};
  await assert.rejects(step('backend',{...opts,jobId:'wrong'}));
  await assert.rejects(step('backend',{...opts,assessment:{...assessment,reworkCount:-1}}));
  await assert.rejects(step('backend',{...opts,assessment:{...assessment,charges:[]}}));
  await assert.rejects(step('backend',{...opts,summary:''}));
  await step('backend',opts);
  await finish('succeeded');
  const r=await report(),g=r.groups[0];
  assert.equal(g.taskType,'backend');assert.equal(g.channel,'codex');
  assert.equal(g.difficulty,'medium');assert.equal(g.model,'actual-6.2');assert.equal(g.effort,'medium');
  assert.equal(g.firstPassRate,1);assert.equal(g.insufficientSamples,true);
  assert.equal(g.manualIntervention.knownSamples,1);assert.equal(g.durationMs.knownSamples,1);
  assert.equal(g.charges.estimate.amount,150000);assert.equal(g.charges.actual.amount,null);
  assert.doesNotMatch(JSON.stringify(r),/private|controller|gpt-6.2-sol|requestId|jobId|repoPath/);
  assert.deepEqual(await report(),r);
  assert.deepEqual(await rt.callTool('app_console_action',{action:'model_performance',repoPath}),r);
  assert.deepEqual(await consoleOperations(rt).get('model_performance')({repoPath}),r);
  assert.deepEqual((await report({repoPath:other})).groups,[]);
  await assert.rejects(report({repoPath:undefined}));
});
test('an answered job, an overridden failed workflow and a timeout are distinct',async t=>{
  const {begin,report}=await setup(t);
  const a=await begin();await a.step('backend',{summary:'reply only'});await a.finish('succeeded');
  const b=await begin();await b.step('backend',{jobId:b.job.jobId,summary:'code checked',assessment});await b.finish('failed');
  const c=await begin('fail');
  await assert.rejects(c.step('backend',{summary:'invalid',assessment,jobId:c.job.jobId}));
  await c.step('backend',{stepStatus:'failed',jobId:c.job.jobId,summary:'run timed out',assessment:{failure:'timeout'}});
  await c.finish('failed');
  const rows=(await report()).groups;
  assert.equal(rows.reduce((n,g)=>n+g.unverified,0),2);
  assert.equal(rows.reduce((n,g)=>n+g.accepted,0),0);
  assert.equal(rows.reduce((n,g)=>n+g.timeouts,0),1);
});
test('project ledger replaces the estimate only after this exact request is settled',async t=>{
  const {begin,report,app}=await setup(t);
  await app('budget_configure',{acknowledged:true,policy:{mode:'strict',basis:'cc_usd',limit:5}});
  const a=await begin('alias','private-charge');
  await a.step('backend',{jobId:a.job.jobId,summary:'verified',assessment});
  await a.finish('succeeded');
  assert.equal((await report()).groups[0].charges.estimate.amount,150000);
  await app('budget_reconcile',{acknowledged:true,bill:{kind:'actual',requestId:'private-charge',basis:'cc_usd',billId:'invoice1',amount:.19}});
  const {charges}= (await report()).groups[0];
  assert.equal(charges.actual.amount,190000);
  assert.equal(charges.estimate.amount,null);assert.equal(charges.unsettledSamples,0);
});
