import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {recentModels} from '../../core/cc-telemetry.mjs';
import {discoverModelCatalog, readCachedModelCatalog, saveCustomModel, isSafeModelId, LIVE_TTL_MS, OBSERVED_TTL_MS} from '../../core/model-discovery.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {withLock} from '../../core/task-store.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';

const now = Date.UTC(2026,10,1), day = 86400000;
async function put(path, value) {
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'warp-catalog-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  return {stateHome:join(root,'state'), telemetryHome:join(root,'home'), now};
}
async function dbFixture(home, rows, withStatus=false) {
  const dir = join(home,'.cc-switch'); await mkdir(dir,{recursive:true});
  const file = join(dir,'cc-switch.db'), db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE proxy_request_logs(app_type TEXT, model TEXT, created_at INTEGER${withStatus?', request_model TEXT, status_code INTEGER':''})`);
    const insert = db.prepare(`INSERT INTO proxy_request_logs VALUES(?,?,?${withStatus?',?,?':''})`);
    for(const [app,model,time,...extra] of rows) insert.run(app,model,time/1000,...extra);
  } finally { db.close(); }
  return file;
}
test('recent models read only the request log, merge aliases before limiting, never create sidecars', async t=>{
  const {telemetryHome:h} = await fixture(t);
  const file = await dbFixture(h,[['agy','first',now],['gemini','first',now-1000],['gemini','second',now-2000],['agy','third',now-3000],['codex','old',now-31*day],['claude','  ',now],['other','ignored',now]]);
  const bytes = await readFile(file), sql = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(query){sql.push(query);return prepare.call(this,query)});
  const empty = {codex:[],claude:[],dsh:[],gemini:[]};
  assert.deepEqual(await recentModels(h,{now,limitPerApp:2}),{...empty,gemini:['first','second']});
  assert.ok(sql.some(q=>/FROM proxy_request_logs/i.test(q))); assert.doesNotMatch(sql.join(' '),/providers|credentials/i);
  assert.deepEqual(await readFile(file),bytes); assert.deepEqual(await readdir(dirname(file)),['cc-switch.db']);
  await writeFile(file+'-wal','partial'); assert.deepEqual(await recentModels(h,{now}),empty);
  assert.ok(!(await readdir(dirname(file))).includes('cc-switch.db-shm'));
  await rm(file+'-wal'); await writeFile(file,'corrupt'); assert.deepEqual(await recentModels(h,{now}),empty);
});
test('local channels use allowlists, precedence and safe labels; both TTLs have strict boundaries', async t=>{
  const opts = await fixture(t), {stateHome:s,telemetryHome:h} = opts;
  const model = 'gpt-6.2-sol';
  const fallback = await readCachedModelCatalog(s,{now});
  assert.equal(fallback.refreshedAt,null); assert.equal(fallback.observedAt,null); assert.equal(fallback.stale,true);
  assert.equal(fallback.cliAt,null);
  assert.deepEqual(fallback.agents.host.entries,[{id:'auto',label:'auto',source:'builtin',group:'默认',efforts:null,defaultEffort:null,sources:['builtin'],lastCall:null}]);
  await put(join(h,'.codex','models_cache.json'),{models:[{slug:model},{slug:'seen'},{slug:'cli',display_name:'CLI label'},{slug:'hidden',visibility:'hide'},{slug:'gho_bad'},{slug:'ok',display_name:'AIzaFAKE'}]});
  await put(join(h,'.codex','config.toml'),`model = 'cli'\nreview_model = "cfg"\napi_key = 'ignored'`);
  await put(join(h,'.claude','settings.json'),{model:'claude-test',env:{ANTHROPIC_DEFAULT_OPUS_MODEL:'override',OTHER:'ignored'}});
  for(const p of ['one','two']) await put(join(h,'.dsh','profiles',p,'cordis.patch.yml'),`agent-default-model:\n  model: ${p}`);
  await dbFixture(h,[['codex','seen',now],['codex',model,now]]);
  const ledger = new RunLedger(s);
  for(const [type,at,id] of [['stage',now,'recent'],['stage',now-31*day,'old'],['dispatch',now,'not-stage']])
    await ledger.append('job',{type,agent:'gemini',observedModel:id,at:new Date(at).toISOString()});
  await ledger.append('job',{type:'stage',agent:'gemini',model:'fallback',at:new Date(now).toISOString()});
  await saveCustomModel(s,{agent:'codex',model,now});
  let calls=0;
  const c=await discoverModelCatalog({...opts,adapters:{codex:{models(){calls++}}}});
  assert.equal(calls,0);assert.equal(c.stale,false);
  assert.deepEqual(c.agents.codex.entries[0].lastCall,{at:now,requestedModel:null,observedModel:model,status:'unknown',source:'cc-switch'});
  assert.deepEqual(c.agents.codex.entries.slice(0,5).map(e=>[e.id,e.group]),[[model,'自定义型号'],['seen','近期调用'],['cli','CLI 目录'],['ok','CLI 目录'],['cfg','本机配置']]);
  assert.equal(c.agents.codex.entries[2].label,'CLI label');
  assert.doesNotMatch(JSON.stringify(c),/ignored|hidden|gho_bad|AIzaFAKE|not-stage|"old"/);
  for(const agent of Object.values(c.agents)) assert.deepEqual(agent.models,agent.entries.map(e=>e.id));
  for(const id of ['claude-test','override','opus','sonnet','haiku']) assert.ok(c.agents.claude.models.includes(id));
  for(const id of ['recent','fallback']) assert.ok(c.agents.gemini.models.includes(id));
  for(const id of ['one','two']) assert.ok(c.agents.dsh.models.includes(id));
  const cached = n=>readCachedModelCatalog(s,{now:n});
  assert.deepEqual(await cached(now),c); assert.equal((await cached(now+OBSERVED_TTL_MS)).stale,false);
  assert.equal((await cached(now+OBSERVED_TTL_MS+1)).stale,true);
  const file=join(s,'model-catalog.json');const disk=JSON.parse(await readFile(file));disk.observedAt=now+LIVE_TTL_MS;await put(file,disk);
  assert.equal((await cached(now+LIVE_TTL_MS)).stale,false);assert.equal((await cached(now+LIVE_TTL_MS+1)).stale,true);
});
test('all model sources and latest calls survive cache rebuild and manual addition',async t=>{
  const opts=await fixture(t), {telemetryHome:h,stateHome:s}=opts;
  const id='gpt-6.2-sol', routed='gpt-6.2-astra', failedAt=now-500;
  await put(join(h,'.codex','models_cache.json'),{models:[{slug:id}]});
  await put(join(h,'.codex','config.toml'),`model = '${id}'`);
  const file=await dbFixture(h,[
    ['codex',routed,now-1000,id,200],
    ['codex','failed-only',now,id,503],
    ['codex',id,now-2000,id,200],
    ['codex','unknown-only',now,null,null],
    ['codex',null,now-3000,'gpt-6.2-mini',200],
    ['agy','Gemini 4 Pro',now,'C:/private/path',200],
    ['codex',null,now,'sk-fake',200],
  ],true);
  const db=new DatabaseSync(file);
  try{db.exec(`CREATE TABLE model_pricing(model_id); INSERT INTO model_pricing VALUES ('${id}')`);}
  finally{db.close();}
  const ledger=new RunLedger(s);
  await ledger.append('one',{type:'stage',agent:'codex',status:'failed',model:routed,at:failedAt,prompt:'private request text'});
  await ledger.append('one',{type:'stage',agent:'codex',status:'answered',model:routed,at:now+1});
  await ledger.append('one',{type:'stage',agent:'codex',status:'answered',model:routed,at:now-31*day});
  const fresh=await discoverModelCatalog({...opts,refresh:true,adapters:{codex:{models:()=>[id,id]}}});
  assert.equal(fresh.cliAt,now);
  const saved=await saveCustomModel(s,{agent:'codex',model:id,now});
  const entry=(catalog,model)=>catalog.agents.codex.entries.find(e=>e.id===model);
  for(const catalog of [fresh,saved,await readCachedModelCatalog(s,{now})]){
    const custom=catalog!==fresh;
    assert.equal(catalog.cliAt,now);
    assert.equal(entry(catalog,id).source,custom?'custom':'observed');
    assert.deepEqual(entry(catalog,id).sources,[...(custom?['custom']:[]),'observed','cache','cli','config','catalog','builtin']);
    assert.deepEqual(entry(catalog,id).lastCall,{at:now,requestedModel:id,observedModel:'failed-only',status:'failure',source:'cc-switch'});
    assert.deepEqual(entry(catalog,routed).lastCall,{at:failedAt,requestedModel:routed,observedModel:null,status:'failure',source:'ledger'});
    assert.deepEqual(entry(catalog,'gpt-6.2-mini').lastCall,{at:now-3000,requestedModel:'gpt-6.2-mini',observedModel:null,status:'success',source:'cc-switch'});
    assert.equal(entry(catalog,'failed-only'),undefined);
    assert.equal(entry(catalog,'unknown-only').lastCall.status,'unknown');
    assert.equal(catalog.agents.codex.families.find(f=>f.key==='other').hasVerified,false);
    assert.equal(catalog.agents.codex.families.find(f=>f.key==='astra').hasVerified,true);
    assert.equal(catalog.agents.codex.families.find(f=>f.key==='mini').hasVerified,false);
    assert.equal(catalog.agents.gemini.entries.find(e=>e.id==='Gemini 4 Pro').lastCall.requestedModel,null);
    assert.doesNotMatch(JSON.stringify(catalog),/private request text|private\/path|sk-fake/);
  }
  const next=await discoverModelCatalog({...opts,now:now+1});
  assert.deepEqual(entry(next,routed).lastCall,{at:now+1,requestedModel:routed,observedModel:null,status:'success',source:'ledger'});
  const expired=await readCachedModelCatalog(s,{now:now+31*day});
  assert.equal(entry(expired,routed).lastCall,null);
  assert.equal(expired.agents.codex.families.find(f=>f.key==='astra').hasVerified,false);
});
test('CLI completion time survives refresh failure and expired snapshot removal',async t=>{
  const {stateHome,telemetryHome}=await fixture(t), live={stateHome,telemetryHome};
  const started=Promise.withResolvers(),reply=Promise.withResolvers();
  const request=discoverModelCatalog({...live,refresh:true,adapters:{codex:{models(){started.resolve();return reply.promise}}}});
  await started.promise;
  await delay(20);
  const releaseAt=Date.now();
  reply.resolve(['cli-only']);
  const success=await request;
  assert.ok(success.cliAt>=releaseAt && success.cliAt<=Date.now());
  const failure=await discoverModelCatalog({...live,now:success.cliAt+LIVE_TTL_MS+1,refresh:true,adapters:{codex:{models(){throw Error('offline')}}}});
  assert.equal(failure.cliRefreshed,false);
  assert.equal(failure.cliAt,success.cliAt);
  assert.ok(!failure.agents.codex.models.includes('cli-only'));
  assert.equal((await readCachedModelCatalog(stateHome)).cliAt,success.cliAt);
});
test('missing observed model and status columns preserve request association only',async t=>{
  const opts=await fixture(t), file=await dbFixture(opts.telemetryHome,[]);
  const db=new DatabaseSync(file);
  try{
    db.exec('ALTER TABLE proxy_request_logs RENAME COLUMN model TO requested_model');
    db.prepare('INSERT INTO proxy_request_logs VALUES (?,?,?)').run('claude','claude-opus-5-5',now/1000);
  }finally{db.close();}
  const catalog=await discoverModelCatalog(opts);
  const opus=catalog.agents.claude.entries.find(e=>e.id==='claude-opus-5-5');
  assert.deepEqual(opus.sources,['builtin']);
  assert.deepEqual(opus.lastCall,{at:now,requestedModel:opus.id,observedModel:null,status:'unknown',source:'cc-switch'});
  assert.deepEqual(await readdir(dirname(file)),['cc-switch.db']);
});
test('unsafe model IDs never enter custom state; concurrent saves retain up to 20 unique entries',async t=>{
  const {stateHome:s}=await fixture(t);
  for(const model of ['','\n','a'.repeat(81),'sk-fake','ghp_fake','gho_fake','glpat-fake','AIzaFake','xoxb-fake','Bearer abc','eyJfake.a','with_api-key','password','myAccessToken','SECRET','[REDACTED]']){
    assert.equal(isSafeModelId(model),false);await assert.rejects(saveCustomModel(s,{agent:'codex',model}));
  }
  await assert.rejects(saveCustomModel(s,{agent:'__proto__',model:'safe'}));
  await Promise.all(Array.from({length:20},(_,i)=>saveCustomModel(s,{agent:'dsh',model:'custom-'+i})));
  await saveCustomModel(s,{agent:'dsh',model:'custom-1'});
  const c=await saveCustomModel(s,{agent:'dsh',model:'newest'});
  assert.equal(c.customModels.dsh.length,20);assert.ok(c.customModels.dsh.includes('newest'));assert.equal(new Set(c.customModels.dsh).size,20);
  assert.deepEqual((await readCachedModelCatalog(s)).customModels,c.customModels);
});
test('explicit CLI refresh merges with simultaneous save; a hung adapter cannot suppress other sources',async t=>{
  const opts=await fixture(t);const started=Promise.withResolvers(), reply=Promise.withResolvers();
  const discovery=discoverModelCatalog({...opts,refresh:true,adapters:{codex:{models(){started.resolve();return reply.promise}}}});
  await started.promise;await saveCustomModel(opts.stateHome,{agent:'claude',model:'mine'});reply.resolve([{id:'from-cli',displayName:'CLI result'}]);
  const c=await discovery;assert.ok(c.customModels.claude.includes('mine'));assert.ok(c.agents.codex.models.includes('from-cli'));
  const background=await discoverModelCatalog({...opts,now:now+OBSERVED_TTL_MS+1});assert.ok(background.agents.codex.models.includes('from-cli'));
  const hung=await discoverModelCatalog({...opts,refresh:true,adapters:{codex:{models:()=>new Promise(()=>{})}}});
  assert.equal(hung.cliRefreshed,false);
  assert.ok(hung.agents.claude.models.includes('mine'));assert.ok(hung.agents.claude.models.includes('sonnet'));
  await new RunLedger(opts.stateHome).append('failed-run',{type:'stage',agent:'claude',status:'failed',model:'broken-model',at:new Date(now).toISOString()});
  const afterFail=await discoverModelCatalog({...opts,now:now+1000});
  assert.ok(!afterFail.agents.claude.models.includes('broken-model'));
});
test('app state serves stale cache under a held write lock; actions refresh and persist through MCP',async t=>{
  const {stateHome:s,telemetryHome:h}=await fixture(t);let calls=0;
  const rt=await createMcpRuntime({configDir:s,config:{stateHome:s,telemetryHome:h},adapters:{codex:{models:async()=>{calls++;return ['live-action']}}}});
  const original=rt.callTool; rt.callTool=(name,args)=>args.action==='health'?{}:original(name,args);
  const action=(action,params)=>rt.callTool('app_console_action',{action,...params});
  await withLock(join(s,'model-catalog.json.lock'),async()=>{
    const state=await rt.callTool('app_console_state',{});assert.equal(state.modelCatalogMeta.stale,true);assert.deepEqual(state.modelCatalog.host.models,['auto']);
  });
  for(let i=0;i<150&&(await readCachedModelCatalog(s)).stale;i++)await delay(20);
  assert.equal((await readCachedModelCatalog(s)).stale,false);assert.equal(calls,0);
  assert.ok((await action('model_catalog',{refresh:true})).modelCatalog.codex.models.includes('live-action'));assert.equal(calls,1);
  assert.deepEqual((await action('save_custom_model',{agent:'claude',model:'chosen'})).customModels.claude,['chosen']);
  await assert.rejects(action('save_custom_model',{agent:'claude',model:'sk-fake'}));
  await assert.rejects(action('model_catalog',{bogus:true}));
  assert.deepEqual((await rt.callTool('app_console_state',{})).modelCatalog.claude.entries[0],{id:'chosen',label:'chosen',source:'custom',group:'自定义型号',efforts:['low','medium','high','xhigh','max'],defaultEffort:null,sources:['custom'],lastCall:null});
});
