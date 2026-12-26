import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpRuntime } from '../../hosts/mcp-server.mjs';
import { worktreeGit } from '../../core/worktree.mjs';
import { createConsoleServer } from '../../hosts/web-console/server.mjs';

const stages = [{ slot: 'plan', agent: 'codex' }, { slot: 'code', agent: 'codex' }];
async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'v2-console-'));
  const configDir = join(home, 'cfg');
  const runtime = await createMcpRuntime({ configDir, config: { stateHome: home, telemetryHome: home },copyClipboard:options.copyClipboard });
  const original = runtime.callTool;
  const calls = [];
  runtime.callTool = async (name, args) => {
    calls.push([name, args.action]);
    if (args.action === 'health') return { node: { supported: true }, note: 'Bearer sample-secret' };
    if (args.action === 'quota') {
      if (!options.quota) throw Error('Codex CLI offline');
      return { quota: options.quota };
    }
    return original(name, args);
  };
  const app = createConsoleServer({ runtime });
  await app.start();
  t.after(async () => { await app.stop(); await rm(home, {recursive:true,force:true,maxRetries:10,retryDelay:50}); });
  const origin = new URL(app.url).origin;
  const headers = { Connection:'close', Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
  const req = (path, body) => fetch(origin + '/api/' + path, { headers, method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) });
  const ok = async (path, body) => { const r = await req(path, body); const data = await r.json(); assert.equal(r.status, 200, JSON.stringify(data)); return data; };
  return { origin, app, headers, req, ok, configDir, calls };
}

test('系统分配 Fetch 禁用端口时关闭并重试，连续命中时有上限',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-web-port-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const runtime=await createMcpRuntime({configDir:join(home,'config'),config:{stateHome:home,telemetryHome:home}});
  for(const alwaysBad of [false,true]){
    const app=createConsoleServer({runtime});
    const {listen,address,close}=app.server;
    let starts=0,closes=0;
    t.mock.method(app.server,'listen',function(...args){starts++;return listen.apply(this,args);});
    t.mock.method(app.server,'address',function(){
      const addr=address.call(this);
      return addr&&(alwaysBad||starts===1)?{...addr,port:6000}:addr;
    });
    t.mock.method(app.server,'close',function(...args){closes++;return close.apply(this,args);});
    try{
      if(alwaysBad){
        await assert.rejects(app.start(),/可用端口/);
        assert.equal(starts,8);assert.equal(closes,starts);assert.equal(app.server.listening,false);
      }else{
        await app.start();
        assert(starts>=2);assert.equal(closes,starts-1);assert.notEqual(new URL(app.url).port,'6000');
      }
    }finally{await app.stop();}
  }
});

test('loopback-only listener and token-gated single-file bootstrap', async t => {
  assert.throws(() => createConsoleServer({ host: '0.0.0.0' }));
  const { app, origin } = await fixture(t);
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.equal((await fetch(origin)).status, 401);
  const r = await fetch(origin + '/?token=' + app.token);
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
  assert.doesNotMatch(r.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
  const html = await r.text();
  for (const tab of ['流程阵型调控台', '自定义 Prompt 实验室', '交接黑板 &amp; 监控复盘']) assert.ok(html.includes(tab));
  assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)=/i);
});

test('every API requires Bearer even when the URL has the launch token', async t => {
  const { origin, app, calls } = await fixture(t);
  for (const path of ['state','quota','pipeline','dry-run','prompt/preview','prompt/save','prompt/reset','handoff/publish','handoff/claim','handoff/complete','unknown']) {
    for (const headers of [{}, { Authorization: 'Bearer incorrect' }]) {
      const method = ['state','quota'].includes(path) ? 'GET' : 'POST';
      assert.equal((await fetch(`${origin}/api/${path}?token=${app.token}`, { headers, method })).status, 401);
    }
  }
  assert.deepEqual(calls, []);
});

test('state aggregates V1 records and coalesces cached, redacted health', async t => {
  const { ok, calls } = await fixture(t);
  const [s] = await Promise.all([ok('state'), ok('state')]); await ok('state');
  assert.equal(s.pipeline.defaultPreset,'p1'); assert.ok(s.pipelineSource); assert.deepEqual(s.handoffCards, []);
  assert.equal(s.weeklyReview.runs, 0); assert.equal(s.health.node.supported, true);
  assert.ok(!s.health.note.includes('sample-secret')); assert.equal(calls.filter(([,a]) => a === 'health').length, 1);
});

test('pipeline changes persist; invalid ownership, policy and stage counts leave it untouched', async t => {
  const { ok, req, configDir } = await fixture(t);
  await ok('pipeline', { preset: 'p2', trustLevel: 'L3', maxReviewRounds: 1, stages });
  const file = join(configDir,'pipeline.json'); const saved = await readFile(file,'utf8');
  assert.deepEqual(JSON.parse(saved).presets.p2, stages); assert.equal(JSON.parse(saved).defaultPreset,'p2');
  assert.equal((await ok('state')).pipeline.trustLevel,'L3');
  for (const bad of [{ stages: Array(7).fill(stages[0]) }, { stages: [{...stages[0],owned_paths:['src']},{...stages[1],agent:'dsh',owned_paths:['src/a']}] }, {trustLevel:'L9'}, {maxReviewRounds:0}, {preset:'constructor'}]) assert.equal((await req('pipeline', bad)).status, 400);
  assert.equal(await readFile(file,'utf8'),saved);
});

test('dry-run folds the unsaved draft and compiles it without dispatch', async t => {
  const { ok, calls } = await fixture(t); const d = await ok('dry-run', { stages, prompt:'小目标' });
  assert.equal(d.foldedGroupCount, 1); assert.deepEqual(d.groups[0].slots,['plan','code']); assert.match(d.groups[0].prompt,/小目标/);
  assert.ok(!calls.some(([,a]) => a === 'dispatch_agent'));
});

test('prompt drafts, append/override validation, persisted preview and reset', async t => {
  const { ok, req } = await fixture(t); const key = {agent:'claude',slot:'review'};
  const base = await ok('prompt/preview', key);
  const draft = { ...key, mode:'append',templateText:'中文意见\n'.repeat(31) };
  const preview = await ok('prompt/preview', draft); assert.match(preview.prompt,/中文意见/); assert.ok(preview.warnings.length);
  assert.equal((await ok('prompt/preview',key)).prompt, base.prompt);
  assert.equal((await ok('prompt/save',draft)).saved,true);
  assert.equal((await req('prompt/save',{...draft,mode:'override'})).status,400);
  assert.equal((await ok('prompt/preview',key)).prompt, preview.prompt);
  await ok('prompt/save',{...key,mode:'override',templateText:'只做 {{goal}}'});
  const overridden = await ok('prompt/preview',{...key,prompt:'复核'}); assert.match(overridden.prompt,/只做 复核/); assert.ok(overridden.prompt.length < base.prompt.length);
  await ok('prompt/reset',key); assert.equal((await ok('prompt/preview',key)).prompt,base.prompt);
});

test('handoff publish, claim and complete are reflected on the board', async t => {
  const { ok, req } = await fixture(t);
  const card = {goal:'交付',decisions_and_rejections:['保留 V1'],anchors:['README.md'],blockers:[],next_action:'验收'};
  const {id,status} = await ok('handoff/publish',{card}); assert.equal(status,'ready_for_handoff');
  assert.equal((await ok('handoff/claim',{cardId:id,actor:'reviewer'})).status,'claimed');
  assert.equal((await req('handoff/complete',{cardId:id,actor:'other'})).status,400);
  assert.equal((await ok('handoff/complete',{cardId:id,actor:'reviewer'})).status,'completed');
  assert.equal((await ok('state')).handoffCards[0].status,'completed');
});

test('quota is best effort, without dispatching work', async t => {
  const {ok} = await fixture(t); const unavailable = await ok('quota'); assert.equal(unavailable.available,false); assert.ok(unavailable.reason);
  const quota = {rateLimits:{primary:{windowDurationMins:300,usedPercent:18},secondary:{windowDurationMins:10080,usedPercent:11}}};
  const online = await fixture(t,{quota}); assert.deepEqual((await online.ok('quota')).quota,quota);
});

test('body size, JSON parsing and action allowlist fail closed',async t => {
  const { origin, headers, req, calls } = await fixture(t);
  assert.equal((await fetch(origin+'/api/prompt/save',{method:'POST',headers,body:'{'})).status,400);
  assert.equal((await req('prompt/save',{templateText:'界'.repeat(90000)})).status,413);
  assert.equal((await req('dry-run',{action:'dispatch_agent'})).status,400);
  assert.ok(!calls.length);
});

test('agent-wide and execute-slot templates remain independently editable', async t => {
  const {ok} = await fixture(t); const common = {agent:'codex'}, scoped = {...common, slot:'execute'};
  await ok('prompt/save',{...common,templateText:'GENERAL {{goal}}',mode:'override'});
  await ok('prompt/save',{...scoped,templateText:'EXECUTE',mode:'append'});
  assert.equal((await ok('prompt/preview',common)).templateText,'GENERAL {{goal}}');
  assert.equal((await ok('prompt/preview',scoped)).templateText,'EXECUTE');
  const d=await ok('dry-run',{stages,prompt:'check'}); assert.match(d.groups[0].prompt,/GENERAL check/);
  assert.doesNotMatch(d.groups[0].prompt,/EXECUTE/);
});

test('health snapshot expires after 15 seconds, reads before expiry reuse it', async t => {
  const {ok,calls} = await fixture(t); let time=Date.now(); t.mock.method(Date,'now',()=>time);
  await ok('state'); time+=14999; await ok('state'); assert.equal(calls.filter(([,a])=>a==='health').length,1);
  time++; await ok('state'); assert.equal(calls.filter(([,a])=>a==='health').length,2);
});

test('cross-origin API and oversized streamed JSON are rejected before dispatch', async t => {
  const {origin,headers,calls} = await fixture(t);
  assert.equal((await fetch(origin+'/api/state',{headers:{...headers,Origin:'http://example.invalid'}})).status,403);
  async function* chunks(){for(let i=0;i<10;i++)yield Buffer.alloc(32000,32)}
  // The server answers 413 and closes; on Windows the client may see the reset before the status.
  let status;
  try { status=(await fetch(origin+'/api/pipeline',{method:'POST',headers,body:chunks(),duplex:'half'})).status; }
  catch (e) { status=e.cause?.code; }
  assert.ok([413,'ECONNRESET','EPIPE'].includes(status),String(status)); assert.deepEqual(calls,[]);
});

test('V2C web state and workflow routes share saved policy without changing legacy topology',async t=>{
  const {ok}=await fixture(t);const before=await ok('state');assert.equal(before.workflow.activePreset,'daily');
  assert.ok(before.modelCatalog.codex.models.length);
  await ok('workflow',{workflow:{activePreset:'triple_parallel'},trustLevel:'L3'});
  const plan=await ok('workflow/dry-run',{goal:'检查并行提案'});assert.equal(plan.phases[1].advisors.length,2);
  const after=await ok('state');assert.equal(after.workflow.activePreset,'triple_parallel');assert.deepEqual(after.pipeline.presets,before.pipeline.presets);
});
test('工作台 HTTP 路由读取和保存所选项目，省略路径时仍读取全局',async t=>{
  const {ok,configDir}=await fixture(t);
  const repoPath=join(configDir,'项目 含空格');
  await mkdir(repoPath,{recursive:true});
  await worktreeGit(repoPath,['init','-q']);
  const query=new URLSearchParams({repoPath});
  await ok('workflow',{repoPath,trustLevel:'L1',workflow:{collabAdvice:{level:0}}});
  const scoped=await ok('state?'+query);
  assert.equal(scoped.pipeline.trustLevel,'L1');
  assert.deepEqual(scoped.workflowOverride,{collabAdvice:{level:0}});
  assert.equal((await ok('workflow/dry-run',{repoPath,goal:'彩排项目'})).trustLevel,'L1');
  assert.equal((await ok('state')).pipeline.trustLevel,'L2');
  const {projects}=await ok('project/list');
  assert.deepEqual(projects.map(p=>[p.label,p.activeRuns]),[['项目 含空格',0]]);
});

test('Web 窗口拒绝过期项目快照，保留另一窗口的覆盖',async t=>{
  const {ok,req,configDir}=await fixture(t);
  const repoPath=join(configDir,'并发项目');
  await mkdir(repoPath,{recursive:true});
  await worktreeGit(repoPath,['init','-q']);
  const path='state?'+new URLSearchParams({repoPath});
  await ok('workflow',{repoPath,workflow:{collabAdvice:{level:0}}});
  const a=await ok(path),b=await ok(path);
  await ok('workflow',{repoPath,expectedOverride:b.projectOverride,workflow:{collabAdvice:{level:4}}});
  const stale=await req('workflow',{repoPath,expectedOverride:a.projectOverride,workflow:{collabAdvice:{level:0}},trustLevel:'L1'});
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).error,'项目设置已被其他窗口修改，请刷新后再保存');
  assert.deepEqual((await ok(path)).projectOverride,{workflow:{collabAdvice:{level:4}}});
});

test('web usage endpoint returns a bounded read-only report',async t=>{
 const {ok,req}=await fixture(t),r=await ok('usage/query',{range:'30d',app:'all'});
 assert.equal(r.buckets.length,30);assert.equal(r.totalRequests,0);assert.equal((await req('usage/query',{app:'invalid'})).status,400);
});


test('Web clipboard is authenticated, bounded, and preserves literal text without echoing it',async t=>{
  const written=[];
  const {req,ok,origin}=await fixture(t,{copyClipboard:async text=>{written.push(text);return true}});
  const text='/goal 确认 Bearer sample-secret';
  const unauthenticated=await fetch(origin+'/api/copy/clipboard',{method:'POST',body:JSON.stringify({text})});
  assert.equal(unauthenticated.status,401);
  assert.equal((await req('copy/clipboard',{text:'x'.repeat(16385)})).status,400);
  assert.deepEqual(await ok('copy/clipboard',{text}),{copied:true});
  assert.deepEqual(written,[text]);
});

test('Web state advertises only operations served by HTTP', async t => {
  const {ok, req} = await fixture(t);
  const {capabilities} = await ok('state');
  for (const op of ['workflow_run_poll','usage_query','model_catalog','connectivity_probe','save_custom_model','handoff_ai_draft']) assert.ok(capabilities.includes(op),op);
  for (const op of ['collab_advice_latest','collab_restore','collab_dismiss','collab_lexicon_get','collab_lexicon_update','collab_lexicon_reset','install_git_hook','git_hook_status','route_check','read_diff','cancel_job']) {
    assert.ok(!capabilities.includes(op),op);
    assert.equal((await req(op.replace('_','/'),{})).status,404,op);
  }
});

test('Web artifact is a standalone shared UI authorized by exact CSP hashes', async t => {
  const {origin, app} = await fixture(t);
  const r = await fetch(`${origin}/?token=${app.token}`);
  const html = await r.text(), policy = r.headers.get('content-security-policy');
  const {createHash} = await import('node:crypto');
  assert.ok(Buffer.byteLength(await readFile(new URL('../../hosts/web-console/index.html',import.meta.url))) < 2**20);
  for (const tag of ['style','script']) {
    assert.equal([...html.matchAll(new RegExp(`<${tag}\\b`,'gi'))].length,1);
    const [,content] = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    assert.ok(policy.includes(`${tag}-src 'sha256-${createHash('sha256').update(content).digest('base64')}'`));
  }
  assert.doesNotMatch(html,/unsafe-inline|unsafe-eval|innerHTML|<[^>]+\s(?:src|href)\s*=|@modelcontextprotocol\/ext-apps|<meta[^>]+content-security-policy/i);
  for (const label of ['独立 Web 控制台暂不提供工作树 Diff','不连接宿主进程内存任务','工作流历史','最多调用 1 次外部模型（不自动跨代理重试）','工具健康 · 本地只读刷新','连通测试 · 外发固定词']) assert.ok(html.includes(label),label);
});

test('new Web API routes enforce Bearer auth, input validation and result contracts', async t => {
  const {origin,ok,req} = await fixture(t);
  for (const path of ['workflow/run_poll','workflow/run_list','model/catalog','save/custom_model','history/query']) {
    assert.equal((await fetch(`${origin}/api/${path}`,{method:'POST'})).status,401,path);
    assert.equal((await req(path,{unexpected:true})).status,400,path);
  }
  assert.equal((await ok('workflow/run_poll',{})).activeRunId,null);
  assert.deepEqual((await ok('workflow/run_list',{limit:2})).runs,[]);
  assert.deepEqual((await ok('history/query',{pageSize:3})).rows,[]);
  assert.equal((await req('model/catalog',{refresh:1})).status,400);
  assert.equal((await req('history/query',{pageSize:51})).status,400);
  assert.ok((await ok('save/custom_model',{agent:'codex',model:'m2-custom'})).customModels.codex.includes('m2-custom'));
  assert.ok((await ok('model/catalog',{refresh:false})).modelCatalog.codex.models.includes('m2-custom'));
});

test('Web server imports and serves its artifact without runtime npm dependencies', async t => {
  const home=await mkdtemp(join(tmpdir(),'web-console-import-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const {execFileSync} = await import('node:child_process');
  const guard = `import {registerHooks} from 'node:module'; registerHooks({resolve(s,c,next){if(!/^(?:node:|file:|\\.{1,2}\\/)/.test(s)) throw Error('Unexpected runtime import: '+s);return next(s,c)}});`;
  const code = `import {createConsoleServer} from './hosts/web-console/server.mjs';
    import {createMcpRuntime} from './hosts/mcp-server.mjs';
    const runtime=await createMcpRuntime({configDir:${JSON.stringify(home)},config:${JSON.stringify({stateHome:home,telemetryHome:home})}});
    const app=createConsoleServer({runtime,hostName:'codex'}); await app.start();
    if(runtime.hostClient.kind!=='codex')throw Error('Wrong host');
    try { const r=await fetch(app.url+'?token='+app.token); if(!r.ok||!(await r.text()).includes('Prompt 实验室'))throw Error('Missing console'); } finally {await app.stop();}`;
  execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(guard),'--input-type=module','-e',code],{cwd:new URL('../../',import.meta.url)});
});


test('run lookups hash the original conversation ID but never echo it or accept the launch token', async t => {
  const {app,configDir,ok,req} = await fixture(t);
  const {startWorkflowRun} = await import('../../core/workflow-run.mjs');
  const home=join(configDir,'..'), a='sk-test-conversation-alpha', b='sk-test-conversation-beta';
  const first=await startWorkflowRun(home,{conversationId:a,goal:'first'});
  await startWorkflowRun(home,{conversationId:b,goal:'second'});
  for (const path of ['workflow/run_poll','workflow/run_list']) {
    const result=await ok(path,{conversationId:a});
    assert.equal((result.run??result.runs[0]).runId,first.runId);
    assert.ok(!JSON.stringify(result).includes(a));
    assert.equal((await req(path,{conversationId:app.token})).status,400);
  }
});
