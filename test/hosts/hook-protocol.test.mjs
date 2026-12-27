import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {openSync,closeSync,writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {readLatestAdvice} from '../../core/collab-advisor.mjs';
import {startWorkflowRun} from '../../core/workflow-run.mjs';
import {ClaudeAdapter} from '../../adapters/claude-cli.mjs';
import {DshAdapter} from '../../adapters/dsh-headless.mjs';
import {AgyAdapter} from '../../adapters/agy-cli.mjs';
import {capture,configDirEnv} from '../../adapters/adapter-contract.mjs';
import {RpcClient} from '../../adapters/codex-app-server/rpc-client.mjs';

const hook = resolve(import.meta.dirname, '../../scripts/collab-hook.mjs');
const prompt = '设计跨模块架构';
const mcp = 'mcp__codex-dual-bridge__agent_orchestrate';
async function fixture(t,verified=true) {
  const dir = await mkdtemp(join(tmpdir(), 'warp-hook-'));
  t.after(() => rm(dir, {recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const home = join(dir, 'state');
  if(verified){
    await mkdir(home);
    const probe={ok:true,checkedAt:Date.now()};
    await writeFile(join(home,'connectivity.json'),JSON.stringify({agents:{claude:probe,dsh:probe,codex:probe}}));
  }
  await writeFile(join(dir,'config.json'), JSON.stringify({stateHome:home}));
  const env = {...configDirEnv(dir), WARP_WORKER:'0'};
  function invoke(args, input) {
    const payload = typeof input === 'string' ? input : JSON.stringify(input);
    // A host may supply a file as stdin. Avoid a Windows pipe-writer EOF race
    // when testing large inputs with an invalid host (which exits immediately).
    let fd,p;
    try {
      if (Buffer.byteLength(payload)>=128*1024) {
        const path=join(dir,'stdin.json'); writeFileSync(path,payload); fd=openSync(path,'r');
      }
      p=spawnSync(process.execPath,[hook,...args],{env,windowsHide:true,encoding:'utf8',
        ...(fd===undefined?{input:payload}:{stdio:[fd,'pipe','pipe']})});
    } finally { if(fd!==undefined)closeSync(fd); }
    assert.ifError(p.error); assert.equal(p.stderr,''); assert.equal(p.status,0);
    return p.stdout;
  }
  return {dir, home, env, invoke};
}
function context(raw) {
  const out = JSON.parse(raw);
  const text = out.hookSpecificOutput?.additionalContext;
  assert.equal(typeof text, 'string');
  assert.deepEqual(out, {hookSpecificOutput:{hookEventName:'UserPromptSubmit', additionalContext:text}});
  return text;
}

test('default Antigravity envelope wins over ambiguous fields; explicit host overrides detection', async t => {
  const {invoke} = await fixture(t);
  const data = {conversationId:'a', lastUserInput:prompt, session_id:'c', prompt};
  for (const [args,input] of [[[],data],[['--host=antigravity'],{...data,conversationId:'b',hook_event_name:'UserPromptSubmit'}]]) {
    const out = JSON.parse(invoke(args,input));
    const text = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(text,/ask_question/);
    assert.deepEqual(out,{injectSteps:[{systemMessage:{systemMessage:text}}]});
  }
});

test('Claude explicit and both auto-detection paths avoid Claude, deliver advice and consume bare replies', async t => {
  const {home,invoke} = await fixture(t);
  for (const [id,args,extra,reply] of [['a',['--host','claude'],{},'w0'],['b',[],{},'w1'],
    ['c',[],{hook_event_name:'UserPromptSubmit',conversationId:'not-used'},'w2']]) {
    const data = {session_id:id, prompt, ...extra};
    const text = context(invoke(args,data));
    for (const s of ['AskUserQuestion','在回复开头原样输出参考文案',mcp,'已避开同品牌宿主','w0','w1','w2']) assert.ok(text.includes(s),s);
    assert.doesNotMatch(text,/\/w[012]|ask_question/);
    assert.equal((await readLatestAdvice(home,id)).agent,'dsh');
    assert.equal(invoke(args,data),''); // cooldown
    assert.equal(invoke(args,{...data,prompt:reply}),'');
    assert.equal((await readLatestAdvice(home,id))[reply==='w0'?'dismissed':'accepted'],true);
  }
});

test('Claude standalone run reminder and pre_build route use host tools', async t => {
  const {home,invoke} = await fixture(t);
  const run = await startWorkflowRun(home,{conversationId:'c',goal:'ship'});
  const ask = prompt => context(invoke([],{session_id:'c',prompt}));
  const reminder = ask('hi');
  for (const s of [run.runId.slice(0,8),'AskUserQuestion',mcp+'(action="workflow_run"']) assert.ok(reminder.includes(s),s);
  const route = ask('开工，启动 Batch 1');
  for (const s of ['AskUserQuestion',mcp+'(action="route_decide"','formation','进度打点提醒']) assert.ok(route.includes(s),s);
});

test('Codex emits context without directing a popup; silence is zero bytes', async t => {
  const {invoke} = await fixture(t);
  const ask = prompt => invoke(['--host=codex'],{session_id:'x',prompt});
  assert.equal(ask('hi'),'');
  const text = context(ask(prompt));
  assert.match(text,/在回复开头原样输出参考文案/);
  assert.doesNotMatch(text,/ask_question|AskUserQuestion|调用 null/);
});

const hostCases = [[[],'{}\n'],[['--host','antigravity'],'{}\n'],[['--host=claude'],''],[['--host','codex'],''],[['--host'],''],[['--host=bad'],'']];
test('malformed and oversized input never block or leak diagnostics', async t => {
  const {invoke} = await fixture(t);
  const both = JSON.stringify({conversationId:'a',lastUserInput:prompt,session_id:'c',prompt});
  for (const [args,expected] of hostCases) {
    for (const input of ['{bad',both+' '.repeat(128*1024+1-Buffer.byteLength(both))]) assert.equal(invoke(args,input),expected);
  }
  assert.equal(typeof context(invoke(['--host=claude'],both+' '.repeat(128*1024-Buffer.byteLength(both)))),'string');
});

test('workers exit with host-specific bytes even when stdin is still open', async t => {
  const {dir,env} = await fixture(t,false);
  for (const [args,expected] of hostCases) {
    const child = spawn(process.execPath,[hook,...args],{env:{...env,WARP_WORKER:'1'},timeout:5000,windowsHide:true});
    let stdout='',stderr='';
    child.stdout.on('data',b=>stdout+=b); child.stderr.on('data',b=>stderr+=b);
    const [code,signal] = await once(child,'close');
    assert.equal(signal,null); assert.equal(code,0); assert.equal(stderr,''); assert.equal(stdout,expected);
  }
  assert.deepEqual(await readdir(dir),['config.json']);
});

test('codecs whitelist fields, never access transcript paths, and redact at serialization', async () => {
  const {parseHostFlag,resolveHostCodec} = await import('../../scripts/hooks/codecs.mjs');
  for (const [argv,host,invalid] of [[[],null,false],[['--host=claude'],'claude',false],[['--host','codex'],'codex',false],
    [['--host='],null,true],[['--host'],null,true],[['--host=constructor'],null,true]]) assert.deepEqual(parseHostFlag(argv),{host,invalid});
  const input = {conversationId:'a',lastUserInput:'b',session_id:'c',prompt:'d',cwd:'x',stage:'pre_build',recentUserTexts:[],
    get transcriptPath(){assert.fail('read transcriptPath')},get transcript_path(){assert.fail('read transcript_path')}};
  for (const id of ['antigravity','claude','codex']) {
    const codec=resolveHostCodec(id,input);
    assert.deepEqual(codec.decode(input),id==='antigravity'?{conversationId:'a',userText:'b',stage:'pre_build',recentUserTexts:[],cwd:'x'}:{conversationId:'c',userText:'d',cwd:'x'});
    assert.match(codec.encode({silent:false,text:'sk-sensitive'}),/\[REDACTED\]/);
  }
});

test('direct core returns tagged text for advice, route and reminder, but no envelope', async t => {
  const {dir,home} = await fixture(t);
  const {computeHookAdvice} = await import('../../core/collab-hook-core.mjs');
  const {HOST_PROFILES} = await import('../../scripts/hooks/codecs.mjs');
  const ask = (conversationId,userText) => computeHookAdvice({conversationId,userText,configDir:dir,env:{},hostProfile:HOST_PROFILES.codex});
  await startWorkflowRun(home,{conversationId:'run',goal:'ship'});
  for (const [id,text,kind] of [['advice',prompt,'advice'],['build','开工','route'],['run','hi','reminder']]) {
    const result = await ask(id,text);
    assert.deepEqual(result,{silent:false,kind,text:result.text});
    assert.equal(typeof result.text,'string');
    assert.doesNotMatch(result.text,/ask_question|AskUserQuestion|调用 null/);
  }
  assert.deepEqual(await ask('quiet','hi'),{silent:true});
});

test('core worker guard is independent of CLI and never touches configuration or state', async t => {
  const {dir} = await fixture(t,false);
  const {computeHookAdvice} = await import('../../core/collab-hook-core.mjs');
  const result = await computeHookAdvice({env:{WARP_WORKER:'1',get MERID_CONFIG_DIR(){assert.fail('read Merid config dir')},get WARP_CONFIG_DIR(){assert.fail('read config dir')}},conversationId:'x',userText:prompt});
  assert.deepEqual(result,{silent:true}); assert.deepEqual(await readdir(dir),['config.json']);
});

test('all four worker launchers preserve inherited env and force WARP_WORKER; capture forwards env', async t => {
  const {dir} = await fixture(t);
  const config = {stateHome:dir}, locate = async () => ({available:true,bin:'fixture'});
  const inherited = process.env.WARP_WORKER;
  process.env.WARP_WORKER='0';
  t.after(()=>{if(inherited===undefined)delete process.env.WARP_WORKER;else process.env.WARP_WORKER=inherited});
  let options;
  const start = (_bin,_args,opts) => { options=opts; throw Error('fixture launch boundary'); };
  for (const [Adapter,request] of [[ClaudeAdapter,{}],[ClaudeAdapter,{readOnly:true,repoPath:dir}],[DshAdapter,{}],[AgyAdapter,{}]]) {
    options=null;
    const adapter=new Adapter({config,locate,start,invoke:start});
    await adapter.run('scope',{prompt:'hi',...request});
    assert.equal(options?.env?.WARP_WORKER,'1',Adapter.name);
    if (request.readOnly) assert.equal(options.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD,'1');
    for (const [key,value] of Object.entries(process.env)) {
      if (key!=='WARP_WORKER' && !(request.readOnly && key==='CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD')) {
        assert.ok(options.env[key]===value,`${Adapter.name} dropped env key ${key}`);
      }
    }
  }
  await assert.rejects(RpcClient.open('fixture',{start,env:{EXTRA:'kept',WARP_WORKER:'0'}}),/launch boundary/);
  assert.equal(options.env.EXTRA,'kept'); assert.equal(options.env.WARP_WORKER,'1');
  // On Windows process.env is case-insensitive, but its spread copy is not.
  for(const key of ['PATH','HOME','CODEX_HOME','OPENAI_API_KEY']){
    const actualKey=process.platform==='win32'?Object.keys(options.env).find(k=>k.toUpperCase()===key)??key:key;
    assert.ok(options.env[actualKey]===process.env[key],`RPC launcher dropped env key ${key}`);
  }
  assert.equal(await capture(process.execPath,['-p','process.env.WARP_WORKER'],{env:options.env}), '1\n');
  assert.equal(process.env.WARP_WORKER,'0');
});

test('通道 A 启动清除桌面会话环境但保留用户配置和 API 密钥',async t=>{
  const desktop={CODEX_WINDOWS_REGISTERED_CORE:'占位',CODEX_THREAD_ID:'线程',CODEX_SESSION_ID:'会话',
    CODEX_TOOL_CALL_ID:'调用',CODEX_CI:'1',CODEX_SHELL:'shell',CODEX_PERMISSION_PROFILE:'继承配置',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE:'desktop',CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY:'identity',
    CODEX_APP_TOOLS_PIPE_PATH:'pipe',CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY:'package'};
  const prior=process.env.CODEX_SESSION_ID;
  process.env.CODEX_SESSION_ID='父进程会话';
  t.after(()=>{if(prior===undefined)delete process.env.CODEX_SESSION_ID;else process.env.CODEX_SESSION_ID=prior;});
  let env;
  const start=(_bin,_args,opts)=>{env=opts.env;throw Error('测试启动边界');};
  const {CODEX_SESSION_ID:_,CODEX_WINDOWS_REGISTERED_CORE:registeredCore,...overrides}=desktop;
  const platform=Object.getOwnPropertyDescriptor(process,'platform');
  try{
    for(const value of ['win32','linux']){
      Object.defineProperty(process,'platform',{...platform,value});
      await assert.rejects(RpcClient.open('fixture',{start,env:{...overrides,CODEX_WINDOWS_REGISTERED_CORE:registeredCore,codex_windows_registered_core:'小写变量',CODEX_HOME:'自定义目录',CODEX_DESKTOP_API_KEY:'占位',OPENAI_API_KEY:'占位'}}),/测试启动边界/);
      for(const key of Object.keys(desktop))assert.equal(env[key],undefined,key);
      assert.equal(env.codex_windows_registered_core,value==='win32'?undefined:'小写变量');
      assert.equal(env.CODEX_HOME,'自定义目录');assert.equal(env.CODEX_DESKTOP_API_KEY,'占位');assert.equal(env.OPENAI_API_KEY,'占位');
      assert.equal(env.WARP_WORKER,'1');assert.equal(process.env.CODEX_SESSION_ID,'父进程会话');
    }
  }finally{Object.defineProperty(process,'platform',platform)}
});

test('worker PID ancestor fence blocks recursive MCP dispatch even when WARP_WORKER env is stripped', async t => {
  const {dir} = await fixture(t);
  const {registerWorkerPid,unregisterWorkerPid,isInsideWarpWorker,getAncestorPids} = await import('../../core/worker-guard.mjs');
  const selfAncestors = await getAncestorPids(process.pid);
  if (process.ppid > 0) assert.ok(selfAncestors.has(process.ppid));
  const alive = p => p === 999991 || p === process.pid;
  await registerWorkerPid(dir, 999991, {agent:'codex', alive});
  assert.equal(await isInsideWarpWorker(dir, {env:{}, pid:5000, ppid:5001, ancestors: async () => new Set([5001, 999991]), alive}), true);
  assert.equal(await isInsideWarpWorker(dir, {env:{}, pid:5000, ppid:5001, ancestors: async () => new Set([5001, 42]), alive}), false);
  // A reused worker PID whose registering MCP process is gone no longer fences dispatch.
  assert.equal(await isInsideWarpWorker(dir, {env:{}, pid:5000, ppid:5001, ancestors: async () => new Set([5001, 999991]), alive: p => p === 999991}), false);
  await unregisterWorkerPid(dir, 999991);
  assert.equal(await isInsideWarpWorker(dir, {env:{}, pid:5000, ppid:5001, ancestors: async () => new Set([5001, 999991]), alive}), false);
  // End-to-end MCP guard with WARP_WORKER unset and process.ppid registered as active worker
  if (process.ppid > 0) {
    const original = process.env.WARP_WORKER;
    delete process.env.WARP_WORKER;
    t.after(() => { if (original === undefined) delete process.env.WARP_WORKER; else process.env.WARP_WORKER = original; });
    await registerWorkerPid(dir, process.ppid, {agent:'codex'});
    const rt = await createMcpRuntime({config:{stateHome:dir},configDir:dir});
    await assert.rejects(rt.callTool('codex_worker_run',{prompt:'hi'}),/禁止递归派发外部任务/);
    await unregisterWorkerPid(dir, process.ppid);
  }
});

test('auto-detection distinguishes Codex UserPromptSubmit payloads from Claude without --host', async t => {
  const {dir, invoke} = await fixture(t);
  for (const payload of [
    {hook_event_name:'UserPromptSubmit',session_id:'cx-1',turn_id:'t-1',prompt,cwd:dir},
    {hook_event_name:'UserPromptSubmit',session_id:'cx-2',model:'gpt-6.2',prompt,cwd:dir},
    {hook_event_name:'UserPromptSubmit',session_id:'cx-3',transcript_path:'C:\\Users\\u\\.codex\\sessions\\s.jsonl',prompt,cwd:dir},
  ]) {
    const out = JSON.parse(invoke([], payload));
    const text = out.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(text,/AskUserQuestion/);
    assert.match(text,/mcp__codex-dual-bridge__agent_orchestrate/);
  }
});

test('worker MCP denies dispatch before validation and keeps read-only calls available', async t => {
  const {dir} = await fixture(t);
  const rt = await createMcpRuntime({config:{stateHome:dir},configDir:dir});
  const original = process.env.WARP_WORKER;
  try {
    process.env.WARP_WORKER='1';
    for (const [name,action] of [['codex_worker_run'],['agent_orchestrate','dispatch_agent'],...['send','task','retry'].map(a=>['codex_desktop',a])]) {
      await assert.rejects(rt.callTool(name,{action}),{message:'WARP worker 子进程（WARP_WORKER=1）禁止递归派发外部任务'});
    }
    assert.deepEqual(await rt.callTool('codex_desktop',{action:'bindings'}),{selectedThreadId:null,threads:{}});
    assert.ok(await rt.callTool('agent_orchestrate',{action:'get_pipeline'}));
  } finally { if(original===undefined)delete process.env.WARP_WORKER;else process.env.WARP_WORKER=original; }
});
