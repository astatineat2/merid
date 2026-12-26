import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {buildModelFamilies, classifyModel, trustForSource} from '../../core/model-taxonomy.mjs';
import {catalogModels} from '../../core/cc-telemetry.mjs';
import {discoverModelCatalog, readCachedModelCatalog, saveCustomModel} from '../../core/model-discovery.mjs';

const row = (id, source = 'catalog') => ({id, source});
const empty = {codex: [], claude: [], dsh: [], gemini: []};

test('Claude aliases, version boundaries and legacy ordering', () => {
  assert.deepEqual(classifyModel('claude','OpUs'), {familyKey:'opus', familyLabel:'Opus', ver:null,
    versionLabel:'最新', variant:null, snapshot:null, preview:false, alias:true, shortLabel:'Opus · 最新'});
  for (const [id, family, ver, label, date] of [
    ['claude-opus-4-20250514','opus',[4,0],'4','20250514'],
    ['claude-fable-13-10','fable',[13,10],'13.10',null],
    ['claude-mythos-7','mythos',[7,0],'7',null],
    ['claude-3-5-sonnet-20241022','sonnet',[3,5],'3.5','20241022'],
  ]) {
    const model = classifyModel('claude',id);
    assert.deepEqual([model.familyKey,model.ver,model.versionLabel,model.snapshot],[family,ver,label,date]);
    assert.equal(model.shortLabel, `${model.familyLabel} ${label}`);
  }
  for (const id of ['claude-opus-4-123','other-v1']) assert.deepEqual(classifyModel('claude',id),
    {familyKey:'other',familyLabel:'其他',ver:null,versionLabel:id,variant:null,snapshot:null,preview:false,alias:false,shortLabel:id});
});

test('Codex splits effort from tier without truncating compound families', () => {
  for (const [id,key,label,variant,version] of [
    ['gpt-6','gpt','GPT 标准',null,'6'], ['gpt-6-high','gpt','GPT 标准','high','6 high'],
    ['gpt-5.1-codex-mini','codex-mini','Codex Mini',null,'5.1'],
    ['gpt-15.10-codex-max-xhigh','codex-max','Codex Max','xhigh','15.10 xhigh'],
    ['gpt-6-astra-minimal','astra','Astra','minimal','6 minimal'],
  ]) {
    const m = classifyModel('codex',id);
    assert.deepEqual([m.familyKey,m.familyLabel,m.variant,m.versionLabel],[key,label,variant,version]);
  }
  const o = classifyModel('codex','o4-mini');
  assert.deepEqual([o.familyKey,o.ver,o.versionLabel],['o',[4,0],'o4-mini']);
  assert.equal(classifyModel('codex','gpt-5.123').familyKey,'other');
});

test('DeepSeek aliases and previews; Gemini display names and slugs share families', () => {
  for (const [id,key] of [['deepseek-chat','general'],['deepseek-flash','flash'],['deepseek-reasoner','pro']]) {
    const m = classifyModel('dsh',id); assert.equal(m.alias,true); assert.equal(m.familyKey,key);
  }
  const flash = classifyModel('dsh','deepseek-v4.1-flash');
  assert.deepEqual([flash.familyLabel,flash.ver,flash.preview],['Flash',[4,1],false]);
  assert.equal(classifyModel('dsh','deepseek-v4-pro-exp').preview,true);
  for (const [id,key,ver] of [['Gemini 4 Neon High','neon',[4,0]],['Gemini 4 Neon Flash','neon',[4,0]],
    ['gemini-4-hydrogen-tiered-high','hydrogen',[4,0]],['gemini-4-argon-medium','argon',[4,0]],
    ['Gemini 4 Pro','pro',[4,0]],['gemini-2.5-pro','pro',[2,5]],['gemini-2.5-flash-lite-preview','flash-lite',[2,5]]]) {
    const m = classifyModel('gemini',id); assert.deepEqual([m.familyKey,m.ver,m.preview],[key,ver,id.includes('preview')]);
  }
  assert.deepEqual(classifyModel('gemini','Gemini 4 Neon High'),classifyModel('gemini','gemini-4-neon-high'));
});

test('families deduplicate by trust, sort numerically, and fold only reference rows', () => {
  assert.deepEqual(['observed','live','config','custom','catalog','builtin'].map(trustForSource),
    ['verified','available','available','available','reference','reference']);
  const rows = [['4-9'],['4-10-20250501'],['4-10-20250514'],['4-10'],['4-8'],['4-7'],['4-6','live'],
    ['4-5','config'],['4-4','custom'],['4-10-20250601','observed'],['4-10-20250601','catalog']]
    .map(([v,s]) => row('claude-opus-'+v,s));
  const families = buildModelFamilies('claude',[row('unknown','observed'),row('claude-sonnet-9'),...rows,row('opus','config')],
    {aliasTargets:{opus:'claude-opus-4-10'}});
  assert.deepEqual(families.map(f=>f.key),['opus','sonnet','other']);
  const [f] = families;
  assert.equal(f.hasVerified,true); assert.deepEqual(f.alias, {id:'opus',label:'跟随最新 · opus',target:'claude-opus-4-10',source:'config',trust:'available'});
  assert.deepEqual(f.versions.map(v=>[v.id.slice('claude-opus-'.length),v.legacy]),[
    ['4-10',false],['4-10-20250601',false],['4-10-20250514',true],['4-10-20250501',true],['4-9',false],
    ['4-8',false],['4-7',true],['4-6',false],['4-5',false],['4-4',false]]);
  assert.equal(f.versions[1].trust,'verified');
  assert.deepEqual(buildModelFamilies('claude',[...rows].reverse())[0].versions, f.versions);
});

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'warp-taxonomy-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:3}));
  const dir = join(home,'.cc-switch'); await mkdir(dir);
  return {home,dir,file:join(dir,'cc-switch.db'),stateHome:join(home,'state')};
}
function setup(file,sql) {
  const db = new DatabaseSync(file);
  try { db.exec(sql); } finally { db.close(); }
}

test('pricing catalog projects only the preferred ID column and never creates sidecars', async t => {
  const {home,dir,file} = await fixture(t);
  setup(file,`CREATE TABLE model_pricing(model_id TEXT, model TEXT, details BLOB);
    INSERT INTO model_pricing(model_id) VALUES ('aaa-unsupported-1'),('aaa-unsupported-2'),('claude-opus-7'),('o4-mini'),('gpt-7'),('gpt-7'),('deepseek-chat'),
      ('qwen-test'),('grok-test'),('gemini-2.5-pro'),('kimi-test'),('glm-test'),(' '),(NULL)`);
  const before = await readFile(file), sql = [], prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(q) { sql.push(q); return prepare.call(this,q); });
  assert.deepEqual(await catalogModels(home),{codex:['gpt-7','o4-mini'],claude:['claude-opus-7'],dsh:['deepseek-chat'],gemini:[]});
  assert.equal(sql[0].replace(/\s+/g,' ').trim(),'PRAGMA table_info(model_pricing)');
  assert.ok(sql.slice(1).every(q=>/^SELECT DISTINCT TRIM\(model_id\) AS model FROM model_pricing WHERE /i.test(q) && !/SELECT \*/i.test(q)));
  assert.deepEqual(await catalogModels(home,{limit:1}),{codex:['gpt-7'],claude:['claude-opus-7'],dsh:['deepseek-chat'],gemini:[]});
  assert.deepEqual(await readFile(file),before); assert.deepEqual(await readdir(dir),['cc-switch.db']);
  await writeFile(file+'-wal','partial'); assert.deepEqual(await catalogModels(home),empty);
  assert.deepEqual((await readdir(dir)).sort(),['cc-switch.db','cc-switch.db-wal']);
});
test('R1 regressions: GPT ISO date snapshots and legacy Claude major-only models classify cleanly', () => {
  const gptSnap = classifyModel('codex', 'gpt-4.1-2025-04-14');
  assert.equal(gptSnap.familyKey, 'gpt'); assert.deepEqual(gptSnap.ver, [4, 1]); assert.equal(gptSnap.snapshot, '20250414');
  const gptMiniSnap = classifyModel('codex', 'gpt-4.1-mini-2025-04-14');
  assert.equal(gptMiniSnap.familyKey, 'mini'); assert.deepEqual(gptMiniSnap.ver, [4, 1]); assert.equal(gptMiniSnap.snapshot, '20250414');
  const claude3 = classifyModel('claude', 'claude-3-haiku-20240307');
  assert.equal(claude3.familyKey, 'haiku'); assert.deepEqual(claude3.ver, [3, 0]); assert.equal(claude3.snapshot, '20240307');
  const dshExp = classifyModel('dsh', 'deepseek-v3.2-exp');
  assert.equal(dshExp.familyKey, 'general'); assert.deepEqual(dshExp.ver, [3, 2]); assert.equal(dshExp.preview, true);
  const aliasTargetTrust = buildModelFamilies('claude', [row('opus', 'observed'), row('claude-opus-9', 'catalog')], { aliasTargets: { opus: 'claude-opus-9' } });
  assert.equal(aliasTargetTrust[0].alias.trust, 'available');
});

test('pricing catalog handles absent schemas and supports the alternate model column', async t => {
  const {home,dir,file} = await fixture(t);
  assert.deepEqual(await catalogModels(home),empty); assert.deepEqual(await readdir(dir),[]);
  setup(file,'CREATE TABLE unrelated(x)'); assert.deepEqual(await catalogModels(home),empty);
  setup(file,'CREATE TABLE model_pricing(price)'); assert.deepEqual(await catalogModels(home),empty);
  setup(file,"ALTER TABLE model_pricing ADD COLUMN model; INSERT INTO model_pricing(model) VALUES ('gpt-7')");
  assert.deepEqual(await catalogModels(home),{...empty,codex:['gpt-7']});
});

test('discovery preserves flat entries and round-trips only safe alias targets', async t => {
  const {home,file,stateHome} = await fixture(t);
  await mkdir(join(home,'.claude'));
  const settings = join(home,'.claude','settings.json');
  await writeFile(settings,JSON.stringify({env:{ANTHROPIC_DEFAULT_OPUS_MODEL:'claude-opus-7',ANTHROPIC_DEFAULT_SONNET_MODEL:'sk-unsafe'}}));
  setup(file,"CREATE TABLE model_pricing(model); INSERT INTO model_pricing VALUES ('claude-opus-7'),('gpt-12-sol')");
  const c = await discoverModelCatalog({stateHome,telemetryHome:home});
  assert.ok(!('families' in c.agents.host));
  const claude = c.agents.claude, opus = claude.families.find(f=>f.key==='opus');
  assert.equal(opus.alias.target,'claude-opus-7'); assert.equal(opus.alias.source,'config');
  assert.equal(claude.families.find(f=>f.key==='sonnet').alias.target,null);
  assert.deepEqual(c.agents.codex.entries.find(e=>e.id==='gpt-12-sol'),{id:'gpt-12-sol',label:'gpt-12-sol',source:'catalog',group:'参考目录',efforts:null,defaultEffort:null,sources:['catalog'],lastCall:null});
  assert.equal(claude.entries.find(e=>e.id==='claude-opus-7').source,'config');
  for (const a of Object.values(c.agents)) {
    assert.deepEqual(a.models,a.entries.map(e=>e.id));
    for (const e of a.entries) assert.deepEqual(Object.keys(e).sort(),['defaultEffort','efforts','group','id','label','lastCall','source','sources']);
  }
  await rm(settings); await saveCustomModel(stateHome,{agent:'codex',model:'chosen'});
  assert.deepEqual((await readCachedModelCatalog(stateHome)).agents.claude.families,claude.families);
  assert.doesNotMatch(await readFile(join(stateHome,'model-catalog.json'),'utf8'),/sk-unsafe/);
});

test('an observed custom model stays custom in flat entries and verified in cached families', async t => {
  const {home,file,stateHome} = await fixture(t), id='gpt-7-sol';
  setup(file,`CREATE TABLE proxy_request_logs(app_type,model,created_at,status_code);
    INSERT INTO proxy_request_logs VALUES ('codex','${id}',${Math.floor(Date.now()/1000)},200)`);
  await saveCustomModel(stateHome,{agent:'codex',model:id});
  const live = await discoverModelCatalog({stateHome,telemetryHome:home});
  const cached = await readCachedModelCatalog(stateHome);
  for (const {agents:{codex}} of [live,cached]) {
    assert.equal(codex.entries.find(e=>e.id===id).source,'custom');
    const family=codex.families.find(f=>f.key==='sol');
    assert.equal(family.hasVerified,true);
    assert.equal(family.versions.find(v=>v.id===id).trust,'verified');
  }
});

test('family ordering uses verification, then numeric version, then a stable Claude tie-break', () => {
  const rows=[row('claude-fable-7'),row('claude-mythos-7'),row('claude-haiku-7'),row('claude-sonnet-7'),row('claude-opus-7')];
  const keys=entries=>buildModelFamilies('claude',entries).map(f=>f.key);
  assert.deepEqual(keys(rows),['opus','sonnet','haiku','mythos','fable']);
  assert.deepEqual(keys([...rows,row('claude-haiku-7-10'),row('claude-sonnet-7-9'),row('claude-fable-7','observed')]),
    ['fable','haiku','sonnet','opus','mythos']);
});
