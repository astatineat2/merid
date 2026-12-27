import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunLedger} from '../../core/run-ledger.mjs';
import {limitRequests} from '../../hosts/mcp-app/src/limit.js';
import {fmtDuration} from '../../hosts/mcp-app/src/ui.js';
import {createMcpRuntime, handleJsonRpc} from '../../hosts/mcp-server.mjs';

const uri='ui://codex-dual-bridge/console.html', mime='text/html;profile=mcp-app';
const secret='sk-shouldNeverLeak';
async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'v2b-')); t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  let checks=0, cancels=[];
  const job={jobId:'job',scope:'owner',status:'running',prompt:'构建后台接口 '+secret,slot:'backend',model:'gpt-6.2-astra',started:Date.now()-5000};
  const worker=agent=>({jobs:{rows:new Map([['job',{...job}]])},cancel:(...args)=>{cancels.push([agent,...args]);return {requested:true}},quota:()=>{throw Error('no quota')}});
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{codex:worker('codex'),dsh:worker('dsh'),claude:worker('claude')}});
  const original=rt.callTool; rt.callTool=(name,args)=>args.action==='health'?(checks++,{node:{supported:true},message:secret}):original(name,args);
  const rpc=async(method,params={})=>await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method,params});
  const raw=async(name,args={})=>(await rpc('tools/call',{name,arguments:args})).result;
  const call=async(name,args)=>{const r=await raw(name,args);assert.equal(r.isError,false,JSON.stringify(r.content));assert.ok(!JSON.stringify(r).includes(secret));return r.structuredContent};
  const action=(action,params={})=>call('app_console_action',{action,...params});
  return {rpc,call,raw,action,home,cancels,rt,checks:()=>checks};
}
test('MCP advertises a local reloadable UI resource and both native entrypoints',async t=>{
  const {rpc,home}=await setup(t);
  assert.deepEqual((await rpc('initialize')).result.capabilities.resources,{});
  const [r]=(await rpc('resources/list')).result.resources;
  assert.deepEqual([r.uri,r.name,r.mimeType,r._meta.ui.prefersBorder],[uri,'经纬 · Merid',mime,false]);
  const read=async()=>(await rpc('resources/read',{uri})).result.contents[0]; const html=await read();
  assert.equal(html.uri,uri); assert.equal(html.mimeType,mime);assert.equal(html._meta.ui.prefersBorder,false);
  assert.ok(Buffer.byteLength(html.text)<2**20);assert.match(html.text,/Prompt 实验室/); assert.doesNotMatch(html.text,/<(?:script|link)\b[^>]*\s(?:src|href)=/i);
  const prev=process.env.CODEX_DUAL_BRIDGE_APP_HTML; t.after(()=>{if(prev===undefined)delete process.env.CODEX_DUAL_BRIDGE_APP_HTML;else process.env.CODEX_DUAL_BRIDGE_APP_HTML=prev});
  process.env.CODEX_DUAL_BRIDGE_APP_HTML=join(home,'custom.html');
  for(const text of ['first','second']){await writeFile(process.env.CODEX_DUAL_BRIDGE_APP_HTML,text);assert.equal((await read()).text,text)}
  assert.ok((await rpc('resources/read',{uri:'file:///not-allowed'})).error);
  const tools=(await rpc('tools/list')).result.tools;const meta=name=>tools.find(x=>x.name===name)._meta;
  for(const tool of tools)assert.match(`mcp_codex-dual-bridge_codex-dual-bridge_${tool.name}`,/^[a-zA-Z0-9_-]{1,64}$/);
  assert.equal(meta('open_console').ui.resourceUri,uri);assert.deepEqual(meta('open_console')['com.google.antigravity/ui'].entrypoints.map(e=>e.type),['aux_pane','global']);
  for(const name of ['app_console_state','app_console_action'])assert.deepEqual(meta(name).ui.visibility,['app']);
});
test('connectivity probe uses workflow defaults and UI overrides, but only verifies a reported model locally',async t=>{
  const {rt,action,home,rpc}=await setup(t),ledger=new RunLedger(home);
  const names=['codex','claude','dsh'];
  const tools=(await rpc('tools/list')).result.tools;
  for(const name of ['app_console_action','agent_orchestrate']){
    const schema=tools.find(t=>t.name===name).inputSchema.properties.models;
    assert.equal(schema.type,'object');assert.equal(schema.additionalProperties,false);
    for(const agent of names)assert.equal(schema.properties[agent].type,'string');
  }
  await action('update_workflow',{workflow:{lanes:{advisor1:{agent:'claude',model:'claude-opus-5-5'},advisor2:{agent:'claude',model:'ignored'},builder:{agent:'codex',model:'auto'}},nodes:{backend:{overrideModel:'gpt-selected'}},delivery:{review:{agent:'dsh',model:'review-selected'}}}});
  const calls={},observed={claude:'relay-model'};
  let liveCalls=0;rt.adapters.codex.models=()=>{liveCalls++;return []};
  for(const agent of names)rt.adapters[agent].run=async (_scope,{model})=>{
    calls[agent]=model;
    await ledger.append('probe-'+agent,{type:'stage',agent,status:'answered',model,observedModel:observed[agent]});
    return {status:'answered',answer:'WARP-OK',observedModel:observed[agent]};
  };
  const version=(catalog,agent,id)=>catalog[agent].families.flatMap(f=>f.versions).find(v=>v.id===id);
  await ledger.append('alias-only',{type:'stage',agent:'claude',model:'sonnet'});
  const before=await action('model_catalog');
  assert.notEqual(before.modelCatalog.claude.entries.find(e=>e.id==='sonnet').source,'observed');
  assert.equal(version(before.modelCatalog,'claude','claude-sonnet-5-5').trust,'reference');
  const saved=await action('connectivity_probe',{agents:['claude','dsh']});
  assert.deepEqual(calls,{claude:'claude-opus-5-5',dsh:'review-selected'});
  assert.notEqual(version(saved.modelCatalog,'dsh','review-selected').trust,'verified');
  assert.equal(saved.modelCatalog.dsh.entries.find(e=>e.id==='review-selected').lastCall.observedModel,null);
  const {modelCatalog}=await action('connectivity_probe',{models:{claude:'claude-sonnet-5-5',dsh:'auto'}});
  assert.deepEqual(calls,{claude:'claude-sonnet-5-5',dsh:undefined,codex:'gpt-selected'});
  assert.notEqual(version(modelCatalog,'claude','claude-sonnet-5-5').trust,'verified');
  assert.equal(version(modelCatalog,'claude','relay-model').trust,'verified');
  const call=modelCatalog.claude.entries.find(e=>e.id==='claude-sonnet-5-5').lastCall;
  assert.equal(call.requestedModel,'claude-sonnet-5-5');
  assert.equal(call.observedModel,'relay-model');
  assert.equal(liveCalls,1);
  rt.adapters.claude.run=()=>({status:'failed'});
  const failed=await action('connectivity_probe',{agents:['claude']});
  assert.equal(failed.results.claude.ok,false);
  assert.ok(failed.modelCatalog.claude);
  assert.equal(liveCalls,1);
});

test('empty launcher and app snapshot: compact, redacted, cached health, recent worktrees and no quota polling',async t=>{
  const {raw,call,checks,rt}=await setup(t);
  let quotaCalls=0;rt.adapters.codex.quota=()=>{quotaCalls++;throw Error('should not poll quota')};
  const r=await raw('open_console');assert.equal(r.isError,false);assert.ok(r.content[0].text.length<200);assert.equal(r.structuredContent.tab,'pipeline');
  const state=await call('app_console_state',{});for(const k of ['pipeline','pipelineSource','handoffCards','weeklyReview','activeJobs','diffPreview','health','recentWorktrees'])assert.ok(k in state);
  assert.equal(state.quota,undefined);assert.equal(quotaCalls,0);
  assert.deepEqual(state.activeJobs.map(j=>j.agent).sort(),['claude','codex','dsh']);assert.equal(checks(),1);
  for(const j of state.activeJobs){assert.match(j.title,/构建后台接口 \[REDACTED\]/);assert.equal(j.slot,'backend');assert.equal(j.model,'gpt-6.2-astra');assert.equal(typeof j.startedAt,'number');}
});
test('panel can persist pipelines, preview unsaved templates, save and reset them',async t=>{
  const {action}=await setup(t);assert.equal((await action('update_pipeline',{preset:'p2',trustLevel:'L1'})).pipeline.trustLevel,'L1');assert.equal((await action('dry_run',{preset:'p3'})).stageCount,6);
  const key={agent:'codex',slot:'backend'},draft={...key,templateText:'draft {{goal}} '+secret,mode:'override'};
  assert.match((await action('prompt_preview',{...draft,prompt:'hello'})).prompt,/draft hello/);
  assert.equal((await action('prompt_save',draft)).saved,true);assert.equal((await action('prompt_preview',key)).mode,'override');
  assert.equal((await action('prompt_reset',key)).reset,true);assert.doesNotMatch((await action('prompt_preview',key)).prompt,/draft/);
});
test('panel handoff card lifecycle',async t=>{
  const {action}=await setup(t);const {id}=await action('handoff_publish',{card:{goal:secret,decisions_and_rejections:[],anchors:[],blockers:[],next_action:'verify'}});
  assert.equal((await action('handoff_claim',{cardId:id})).status,'claimed');assert.equal((await action('handoff_complete',{cardId:id})).status,'completed');
});
test('panel reads diff including untracked files and reports invalid paths',async t=>{
  const {home,action,call,raw}=await setup(t);const repo=join(home,'repo');// Seed a disposable HEAD without cloning the checkout or invoking commit hooks.
  execFileSync('git',['init','-q',repo]);
  const git=(args,input)=>execFileSync('git',['-C',repo,...args],{input,encoding:'utf8'}).trim();
  const tree=git(['mktree'],'');const author='Fixture <test@invalid> 0 +0000';
  const head=git(['hash-object','-t','commit','-w','--stdin'],`tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`);
  git(['update-ref','HEAD',head]);
  await writeFile(join(repo,'README.md'),'changed');git(['add','README.md']);await writeFile(join(repo,secret),'new');
  const diff=await action('read_diff',{worktreePath:repo});assert.match(diff.diffStat,/README/);assert.ok(diff.changedPaths.includes('[REDACTED]'));assert.deepEqual((await call('app_console_state',{worktreePath:repo})).diffPreview,diff);
  assert.equal((await raw('app_console_action',{action:'read_diff',worktreePath:home})).isError,true);
});
test('emergency stop routes only to the selected scoped worker',async t=>{
  const {action,raw,cancels,rt}=await setup(t);
  for(const agent of ['codex','claude','dsh'])assert.equal((await action('cancel_job',{agent,scope:'owner',jobId:'job'})).requested,true);
  assert.deepEqual(cancels,['codex','claude','dsh'].map(agent=>[agent,'owner','job']));
  assert.equal((await raw('app_console_action',{action:'cancel_job',agent:'codex',scope:'other',jobId:'job'})).isError,true);
  rt.adapters.codex.jobs.rows.get('job').status='answered';
  assert.equal((await raw('app_console_action',{action:'cancel_job',agent:'codex',scope:'owner',jobId:'job'})).isError,true);
  assert.equal(cancels.length,3);
  await rt.adapters.desktop.store.put({id:'task-1',scope:'desk',status:'running',turnId:'turn',cancelSupported:true});
  t.mock.method(rt.adapters.desktop,'cancel',async(scope,id)=>({scope,id}));assert.deepEqual(await action('cancel_job',{agent:'codex_desktop',scope:'desk',jobId:'task-1'}),{scope:'desk',id:'task-1'});
  assert.equal((await raw('app_console_action',{action:'cancel_job',agent:'codex',jobId:'missing',scope:'owner'})).isError,true);
  assert.equal((await raw('app_console_action',{action:'dispatch_agent'})).isError,true);
});

test('panel tool queue never exceeds two active calls and releases slots on errors',async()=>{
  let active=0,peak=0;const order=[];
  const limited=limitRequests(async i=>{
    order.push(i);peak=Math.max(peak,++active);await new Promise(resolve=>setImmediate(resolve));active--;
    if(i===1)throw Error('request rejected');return i;
  },2);
  const results=await Promise.allSettled([0,1,2,3,4].map(i=>limited(i)));
  assert.equal(peak,2);assert.deepEqual(order,[0,1,2,3,4]);assert.deepEqual(results.map(x=>x.status),['fulfilled','rejected','fulfilled','fulfilled','fulfilled']);
});

test('stdio server serves the packaged app and telemetry without npm dependencies or stdout noise',async t=>{
  const home=await mkdtemp(join(tmpdir(),'stdio-usage-'));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const guard=`import {registerHooks} from 'node:module'; registerHooks({resolve(s,c,next){if(!/^(?:node:|file:|\\.{1,2}\\/)/.test(s)) throw Error('Unexpected runtime import: '+s);return next(s,c)}});`;
  const resourceRequest=JSON.stringify({jsonrpc:'2.0',id:9,method:'resources/read',params:{uri}})+'\n';
  const input=resourceRequest+JSON.stringify({jsonrpc:'2.0',id:10,method:'tools/call',params:{name:'app_console_action',arguments:{action:'usage_query'}}})+'\n';
  const stdout=execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(guard),'--input-type=module','-e',
    `import {createMcpRuntime,startStdioServer} from './hosts/mcp-server.mjs'; startStdioServer(await createMcpRuntime({configDir:${JSON.stringify(home)},config:${JSON.stringify({stateHome:home,telemetryHome:home})}}));`],
    {cwd:new URL('../../',import.meta.url),input,encoding:'utf8',maxBuffer:2**21});
  const frames=stdout.trim().split('\n').map(line=>JSON.parse(line));assert.equal(frames.length,2);assert.equal(frames.find(f=>f.id===10).result.structuredContent.totalRequests,0);
  const [r]=frames.find(f=>f.id===9).result.contents;assert.equal(r.uri,uri);assert.match(r.text,/<!doctype html>/i);
});

test('workflow actions round trip a legacy configuration and never write or dispatch during preview',async t=>{
  const {home,call,action,raw,rt}=await setup(t);
  const path=join(home,'pipeline.json');const {workflow:ignored,...legacy}=(await call('open_console',{})).pipeline;
  await writeFile(path,JSON.stringify(legacy));
  for(const tool of ['open_console','app_console_state']){
    const s=await call(tool,{});assert.equal(s.workflow.activePreset,'daily');assert.deepEqual(s.modelCatalog.host.models,['auto']);assert.ok(Buffer.byteLength(JSON.stringify(s))<512*1024);
  }
  for(const worker of ['agy','codex','claude','dsh'])rt.adapters[worker].run=assert.fail;
  const draft={activePreset:'supervised_full',nodes:{gate:{title:'自定义拍板'}}};
  const plan=await action('workflow_dry_run',{workflow:draft,goal:'核对 '+secret});assert.match(JSON.stringify(plan.phases),/\[REDACTED\]/);
  assert.deepEqual(JSON.parse(await readFile(path)),legacy);
  const saved=await action('update_workflow',{workflow:draft,trustLevel:'L1',maxReviewRounds:4});assert.equal(saved.path,path);assert.equal(saved.updated,true);
  const disk=JSON.parse(await readFile(path));assert.deepEqual(disk.presets,legacy.presets);assert.equal(disk.defaultPreset,legacy.defaultPreset);assert.deepEqual(disk.workflow,saved.workflow);
  const storedPlan=await call('agent_orchestrate',{action:'workflow_dry_run'});assert.equal(storedPlan.maxReviewRounds,4);assert.equal(storedPlan.phases.find(p=>p.id==='human_gate').node.title,'自定义拍板');
  await action('update_pipeline',{preset:'p3'});assert.deepEqual((await call('app_console_state',{})).workflow,saved.workflow);
  for(const patch of [{trustLevel:'L4'},{maxReviewRounds:null},{workflow:{invalid:true}},{workflow:null}])assert.equal((await raw('app_console_action',{action:'update_workflow',workflow:draft,...patch})).isError,true);
  assert.equal(JSON.parse(await readFile(path)).defaultPreset,'p3');assert.deepEqual(JSON.parse(await readFile(path)).workflow,saved.workflow);
});
test('single-file workflow app contains localized roles and no external assets or HTML assignment',async()=>{
  const html=await readFile(new URL('../../hosts/mcp-app/dist/console.html',import.meta.url),'utf8');
  for(const word of ['日常开发','协同顾问','监督顾问','代码实现','保存工作流','标准开发','L1（每步问你）','L2（拍板与合并问你，默认）','L3（非高危自动推进）','流程彩排','用量统计','历史记录','选择最近工作区','AI 生成草稿','主动建议协同','主动协同顾问','冷却与词库','当前生效触发词','已静音词','重置自动词库','免审改动上限（行）','安装提交钩子','无审查记录','代理连通','连通测试','主控兼任 · 子代理档位','跟随聊天窗口（auto）','刷新模型','自定义输入新型号','搜索型号','历史版本','跟随实现岗位（默认）','workflow_run_poll','编辑节点文案','工作流历史','降级完成','切换设计态','一键急停该外部任务'])assert.ok(html.includes(word));
  assert.ok(!html.includes('通道 A 额度'));
  assert.ok(!html.includes('重型实现'));
  assert.ok(html.indexOf('id="collabBar"')>html.indexOf('<section id="flow">')&&html.indexOf('id="collabBar"')<html.indexOf('<section id="lab"'));
  for(const codes of [[0x6807,0x51c6,0x53cc,0x8111],[0x7b2c,0x4e09,0x5927,0x8111],[0x7ea2,0x961f]])assert.ok(!html.includes(String.fromCodePoint(...codes)));
  assert.ok(Buffer.byteLength(html)<2**20);assert.doesNotMatch(html,/inner\x48TML|<(?:script|link)\b[^>]*\s(?:src|href)=/i);
  assert.match(html,/script-src 'sha256-/);
});

test('simultaneous legacy and swimlane saves preserve both sections',async t=>{
  const {action,call}=await setup(t);
  await Promise.all([action('update_workflow',{workflow:{activePreset:'dual'}}),action('update_pipeline',{preset:'p3'})]);
  const {pipeline}=await call('app_console_state',{});assert.equal(pipeline.defaultPreset,'p3');assert.equal(pipeline.workflow.activePreset,'dual');
});
test('usage and history are paged, redacted app actions; snapshot only previews three',async t=>{
 const {home,rt,action,call,raw,rpc}=await setup(t);const {mkdir}=await import('node:fs/promises');
 for(const agent of ['codex','claude','dsh'])rt.adapters[agent].jobs.rows.clear();
 const dir=join(home,'.claude','projects');await mkdir(dir,{recursive:true});
 const timestamp=new Date().toISOString();const file=join(dir,'run.jsonl');await writeFile(file,[{type:'user',message:{content:'debug '+secret}},{type:'assistant',message:{id:'msg',model:'model '+secret,usage:{output_tokens:1}}}].map(e=>JSON.stringify({...e,sessionId:'external',timestamp})).join('\n')+'\n');
 for(let i=0;i<5;i++)await rt.ledger.append('bridge-'+i,{type:'stage',agent:'dsh',status:'answered',title:secret});
 for(const [name,args] of [['usage_query',{}],['history_query',{showExternalTitles:true}]]){const r=await action(name,{...args,pageSize:2});assert.ok(r.rows.length<=2);assert.ok(Buffer.byteLength(JSON.stringify(r))<=65536);assert.ok((await raw('app_console_action',{action:name,pageSize:51})).isError);assert.ok(!(await rpc('tools/list')).result.tools.some(t=>t.name===name))}
 const masked=(await action('history_query',{agent:'claude'})).rows[0];assert.match(masked.title,/^外部会话/);assert.match((await action('history_query',{agent:'claude',showExternalTitles:true})).rows[0].title,/debug \[REDACTED\]/);
 assert.equal((await call('open_console',{tab:'usage'})).tab,'usage');const s=await call('app_console_state');assert.equal(s.recentHistory.length,3);assert.equal(s.history,undefined);
});
test('fmtDuration formats ms, seconds, minutes and hours cleanly',()=>{
  assert.equal(fmtDuration(null),'—');
  assert.equal(fmtDuration(820),'820ms');
  assert.equal(fmtDuration(56394),'56.4 秒');
  assert.equal(fmtDuration(59999),'1 分');
  assert.equal(fmtDuration(112231),'1 分 52 秒');
  assert.equal(fmtDuration(3723000),'1 小时 2 分');
});

test('recent_worktrees discovers Antigravity SQLite workspaces, read_diff records new repos, and filters missing dirs',async t=>{
  const {home,action}=await setup(t);
  const {mkdir}=await import('node:fs/promises');
  const {pathToFileURL}=await import('node:url');
  const {DatabaseSync}=await import('node:sqlite');
  const agyRepo=join(home,'agy-repo'), manualRepo=join(home,'manual-repo'), missingRepo=join(home,'deleted-repo');
  await mkdir(join(agyRepo,'.git'),{recursive:true});
  execFileSync('git',['init','-q',manualRepo]);
  const git=(args,input)=>execFileSync('git',['-C',manualRepo,...args],{input,encoding:'utf8'}).trim();
  const tree=git(['mktree'],'');const author='Fixture <test@invalid> 0 +0000';
  const head=git(['hash-object','-t','commit','-w','--stdin'],`tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`);
  git(['update-ref','HEAD',head]);

  const agyDir=join(home,'.gemini','antigravity');await mkdir(agyDir,{recursive:true});
  const db=new DatabaseSync(join(agyDir,'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text, step_count integer, last_modified_time text, workspace_uris text, parent_conversation_id text)`);
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)').run(
    'conv-agy-1','纯 Antigravity 工作区测试','预览',12,'2026-12-05 14:30:00.123456+00:00',
    JSON.stringify([pathToFileURL(agyRepo).href,pathToFileURL(missingRepo).href]),''
  );
  db.close();

  const before=await action('recent_worktrees',{});
  assert.ok(before.items.some(x=>x.path===agyRepo&&x.source==='agy'&&x.isGit===true));
  assert.ok(!before.items.some(x=>x.path===missingRepo));

  await action('read_diff',{worktreePath:manualRepo});
  const after=await action('recent_worktrees',{});
  assert.ok(after.items.some(x=>x.path===manualRepo&&x.source==='recent'&&x.isGit===true));
});

test('recent_conversations and handoff_ai_draft extract redacted excerpts, require a new action after failure, and never auto-publish',async t=>{
  const {home,rt,action,raw,call}=await setup(t);
  const {mkdir}=await import('node:fs/promises');
  const {DatabaseSync}=await import('node:sqlite');
  const agyDir=join(home,'.gemini','antigravity');
  const convId='conv-demo-001';
  const logDir=join(agyDir,'brain',convId,'.system_generated','logs');
  await mkdir(logDir,{recursive:true});
  const db=new DatabaseSync(join(agyDir,'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text, step_count integer, last_modified_time text, workspace_uris text, parent_conversation_id text)`);
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)').run(
    convId,'V2E 功能升级','预览',8,'2026-12-05 14:40:00+00:00','', ''
  );
  db.close();
  await writeFile(join(logDir,'transcript.jsonl'),[
    {step_index:0,type:'USER_INPUT',content:`<USER_REQUEST>\n帮我升级交接黑板并避免泄露 ${secret}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>`},
    {step_index:1,type:'PLANNER_RESPONSE',content:'已完成工作区下拉框与后台轻量模型草稿接口，下一步运行全量测试。'},
  ].map(x=>JSON.stringify(x)).join('\n')+'\n');

  const convs=await action('recent_conversations',{limit:10});
  assert.equal(convs.items[0].key,`agy:${convId}`);
  assert.equal(convs.items[0].title,'V2E 功能升级');

  // Reject path traversal IDs.
  assert.equal((await raw('app_console_action',{action:'handoff_ai_draft',source:'agy',id:'../escape'})).isError,true);

  const calls=[];
  rt.adapters.dsh.run=async(scope,opts)=>{calls.push({agent:'dsh',scope,opts});throw Error('dsh unavailable')};
  rt.adapters.codex.run=async(scope,opts)=>{
    calls.push({agent:'codex',scope,opts});
    assert.ok(!opts.prompt.includes(secret),'prompt must redact secrets before sending to model');
    assert.equal(opts.ephemeral,true);assert.equal(opts.mode,'ask');
    return {
      status:'answered',
      observedModel:'gpt-6.2-sol',
      answer:'```json\n{"goal":"完成 V2E 交接黑板升级","decisions_and_rejections":["采用后台轻量模型路线 A"],"anchors":["core/handoff-draft.mjs"],"blockers":[],"next_action":"运行全量测试并刷新插件"}\n```',
    };
  };

  const failure=await raw('app_console_action',{action:'handoff_ai_draft',source:'agy',id:convId,agent:'dsh'});
  assert.equal(failure.isError,true);
  assert.deepEqual(calls.map(call=>call.agent),['dsh']);
  const drafted=await action('handoff_ai_draft',{source:'agy',id:convId,agent:'codex'});
  assert.equal(drafted.meta.maxCalls,1);
  assert.deepEqual(calls.map(c=>c.agent),['dsh','codex']);
  assert.equal(drafted.card.goal,'完成 V2E 交接黑板升级');
  assert.deepEqual(drafted.card.anchors,['core/handoff-draft.mjs']);
  assert.equal(drafted.meta.generatorAgent,'codex');
  assert.equal(drafted.meta.generatorModel,'gpt-6.2-sol');
  // Draft must never auto-publish onto the handoff board.
  const state=await call('app_console_state',{});
  assert.equal(state.handoffCards.length,0);
});
