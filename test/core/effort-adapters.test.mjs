import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ClaudeAdapter} from '../../adapters/claude-cli.mjs';
import {DshAdapter} from '../../adapters/dsh-headless.mjs';
import {AppServerAdapter} from '../../adapters/codex-app-server/index.mjs';
import {reviewStaged} from '../../core/staged-review.mjs';
import {createMcpRuntime,TOOLS} from '../../hosts/mcp-server.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';

async function temp(t){
  const dir=await mkdtemp(join(tmpdir(),'warp-effort-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return dir;
}
const ledger=()=>({rows:[],async append(_,event){this.rows.push(event)}});
const fields=r=>[r.effort,r.observedEffort,r.effortStatus];
function cli(bin,output){
  const calls=[];
  return {calls,locate:async()=>({available:true,bin}),start:(bin,args)=>{
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough()});
    calls.push({bin,args});setImmediate(()=>{p.stdout.end(output);p.emit('close',0)});return p;
  }};
}
test('Claude probes only explicit effort, once per binary; old CLI never receives prompt',async t=>{
  const home=await temp(t),l=ledger(),h=cli('new','{"result":"done"}');let bin='new';const probes=[];
  const a=new ClaudeAdapter({...h,config:{stateHome:home,archiveEnabled:false},ledger:l,locate:async()=>({available:true,bin}),start:(path,args)=>{if(!args.includes('--help'))return h.start(path,args);probes.push(path);return cli(path,path==='new'?'  --effort <level> (high)':'no such flag').start(path,args)}});
  const run=effort=>a.run('s',{prompt:'inspect',effort});await run('');assert.deepEqual(probes,[]);assert.equal(h.calls[0].args.includes('--effort'),false);
  assert.deepEqual(fields(await run('high')),['high',null,'passed']);await run('high');assert.deepEqual(probes,['new']);assert.deepEqual(h.calls[1].args.slice(-2),['--effort','high']);
  bin='old';await assert.rejects(run('high'),/未发送/);assert.equal(h.calls.length,3);
  assert.deepEqual(l.rows.filter(r=>r.type==='stage').map(r=>[r.effort,r.effortStatus,r.observedEffort]),[[null,'default',null],['high','passed',null],['high','passed',null],['high','rejected',null]]);
});
test('effort-only DSH patch uses --dump-config composed route and fails closed when unavailable',async t=>{
  const home=await temp(t),l=ledger(),patches=[],dumps=[];
  const dumpYaml=`- id: other\n  config:\n    provider: wrong\n    model: wrong\n- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n    provider: 'fixture'\n    model: model-a\n`;
  const h=cli('dsh','{"type":"final","text":"done"}\n');
  const start=(bin,args)=>{
    if(args.includes('--dump-config')){dumps.push(args);return cli(bin,args.includes('worker')?'[]\n':dumpYaml).start(bin,args);}
    const i=args.indexOf('--patch');if(i>=0)patches.push(readFile(args[i+1],'utf8').then(JSON.parse));
    return h.start(bin,args);
  };
  const a=new DshAdapter({...h,ledger:l,config:{stateHome:home,dshHome:home,archiveEnabled:false},start});
  for(const model of [undefined,'model-a','model-b']){
    const result=await a.run('s',{prompt:'work',model,effort:'high'});
    assert.equal(result.status,'answered');assert.deepEqual(fields(result),['high',null,'passed']);
    assert.deepEqual((await patches.at(-1))[0].config,{provider:'fixture',model:model??'model-a',reasoningEffort:'high'});
    const last=l.rows.at(-1);assert.deepEqual([last.effort,last.effortStatus,last.observedEffort],['high','passed',null]);
  }
  assert.equal((await a.run('s',{prompt:'work',model:'model-a',effort:'none'})).status,'answered');
  assert.deepEqual((await patches.at(-1))[0].config,{provider:'fixture',model:'model-a',reasoningEffort:'off'});
  await assert.rejects(a.run('s',{prompt:'work',model:'model-a',effort:'medium'}),/DSH 仅支持/);
  await assert.rejects(a.run('s',{prompt:'work',model:'model-a',effort:'xhigh'}),/DSH 仅支持/);
  const missing=await a.run('s',{prompt:'inspect',effort:'high',profile:'worker'});
  assert.deepEqual(fields(missing),['high',null,'rejected']);
  assert.equal(missing.status,'failed');assert.match(missing.error,/未发送/);assert.equal(h.calls.length,4);
  const dumpsBefore=dumps.length;
  const explicit=new DshAdapter({...h,ledger:l,config:{stateHome:home,dshHome:home,dshProvider:'custom-provider',archiveEnabled:false},start});
  assert.equal((await explicit.run('s',{prompt:'work',model:'override',effort:'high',profile:'worker'})).status,'answered');
  assert.equal(dumps.length,dumpsBefore);
  assert.deepEqual((await patches.at(-1))[0].config,{provider:'custom-provider',model:'override',reasoningEffort:'high'});
});
test('Codex sends turn-scoped effort and records observations separately from transmission',async t=>{
  const home=await temp(t),l=ledger(),sent=[];let i=0,observed;const calls=[];
  const rpc=Object.assign(new EventEmitter(),{call:async(method,p)=>{
    calls.push({method,p});
    if(method==='thread/start')return {thread:{id:'th'+ ++i}};
    if(method==='turn/start'){
      sent.push(p);if(observed==='reject')throw Object.assign(Error('unsupported'),{rpcRejected:true});
      const turn={id:'turn'+i,status:'completed',reasoningEffort:observed};
      for(const [method,data] of [['item/completed',{item:{type:'agentMessage',text:'done'}}],['turn/completed',{turn}]])rpc.emit('notification',{method,params:{threadId:p.threadId,turnId:turn.id,...data}});
      return {turn:{id:turn.id}};
    }return {};
  }});
  const a=new AppServerAdapter({ledger:l,config:{stateHome:home,codexChannelA:{groupDir:home},archiveEnabled:false},connect:async()=>rpc});
  for(const [effort,echo,status] of [['',undefined,'default'],['high',undefined,'passed'],['high','high','confirmed'],['high','low','rejected'],['high','reject','rejected']]){
    observed=echo;const result=await a.run('s',{effort,prompt:'work',ephemeral:true});assert.equal(sent.at(-1).effort,effort||undefined);
    for(const r of [result,l.rows.at(-1)])assert.deepEqual([r.effort,r.effortStatus,r.observedEffort],[effort||null,status,echo==='reject'?null:echo??null]);
    if(status==='confirmed'){
      const counts=[calls.length,l.rows.length];
      await assert.rejects(a.run('s',{prompt:'reset',threadId:result.threadId,effort:''}),/effort/);
      assert.deepEqual([calls.length,l.rows.length],counts);
    }
  }
  assert.ok(calls.filter(x=>x.method==='thread/start').every(x=>!('effort' in x.p)));
});
test('staged review passes only explicit effort without changing read-only mode',async t=>{
  const repo=await temp(t),git=(...args)=>execFileSync('git',['-C',repo,...args],{windowsHide:true});git('init','-q');await writeFile(join(repo,'change.txt'),'change');git('add','change.txt');
  for(const effort of ['','xhigh']){
    const calls=[];const r=await reviewStaged({repo,scope:'s',ledger:ledger(),config:{...normalizeWorkflow().delivery.review,agent:'codex',model:'gpt-6.2-sol',effort},adapters:{codex:{run:async(_,args)=>{calls.push(args);return {status:'answered',answer:'{"passed":true,"findings":[]}'}}}}});
    assert.equal(r.passed,true);assert.equal(calls[0].mode,'review');assert.equal(Object.hasOwn(calls[0],'effort'),Boolean(effort));if(effort)assert.equal(calls[0].effort,effort);
  }
});
test('staged review keeps polling a review that outlives the synchronous window',async t=>{
  const repo=await temp(t),git=(...args)=>execFileSync('git',['-C',repo,...args],{windowsHide:true});git('init','-q');await writeFile(join(repo,'change.txt'),'change');git('add','change.txt');
  const polls=[];
  const codex={run:async()=>({status:'running',jobId:'job-1'}),
    status:async(scope,jobId,opts)=>{polls.push({scope,jobId,waitSec:opts.waitSec});return polls.length<2?{status:'running',jobId}:{status:'answered',jobId,answer:'{"passed":true,"findings":[]}'}}};
  const r=await reviewStaged({repo,scope:'s',ledger:ledger(),config:{...normalizeWorkflow().delivery.review,agent:'codex',model:'gpt-6.2-sol'},adapters:{codex}});
  assert.equal(r.passed,true);assert.equal(polls.length,2);assert.ok(polls.every(p=>p.jobId==='job-1'&&p.scope==='s'&&p.waitSec>0&&p.waitSec<=60));
});
test('MCP and app probes validate entire map before dispatch; worker and agent pass singular effort',async t=>{
  const home=await temp(t),sent=[];const mock={run:async(_,args)=>{sent.push(args);return {status:'answered',answer:'WARP-OK'}}};
  const rt=await createMcpRuntime({config:{stateHome:home,telemetryHome:home},configDir:home,adapters:{codex:mock,claude:mock,dsh:mock}});
  for(const name of ['app_console_action','agent_orchestrate']){
    const schema=TOOLS.find(t=>t.name===name).inputSchema.properties.efforts;
    assert.equal(schema.additionalProperties,false);assert.deepEqual(Object.keys(schema.properties),['codex','claude','dsh']);
    for(const efforts of [null,[],{host:'high'},{codex:'low',dsh:'medium'},{codex:null}]){
      await assert.rejects(rt.callTool(name,{action:'connectivity_probe',agents:['codex'],efforts}),e=>e.status===400);
      assert.equal(sent.length,0);
    }
    await rt.callTool(name,{action:'connectivity_probe',agents:['claude'],efforts:{claude:'minimal'}});assert.equal(sent.pop().effort,'minimal');
  }
  await assert.rejects(rt.callTool('codex_worker_run',{effort:'ultra',prompt:'no'}));
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'dsh',effort:'medium',prompt:'no'}));
  assert.equal(sent.length,0);
  await rt.callTool('codex_worker_run',{prompt:'do work',effort:'high'});assert.equal(sent.pop().effort,'high');
  await rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'claude',prompt:'do work',effort:'low'});assert.equal(sent.pop().effort,'low');
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'gemini',prompt:'no',effort:'high'}),/不支持独立/);
});

test('Claude default detector reads actual help output and retries transient probe errors',async t=>{
  const home=await temp(t),help=cli('claude','  --effort <level>   Choose (low, xhigh)\n'),work=cli('claude','{"result":"done"}');let fail=true;
  const a=new ClaudeAdapter({config:{stateHome:home,archiveEnabled:false},ledger:ledger(),locate:help.locate,start:(bin,args)=>{
    if(args.includes('--help')&&fail){fail=false;throw Error('fixture help failure')}
    return (args.includes('--help')?help:work).start(bin,args);
  }});
  const run=effort=>a.run('s',{prompt:'inspect',effort});await assert.rejects(run('low'),/未发送/);
  await assert.rejects(run('high'),/未发送/);assert.equal(work.calls.length,0);
  await run('xhigh');assert.deepEqual(help.calls.map(x=>x.args),[['--help']]);assert.deepEqual(work.calls[0].args.slice(-2),['--effort','xhigh']);
});


test('DSH: reset is refused before ledger, help, or worker launch (and across restarts)',async t=>{
  const home=await temp(t);
  const dumpYaml=`- id: agent-default-model\n  config:\n    provider: local\n    model: local\n`;
  const h=cli('dsh','{"type":"final","text":"done","session_id":"session"}'),l=ledger();let health=0;
  const start=(bin,args)=>args.includes('--dump-config')?cli(bin,dumpYaml).start(bin,args):h.start(bin,args);
  const adapter=new DshAdapter({...h,ledger:l,locate:async()=>{health++;return h.locate()},start,config:{stateHome:home,dshHome:home,archiveEnabled:false}});
  const run=(sessionId,effort)=>adapter.run('s',{prompt:'work',sessionId,effort});
  assert.equal((await run()).sessionId,'session');
  assert.equal((await run('session','')).effortStatus,'default');
  const running=await adapter.run('s',{sessionId:'session',prompt:'work',effort:'high',syncWaitSec:0});
  assert.deepEqual(fields(running),['high',null,'passed']);
  const result=await adapter.status('s',running.jobId,{waitSec:1});assert.deepEqual(fields(result),fields(l.rows.at(-1)));
  const before=[h.calls.length,health,l.rows.length,adapter.jobs.rows.size];
  await assert.rejects(run('session',''),/effort/);
  assert.deepEqual([h.calls.length,health,l.rows.length,adapter.jobs.rows.size],before);
  const restarted=new DshAdapter({...h,ledger:l,locate:async()=>{health++;return h.locate()},start,config:{stateHome:home,dshHome:home,archiveEnabled:false}});
  await assert.rejects(restarted.run('s',{prompt:'work',sessionId:'session',effort:''}),/effort/);
  assert.equal(h.calls.length,before[0]);
});

test('DSH fails closed when --dump-config exits non-zero',async t=>{
  const home=await temp(t),l=ledger();let taskCalls=0;
  const start=(bin,args)=>{
    if(args.includes('--dump-config')){const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough()});setImmediate(()=>{p.stderr.end('bad config');p.emit('close',1)});return p;}
    taskCalls++;return cli(bin,'{"type":"final","text":"done"}\n').start(bin,args);
  };
  const a=new DshAdapter({locate:async()=>({available:true,bin:'dsh'}),start,ledger:l,config:{stateHome:home,dshHome:home,archiveEnabled:false}});
  const r=await a.run('s',{prompt:'work',effort:'high'});
  assert.equal(r.status,'failed');assert.match(r.error,/未发送/);assert.equal(taskCalls,0);
});

test('Claude: empty effort omits --effort even on subsequent turns of same session',async t=>{
  const home=await temp(t),h=cli('claude','{"result":"done","session_id":"session"}'),l=ledger();
  const adapter=new ClaudeAdapter({...h,ledger:l,start:(bin,args)=>args.includes('--help')?cli(bin,'  --effort <level> (high)').start(bin,args):h.start(bin,args),config:{stateHome:home,archiveEnabled:false}});
  assert.equal((await adapter.run('s',{sessionId:'session',prompt:'work',effort:'high'})).effortStatus,'passed');
  const next=await adapter.run('s',{sessionId:'session',prompt:'work',effort:''});
  assert.equal(next.effortStatus,'default');
  assert.equal(h.calls.at(-1).args.includes('--effort'),false);
});

for(const Adapter of [ClaudeAdapter,DshAdapter])test(Adapter.name+' aborting during dispatch bookkeeping never starts a CLI',async t=>{
  const home=await temp(t),ctl=new AbortController(),h=cli('mock','{}');
  const a=new Adapter({...h,config:{stateHome:home,archiveEnabled:false},ledger:{
    async append(_,event){if(event.type==='dispatch')ctl.abort()}
  }});
  const result=await a.run('s',{prompt:'review',signal:ctl.signal});
  assert.equal(h.calls.length,0);
  assert.equal(result.status,'cancelled');
});
