import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import * as desktop from '../../hosts/desktop-host.mjs';

const methods=['list_projects','list_threads','read_thread','create_thread','send_message_to_thread'];
async function temporaryHome(t,prefix){
  const path=await mkdtemp(join(tmpdir(),prefix));
  // Background startup cleanup can still be releasing its lock on Windows.
  t.after(()=>rm(path,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  return path;
}
function pipe(reply){
  return new DesktopClient({version:async()=>'fixture',ipcFactory:()=>({async connect(){throw Error('offline')},close(){}}),
    discoverPipes:async()=>['fake'],rpc:async(_,method,p)=>{
      if(method==='tools/list')return {tools:methods.map(name=>({namespace:'codex_app',name}))};
      return {content:[{type:'text',text:JSON.stringify(await reply(p.tool,p.arguments))}]};
    }});
}
test('discovery alone must not report a working connection or disclose response data',async()=>{
  const client=pipe(async()=>{throw Object.assign(Error('Invalid app tool request'),{name:'DesktopRpcError'})});
  const h=await client.health();
  assert.equal(h.historyConnected,false);
  assert.equal(h.toolsDiscovered,true);
  assert.equal(h.projectAccess,'rejected');assert.equal(h.historyAccess,'rejected');
});
test('read probes separate malformed project replies from valid history and discard titles',async()=>{
  const calls=[];
  const h=await pipe(async(name,args)=>{
    calls.push([name,args]);
    return name==='list_projects'?{projects:null}:{threads:[{id:'t',title:'PRIVATE_TITLE'}]};
  }).health();
  assert.equal(h.projectAccess,'invalid_response');assert.equal(h.historyConnected,true);
  assert.deepEqual(calls,[['list_projects',{}],['list_threads',{mode:'history',hostId:'local',limit:1}]]);
  assert.ok(!JSON.stringify(h).includes('PRIVATE_TITLE'));
});
test('serialized caller fields cannot supply a live controller',async t=>{
  const home=await temporaryHome(t,'warp-stdio-');
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,
    controllerThreadId:'stale',controllerTurnId:'not-live'}});
  assert.equal(rt.desktopClient.controllerThreadId,undefined);
  assert.equal(rt.desktopClient.controllerTurnId,undefined);
});

async function fixture(t){
  assert.equal(typeof desktop.createDesktopToolRuntime,'function');
  const home=await temporaryHome(t,'warp-tools-');
  const repoPath=join(home,'project');await mkdir(repoPath);
  const projectId='native',threadId='child',conversationId='master';
  const thread={id:threadId,kind:'codex',hostId:'local',cwd:repoPath,projectId,status:{type:'idle'}};
  const turns=[],writes=[],approvals=[];
  const live={controllerThreadId:conversationId,controllerTurnId:'active',tools:{}};
  const opts={current:async()=>live,authorize:async request=>{approvals.push(request);return {accepted:true}},
    configDir:home,config:{stateHome:home,telemetryHome:home}};
  const put=(name,fn)=>{live.tools['mcp__codex_app__'+name]=fn};
  const result=data=>({isError:false,content:[{type:'text',text:JSON.stringify(data)}]});
  const project={hostId:'local',projectKind:'local',path:repoPath,projectId};
  put('list_projects',async()=>result({projects:[project]}));
  put('list_threads',async()=>({structuredContent:{threads:[thread]},content:[]}));
  put('read_thread',async()=>result({thread,turns}));
  for(const name of methods.slice(3))put(name,async args=>{
    writes.push({name,args});
    const id='turn'+writes.length;
    turns.unshift({id,status:'completed',items:[
      {type:'functionCallOutput',namespace:'codex_app',name,output:{text:
        '<codex_delegation><source_thread_id>master</source_thread_id><input>'+args.prompt+'</input></codex_delegation>'}},
      {type:'agentMessage',phase:'final_answer',text:'answer-'+id}]});
    return result({threadId});
  });
  const make=()=>desktop.createDesktopToolRuntime(opts);
  const rt=await make();
  const base={repoPath,conversationId};
  const step=(runAction,fields)=>rt.callTool('agent_orchestrate',{action:'workflow_run',runAction,...base,...fields});
  const settings={goal:'simulate',desktopProjectId:projectId,visibility:'desktop',trustLevel:'L3',
    workflow:{lanes:{builder:{agent:'codex',model:'auto'}}}};
  const {preview}=await step('preview',settings);
  const {run}=await step('start',{...settings,confirmation:'confirmed',previewId:preview.id});
  const scope={...base,runId:run.runId};
  const send=(nodeId='backend',target=rt)=>target.callTool('codex_worker_run',{...scope,nodeId,mode:'coding',prompt:'prompt '+nodeId,model:'auto'});
  const more=()=>step('step',{...scope,nodeId:'follow',parentNodeId:'backend',dynamic:true,stepStatus:'running'});
  return {live,opts,rt,make,send,scope,turns,more,put,writes,approvals,project,result};
}

test('controller routes native results to the workflow and recovers a follow-up without a second send',async t=>{
  const f=await fixture(t);
  const first=await f.send();assert.equal(first.answer,'answer-turn1');assert.equal(first.promptVerified,true);
  assert.equal(first.successVerified,false);await f.more();
  const second=await f.send('follow');assert.equal(second.answer,'answer-turn2');
  assert.equal(second.threadId,'child');assert.equal(f.writes[1].args.threadId,'child');
  const restored=await f.make();
  const poll=await restored.callTool('codex_desktop',{...f.scope,action:'task',nodeId:'follow',taskId:second.jobId});
  assert.equal(poll.turnId,'turn2');assert.equal(poll.answer,'answer-turn2');
  assert.deepEqual(f.writes.map(x=>x.name),['create_thread','send_message_to_thread']);
  assert.equal(f.approvals.length,2);
});
test('tool rejection or an ambiguous acknowledgement does not create a successful binding or cause a resend',async t=>{
  for(const ack of [{isError:true,structuredContent:{threadId:'child'}},{content:[{type:'text',text:'{}'},{type:'text',text:'{}'}]},
    {structuredContent:{threadId:'child',hostId:'remote'}}]){
    const f=await fixture(t);f.put('create_thread',async()=>{f.writes.push(1);return ack});
    const r=await f.send();assert.equal(r.reason,'desktop_submission_unknown');
    await f.send();assert.equal(f.writes.length,1);
  }
});
test('an active turn change during approval cancels dispatch',async t=>{
  const f=await fixture(t);f.opts.authorize=async()=>{f.live.controllerTurnId='changed';return {accepted:true}};
  const r=await f.send('backend',await f.make());assert.equal(r.status,'blocked');assert.equal(f.writes.length,0);
});
test('manual registration is retained when the available tools only list projects',async t=>{
  const f=await fixture(t);f.put('list_projects',async()=>f.result({projects:[]}));
  const list=await f.rt.callTool('codex_desktop',{action:'projects'});assert.equal(list.canRegister,false);
  const link=()=>f.rt.callTool('codex_desktop',{action:'project_link',projectPath:f.project.path});
  assert.equal((await link()).status,'registration_required');
  f.put('list_projects',async()=>f.result({projects:[f.project]}));assert.equal((await link()).status,'linked');
  assert.equal(f.writes.length,0);
});
test('the actual project list is checked again after approval, including malformed results',async t=>{
  const f=await fixture(t);f.opts.authorize=async()=>{f.put('list_projects',async()=>({content:[{type:'text',text:'not JSON'}]}));return {accepted:true}};
  assert.equal((await f.send('backend',await f.make())).status,'blocked');assert.equal(f.writes.length,0);
});
test('read-only host verifies one local thread without a writable runtime or relying on labels',async t=>{
  assert.equal(typeof desktop.verifyDesktopToolTarget,'function');
  const f=await fixture(t);
  const target={projectId:'native',projectPath:f.project.path,threadId:'child'};
  const verify=()=>desktop.verifyDesktopToolTarget(f.live.tools,target);
  assert.deepEqual(await verify(),{status:'verified',projectId:'native',threadId:'child'});
  f.put('read_thread',async()=>f.result({thread:{id:'wrong',kind:'codex',cwd:target.projectPath,hostId:'local'},turns:[]}));
  await assert.rejects(verify(),/会话/);
  f.put('list_projects',async()=>f.result({projects:[f.project,{...f.project,projectId:'another'}]}));
  assert.equal((await verify()).status,'ambiguous');
  f.put('list_projects',async()=>f.result({projects:[]}));
  assert.equal((await verify()).status,'project_mismatch');
  assert.equal(f.writes.length,0);
});
test('a pending native reply is queried once and stays pending until polled',async t=>{
  const f=await fixture(t);let reads=0;
  const actual=f.live.tools.mcp__codex_app__read_thread;
  f.put('read_thread',async args=>{
    reads++;
    const data=JSON.parse((await actual(args)).content[0].text);data.turns=[];
    return f.result(data);
  });
  const r=await f.send();assert.equal(r.status,'submitted');assert.equal(reads,1);
  f.put('read_thread',actual);
  const answer=await f.rt.callTool('codex_desktop',{...f.scope,action:'task',nodeId:'backend',taskId:r.jobId});
  assert.equal(answer.answer,'answer-turn1');assert.equal(f.writes.length,1);
});
test('an embedded controller reports only its own capabilities, without the legacy IPC transport',async t=>{
  const f=await fixture(t);
  const c=f.rt.desktopClient;c.version=async()=>'fixture';
  const h=await c.health();assert.equal(h.ipcError,undefined);assert.equal(h.ipcConnected,false);assert.equal(h.projectAccess,'available');
  assert.equal(h.historyConnected,true);assert.equal(h.cancelSupported,false);
});
test('manual control survives reconnection and gates the follow-up until release',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send()).status,'answered');
  const control=(rt,operation,version)=>rt.callTool('agent_orchestrate',{
    action:'desktop_control',...f.scope,nodeId:'backend',operation,version});
  const manual=await control(f.rt,'takeover',0);assert.equal(manual.mode,'manual');
  const next=await f.make();assert.equal((await control(next,'status')).mode,'manual');
  await f.more();assert.equal((await f.send('follow',next)).reason,'desktop_control_blocked');
  assert.equal(f.writes.length,1);
  const auto=await control(next,'release',manual.version);assert.equal(auto.mode,'auto');
  const result=await f.send('follow',next);assert.equal(result.answer,'answer-turn2');
  assert.equal(f.writes.length,2);
});
test('unverified content after submission never becomes a verified reply',async t=>{
  const f=await fixture(t);
  const create=f.live.tools.mcp__codex_app__create_thread;
  f.put('create_thread',async args=>{
    const ack=await create(args);f.turns[0].items[0].output.truncated=true;return ack;
  });
  const result=await f.send();assert.equal(result.status,'blocked');assert.equal(result.successVerified,false);
  assert.equal(result.promptVerified,false);assert.equal(f.writes.length,1);
});

test('status distinguishes tool discovery from a live workflow binding without asking for approval',async t=>{
  const standalone=pipe(async name=>name==='list_projects'?{projects:[]}:{threads:[]});
  standalone.controllerThreadId='static';standalone.controllerTurnId='stale';
  assert.deepEqual((await standalone.health()).workflowHost,{binding:'unbound'});
  const f=await fixture(t);f.rt.desktopClient.version=async()=>'fixture';
  const status=async()=> (await f.rt.callTool('codex_desktop',{action:'status'})).workflowHost;
  assert.deepEqual(await status(),{binding:'live',createTool:true,followUpTool:true});
  delete f.live.tools.mcp__codex_app__send_message_to_thread;
  assert.deepEqual(await status(),{binding:'live',createTool:true,followUpTool:false});
  f.live.controllerTurnId='next';
  assert.deepEqual(await status(),{binding:'unavailable'});
  assert.deepEqual(f.approvals,[]);assert.deepEqual(f.writes,[]);
});

test('a lost live controller returns a clear error before constructing either endpoint',async()=>{
  for(const current of [async()=>null,async()=>({tools:{},controllerThreadId:'x',controllerTurnId:' '})]){
    for(const make of [desktop.createDesktopToolRuntime,desktop.createDesktopToolRelayEndpoint])
      await assert.rejects(make({current,authorize:async()=>assert.fail()}),/活跃宿主/);
  }
});

import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {RpcClient} from '../../adapters/codex-app-server/rpc-client.mjs';

async function connectionFixture(t,overrides={}){
  const f=await fixture(t);
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
  const connection=new RpcClient(child);
  t.after(()=>connection.close());
  const events=[],tools={...f.live.tools};
  for(const key of methods.slice(3))tools['mcp__codex_app__'+key]=async()=>assert.fail('unrestricted native write');
  const bridge=desktop.connectDesktopController({connection,controllerThreadId:'master',tools,
    config:f.opts.config,configDir:f.opts.configDir,
    authorize:async (request,context)=>{events.push(['approve',request.method,context]);return {accepted:true}},
    executeIsolated:async (name,args,context)=>{
      events.push(['execute',name,context]);
      return f.live.tools['mcp__codex_app__'+name](args);
    },...overrides});
  const emit=(method,params={})=>child.stdout.write(JSON.stringify({method,params:{threadId:'master',...params}})+'\n');
  const start=(id='one',threadId='master')=>emit('turn/started',{threadId,turn:{id,status:'inProgress'}});
  const ask=(rt,nodeId='backend')=>rt.callTool('codex_worker_run',{...f.scope,nodeId,mode:'ask',prompt:'prompt '+nodeId,model:'auto'});
  return {...f,connection,events,bridge,emit,start,ask};
}

test('event bridge waits for its controller and revokes completed, replayed and disconnected turns',async t=>{
  const f=await connectionFixture(t);
  f.start('wrong','another');await assert.rejects(f.bridge.open(),/活动轮次/);
  f.start();const rt=await f.bridge.open();
  f.emit('turn/completed',{turn:{id:'one',status:'completed'}});
  f.start();await assert.rejects(f.bridge.open(),/活动轮次/);
  f.start('two');assert.equal((await rt.callTool('codex_desktop',{action:'status'})).workflowHost.binding,'unavailable');
  const fresh=await f.bridge.open();f.connection.close();
  assert.equal((await fresh.callTool('codex_desktop',{action:'status'})).workflowHost.binding,'unavailable');
  await assert.rejects(f.bridge.open(),/活动轮次/);
  assert.equal(f.connection.listenerCount('notification'),0);
  assert.deepEqual(f.events,[]);
});
test('event bridge uses only the isolated executor and approves each native operation separately',async t=>{
  const f=await connectionFixture(t);f.start();
  const first=await f.ask(await f.bridge.open());
  assert.equal(first.answer,'answer-turn1');await f.more();
  f.start('two');
  const second=await f.ask(await f.bridge.open(),'follow');
  assert.equal(second.answer,'answer-turn2');
  assert.deepEqual(f.events.map(([what,name,c])=>[what,name,c.controllerTurnId]),[
    ['approve','create_thread','one'],['execute','create_thread','one'],
    ['approve','send_message_to_thread','two'],['execute','send_message_to_thread','two']]);
  assert.equal(f.events[0][2].signal.aborted,true);
  f.bridge.close();assert.ok(f.events.every(([, ,c])=>c.signal.aborted));
  assert.equal(f.connection.listenerCount('disconnect'),0);
});
test('event bridge cannot substitute raw tools, a prompt or a config flag for enforcement',async t=>{
  for(const overrides of [{executeIsolated:undefined},{authorize:undefined}]){
    const f=await connectionFixture(t,overrides);f.start();const rt=await f.bridge.open();
    assert.equal((await rt.callTool('codex_desktop',{action:'status'})).workflowHost.createTool,false);
    assert.equal((await f.ask(rt)).status,'blocked');
    assert.deepEqual(f.events,[]);assert.deepEqual(f.writes,[]);
  }
});
test('event bridge cancels a pending authorization on revocation or replacement',async t=>{
  for(const revoke of [f=>f.start('next'),f=>f.emit('thread/status/changed',{status:{type:'idle'}}),
    f=>f.emit('thread/closed'),f=>f.connection.close()]){
    const f=await connectionFixture(t,{authorize:async(_,c)=>{
      revoke(f);assert.ok(c.signal.aborted);return {accepted:true};
    }});
    f.start();const result=await f.ask(await f.bridge.open());
    assert.equal(result.status,'blocked');assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.events,[]);
  }
});

test('event bridge never falls back to unscoped workers or unapproved operations',async t=>{
  const f=await connectionFixture(t);f.start();const rt=await f.bridge.open();
  for(const [name,args] of [['codex_worker_run',{prompt:'no'}],
    ['agent_orchestrate',{action:'dispatch_agent'}],['codex_desktop',{action:'send'}],
    ['codex_desktop',{action:'task',taskId:'unbound'}],['codex_desktop',{action:'projects',conversationId:'other'}],
    ['codex_worker_run',{...f.scope,nodeId:'backend',mode:'coding',prompt:'no'}]])
    await assert.rejects(rt.callTool(name,args),/桌面|主控/);
  assert.deepEqual(f.events,[]);assert.deepEqual(f.writes,[]);
});
test('event bridge preserves unknown submission on disconnect during native execution',async t=>{
  let count=0;
  const f=await connectionFixture(t,{executeIsolated:async()=>{
    count++;f.connection.close();return {structuredContent:{threadId:'child'}};
  }});
  f.start();const result=await f.ask(await f.bridge.open());
  assert.equal(result.reason,'desktop_submission_unknown');
  const next=desktop.connectDesktopController({controllerThreadId:'master',connection:new EventEmitter(),
    tools:f.live.tools,config:f.opts.config,configDir:f.opts.configDir});
  await assert.rejects(next.open(),/活动轮次/);next.close();
  const again=await f.send();assert.equal(again.jobId,result.jobId);
  assert.equal(count,1);assert.deepEqual(f.writes,[]);
});

test('event bridge can preview, start, dispatch and query under the host identity without a supplied scope',async t=>{
  const f=await connectionFixture(t);
  await f.rt.callTool('agent_orchestrate',{...f.scope,action:'workflow_run',runAction:'finish',status:'cancelled'});
  f.start();const rt=await f.bridge.open();
  const options={action:'workflow_run',repoPath:f.scope.repoPath,goal:'isolated event workflow',
    visibility:'desktop',desktopProjectId:'native',trustLevel:'L3',
    workflow:{lanes:{builder:{agent:'codex',model:'auto'}}}};
  const step=fields=>rt.callTool('agent_orchestrate',{...options,...fields});
  const {preview}=await step({runAction:'preview'});
  const {run}=await step({runAction:'start',confirmation:'confirmed',previewId:preview.id});
  assert.equal(run.conversationId,'master');
  const scope={runId:run.runId,nodeId:'backend'};
  const result=await rt.callTool('codex_worker_run',{...scope,mode:'ask',model:'auto',prompt:'echo'});
  assert.equal(result.answer,'answer-turn1');
  const poll=await rt.callTool('codex_desktop',{action:'task',...scope,taskId:result.jobId});
  assert.equal(poll.answer,result.answer);assert.equal(f.writes.length,1);
});

test('event bridge rejects malformed calls and missing runs, ignores non-events and requires explicit approval',async t=>{
  for(const decision of [undefined,{accepted:1},{accepted:false}]){
    const f=await connectionFixture(t,{authorize:async()=>decision});
    f.connection.emit('notification',null);f.start();
    const rt=await f.bridge.open();
    for(const input of [null,undefined,[],42,'status'])
      await assert.rejects(rt.callTool('codex_desktop',input),/参数/);
    await assert.rejects(rt.callTool('agent_orchestrate',{action:'workflow_run',runAction:'unexpected'}),/桌面/);
    await assert.rejects(rt.callTool('codex_worker_run',{runId:'missing',nodeId:'backend'}),/工作流不存在/);
    assert.equal((await f.ask(rt)).status,'blocked');
    assert.deepEqual(f.events,[]);assert.deepEqual(f.writes,[]);
    f.bridge.close();
    assert.deepEqual(await rt.callTool('codex_desktop',{action:'status'}),{workflowHost:{binding:'unavailable'}});
  }
});

test('event bridge validates control and task scope and reports revocation during status',async t=>{
  const f=await connectionFixture(t);f.start();const rt=await f.bridge.open();
  const scope={...f.scope,nodeId:'backend'};
  await assert.rejects(rt.callTool('agent_orchestrate',{...scope,action:'desktop_control',operation:'beforeSend'}),/桌面主控/);
  await assert.rejects(rt.callTool('codex_desktop',{...scope,action:'task',taskId:'other',conversationId:'another'}),/会话不匹配/);
  await assert.rejects(rt.callTool('codex_desktop',{action:'projects',extra:()=>0}),/参数/);
  const pending=rt.callTool('codex_desktop',{action:'status'});
  f.bridge.close();
  assert.deepEqual(await pending,{workflowHost:{binding:'unavailable'}});
  assert.deepEqual(f.events,[]);assert.deepEqual(f.writes,[]);
});

test('desktop diagnostics separate the controller from a legacy plugin and omit private data',async t=>{
  const f=await fixture(t);
  const target={projectPath:f.project.path,projectId:'native',threadId:'child'};
  const calls=[];
  for(const name of methods.slice(0,3)){
    const key='mcp__codex_app__'+name,original=f.live.tools[key];
    f.put(name,async args=>{calls.push(name);return original(args)});
  }
  const r=await desktop.diagnoseDesktopTarget(f.live.tools,target,{historyConnected:true,tools:methods});
  assert.deepEqual(calls,['list_projects','list_threads','read_thread','list_projects','list_threads']);
  assert.deepEqual(r.controller,{target:'verified',projectAccess:'available',historyAccess:'available',threadAccess:'available'});
  assert.equal(r.plugin.historyAccess,'unknown');
  assert.equal(r.plugin.binding,'unknown');
  assert.equal(r.plugin.dispatch,'blocked');
  assert.equal(r.plugin.blockers.includes('host_not_live'),true);
  assert.ok(!JSON.stringify(r).includes(f.project.path));
  assert.equal(f.approvals.length+f.writes.length,0);
});

test('desktop diagnostics stop at the first unverified target and distinguish unavailable reads',async t=>{
  const f=await fixture(t),target={projectPath:f.project.path,projectId:'native',threadId:'child'};
  const run=()=>desktop.diagnoseDesktopTarget(f.live.tools,target);
  let reads=0;f.put('read_thread',async()=>{reads++;throw Error('PRIVATE')});
  f.put('list_threads',async()=>f.result({threads:[{kind:'codex',hostId:'local',id:'child',projectId:'other'}]}));
  assert.equal((await run()).controller.target,'thread_mismatch');
  assert.equal(reads,0);
  f.put('list_threads',async()=>f.result({threads:[{kind:'codex',hostId:'local',id:'child',projectId:'native'}]}));
  const failed=await run();assert.equal(failed.controller.threadAccess,'unavailable');
  assert.ok(!JSON.stringify(failed).includes('PRIVATE'));
  f.put('list_projects',async()=>f.result({projects:null}));
  assert.deepEqual((await run()).controller,{target:'unverified',reason:'read_failed',projectAccess:'invalid_response',historyAccess:'not_checked',threadAccess:'not_checked'});
  delete f.live.tools.mcp__codex_app__list_projects;
  assert.equal((await run()).controller.projectAccess,'unavailable');
  assert.equal(reads,1);
});

test('desktop diagnostics do not grant isolated execution to a generic live host',async t=>{
  const f=await fixture(t);f.rt.desktopClient.version=async()=>'fixture';
  const s=await f.rt.callTool('codex_desktop',{action:'status'});
  assert.equal(s.readiness.binding,'live');
  assert.ok(s.readiness.blockers.includes('isolated_executor_missing'));
  assert.equal(s.readiness.dispatch,'blocked');
  const bare=pipe(async()=>{throw Object.assign(Error('Invalid app tool request'),{name:'DesktopRpcError'})});
  const h=await bare.health();
  assert.equal(h.readiness.projectAccess,'rejected');
  assert.equal(h.readiness.historyAccess,'rejected');
  assert.equal(h.readiness.binding,'unbound');
  assert.equal(h.readiness.dispatch,'blocked');
  assert.deepEqual(f.approvals,[]);assert.deepEqual(f.writes,[]);
});

test('desktop diagnostics report missing wiring independently and never request approval',async t=>{
  for(const [opts,missing] of [[{authorize:undefined},'authorization_missing'],[{executeIsolated:undefined},'isolated_executor_missing'],[{},null]]){
    const f=await connectionFixture(t,opts);f.start();
    const rt=await f.bridge.open();
    const status=()=>rt.callTool('codex_desktop',{action:'status'});
    const {readiness:r}=await status();
    assert.equal(r.dispatch,missing?'blocked':'requires_approval');
    assert.deepEqual(r.blockers,missing?[missing,'create_tool_missing','follow_up_tool_missing']:[]);
    f.bridge.close();
    assert.equal((await status()).workflowHost.binding,'unavailable');
    assert.deepEqual(f.events,[]);assert.deepEqual(f.writes,[]);
  }
});

test('desktop diagnostics recheck membership after reading and cannot promote a status snapshot',async t=>{
  const f=await fixture(t),target={projectPath:f.project.path,projectId:'native',threadId:'child'};
  const original=f.live.tools.mcp__codex_app__read_thread;
  f.put('read_thread',async args=>{
    f.put('list_threads',async()=>f.result({threads:[]}));
    return original(args);
  });
  const snapshot={projectAccess:'available',historyAccess:'available',tools:methods,
    workflowHost:{binding:'live',createTool:true,followUpTool:true},readiness:{dispatch:'requires_approval'}};
  const r=await desktop.diagnoseDesktopTarget(f.live.tools,target,snapshot);
  assert.equal(r.controller.target,'thread_unverified');
  assert.equal(r.plugin.dispatch,'blocked');
  assert.deepEqual(r.plugin.blockers,['snapshot_only']);
  assert.deepEqual(f.writes,[]);assert.deepEqual(f.approvals,[]);
});

test('desktop diagnostics reject a removed read tool even when the controller is live',async t=>{
  const f=await fixture(t),tools={...f.live.tools};
  const c=await connectionFixture(t,{tools});
  c.start();
  const session=await c.bridge.open();
  delete tools.mcp__codex_app__read_thread;
  const r=await session.callTool('codex_desktop',{action:'status'});
  assert.equal(r.readiness.dispatch,'blocked');
  assert.deepEqual(r.readiness.blockers,['thread_read_missing']);
  assert.deepEqual(c.events,[]);
});

test('desktop diagnostics classify invalid targets and mismatched details without raw errors',async t=>{
  const f=await fixture(t);
  const target={projectPath:f.project.path,projectId:'native',threadId:'child'};
  const check=async patch=>(await desktop.diagnoseDesktopTarget(f.live.tools,{...target,...patch})).controller;
  assert.equal((await check({threadId:''})).reason,'invalid_target');
  const absent=await check({projectPath:join(f.project.path,'PRIVATE')});
  assert.equal(absent.reason,'directory_unverified');
  assert.ok(!JSON.stringify(absent).includes('PRIVATE'));
  f.put('read_thread',async()=>f.result({thread:{id:'other',hostId:'local',kind:'codex',cwd:f.project.path},turns:[]}));
  const changed=await check({});
  assert.equal(changed.target,'unverified');
  assert.equal(changed.reason,'identity_mismatch');
  assert.equal(changed.threadAccess,'available');
  assert.deepEqual(f.writes,[]);
});
