import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {desktopIdentity} from '../../core/native-project.mjs';
import {canonicalRepoKey} from '../../core/execution-route.mjs';
import {receiptDigest} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';
import {desktopTaskId} from '../../adapters/codex-desktop-ipc/index.mjs';
import {auditDesktopReceipt} from '../../hosts/desktop-audit.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
async function fixture(t,create=false){
  const home=await mkdtemp(join(tmpdir(),'warp-audit-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoPath=join(home,'project');
  for(const dir of ['workflow-runs','tasks','sessions','project'])await mkdir(join(home,dir));
  const identity=await desktopIdentity(repoPath),projectKey=canonicalRepoKey(repoPath);
  const conversationId=randomUUID(),runId=randomUUID(),nodeId=create?'backend':'after-return';
  const threadId=randomUUID(),turnId=randomUUID(),projectId='project-id';
  const requestKey=runId+':'+nodeId+':'+randomUUID();
  const jobId=desktopTaskId(conversationId,requestKey,create?
    {createTarget:{type:'project',projectId,environment:{type:'local'}}}:{threadId});
  const method=create?'create_thread':'send_message_to_thread',model='fixture-model',effort='high';
  const turn={id:turnId,status:'completed',startedAt:100,completedAt:102,items:[
    {type:'functionCallOutput',namespace:'codex_app',name:method,output:{truncated:false,
      text:'<codex_delegation><source_thread_id>'+conversationId+'</source_thread_id><input>private &amp; exact</input></codex_delegation>'}},
    {type:'agentMessage',phase:'final_answer',text:'private reply'}]};
  const binding={jobId,threadId,turnId,projectId,status:'answered',role:'development',promptVerified:true,
    lockedModel:model,headDigest:receiptDigest(turn)};
  const step={nodeId,jobId,status:'degraded',actualAgent:'codex_desktop',observedModel:model,
    dynamic:!create,parentNodeId:create?null:'backend',desktopBinding:binding,startedAt:99000,finishedAt:104000,
    observation:{jobId,originalJobId:jobId,channel:'codex_desktop',answered:true,model,effort}};
  const parent={nodeId:'backend',desktopBinding:{threadId,projectId,turnId:'older',role:'development'}};
  const run={runId,conversationId,repoPath,status:'running',steps:create?[step]:[parent,step],execution:{
    previewId:'preview',desktopProjectId:projectId,desktopIdentity:identity,visibility:'desktop',
    placements:[{nodeId:'backend',location:'desktop',agent:'codex',lane:'builder'}]}};
  const job={id:jobId,requestKey,scope:conversationId,threadId,turnId,delegatedBy:conversationId,projectKey,
    transport:'codex-app-tools',slot:'development',model,expectedModel:model,expectedEffort:effort,selectionVerified:true,
    observedModel:model,observedEffort:effort,status:'answered',answer:'private reply',promptVerified:true,
    headDigest:binding.headDigest,promptSignature:hash('private & exact'),baselineTurns:create?[]:['older'],
    ...(create?{createdForWorkflow:true,controller:conversationId}:{}),
    workflow:{projectId,runId,nodeId,role:'development',repoPath,projectKey,identity}};
  const save=(file,data)=>writeFile(join(home,file+'.json'),JSON.stringify(data));
  const persist=async()=>{await save('workflow-runs/'+runId,run);await save('tasks/'+jobId,job)};
  await save('workflow-runs/index',[{runId,conversationKey:hash(conversationId),projectKey}]);
  await save('tasks/index',{children:{},pending:null});await persist();
  const evidence=async (extra={})=>writeFile(join(home,'sessions',threadId+'.jsonl'),[
    {type:'session_meta',payload:{id:threadId}},
    {type:'turn_context',timestamp:new Date(101000).toISOString(),payload:{turn_id:turnId,model,effort,...extra}}
  ].map(v=>JSON.stringify(v)).join('\n')+'\n');
  await evidence();
  const thread={id:threadId,kind:'codex',hostId:'local',projectId,cwd:repoPath};
  const project={hostId:'local',projectKind:'local',projectId,path:repoPath};
  const calls=[],tools={},respond=(name,fn)=>{tools['mcp__codex_app__'+name]=async args=>{
    calls.push(name);return {structuredContent:await fn(args)};
  }};
  respond('list_projects',()=>({projects:[project]}));
  respond('list_threads',()=>({threads:[thread]}));
  const page=(row=turn,nextCursor=null)=>({thread,turns:[row],page:{order:'newest_first',nextCursor,hasMore:!!nextCursor}});
  respond('read_thread',()=>page());
  const query={runId,nodeId,conversationId};
  const audit=(extra={})=>auditDesktopReceipt({home,tools,sessions:join(home,'sessions')},{...query,...extra});
  return {home,step,job,run,binding,turn,thread,project,audit,save,persist,calls,respond,page,evidence,method,tools};
}
async function snapshot(home){
  const files=[];
  async function visit(dir){
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const path=join(dir,entry.name);
      files.push([path,entry.isDirectory()?await visit(path):hash(await readFile(path))]);
    }
  }
  await visit(home);return files;
}
for(const create of [true,false])test('audit exact delegated '+(create?'creation':'return')+' without writing or exposing content',async t=>{
  const f=await fixture(t,create),before=await snapshot(f.home);
  f.respond('read_thread',args=>{
    assert.equal(args.threadId,f.thread.id);assert.equal(args.turnLimit,1);
    return args.cursor==='next'?f.page():f.page({id:'later',items:[]},'next');
  });
  assert.deepEqual(await f.audit(),{receipt:'matched',method:f.method,dispatch:'blocked'});
  assert.deepEqual(f.calls,['list_projects','list_threads','read_thread','read_thread',
    'read_thread','read_thread','list_projects','list_threads']);
  assert.deepEqual(await snapshot(f.home),before);
});
async function rejected(f,extra){
  const result=await f.audit(extra);
  assert.equal(result.receipt,'unverified');assert.equal(result.dispatch,'blocked');
  assert.deepEqual(Object.keys(result).sort(),['dispatch','reason','receipt']);
  assert.match(result.reason,/^(request|binding|project|history|content|model|changed)$/);
}
test('refuse alleged evidence, scope and task substitutions before desktop access',async t=>{
  const f=await fixture(t);
  for(const extra of [{answer:'private reply'},{conversationId:'other'},{nodeId:'backend'},{model:'fixture-model'},{runId:''}])
    await rejected(f,extra);
  for(const [obj,key,value] of [[f.job,'scope','other'],[f.job.workflow,'nodeId','other'],[f.binding,'jobId','other'],
    [f.job,'requestKey',f.job.requestKey+'x'],[f.job,'delegatedBy','other'],[f.binding,'role','review'],[f.job,'baselineTurns',[]],
    [f.run.execution.placements[0],'location','background'],[f.step.observation,'jobId','other']]){
    const old=obj[key];obj[key]=value;await f.persist();await rejected(f);obj[key]=old;
  }
  await f.persist();await f.save('tasks/index',{pending:f.job});
  const before=await snapshot(f.home);await rejected(f);assert.deepEqual(await snapshot(f.home),before);
  assert.deepEqual(f.calls,[]);
});
test('partial or conflicting receipts never match even with a recomputed digest',async t=>{
  const f=await fixture(t,true);
  for(const change of [
    v=>v.id='wrong',v=>v.truncated=true,v=>v.error={},v=>v.nextItemCursor='more',v=>v.completedAt=150,
    v=>v.items[0].output.textTruncated=true,
    v=>v.items[0].name='send_message_to_thread',v=>v.items[0].output.truncated=true,
    v=>v.items[0].output.text=v.items[0].output.text.replace('private','other'),
    v=>v.items[0].output.text=v.items[0].output.text.replace('<source_thread_id>','<source_thread_id>other'),
    v=>v.items[1].textTruncated=true,v=>v.items[1].text='other',v=>v.items[1].phase='commentary',
    v=>v.items.push(v.items[1]),v=>v.items.splice(1,0,{type:'toolCall'}),v=>v.items.reverse(),
    v=>v.items.splice(1,0,{type:'mcpToolCall',status:'completed',id:'extra',server:'fixture',tool:'test'})
  ]){
    const turn=structuredClone(f.turn);change(turn);
    f.respond('read_thread',()=>f.page(turn));
    f.binding.headDigest=f.job.headDigest=receiptDigest(turn);await f.persist();await rejected(f);
  }
});
test('reject unavailable, wrong or stale model evidence for the exact turn',async t=>{
  const f=await fixture(t);
  for(const change of [{turn_id:'different'},{model:'other'},{effort:'low'}]){
    await f.evidence(change);await rejected(f);
  }
  await f.evidence();f.turn.startedAt=102;await rejected(f);
});
test('reject ambiguous pages, cyclic cursors, wrong project, read failures and concurrent rebinding',async t=>{
  const f=await fixture(t);
  for(const reply of [()=>({...f.page(),turns:[f.turn,f.turn]}),()=>f.page({id:'later'},'loop'),
    ()=>({...f.page(),thread:{...f.thread,cwd:f.home}}),()=>{throw Error('private reply')}]){
    f.respond('read_thread',reply);await rejected(f);
  }
  f.respond('read_thread',async()=>{f.job.answer='changed';await f.persist();return f.page()});
  assert.equal((await f.audit()).reason,'changed');
  f.job.answer='private reply';await f.persist();
  f.respond('read_thread',()=>{f.project.projectId='foreign';return f.page()});await rejected(f);
});
test('missing read capability stops before project access',async t=>{
  const f=await fixture(t);
  delete f.tools.mcp__codex_app__read_thread;
  assert.equal((await f.audit()).reason,'request');
  assert.deepEqual(f.calls,[]);
});
test('a target edit during verification invalidates the earlier read even with a shared object',async t=>{
  const f=await fixture(t);
  let count=0;
  f.respond('read_thread',()=>{
    if(++count===2)f.turn.items[1].text='changed';
    return f.page();
  });
  assert.deepEqual(await f.audit(),{receipt:'unverified',reason:'changed',dispatch:'blocked'});
});

import {consoleOperations} from '../../hosts/console-operations.mjs';
import {createConsoleHandler} from '../../hosts/app-console.mjs';
import {createConsoleServer} from '../../hosts/web-console/server.mjs';

function consoleFixture(f){
  const {conversationId,runId,repoPath}=f.run;
  const args={conversationId,runId,repoPath,nodeId:f.step.nodeId,jobId:f.job.id,turnId:f.job.turnId};
  const rt={home:f.home,desktopReceiptSessions:join(f.home,'sessions'),desktopClient:{
    async call(name,params){return (await f.tools['mcp__codex_app__'+name](params)).structuredContent}
  }};
  return {rt,args,action:consoleOperations(rt).get('desktop_receipt')};
}
test('console receipt only displays redacted exact evidence after both reads, without altering the audit API',async t=>{
  const f=await fixture(t,true),{rt,args}=consoleFixture(f);
  f.turn.items[0].output.text=f.turn.items[0].output.text.replace('exact','sk-testSecret');
  f.job.promptSignature=hash('private & sk-testSecret');
  f.turn.items[1].text=f.job.answer='Bearer testSecret';
  f.binding.headDigest=f.job.headDigest=receiptDigest(f.turn);await f.persist();
  const before=await snapshot(f.home);
  const result=await createConsoleHandler(rt)('app_console_action',{action:'desktop_receipt',...args});
  assert.equal(result.receipt,'matched');assert.equal(result.prompt,'private & [REDACTED]');
  assert.equal(result.answer,'Bearer [REDACTED]');assert.equal(result.dispatch,'blocked');
  assert.equal(result.model,'fixture-model');assert.equal(result.effort,'high');
  assert.equal(result.jobId,args.jobId);assert.equal(result.turnId,args.turnId);
  assert.ok(Number.isSafeInteger(result.checkedAt));
  assert.deepEqual(await f.audit(),{receipt:'matched',method:f.method,dispatch:'blocked'});
  assert.deepEqual(await snapshot(f.home),before);
});
test('console rejects wrong scope, stale IDs, injected data and missing readers before reading',async t=>{
  const f=await fixture(t),{rt,args,action}=consoleFixture(f);
  assert.equal(typeof action,'function');
  for(const key of Object.keys(args)){
    const stale=await action({...args,[key]:'other'});
    assert.equal(stale.receipt,'unverified');assert.equal(stale.dispatch,'blocked');
    assert.ok(!JSON.stringify(stale).includes('private'));
  }
  for(const k of ['model','tools','answer','home','sessions','prompt','receipt','threadId'])
    assert.throws(()=>action({...args,[k]:'injected'}));
  delete rt.desktopClient;
  assert.equal((await action(args)).reason,'unavailable');
  assert.deepEqual(f.calls,[]);
});
test('web console receipt checks returned turn and fails closed without stale body or raw error',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f);
  const app=createConsoleServer({runtime:rt});await app.start();t.after(()=>app.stop());
  const read=async()=>{
    const response=await fetch(new URL('/api/desktop/receipt',app.url),{method:'POST',
      headers:{Authorization:'Bearer '+app.token,'Content-Type':'application/json'},body:JSON.stringify(args)});
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    return response.json();
  };
  const ok=await read();assert.equal(ok.method,'send_message_to_thread');assert.equal(ok.answer,'private reply');
  f.respond('read_thread',()=>{throw Error('private error')});
  assert.deepEqual(await read(),{receipt:'unverified',dispatch:'blocked',reason:'unavailable'});
});

async function webReceipt(t,runtime,receiptHost){
  const app=createConsoleServer({runtime,receiptHost});
  await app.start();t.after(()=>app.stop());
  return async args=>{
    const response=await fetch(new URL('/api/desktop/receipt',app.url),{method:'POST',
      headers:{Authorization:'Bearer '+app.token,'Content-Type':'application/json'},body:JSON.stringify(args)});
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    return response.json();
  };
}
const denied={receipt:'unverified',dispatch:'blocked',reason:'host_required'};

test('a scoped Web receipt verifies an exact completed native call without exposing its argument',async t=>{
  const f=await fixture(t,true),{rt,args}=consoleFixture(f);
  const nativeToolCall={id:'cmd-fixture-1',server:'warp_5514_fixture',tool:'observe_desktop_context'};
  f.turn.items.splice(1,0,{type:'agentMessage',phase:'commentary',text:'working'},
    {type:'mcpToolCall',...nativeToolCall,status:'completed',arguments:{challenge:'fixture-private-code'}});
  f.binding.headDigest=f.job.headDigest=receiptDigest(f.turn);
  await f.persist();
  const before=await snapshot(f.home);
  const read=await webReceipt(t,rt,{targets:[{...args,threadId:f.thread.id,nativeToolCall}],
    tools:f.tools,signal:new AbortController().signal});
  const result=await read(args);
  assert.equal(result.receipt,'matched');
  assert.equal(result.verification,'verified');
  assert.equal(result.nativeToolCallVerified,true);
  assert.equal(result.dispatch,'blocked');
  assert.doesNotMatch(JSON.stringify(result),/fixture-private-code|cmd-fixture-1/);
  assert.deepEqual(await snapshot(f.home),before);
});

test('model success with missing, failed, repeated or conflicting native calls cannot verify',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f),base=structuredClone(f.turn);
  const nativeToolCall={id:'cmd-fixture-1',server:'warp_5514_fixture',tool:'observe_desktop_context'};
  const call={type:'mcpToolCall',...nativeToolCall,status:'completed'};
  let current=base;
  f.respond('read_thread',()=>f.page(current));
  const read=await webReceipt(t,rt,{targets:[{...args,threadId:f.thread.id,nativeToolCall}],
    tools:f.tools,signal:new AbortController().signal});
  for(const [items,verification] of [
    [[], 'insufficient_evidence'],[[{...call,status:'failed'}],'insufficient_evidence'],
      [[{...call,truncated:true}],'insufficient_evidence'],[[{...call,textTruncated:true}],'insufficient_evidence'],
      [[call,{type:'agentMessage',phase:'final_answer',text:'extra'}],'insufficient_evidence'],
      [[call,{type:'commandExecution'}],'insufficient_evidence'],
    [[call,call],'insufficient_evidence'],[[{...call,id:'another-call'}],'target_mismatch'],
    [[{...call,server:'another-server'}],'target_mismatch'],[[{...call,tool:'another-tool'}],'target_mismatch'],
  ]){
    const turn=structuredClone(base);
    turn.items.splice(1,0,...items);
    f.binding.headDigest=f.job.headDigest=receiptDigest(turn);await f.persist();
    current=turn;
    const result=await read(args);
    assert.equal(result.receipt,'unverified');
    assert.equal(result.verification,verification,JSON.stringify({items,reason:result.reason}));
    assert.equal(result.dispatch,'blocked');
    assert.ok(!Object.hasOwn(result,'answer'));
    assert.ok(!Object.hasOwn(result,'nativeToolCallVerified'));
  }
});

test('a proven project conflict is reported separately from missing evidence',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f);
  const nativeToolCall={id:'cmd-fixture-1',server:'warp_5514_fixture',tool:'observe_desktop_context'};
  f.respond('list_threads',()=>({threads:[{...f.thread,projectId:'elsewhere'}]}));
  const read=await webReceipt(t,rt,{targets:[{...args,threadId:f.thread.id,nativeToolCall}],
    tools:f.tools,signal:new AbortController().signal});
  const result=await read(args);
  assert.equal(result.verification,'target_mismatch');
  assert.equal(result.dispatch,'blocked');
  assert.ok(!Object.hasOwn(result,'answer'));
  assert.ok(!f.calls.includes('read_thread'));
});
test('standalone rejection is distinct from disconnection and does not expose native errors',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f);
  rt.desktopClient.call=async()=>{throw Error('private',{cause:Object.assign(Error('Invalid app tool request'),{name:'DesktopRpcError'})})};
  const read=await webReceipt(t,rt);
  assert.deepEqual(await read(args),denied);
});
test('Web host is scoped to exact receipts, never falls back and can be revoked',async t=>{
  for(const create of [true,false]){
    const f=await fixture(t,create),{rt,args}=consoleFixture(f),stop=new AbortController();
    const target={...args,threadId:f.job.threadId};
    const host={tools:f.tools,targets:[target],signal:stop.signal};
    let fallback=0;
    rt.desktopClient.call=async()=>{fallback++;throw Error('wrong reader')};
    const read=await webReceipt(t,rt,host);
    const before=await snapshot(f.home);
    for(const field of Object.keys(args))assert.deepEqual(await read({...args,[field]:args[field]+'-bad'}),denied);
    assert.deepEqual(f.calls,[]);
    const result=await read(args);
    assert.equal(result.receipt,'matched');assert.equal(result.dispatch,'blocked');
    assert.equal(result.answer,'private reply');assert.equal(result.method,f.method);
    const count=f.calls.length;assert.ok(count>0);
    stop.abort();assert.deepEqual(await read(args),denied);
    assert.equal(f.calls.length,count);assert.equal(fallback,0);
    assert.deepEqual(await snapshot(f.home),before);
  }
});
test('incomplete, duplicate, wrong-thread and revoked host never use another client or show body',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f),stop=new AbortController();
  const target={...args,threadId:f.job.threadId},host={targets:[target],tools:f.tools,signal:stop.signal};
  for(const bad of [null,{...host,signal:undefined},{...host,tools:{}},{...host,targets:[target,target]},
    {...host,targets:[{...target,threadId:'wrong'}]}]){
    const read=await webReceipt(t,rt,bad);
    assert.equal((await read(args)).receipt,'unverified');assert.deepEqual(f.calls,[]);
  }
  const orig=f.tools.mcp__codex_app__read_thread;
  f.tools.mcp__codex_app__read_thread=async p=>{const r=await orig(p);stop.abort();return r};
  const read=await webReceipt(t,rt,host);
  assert.deepEqual(await read(args),denied);
  assert.equal(f.calls.filter(x=>x==='read_thread').length,1);
});

test('host read errors stay local to each request and classify rejection vs disconnection',async t=>{
  const f=await fixture(t),{rt,args}=consoleFixture(f);
  let count=0;
  const tools={...f.tools,mcp__codex_app__list_projects:async()=>{
    if(++count===1)throw Error('private disconnected');
    throw Object.assign(Error('Invalid app tool request'),{name:'DesktopRpcError'});
  }};
  const read=await webReceipt(t,rt,{tools,targets:[{...args,threadId:f.job.threadId}],signal:new AbortController().signal});
  assert.deepEqual(await read(args),{...denied,reason:'unavailable'});
  assert.deepEqual(await read(args),denied);
  assert.equal(count,2);assert.deepEqual(f.calls,[]);
});

import {createMcpRuntime,startStdioServer} from '../../hosts/mcp-server.mjs';
import {connectDesktopController} from '../../hosts/desktop-host.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

async function launchFixture(t){
  const f=await fixture(t,true),{rt,args}=consoleFixture(f),stop=new AbortController();
  const target={...args,threadId:f.job.threadId},urls=[];
  const opts={config:{stateHome:f.home,telemetryHome:f.home},configDir:f.home,
    receiptHost:{targets:[target],signal:stop.signal,tools:f.tools},
    consoleLauncher:async()=>assert.fail('no detached fallback'),
    openWindow:async url=>{urls.push(new URL(url));return {launched:true,mode:'browser'}}};
  async function make(extra={}){
    const runtime=await createMcpRuntime({...opts,...extra});
    runtime.desktopReceiptSessions=rt.desktopReceiptSessions;
    runtime.supportsMcpApps=false;
    t.after(()=>runtime.closeConsole());
    return runtime;
  }
  async function open(runtime){
    const result=await runtime.callTool('open_console',{tab:'monitor'});
    assert.equal(result.opened,true);assert.equal(result.detached,false);
    const url=urls.at(-1),code=url.searchParams.get('code');assert.ok(code);
    assert.ok(!JSON.stringify(result).includes(code));
    const exchange=await fetch(url.origin+'/api/auth/exchange',{method:'POST',
      headers:{Origin:url.origin,'Content-Type':'application/json','X-Warp-Exchange':'1'},body:JSON.stringify({code})});
    const {grant,scopedReceipt}=await exchange.json();assert.equal(scopedReceipt,true);
    const post=(path,body)=>fetch(url.origin+'/api/'+path,{method:'POST',
      headers:{Authorization:'Bearer '+grant,'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {url,post,read:()=>post('desktop/receipt',args).then(r=>r.json()),revoke:()=>post('auth/revoke',{})};
  }
  return {f,stop,open,make,opts,target,urls};
}
test('open_console pins a scoped reader, isolates each window and never inherits via args',async t=>{
  const {make,open,stop,f,opts}=await launchFixture(t),rt=await make();
  const {runtime}=await rt.callTool('agent_orchestrate',{action:'health'});
  assert.equal(runtime.configDir,f.home);
  assert.equal(runtime.stateHome,f.home);
  await assert.rejects(rt.callTool('open_console',{receiptHost:{}}));
  const a=await open(rt),b=await open(rt);
  assert.notEqual(a.url.origin,b.url.origin);
  assert.equal((await a.read()).receipt,'matched');
  assert.equal((await a.revoke()).status,200);
  await assert.rejects(a.read());
  assert.equal((await b.read()).receipt,'matched');
  const n=f.calls.length;
  stop.abort();await rt.closeConsole();
  await assert.rejects(b.read());await assert.rejects(rt.callTool('open_console',{}));
  assert.equal(f.calls.length,n);
  for(const receiptHost of [null,{}, {...opts.receiptHost,targets:[]}]){
    await assert.rejects(make({receiptHost}));
  }
});

test('only host-supplied native targets pass through the protected workbench launch',async t=>{
  const {f,opts,stop,target,make,open}=await launchFixture(t);
  const nativeToolCall={id:'cmd-fixture-1',server:'warp_5514_fixture',tool:'observe_desktop_context'};
  f.turn.items.splice(1,0,{type:'mcpToolCall',...nativeToolCall,status:'completed'});
  f.binding.headDigest=f.job.headDigest=receiptDigest(f.turn);
  await f.persist();
  const host=call=>({...opts.receiptHost,targets:[{...target,nativeToolCall:call}]});
  await assert.rejects(make({receiptHost:host({...nativeToolCall,tool:''})}),/目标字段无效/);
  const rt=await make({receiptHost:host(nativeToolCall)});
  await assert.rejects(rt.callTool('open_console',{nativeToolCall}));
  const win=await open(rt);
  assert.ok(!win.url.href.includes(nativeToolCall.id));
  const {threadId,...args}=target;
  const injection=await win.post('desktop/receipt',{...args,nativeToolCall});
  assert.ok(injection.status>=400);
  assert.deepEqual(f.calls,[]);
  assert.equal((await win.read()).nativeToolCallVerified,true);
  const count=f.calls.length;
  stop.abort();await rt.closeConsole();
  await assert.rejects(win.read());
  assert.equal(f.calls.length,count);
});
test('scoped window exposes no settings, dispatch, project creation or control routes',async t=>{
  const {make,open,f}=await launchFixture(t),win=await open(await make());
  const unauth=await fetch(win.url.origin+'/api/desktop/receipt',{method:'POST'});
  assert.equal(unauth.status,401);
  for(const path of ['pipeline','workflow','workflow/run','desktop/draft','desktop/control','model/probe']){
    assert.equal((await win.post(path,{})).status,404,path);
  }
  assert.deepEqual(f.calls,[]);
  assert.equal((await win.read()).receipt,'matched');
});
test('closing while native read is pending blocks its result and any further calls',async t=>{
  const {f,make,open}=await launchFixture(t);
  const held=Promise.withResolvers(),resume=Promise.withResolvers();
  f.respond('read_thread',async()=>{held.resolve();await resume.promise;return f.page()});
  const rt=await make(),win=await open(rt);
  const pending=win.read().catch(()=>null);
  await held.promise;
  const closed=rt.closeConsole();resume.resolve();
  const result=await pending;await closed;
  assert.ok(!result||result.error==='工作台只读授权已结束');
  assert.equal(f.calls.filter(k=>k==='read_thread').length,1);
  await assert.rejects(rt.callTool('open_console',{}));
});
test('late launch, launch failure and stdio end cannot leave a scoped server usable',async t=>{
  const {make,open}=await launchFixture(t);
  const held=Promise.withResolvers(),resume=Promise.withResolvers();
  const rt=await make({openWindow:async url=>{held.resolve(url);await resume.promise;return {launched:true}}});
  const opening=rt.callTool('open_console',{}),url=await held.promise;
  const closing=rt.closeConsole();resume.resolve();await assert.rejects(opening);await closing;
  await assert.rejects(fetch(url));
  let attempted;
  const failed=await make({openWindow:async url=>{attempted=url;throw Error(url)}});
  await assert.rejects(failed.callTool('open_console',{}),e=>!e.message.includes('code='));
  await assert.rejects(fetch(attempted));
  const next=await make(),win=await open(next),input=new PassThrough();
  const io=startStdioServer(next,{input,output:new PassThrough()});
  input.end();await new Promise(resolve=>input.once('end',resolve));await io.done();
  await assert.rejects(win.read());
});
test('only a live controller may bind its own target list, turn replacement and disconnect revoke',async t=>{
  const {f,opts,target,open}=await launchFixture(t);
  const connection=new EventEmitter(),controllerThreadId=f.run.conversationId;
  const bridge=connectDesktopController({connection,controllerThreadId,tools:f.tools,
    config:opts.config,configDir:opts.configDir,openWindow:opts.openWindow});
  t.after(()=>bridge.close());
  const start=id=>connection.emit('notification',{method:'turn/started',params:{threadId:controllerThreadId,turn:{id,status:'inProgress'}}});
  start('a');
  await assert.rejects(bridge.open({receiptTargets:[{...target,conversationId:'wrong'}]}));
  await assert.rejects(bridge.open({receiptTargets:[{...target,jobId:''}]}),/目标字段无效/);
  await assert.rejects(bridge.open({receiptTargets:[target,{...target,threadId:'other'}]}),/目标重复/);
  await assert.rejects((await bridge.open()).callTool('open_console',{}));
  const a=await open(await bridge.open({receiptTargets:[target]}));
  start('b');await assert.rejects(a.read());
  const b=await open(await bridge.open({receiptTargets:[target]}));
  connection.emit('disconnect');await assert.rejects(b.read());
  assert.deepEqual(f.calls,[]);
});

test('unclaimed launches and idle receipt windows stop listening even without pagehide',async t=>{
  const {make,open,urls}=await launchFixture(t),rt=await make();
  t.mock.timers.enable({apis:['setTimeout']});
  await rt.callTool('open_console',{});
  const unclaimed=urls.at(-1);
  t.mock.timers.tick(60_001);
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(fetch(unclaimed));
  const win=await open(rt);
  t.mock.timers.tick(25*60_000);
  assert.equal((await win.read()).receipt,'matched');
  t.mock.timers.tick(6*60_000);
  assert.equal((await win.read()).receipt,'matched');
  t.mock.timers.tick(30*60_000+1);
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(win.read());
});

import {handleJsonRpc} from '../../hosts/mcp-server.mjs';

async function controllerFixture(t,select){
  const {f,opts,target,open,urls}=await launchFixture(t);
  const connection=new EventEmitter(),grant=new AbortController(),contexts=[];
  const controllerThreadId=target.conversationId;
  const controller={connection,controllerThreadId,tools:f.tools,
    selectReceipt:async ctx=>{
      contexts.push(ctx);
      return select?select(ctx,target):{target,signal:grant.signal,controllerTurnId:ctx.controllerTurnId};
    }};
  const runtime=await createMcpRuntime({config:opts.config,configDir:f.home,openWindow:opts.openWindow,
    receiptController:controller,desktopReceiptSessions:join(f.home,'sessions')});
  t.after(()=>runtime.closeConsole());
  const event=(method,id,threadId=controllerThreadId)=>connection.emit('notification',{
    method,params:{threadId,turn:{id,status:method==='turn/started'?'inProgress':'completed'}}});
  const start=(id='current',thread)=>event('turn/started',id,thread);
  const rpc=(method,params)=>handleJsonRpc(runtime,{jsonrpc:'2.0',id:1,method,params});
  return {f,runtime,event,start,rpc,connection,grant,contexts,urls,target,open:()=>open(runtime)};
}
test('receipt controller exposes only a live monitor and a single host-selected tool target',async t=>{
  const a=await controllerFixture(t),{runtime,rpc,target,f}=a;
  const tool={id:'receipt-tool',server:'warp_fixture',tool:'observe_desktop_context'};
  target.nativeToolCall=tool;
  f.turn.items.splice(1,0,{type:'mcpToolCall',...tool,status:'completed'});
  f.binding.headDigest=f.job.headDigest=receiptDigest(f.turn);await f.persist();
  await rpc('initialize',{clientInfo:{name:'codex'},capabilities:{}});
  const offered=(await rpc('tools/list')).result.tools;
  assert.deepEqual(offered.map(x=>x.name),['open_console']);
  assert.deepEqual(Object.keys(offered[0].inputSchema.properties),['tab']);
  assert.deepEqual(offered[0].inputSchema.properties.tab.enum,['monitor']);
  assert.equal(offered[0]._meta,undefined);
  assert.deepEqual((await rpc('resources/list')).result.resources,[]);
  assert.ok((await rpc('resources/read',{uri:'unknown'})).error);
  await rpc('turn/started',{threadId:target.conversationId,turn:{id:'spoof',status:'inProgress'}});
  a.start('other','wrong-thread');
  await assert.rejects(a.open());assert.equal(a.contexts.length,0);
  a.start();
  for(const [name,args] of [['open_console',{tab:'pipeline'}],['open_console',{receiptTargets:[target]}],
    ['open_console',{worktreePath:target.repoPath}],['agent_orchestrate',{action:'get_pipeline'}],
    ['codex_desktop',{action:'status'}],['app_console_action',{action:'desktop_receipt'}]])
    await assert.rejects(runtime.callTool(name,args));
  assert.equal(a.contexts.length,0);
  const win=await a.open();
  assert.equal(a.contexts[0].controllerTurnId,'current');
  const {threadId,nativeToolCall,...args}=target;
  const bad=await win.post('desktop/receipt',{...args,turnId:'outside'});
  assert.equal((await bad.json()).receipt,'unverified');assert.equal(f.calls.length,0);
  const result=await win.read();
  assert.equal(result.nativeToolCallVerified,true);assert.equal(result.dispatch,'blocked');
  assert.equal(JSON.stringify(result).includes(tool.id),false);
  assert.ok((await win.post('update/pipeline',{})).status>=400);
  a.grant.abort();await assert.rejects(win.read());await assert.rejects(a.open());
});
test('receipt controller revokes an open window on turn changes, disconnect or stdio end',async t=>{
  for(const cause of ['turn/started','turn/completed','disconnect','end']){
    const a=await controllerFixture(t);a.start();
    const win=await a.open();
    assert.equal((await win.read()).receipt,'matched');
    if(cause==='end'){
      const input=new PassThrough(),io=startStdioServer(a.runtime,{input,output:new PassThrough()});
      input.end();await new Promise(resolve=>input.once('end',resolve));await io.done();
    }else if(cause==='disconnect')a.connection.emit(cause);
    else a.event(cause,cause==='turn/started'?'next':'current');
    assert.ok(a.contexts[0].signal.aborted);
    await assert.rejects(win.read());
    if(cause==='end'||cause==='disconnect')assert.equal(a.connection.listenerCount('notification'),0);
  }
});
test('receipt controller refuses stale, cross-controller and cancelled selections without opening',async t=>{
  for(const bad of ['wrong','stale','aborted','missing','replacement','callback']){
    const a=await controllerFixture(t,async(ctx,target)=>{
      const grant=new AbortController();
      if(bad==='wrong')target.conversationId='other';
      if(bad==='replacement')a.start('next');
      if(bad==='callback')delete a.f.tools.mcp__codex_app__list_projects;
      if(bad==='aborted')grant.abort();
      return {target,controllerTurnId:bad==='stale'?'old':ctx.controllerTurnId,
        signal:bad==='missing'?undefined:grant.signal};
    });
    a.start();await assert.rejects(a.open());assert.equal(a.urls.length,0);
  }
});
test('receipt controller cuts off a pending read and never delivers a revoked reply',async t=>{
  const a=await controllerFixture(t),before=Promise.withResolvers(),resume=Promise.withResolvers();
  const read=a.f.tools.mcp__codex_app__read_thread;
  a.f.tools.mcp__codex_app__read_thread=async args=>{before.resolve();await resume.promise;return read(args)};
  a.start();const win=await a.open();
  const pending=win.read().catch(()=>null);
  await before.promise;a.grant.abort();resume.resolve();
  const reply=await pending;
  assert.ok(!reply?.answer&&!reply?.prompt);
  assert.equal(a.f.calls.filter(n=>n==='read_thread').length,1);
});

test('queued monitor requests cannot acquire a different turn while awaiting a selection',async t=>{
  const held=Promise.withResolvers(),chosen=Promise.withResolvers();
  const a=await controllerFixture(t,async(ctx,target)=>{
    chosen.resolve();await held.promise;
    return {controllerTurnId:ctx.controllerTurnId,target,signal:new AbortController().signal};
  });
  a.start();const input=new PassThrough(),output=new PassThrough();
  const io=startStdioServer(a.runtime,{input,output});
  const request=id=>JSON.stringify({jsonrpc:'2.0',method:'tools/call',id,params:{name:'open_console'}})+'\n';
  const third=request(3);
  input.write(request(1)+request(2)+third.slice(0,15));
  await chosen.promise;a.start('replacement');held.resolve();input.write(third.slice(15));
  await io.done();
  assert.equal(a.contexts.length,1);
  assert.equal(a.urls.length,0);
  const replies=output.read().toString().trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(replies.length,3);
  assert.ok(replies.every(r=>r.result?.isError||r.error));
  input.end();
});
