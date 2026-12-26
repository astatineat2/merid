import test from 'node:test';import assert from 'node:assert/strict';import {PassThrough} from 'node:stream';import {EventEmitter} from 'node:events';import {mkdtemp,realpath,rm,readFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {RpcClient} from '../../adapters/codex-app-server/rpc-client.mjs';import {AppServerAdapter} from '../../adapters/codex-app-server/index.mjs';
function server(handler){const c=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),killed:false,kill(){this.killed=true}});const calls=[];const send=m=>{const b=Buffer.from(JSON.stringify(m)+'\r\n');c.stdout.write(b.subarray(0,5));c.stdout.write(b.subarray(5))};c.stdin.on('data',chunk=>{const m=JSON.parse(chunk);calls.push(m);if(m.id!=null&&m.method)queueMicrotask(()=>handler(m,send,c))});return {c,calls,send}}
async function env(t,{early=false,ephemeral=false}={}){const root=await realpath(await mkdtemp(join(tmpdir(),'app mock ')));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));let seq=0,clock=1000;const notify=(send,id)=>{for(const [method,extra] of [['item/completed',{item:{type:'agentMessage',text:'测试完成'}}],['turn/completed',{turn:{id,status:'completed'}}]])send({method,params:{threadId:'th',turnId:id,...extra}})};const net=server((m,send)=>{const respond=result=>send({id:m.id,result});switch(m.method){case 'initialize':return respond({});case 'thread/start':return respond({thread:{id:'th'}});case 'thread/fork':return respond({thread:{id:'forked'}});case 'turn/start':{const id='turn'+ ++seq;if(early)notify(send,id);return respond({turn:{id}})}case 'account/rateLimits/read':return respond({rateLimits:{primary:{windowDurationMins:300},secondary:{windowDurationMins:10080}}});case 'model/list':return respond({data:[{id:'model'}]});default:return respond({})}});const calls=net.calls,record=[];
 const app=new AppServerAdapter({config:{stateHome:root,codexChannelA:{groupDir:root}},connect:()=>RpcClient.open('mock',{start:(_bin,args)=>{assert.deepEqual(args,['app-server','--listen','stdio://']);return net.c}}),now:()=>clock,desktop:{call:async(...a)=>record.push(a)},board:{publish:async(card,meta)=>{record.push(meta);return card}}});return {app,calls,net,record,root,advance:()=>clock+=60000,finish:()=>notify(net.send,'turn'+seq),run:opts=>app.run('scope',{prompt:'任务',ephemeral,syncWaitSec:0,...opts})}}
test('stdio initialization, persistent name, per-turn sandbox and early completion',async t=>{const e=await env(t,{early:true});const j=await e.run();assert.equal(j.answer,'测试完成');assert.equal(j.status,'answered');assert.equal(e.calls[0].method,'initialize');assert.equal(e.calls[1].method,'initialized');assert.equal(e.calls.find(x=>x.method==='thread/start').params.ephemeral,false);assert.match(e.calls.find(x=>x.method==='thread/name/set').params.name,/^\[AGY\]/);await e.run({threadId:'th'});for(const m of e.calls.filter(m=>m.method==='turn/start')){assert.equal(m.params.cwd,e.root);assert.deepEqual(m.params.sandboxPolicy,{type:'readOnly'})}await assert.rejects(e.app.run('other',{threadId:'th',prompt:'no'}),/owned/)});
test('soft timeout preserves server; scope, busy, cancel, pagination and read-only quota TTL',async t=>{const e=await env(t),j=await e.run();assert.equal(j.status,'running');assert.equal(e.net.c.killed,false);await assert.rejects(e.run({threadId:'th'}),/busy/);assert.throws(()=>e.app.status('other',j.jobId));await e.app.cancel('scope',j.jobId);assert.deepEqual(e.calls.at(-1).params,{threadId:'th',turnId:'turn1'});e.finish();const p=await e.app.status('scope',j.jobId,{limit:1});assert.equal(p.nextOffset,1);assert.equal((await e.app.status('scope',j.jobId,{offset:1})).trace[0].type,'turn/completed');await e.app.quota();await e.app.quota();e.advance();await e.app.quota();assert.equal(e.calls.filter(c=>c.method==='account/rateLimits/read').length,2);assert.equal((await e.app.models())[0].id,'model')});
test('ephemeral handoff refuses active writer then forks, releases, records and navigates',async t=>{const e=await env(t,{ephemeral:true});await e.run();await assert.rejects(e.app.handoffToDesktop('th',{scope:'scope'}),/active/);e.finish();const h=await e.app.handoffToDesktop('th',{scope:'scope',card:{goal:'x',decisions_and_rejections:[],anchors:[],blockers:[],next_action:'review'}});assert.equal(h.writerReleased,true);assert.equal(h.threadId,'forked');assert.equal(e.calls.find(c=>c.method==='thread/fork').params.ephemeral,false);assert.equal(e.record[0].codexThreadId,'forked');assert.equal(e.record[1][0],'navigate_to_codex_page');await assert.rejects(e.run({threadId:'th'}),/owned/)});
test('RPC IDs, explicit errors, denied interactive requests and disconnected pending calls',async()=>{const e=server((m,send)=>{if(m.method==='bad')send({id:m.id,error:{message:'rejected'}})});const c=new RpcClient(e.c,{timeout:100});await assert.rejects(c.call('bad'),x=>x.rpcRejected===true);e.send({id:100,method:'item/commandExecution/requestApproval',params:{}});assert.ok(e.calls.at(-1).error);const pending=c.call('pending');e.c.emit('close');await assert.rejects(pending,/disconnect/);assert.equal(c.pending.size,0)});

test('delayed turn/start ACK returns polling handle without resending, then disconnect remains uncertain',async t=>{
 const root=await mkdtemp(join(tmpdir(),'slow-ack-'));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));let acknowledge;
 const net=server((m,send)=>{if(m.method==='turn/start'){acknowledge=()=>send({id:m.id,result:{turn:{id:'slow'}}});return}send({id:m.id,result:m.method==='thread/start'?{thread:{id:'th'}}:{}})});
 const app=new AppServerAdapter({config:{stateHome:root,codexChannelA:{groupDir:root}},connect:()=>RpcClient.open('mock',{start:()=>net.c})});const j=await app.run('s',{prompt:'go',syncWaitSec:0});assert.equal(j.status,'running');assert.equal(j.turnId,undefined);await assert.rejects(app.cancel('s',j.jobId),/confirmed/);acknowledge();await new Promise(ok=>setImmediate(ok));assert.equal((await app.status('s',j.jobId)).turnId,'slow');net.c.emit('close');assert.equal((await app.status('s',j.jobId)).status,'unknownSubmission');assert.equal(net.calls.filter(c=>c.method==='turn/start').length,1);
});
test('coding group confines writableRoots on every turn; release subscriptions before desktop navigation',async t=>{
 const {mkdir,writeFile}=await import('node:fs/promises');const root=await realpath(await mkdtemp(join(tmpdir(),'group-')));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));const cwd=join(root,'proj','wt');await mkdir(cwd,{recursive:true});await writeFile(join(cwd,'.git'),'gitdir: fixture');const wt={path:cwd,repo:root};const ops=[];
 const net=server((m,send)=>{ops.push(m.method);const id='turn'+ops.length;send({id:m.id,result:m.method==='thread/start'?{thread:{id:'th'}}:m.method==='turn/start'?{turn:{id}}:{}});if(m.method==='turn/start')send({method:'turn/completed',params:{threadId:'th',turn:{id,status:'completed'}}})});
 const app=new AppServerAdapter({config:{stateHome:root,codexChannelA:{worktreeDir:root}},connect:()=>RpcClient.open('mock',{start:()=>net.c}),protect:async()=>ops.push('protect'),releaseWriter:async()=>ops.push('release'),board:{publish:async()=>ops.push('card')},desktop:{call:async()=>ops.push('navigate')}});
 let j=await app.run('s',{project:'proj',worktree:wt,prompt:'x'});assert.equal(j.status,'noResult');await app.run('s',{threadId:'th',prompt:'again'});for(const m of net.calls.filter(x=>x.method==='turn/start')){assert.deepEqual(m.params.sandboxPolicy,{type:'workspaceWrite',writableRoots:[cwd],networkAccess:false});assert.equal(m.params.cwd,cwd)}
 await app.handoffToDesktop('th',{scope:'s',card:{}});assert.deepEqual(ops.slice(-5),['protect','thread/unsubscribe','release','card','navigate']);await assert.rejects(app.run('s',{project:'../outside',worktree:wt,prompt:'no'}));
});

test('Codex model override reaches the turn request',async t=>{
  const {run,calls}=await env(t);await run({model:'future model'});
  assert.equal(calls.find(c=>c.method==='turn/start').params.model,'future model');
});
test('Codex poll returns a durable terminal event with identity and available usage',async t=>{
 const e=await env(t);const job=await e.run({model:'selected',title:'repair sk-private'});
 e.net.send({method:'thread/tokenUsage/updated',params:{threadId:'th',turnId:job.turnId,tokenUsage:{last:{totalTokens:25}}}});e.finish();
 const result=await e.app.status('scope',job.jobId,{waitSec:1});assert.equal(result.status,'answered');
 const [start,end]=(await readFile(join(e.root,'runs',job.jobId+'.jsonl'),'utf8')).trimEnd().split('\n').map(JSON.parse);
 assert.equal(start.type,'dispatch');assert.deepEqual([end.type,end.agent,end.threadId,end.model,end.title,end.tokens,end.status],['stage','codex','th','selected','repair [REDACTED]',25,'answered']);assert.ok(end.durationMs>=0);
});
test('RpcClient.open prepends windows.sandbox override when configured to avoid UAC elevation prompts',async()=>{
 const net=server((m,send)=>send({id:m.id,result:{}}));let captured;
 const client=await RpcClient.open('mock',{windowsSandbox:'unelevated',start:(_b,args)=>{captured=args;return net.c}});
 assert.deepEqual(captured,['-c','windows.sandbox=unelevated','app-server','--listen','stdio://']);
 client.close();
});


test('初始化握手超时最多另试两次，未发送提示词，随后 turn/start 超时不重试',async t=>{
  const children=[];
  const start=()=>{
    const n=children.length,child=server((m,send)=>{
      if(n===2&&m.method==='initialize')send({id:m.id,result:{}});
    });
    children.push(child);return child.c;
  };
  const rpc=await RpcClient.open('fake',{start,timeout:20,retryInitialize:true});t.after(()=>rpc.close());
  assert.equal(children.length,3);
  for(const child of children.slice(0,2)){
    assert.equal(child.c.killed,true);assert.deepEqual(child.calls.map(m=>m.method),['initialize']);
  }
  await assert.rejects(rpc.call('turn/start',{threadId:'t'}),/timed out/);
  assert.deepEqual(children[2].calls.map(m=>m.method),['initialize','initialized','turn/start']);
  assert.equal(children.length,3);
});

test('连续初始化超时、明确拒绝和人工停止都遵守重试边界',async()=>{
  for(const mode of ['timeout','rejected','stopped','probe']){
    const controller=new AbortController();let count=0;
    const start=()=>{count++;return server((m,send)=>{
      if(mode==='rejected')send({id:m.id,error:{message:'RPC response timed out: initialize'}});
      if(mode==='stopped')controller.abort();
    }).c};
    await assert.rejects(RpcClient.open('fake',{start,timeout:20,retryInitialize:mode!=='probe',signal:controller.signal}));
    assert.equal(count,mode==='timeout'?3:1,mode);
  }
});

test('取消共享连接上的一个等待者不会关闭连接或发送该任务',async t=>{
  const e=await env(t,{early:true});
  const gate=Promise.withResolvers(),started=Promise.withResolvers(),connect=e.app.connect;
  let opens=0;
  e.app.connect=async options=>{opens++;started.resolve();await gate.promise;return connect(options)};
  const controller=new AbortController();
  const first=e.run({signal:controller.signal,prompt:'stop'});
  await started.promise;
  const second=e.run({prompt:'keep'});controller.abort();gate.resolve();
  await assert.rejects(first,{name:'AbortError'});assert.equal((await second).status,'answered');
  assert.equal(opens,1);assert.deepEqual(e.calls.filter(c=>c.method==='turn/start').map(c=>c.params.input[0].text),['keep']);
});

test('aborting during dispatch bookkeeping never sends the Codex turn',async t=>{
  const e=await env(t,{early:true}),ctl=new AbortController();
  e.app.ledger={append:async(_,event)=>{if(event.type==='dispatch')ctl.abort()}};
  const result=await e.run({signal:ctl.signal});
  assert.equal(e.calls.filter(c=>c.method==='turn/start').length,0);
  assert.equal(result.status,'cancelled');
  assert.equal(e.app.active('th'),false);
});
