import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {OFFICIAL_REPO_URL} from '../../core/updater.mjs';
import {createConsoleHandler} from '../../hosts/app-console.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {operationHttpMethod,operationToApiPath,MUTATING_OPERATIONS} from '../../hosts/console-routes.mjs';
import {createMcpRuntime,handleJsonRpc,startStdioServer} from '../../hosts/mcp-server.mjs';
import {createConsoleServer} from '../../hosts/web-console/server.mjs';

const routes=[['update_status','GET','update/status'],['update_guide','GET','update/guide'],
  ['update_check','POST','update/check'],['update_preferences','POST','update/preferences']];
const version='0.2.1',commit='a'.repeat(40),tags=`${commit}\trefs/tags/v${version}\n`;
const message=(action,params={},id=1)=>({jsonrpc:'2.0',method:'tools/call',id,
  params:{name:'app_console_action',arguments:{action,...params}}});

async function fixture(t,{git=false,managed=false,probe=()=>tags}={}) {
  const base=await realpath(await mkdtemp(join(tmpdir(),'merid-ops-')));
  const repoRoot=join(base,'repo'),configDir=join(repoRoot,'config'),home=join(base,'runtime');
  const stateHome=join(base,'update-state');
  await mkdir(configDir,{recursive:true});
  await mkdir(join(repoRoot,'core'));
  if(git)await mkdir(join(repoRoot,'.git'));
  await writeFile(join(repoRoot,'core/build.json'),JSON.stringify({channel:'public',version:'0.2.0'}));
  if(managed)await writeFile(join(base,'版本.json'),'{}');
  await writeFile(join(configDir,'config.json'),JSON.stringify({stateHome}));
  const rt=await createMcpRuntime({configDir,config:{stateHome:home,telemetryHome:home},standby:true,adapters:{agy:{}}});
  const original=rt.callTool;
  rt.callTool=async(name,args)=>args.action==='health'?{node:{supported:true}}:original(name,args);
  const calls=[];
  rt.updateOptions={repoRoot,env:{},homeDir:base,now:()=>1800000000000,runGit:async args=>{
    calls.push(args);
    if(args.includes('ls-remote'))return probe();
    if(args.includes('--show-toplevel'))return repoRoot;
    if(args.includes('remote.origin.url'))return OFFICIAL_REPO_URL;
    if(args.includes('--is-shallow-repository'))return 'false';
    if(args.includes('status'))return '';
    if(args.includes('--abbrev-ref'))return 'main';
    throw Error('unexpected Git command');
  }};
  t.after(async()=>{
    await rt.waitForUpdateIdle?.();
    await rt.closeConsole();
    await rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  const rpc=async(action,params)=>(await handleJsonRpc(rt,message(action,params))).result;
  const call=async(action,params)=>{
    const result=await rpc(action,params);
    assert.equal(result.isError,false,JSON.stringify(result.structuredContent));
    return result.structuredContent;
  };
  return {rt,rpc,call,repoRoot,calls,stateHome};
}

test('only app_console_action exposes the update routes; CLI/UI keep 6/8 tools',async()=>{
  for(const supportsMcpApps of [false,true]){
    const {result:{tools}}=await handleJsonRpc({supportsMcpApps},{jsonrpc:'2.0',id:1,method:'tools/list'});
    assert.equal(tools.length,supportsMcpApps?8:6);
    const panel=tools.find(tool=>tool.name==='app_console_action');
    assert.equal(!!panel,supportsMcpApps);
    for(const [name,method,path] of routes){
      assert.ok(!tools.some(tool=>tool.name===name));
      if(panel)assert.ok(panel.inputSchema.properties.action.enum.includes(name));
      assert.equal(operationHttpMethod(name),method);
      assert.equal(operationToApiPath(name),path);
      assert.equal(MUTATING_OPERATIONS.has(name),method==='POST');
    }
  }
});

test('MCP advertises all update capabilities but never the idle helper',async t=>{
  const {rt}=await fixture(t);
  const {capabilities}=await rt.callTool('app_console_state',{});
  for(const [name] of routes)assert.ok(capabilities.includes(name));
  assert.ok(!capabilities.includes('waitForUpdateIdle'));
  await assert.rejects(rt.callTool('app_console_action',{action:'waitForUpdateIdle'}));
});

test('MCP reads reveal the real path only in an available guide, without probing or writing',async t=>{
  const {call,repoRoot,calls,stateHome}=await fixture(t,{git:true});
  const status=await call('update_status');
  assert.equal(status.local.kind,'public-ready');
  assert.ok(!JSON.stringify(status).includes(JSON.stringify(repoRoot).slice(1,-1)));
  const guide=await call('update_guide');
  assert.equal(guide.available,true);
  assert.equal(guide.installPath,repoRoot);
  assert.match(guide.checkCommand,/--check/);
  assert.match(guide.updateCommand,/run update/);
  assert.ok(guide.aiPrompt);
  assert.ok(!calls.some(args=>args.includes('ls-remote')));
  await assert.rejects(readdir(stateHome),{code:'ENOENT'});
});

test('MCP maps all five preference operations and returns structured check and claim results',async t=>{
  const {call,rt}=await fixture(t);
  const preferences=policy=>call('update_preferences',{policy});
  assert.deepEqual(await preferences({operation:'set_auto_check',enabled:false}),{ok:true});
  assert.equal((await call('update_check',{mode:'auto'})).state,'disabled');
  assert.equal((await call('update_check',{mode:'manual'})).state,'checking');
  await rt.waitForUpdateIdle();
  await preferences({operation:'set_auto_check',enabled:true});
  await preferences({operation:'skip',version});
  assert.equal((await call('update_status')).policy.skippedVersion,version);
  await preferences({operation:'clear_skip'});
  assert.deepEqual(await preferences({operation:'claim_prompt',version}),{ok:true,granted:true});
  assert.deepEqual(await preferences({operation:'claim_prompt',version}),{ok:true,granted:false});
  assert.deepEqual(await preferences({operation:'snooze',version}),{ok:true});
  assert.equal((await call('update_status')).policy.snoozedUntil,1800086400000);
});

test('MCP rejects unknown fields, invalid modes and malformed preference variants',async t=>{
  const {rpc,rt,calls,stateHome}=await fixture(t);
  const invalid=[['update_status',{repoPath:'x'}],['update_guide',{installPath:'x'}],
    ...[{}, {mode:1},{mode:'force'},{mode:'auto',extra:true}].map(body=>['update_check',body]),
    ['update_preferences',{}],['update_preferences',{policy:{operation:'clear_skip'},extra:1}],
    ...[null,[],{action:'clear_skip'},{operation:'other'},{operation:'skip',version:1},
      {operation:'claim_prompt',version:'v1.2.3'},{operation:'snooze'},{operation:'clear_skip',version},
      {operation:'set_auto_check',enabled:'true'},{operation:'skip',version,extra:true}]
      .map(policy=>['update_preferences',{policy}])];
  for(const [action,params] of invalid){
    assert.equal((await rpc(action,params)).isError,true,JSON.stringify(params));
    await assert.rejects(rt.callTool('app_console_action',{action,...params}),{status:400});
  }
  assert.equal(calls.length,0);
  await assert.rejects(readdir(stateHome),{code:'ENOENT'});
});

test('MCP managed installation disables both modes without Git or path disclosure',async t=>{
  const {call,calls}=await fixture(t,{git:true,managed:true});
  assert.equal((await call('update_status')).local.kind,'managed');
  assert.deepEqual(await call('update_guide'),{available:false,reason:'managed'});
  for(const mode of ['auto','manual'])assert.equal((await call('update_check',{mode})).state,'disabled');
  assert.deepEqual(await call('update_preferences',{policy:{operation:'clear_skip'}}),{ok:false,errorCode:'disabled'});
  assert.equal(calls.length,0);
});

async function whilePending(probe,run){
  const deadline=Promise.withResolvers();
  const timer=setTimeout(()=>deadline.reject(Error('console blocked on ls-remote')),2500);
  try {await Promise.race([run(),deadline.promise]);}
  finally {clearTimeout(timer);probe.resolve(tags);}
}

test('P0-02: stdio serial chain responds while ls-remote is pending, then observes the cache',async t=>{
  const probe=Promise.withResolvers();
  const {rt,call,calls}=await fixture(t,{probe:()=>probe.promise});
  const input=new PassThrough(),results=[];
  const server=startStdioServer(rt,{input,output:{write:line=>results.push(JSON.parse(line))}});
  t.after(()=>input.end());
  await whilePending(probe,async()=>{
    input.write([message('update_check',{mode:'auto'}),message('update_status',{},2),
      message('active_jobs_poll',{},3),message('update_check',{mode:'manual'},4)].map(row=>JSON.stringify(row)+'\n').join(''));
    await server.done();
    assert.deepEqual(results.map(row=>row.id),[1,2,3,4]);
    const [check,status,jobs,second]=results.map(row=>row.result.structuredContent);
    assert.equal(check.state,'checking');
    assert.equal(status.checking,true);
    assert.deepEqual(jobs.jobs,[]);
    assert.equal(second.state,'busy');
    assert.equal(calls.length,1);
  });
  await rt.waitForUpdateIdle();
  const status=await call('update_status');
  assert.equal(status.checking,false);
  assert.deepEqual(status.remote.latest,{version,tag:'v'+version,commit});
  assert.equal(status.relation,'newer');
});

async function web(t,rt,options={}){
  const app=createConsoleServer({runtime:rt,...options});
  await app.start();
  t.after(()=>app.stop());
  const origin=new URL(app.url).origin;
  const request=async(path,body,headers={})=>{
    const response=await fetch(`${origin}/api/${path}`,{method:body===undefined?'GET':'POST',
      headers:{Connection:'close',Origin:origin,Authorization:`Bearer ${app.token}`,'Content-Type':'application/json',...headers},
      body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  };
  const ok=async(...args)=>{
    const {status,data}=await request(...args);
    assert.equal(status,200,JSON.stringify(data));
    return data;
  };
  return {request,ok};
}

test('HTTP routes enforce Bearer, same origin, method and strict bodies; errors hide Git diagnostics',async t=>{
  const {rt,calls}=await fixture(t,{probe:()=>{throw Object.assign(Error('private stderr'),{stderr:'private stderr'});}});
  const {request,ok}=await web(t,rt);
  const {capabilities}=await ok('state');
  for(const [name,method,path] of routes){
    assert.ok(capabilities.includes(name));
    const body=method==='POST'?{}:undefined;
    assert.equal((await request(path,body,{Authorization:''})).status,401);
    assert.equal((await request(path,body,{Authorization:'Bearer wrong'})).status,401);
    assert.equal((await request(path,body,{Origin:'https://example.invalid'})).status,403);
    assert.equal((await request(path,method==='POST'?undefined:{})).status,405);
    assert.equal((await request(path+(method==='GET'?'?extra=1':''),body)).status,400);
  }
  assert.ok(!capabilities.includes('waitForUpdateIdle'));
  assert.equal((await request('update/check',{mode:'auto',extra:1})).status,400);
  assert.equal((await request('update/preferences',{policy:{operation:'skip',version:'bad'}})).status,400);
  assert.equal((await request('update/preferences',{policy:{operation:'clear_skip',action:'skip'}})).status,400);
  const guide=await ok('update/guide');
  assert.equal(guide.reason,'zip');
  assert.ok(!Object.hasOwn(guide,'installPath'));
  assert.deepEqual(await ok('update/preferences',{policy:{operation:'skip',version}}),{ok:true});
  assert.equal(calls.length,0);
  assert.equal((await ok('update/check',{mode:'manual'})).state,'checking');
  await rt.waitForUpdateIdle();
  const status=await ok('update/status');
  assert.equal(status.policy.skippedVersion,version);
  assert.equal(status.remote.errorCode,'network');
  assert.doesNotMatch(JSON.stringify(status),/private|stderr/);
});

test('P0-02: pending HTTP probe leaves reads and the next queued write free and shares MCP state',async t=>{
  const probe=Promise.withResolvers();
  const {rt,call,calls}=await fixture(t,{probe:()=>probe.promise});
  const {ok}=await web(t,rt);
  await whilePending(probe,async()=>{
    assert.equal((await ok('update/check',{mode:'auto'})).state,'checking');
    const [status,write,mcp]=await Promise.all([ok('update/status'),
      ok('update/preferences',{policy:{operation:'skip',version}}),call('update_status')]);
    assert.equal(status.checking,true);
    assert.equal(mcp.checking,true);
    assert.deepEqual(write,{ok:true});
    assert.equal(calls.length,1);
  });
  await rt.waitForUpdateIdle();
  const status=await ok('update/status');
  assert.equal(status.remote.latest.version,version);
  assert.equal(status.policy.skippedVersion,version);
});

for(const options of [{receiptHost:{signal:new AbortController().signal,targets:[]}},{previewOnly:true}]){
  test(`P1-02: ${Object.keys(options)[0]} omits every update capability and HTTP route`,async t=>{
    const {rt,calls}=await fixture(t);
    const operations=consoleOperations(rt,options);
    const panel=createConsoleHandler({...rt,...options});
    const {request,ok}=await web(t,rt,options);
    const {capabilities}=await ok('state');
    for(const [name,method,path] of routes){
      assert.equal(operations.has(name),false);
      assert.ok(!capabilities.includes(name));
      const body=method==='GET'?undefined:name==='update_check'?{mode:'manual'}:{policy:{operation:'clear_skip'}};
      await assert.rejects(panel('app_console_action',{action:name,...body}),{status:403});
      assert.equal((await request(path,body)).status,404);
    }
    assert.equal(calls.length,0);
  });
}
