import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,appendFile,readFile,readdir,rm,stat} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {ChildProcess} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createTelemetry} from '../../core/usage-telemetry.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
const timestamp=new Date(Date.now()-86400000).toISOString().slice(0,10)+'T18:30:00Z',now=Date.parse(timestamp)+3600000;
async function fixture(t){
 const home=await mkdtemp(join(tmpdir(),'telemetry-')); t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
 const stateHome=join(home,'bridge'),configDir=join(home,'config'); let clock=now;
 const api=createTelemetry({home,stateHome,configDir,now:()=>clock});
 const file=async(path,text)=>{const p=join(home,path);await mkdir(dirname(p),{recursive:true});await writeFile(p,text);return p};
 const line=(type,payload)=>JSON.stringify({timestamp,type,payload})+'\n';
 const count=(a,b,c)=>line('event_msg',{type:'token_count',info:{total_token_usage:{input_tokens:a,cached_input_tokens:b,output_tokens:c,reasoning_output_tokens:2,total_tokens:a+c}}});
 const codex=await file('.codex/sessions/x.jsonl',line('session_meta',{id:'thread',cwd:'sk-hide'})+line('turn_context',{model:'cx'})+line('response_item',{type:'message',role:'user',content:[{text:'fix sk-secret'}]})+count(20,4,5)+count(25,7,9)+count(25,7,9));
 const msg=JSON.stringify({timestamp,sessionId:'session',requestId:'req',type:'assistant',message:{id:'msg',model:'cl',usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:6,cache_creation_input_tokens:3}}});
 await file('.claude/projects/a/s.jsonl',msg+'\n'+msg+'\n');
 return {api,file,home,stateHome,codex,count,tick:()=>clock+=16000};
}
test('native deltas, separate cache, partial append and 15s cache',async t=>{
 const {api,codex,count,tick}=await fixture(t); const query=()=>api.usage({tzOffsetMinutes:-480});
 let r=await query(); assert.equal(r.totalRequests,3);assert.equal(r.realTokens,42);assert.equal(r.cacheHitRate,13/44);assert.equal(r.unpricedCount,3);assert.equal(r.buckets[2].realTokens,42);
 await appendFile(codex,count(35,7,12).trimEnd());tick();assert.equal((await query()).totalRequests,3);
 await appendFile(codex,'\n');assert.equal((await query()).totalRequests,3);tick();assert.equal((await query()).realTokens,55);
});
test('SQLite exclusive per app, pricing, paged totals and source files unchanged',async t=>{
 const {api,file,home}=await fixture(t);const dir=join(home,'.cc-switch');await mkdir(dir);const db=new DatabaseSync(join(dir,'cc-switch.db'));
 db.exec('create table proxy_request_logs (app_type text,model text,created_at integer,input_tokens integer,output_tokens integer,cache_read_tokens integer,total_cost_usd text)');
 const insert=db.prepare('insert into proxy_request_logs values (?,?,?,?,?,?,?)');for(let i=0;i<61;i++)insert.run('codex',i===0?'unknown':'cx',Date.parse(timestamp)/1000,10,5,3,null);db.close();
 await file('.cc-switch/model-pricing.json',JSON.stringify({models:[{modelId:'cx',inputCostPerMillion:1,outputCostPerMillion:2,cacheReadCostPerMillion:1}]}));
 const snapshot=async()=>Promise.all((await readdir(home,{recursive:true})).sort().map(async n=>{const p=join(home,n),s=await stat(p);return [n,s.mtimeMs,s.isFile()?await readFile(p):null]}));const before=await snapshot();
 let r=await api.usage({tzOffsetMinutes:-480,page:2,pageSize:50});assert.equal(r.totalRequests,62);assert.equal(r.rows.length,12);assert.equal(r.realTokens,61*12+15);assert.equal(r.unpricedCount,2);assert.ok(Math.abs(r.totalCostUsd-60*20/1e6)<1e-12);assert.deepEqual(r.sources,{codex:'cc-switch',claude:'jsonl'});assert.equal(r.buckets[2].realTokens,r.realTokens);assert.ok(Buffer.byteLength(JSON.stringify(r))<=65536);assert.deepEqual(await snapshot(),before);
});
test('history merges terminal tasks and ledger, hides titles and deduplicates external threads',async t=>{
 const {api,file,stateHome}=await fixture(t);await new RunLedger(stateHome).append('job',{type:'stage',agent:'codex',status:'answered',threadId:'thread',title:'fix sk-private',at:timestamp});
 await file('bridge/tasks/desktop.json',JSON.stringify({id:'desktop',status:'answered',threadId:'desktop-thread'}));
 const r=await api.history({includeExternal:true});assert.equal(r.total,3);assert.equal(r.rows.filter(x=>x.threadId==='thread').length,1);assert.match(r.rows.find(x=>x.origin==='external').title,/外部会话/);assert.ok(!JSON.stringify(r).includes('sk-private'));assert.equal((await api.history({includeExternal:false})).total,2);
});
test('WAL-only rows are visible without modifying source sidecars; out-of-range apps fall back',async t=>{
 const {api,home}=await fixture(t);const dir=join(home,'.cc-switch');await mkdir(dir);const db=new DatabaseSync(join(dir,'cc-switch.db'));
 try{db.exec('pragma journal_mode=WAL; pragma wal_autocheckpoint=0; create table proxy_request_logs (app_type,model,created_at,input_tokens,output_tokens,total_cost_usd);');
 const insert=db.prepare('insert into proxy_request_logs values (?,?,?,?,?,?)');insert.run('agy','a',Date.parse(timestamp)/1000,2,5,'0.23');insert.run('codex','old',(Date.parse(timestamp)-5*86400000)/1000,9,9,1);
 const snapshot=async()=>Promise.all((await readdir(dir)).sort().map(async name=>[name,name.endsWith('-shm')?null:(await stat(join(dir,name))).mtimeMs,name.endsWith('-shm')?null:await readFile(join(dir,name))]));const before=await snapshot();
 const r=await api.usage({tzOffsetMinutes:-480});assert.equal(r.totalRequests,4);assert.deepEqual(r.sources,{agy:'cc-switch',codex:'jsonl',claude:'jsonl'});assert.equal(r.totalCostUsd,.23);assert.deepEqual(await snapshot(),before);
 const week=await api.usage({range:'7d',app:'codex',tzOffsetMinutes:-480});assert.equal(week.totalRequests,1);assert.equal(week.buckets.length,7);assert.deepEqual(week.sources,{codex:'cc-switch'});
 }finally{db.close()}
});
test('drift falls back, project prices override CC prices, concurrent incremental queries agree',async t=>{
 const {api,file,home,codex,count,tick}=await fixture(t);const dir=join(home,'.cc-switch');await mkdir(dir);const db=new DatabaseSync(join(dir,'cc-switch.db'));db.exec('create table proxy_request_logs(app_type)');db.close();
 const price={modelId:'cx',inputCostPerMillion:1,outputCostPerMillion:1,cacheReadCostPerMillion:1};await file('.cc-switch/model-pricing.json',JSON.stringify({models:[price]}));await file('config/model-pricing.json',JSON.stringify({models:[{...price,outputCostPerMillion:2}]}));
 const a=await api.usage({app:'codex',tzOffsetMinutes:-480});assert.equal(a.totalCostUsd,43e-6);assert.equal(a.unpricedCount,0);
 await appendFile(codex,count(35,7,12));tick();const [b,c]=await Promise.all(['today','7d'].map(range=>api.usage({range,app:'codex',tzOffsetMinutes:-480})));assert.equal(b.realTokens,40);assert.equal(c.realTokens,40);
});
test('large localized history rows all remain reachable under the byte cap',async t=>{
 const {api,file}=await fixture(t),wide='界'.repeat(200);for(let i=0;i<73;i++)await file(`bridge/tasks/t${i}.json`,JSON.stringify({id:wide+i,status:'completed',title:wide,cwd:wide,model:wide,threadId:'t'+i}));
 const seen=new Set();for(let p=1;seen.size<73;p++){const r=await api.history({page:p,pageSize:50,includeExternal:false});assert.ok(Buffer.byteLength(JSON.stringify(r))<=65536);assert.ok(r.rows.length);for(const row of r.rows){assert.ok(!seen.has(row.threadId));seen.add(row.threadId)}}
});
test('Sol review regressions: external cwd/threadId masked by default, bad timestamp preserves Codex delta, semantics 0/1/2 exact',async t=>{
 const {api,home,codex,count,tick}=await fixture(t);
 // 1. External cwd & threadId masked when showExternalTitles is false
 const h=await api.history({includeExternal:true,showExternalTitles:false});
 const ext=h.rows.find(x=>x.origin==='external');
 assert.equal(ext.cwd,null);assert.equal(ext.threadId,null);
 // 2. Bad-timestamp Codex event does not eat cumulative delta of subsequent valid event
 const badLine=JSON.stringify({timestamp:'not-a-date',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:40,cached_input_tokens:7,output_tokens:15,total_tokens:55}}}})+'\n';
 await appendFile(codex,badLine+count(50,7,20));tick();
 const u=await api.usage({app:'codex',tzOffsetMinutes:-480});
 assert.equal(u.realTokens,63); // 20-4+5 (=21) + (25-20)-(7-4)+(9-5) (=6) + (50-25)-0+(20-9) (=36) => 63
 // 3. CC Switch input_token_semantics 0 / 1 / 2 exact freshIn calculation
 const dir=join(home,'.cc-switch');await mkdir(dir,{recursive:true});
 const db=new DatabaseSync(join(dir,'cc-switch.db'));
 db.exec('create table proxy_request_logs (app_type text,model text,created_at integer,input_tokens integer,output_tokens integer,cache_read_tokens integer,cache_creation_tokens integer,input_token_semantics integer,total_cost_usd real)');
 const ins=db.prepare('insert into proxy_request_logs values (?,?,?,?,?,?,?,?,?)');
 const ts=Date.parse(timestamp)/1000;
 ins.run('claude','m0',ts,100,10,30,20,0,0.1); // sem=0 -> freshIn = 100-30-20 = 50 -> realTokens = 50+20+10 = 80
 ins.run('codex','m1',ts,100,10,30,0,1,0.1);   // sem=1 -> freshIn = 100-30 = 70 -> realTokens = 70+0+10 = 80
 ins.run('agy','m2',ts,100,10,30,20,2,0.1);    // sem=2 -> freshIn = 100 -> realTokens = 100+20+10 = 130
 db.close();tick();
 const s=await api.usage({tzOffsetMinutes:-480});
 assert.equal(s.byModel.find(m=>m.model==='m0').realTokens,80);
 assert.equal(s.byModel.find(m=>m.model==='m1').realTokens,80);
 assert.equal(s.byModel.find(m=>m.model==='m2').realTokens,130);
});
test('usage scope=bridge isolates plugin-dispatched tasks via sessionId matching and ledger fallback',async t=>{
 const {api,home,stateHome,tick}=await fixture(t);
 const dir=join(home,'.cc-switch');await mkdir(dir,{recursive:true});
 const db=new DatabaseSync(join(dir,'cc-switch.db'));
 db.exec('create table proxy_request_logs (app_type text,model text,created_at integer,input_tokens integer,output_tokens integer,cache_read_tokens integer,cache_creation_tokens integer,input_token_semantics integer,total_cost_usd real,session_id text)');
 const ins=db.prepare('insert into proxy_request_logs values (?,?,?,?,?,?,?,?,?,?)');
 const ts=Date.parse(timestamp)/1000;
 ins.run('codex','gpt-6.2-astra',ts,200,50,40,0,1,0.5,'codex_bridge-codex-1');
 ins.run('codex','gpt-6.2-astra',ts,900,100,0,0,1,9.9,'codex_personal-chat-99');
 ins.run('agy','gemini-4-neon-high',ts-60,500,100,200,0,2,null,'host-agy-conv');
 ins.run('agy','gemini-4-neon-high',ts-7200,800,100,0,0,2,null,'other-agy-conv');
 ins.run('dsh','deepseek-v4.1-flash',ts,100,20,800,0,2,0.01,'bili-whale-pet');
 db.close();
 const ledger=new RunLedger(stateHome);
 await ledger.append('run-1',{type:'stage',agent:'codex',status:'answered',threadId:'bridge-codex-1',observedModel:'gpt-6.2-astra',at:timestamp,durationMs:1200});
 await ledger.append('run-2',{type:'stage',agent:'claude',status:'answered',threadId:'bridge-claude-only',observedModel:'claude-opus-5-5',costUsd:0.42,tokens:5000,at:timestamp,durationMs:800});
 tick();
 const all=await api.usage({scope:'all',tzOffsetMinutes:-480});
 assert.ok(all.totalCostUsd>10);
 const bridge=await api.usage({scope:'bridge',tzOffsetMinutes:-480});
 assert.equal(bridge.scope,'bridge');
 assert.equal(bridge.totalRequests,3);
 assert.ok(Math.abs(bridge.totalCostUsd-0.92)<1e-9);
 assert.equal(bridge.sources.codex,'cc-switch');
 assert.equal(bridge.sources.agy,'cc-switch');
 assert.equal(bridge.sources.claude,'bridge-ledger');
 assert.equal(bridge.sources.dsh,undefined);
 assert.ok(!JSON.stringify(bridge).includes('personal-chat-99'));
 assert.ok(!JSON.stringify(bridge).includes('bili-whale-pet'));
 assert.ok(!JSON.stringify(bridge).includes('bridge-codex-1'));
});

test('跨项目的同线程外部会话只在所查项目内去重',async t=>{
 const {api,file,home,codex}=await fixture(t),repo=join(import.meta.dirname,'../..');
 await writeFile(codex,JSON.stringify({timestamp,type:'session_meta',payload:{id:'thread',cwd:repo}})+'\n');
 await file('bridge/tasks/job.json',JSON.stringify({id:'job',status:'answered',threadId:'thread',repoPath:home}));
 const origins=async repoPath=>(await api.history({agent:'codex',repoPath})).rows.map(r=>r.origin);
 assert.deepEqual(await origins(repo),['external']);
 assert.deepEqual(await origins(home),['bridge']);
 assert.deepEqual(await origins(undefined),['bridge']);
});

test('项目历史跳过无关记录的归属解析，仍按项目去重外部会话',async t=>{
 const {api,file,home}=await fixture(t),unused=join(home,'不应解析');
 const task=(id,agent,status,repoPath)=>file(`bridge/tasks/${id}.json`,JSON.stringify({threadId:id,agent,status,repoPath}));
 await task('thread','claude','answered',home);
 await task('无关代理','claude','answered',unused);
 await task('无关状态','codex','failed',unused);
 const calls=[],spawn=ChildProcess.prototype.spawn;
 t.mock.method(ChildProcess.prototype,'spawn',function(options){calls.push(options.args);return spawn.call(this,options)});
 const query=status=>api.history({agent:'codex',status,repoPath:home});
 assert.equal((await query('外部会话')).total,0);
 assert.equal((await query('answered')).total,0);
 assert.ok(calls.some(args=>args.includes(home)));
 assert.ok(!calls.some(args=>args.includes(unused)));
});
