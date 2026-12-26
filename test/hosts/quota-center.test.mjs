import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {quotaCenter} from '../../hosts/quota-center.mjs';
import {localVault,manual,goPlans,nowPlans,agyPlans,query} from '../../hosts/quota-sources.mjs';
import {usageModel} from '../../core/cc-telemetry.mjs';
import {createTelemetry} from '../../core/usage-telemetry.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
const epoch=Date.parse('2026-01-01T00:00:00Z');
const meter=percent=>({percent,status:percent===100?'rate-limited':'ok',resetsAt:'2026-01-02T00:00:00Z'});
const go={usage:{rolling:meter(0),weekly:meter(42),monthly:meter(100)}};
const account=(id,used=2)=>({plan_title:'套餐',subscription:{id,status:'active',amount_used:used*500000,amount_total:100*500000,end_time:epoch/1000+2000000,next_reset_time:epoch/1000+86400}});
const generate=async(t,fetchOne)=>{
 const home=await mkdtemp(join(tmpdir(),'quota-lab-'));
 t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
 let at=epoch;
 const center=quotaCenter({home},{now:()=>at,fetchOne});
 const edit=(method,id,params)=>center.change({acknowledged:true,id,method,...params});
 const add=async(provider,name)=>(await edit('add',null,{pool:{name,provider}})).accounts.at(-1).id;
 return {home,edit,add,center,tick:ms=>at+=ms};
};
test('Go handles three windows, zero and exhausted; incomplete data is rejected',()=>{
 const [{rows}]=goPlans(go);assert.deepEqual(rows.map(w=>w.used),[0,42,100]);assert(rows[2].blocked);assert.equal(rows[1].reset,epoch+86400000);
 for(const value of [null,-1,101,'0',false,Infinity])assert.throws(()=>goPlans({usage:{...go.usage,weekly:meter(value)}}));
 assert.throws(()=>goPlans({usage:{monthly:meter(0)}}));
});
test('Now Coding active plans remain separate; optional weekly limits, expiration and duplicate IDs',()=>{
 const a=account(1),b=account(2,0),c=account(3);c.subscription.end_time=epoch/1000;
 Object.assign(b.subscription,{weekly_amount_total:500*500000,weekly_amount_used:29*500000});
 const read=subscriptions=>nowPlans({success:true,data:{subscriptions}},epoch);
 const plans=read([a,b,c]);assert.equal(plans.length,2);assert(Math.abs(plans[1].rows[1].used-5.8)<1e-8);
 assert.equal(plans[1].rows[1].unit,'%');assert.equal(plans[0].rows[0].used,2);
 assert.equal(plans[1].rows[0].used,0);assert.equal(plans[0].rows[0].limit,100);
 assert.throws(()=>read([a,a]));assert.throws(()=>read([{}]));assert.throws(()=>read([{subscription:{...a.subscription,amount_used:null}}]));
});
test('AGY two model groups preserve absent reset and reject partial responses',()=>{
 const group={name:'Gemini',buckets:[{window:'5h',remaining_fraction:.8},{window:'weekly',remaining_fraction:1}]};
 const input={status:'SUCCESS',command:{data:{groups:[group,{...group,name:'Other'}]}}};
 const p=agyPlans(input);assert.equal(p.length,2);assert.equal(p[1].rows[0].used,20);assert.equal(p[0].rows[1].reset,null);
 group.buckets.pop();assert.throws(()=>agyPlans(input));
});
test('manual and personal settings cannot override account subscription',async t=>{
 const {add,edit,center}=await generate(t);const a=await add('personal','日限');const b=await add('now','套餐');
 const snapshot={rows:[{key:'day',used:30,limit:100}]};
 await edit('manual',a,{snapshot});await edit('rename',a,{pool:{name:'个人',provider:'now'}});
 const r=(await center.list()).accounts;assert.equal(r[0].provider,'personal');assert.equal(r[1].plans.length,0);assert.equal(r[1].id,b);
 assert.throws(()=>manual('go',snapshot));await assert.rejects(edit('refresh',a));
 await assert.rejects(edit('bind',a));await assert.rejects(center.change({method:'remove',id:b}));
 await assert.rejects(add('not-found','别名'));await assert.rejects(add('now','套餐'));
 await assert.rejects(edit('manual',a,{snapshot:{rows:[{key:'day',used:1,limit:0}]}}));
});
test('refresh coalesces and respects five minutes; failed bind and failed refresh preserve prior readings',async t=>{
 let calls=0,fail=false;
 const lab=await generate(t,async()=>{calls++;if(fail)throw Error('private');return {sealed:'cipher',plans:goPlans(go)}});
 const id=await lab.add('go','A');
 const ok=await lab.edit('bind',id);assert(!JSON.stringify(ok).includes('cipher'));
 lab.tick(299999);await lab.edit('due',id);assert.equal(calls,1);
 lab.tick(1);await Promise.all(['refresh','due','refresh'].map(method=>lab.edit(method,id)));assert.equal(calls,2);
 lab.tick(4000);fail=true;await assert.rejects(lab.edit('bind',id));assert.equal((await lab.center.list()).accounts[0].error,null);
 const a=(await lab.edit('refresh',id)).accounts[0];assert.equal(a.at,epoch+300000);assert.deepEqual(a.plans,ok.accounts[0].plans);assert(!a.error.includes('private'));
 const reopened=quotaCenter({home:lab.home});assert.deepEqual((await reopened.list()).accounts[0],a);
 await lab.edit('unbind',id);assert(!(await readFile(join(lab.home,'quota-accounts.json'),'utf8')).includes('cipher'));
});
test('two AGY bindings reject duplicate identities; mismatches leave previous owner untouched',async t=>{
 let identity='A';const lab=await generate(t,async(_,a)=>{if(a.identity&&identity!==a.identity)throw Object.assign(Error(),{reason:'other'});return {identity,plans:[{name:identity,rows:[]}]}});
 const a=await lab.add('agy','one'),b=await lab.add('agy','two');
 await lab.edit('bind',a);await assert.rejects(lab.edit('bind',b));identity='B';await lab.edit('bind',b);lab.tick(310000);
 const [x,y]=(await lab.edit('refresh',a)).accounts;assert.equal(x.paused,true);assert.match(x.error,/其他账号/);assert.equal(x.plans[0].name,'A');assert.equal(y.plans[0].name,'B');
 identity='A';lab.tick(310000);
 const [back,standby]=(await lab.edit('due',a)).accounts;
 assert(!back.paused);assert.equal(back.error,null);assert.equal(back.plans[0].name,'A');assert.deepEqual(standby,y);
});
test('removal during IO cannot restore account',async t=>{
 const start=Promise.withResolvers(),finish=Promise.withResolvers();
 const lab=await generate(t,async()=>{start.resolve();await finish.promise;return {sealed:'cipher',plans:goPlans(go)}});
 const id=await lab.add('go','A');const work=lab.edit('bind',id);await start.promise;
 await lab.edit('remove',id);finish.resolve();await assert.rejects(work);assert.deepEqual((await lab.center.list()).accounts,[]);
});
test('query only contacts pinned endpoints without following redirects, masks failures',async()=>{
 const auth={key:'test-only-placeholder',user:'11'};
 const mock=async(url,req)=>{assert.equal(req.redirect,'error');assert.equal(req.credentials,'omit');assert.equal(req.headers.Authorization,'Bearer '+auth.key);assert.equal(url,'https://opencode.ai/inference/go/v1/usage');return Response.json(go)};
 assert.deepEqual(await query('go',auth,epoch,mock),goPlans(go));
 await query('now',auth,epoch,async(url,req)=>{assert.equal(new URL(url).host,'nowcoding.ai');assert.equal(req.headers['New-Api-User'],'11');return Response.json({success:true,data:{subscriptions:[account(2)]}})});
 for(const [status,reason] of [[401,'auth'],[403,'auth'],[429,'rate'],[500,'network']])
 await assert.rejects(query('go',auth,epoch,async()=>new Response('no',{status})),e=>e.reason===reason);
 await assert.rejects(query('ping',auth,epoch,mock));await assert.rejects(query('go',auth,epoch,async()=>Response.json(' '.repeat(270000))));
});
test('Windows DPAPI synthetic roundtrip scoped to provider and account', {skip:process.platform!=='win32'},async()=>{
 const source=await readFile(new URL('../../hosts/quota-sources.mjs',import.meta.url),'utf8');
 const script=source.split('const script=String.raw'+String.fromCharCode(96))[1].split(String.fromCharCode(96)+';')[0];
 const test=script.replace(/ Add-Type -AssemblyName PresentationFramework[^]*? \$k.Clear\(\)/," $json='{\"key\":\"test-only-placeholder\",\"user\":\"11\"}'");
 assert(!test.includes('ShowDialog'));
 const sealed=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(test,'utf16le').toString('base64')],{input:JSON.stringify({id:'sample',provider:'go'}),windowsHide:true,encoding:'utf8'}).trim();
 assert(!sealed.includes('test-only-placeholder'));assert.equal((await localVault({sealed,id:'sample',provider:'go'})).user,'11');
 await assert.rejects(localVault({sealed,id:'another',provider:'go'}));await assert.rejects(localVault({sealed,id:'sample',provider:'now'}));
});
test('Claude and DSH ledger totals are not fabricated input and cross-agent IDs do not collide',async t=>{
 assert.equal(usageModel({actual_model:'verified',request_model:'request'}),'verified');
 assert.equal(usageModel({model:'unknown',requested_model:'dsh-a'}),'dsh-a（请求）');
 assert.equal(usageModel({model:'auto'}),'未归属');
 const {home}=await generate(t),ledger=new RunLedger(home);
 for(const agent of ['claude','dsh'])await ledger.append(agent,{type:'stage',agent,status:'answered',model:agent==='claude'?'auto':'ds4',tokens:agent==='claude'?120:null,threadId:'shared',at:new Date(epoch).toISOString()});
 const x=await createTelemetry({home,stateHome:home,now:()=>epoch+500}).usage({scope:'bridge'});
 assert.equal(x.aggregateTokens,120);assert.equal(x.input,0);assert.equal(x.realTokens,0);assert.equal(x.missingUsage,1);assert.deepEqual(x.rows.map(r=>r.model).sort(),['ds4（请求）','未归属'].sort());
});

test('PingCodes reads only USD subscription periods from the fixed usage endpoint',async()=>{
 const auth={key:'sk-simulated-only-value'};
 const payload={mode:'unrestricted',isValid:true,unit:'USD',subscription:{
  daily_usage_usd:0,daily_limit_usd:5,weekly_usage_usd:9,weekly_limit_usd:20,
  monthly_usage_usd:22,monthly_limit_usd:100,expires_at:'2027-01-01T00:00:00Z'
 }};
 const read=body=>query('ping',auth,epoch,async(url,req)=>{
  assert.equal(url,'https://api.pingcodes.cc/v1/usage');assert.equal(req.headers.Authorization,'Bearer '+auth.key);
  assert.equal(req.redirect,'error');assert.equal(req.credentials,'omit');assert(!req.body);return Response.json(body)
 });
 const [p]=await read(payload);
 assert.deepEqual(p.rows.map(w=>[w.key,w.used,w.limit,w.unit,w.reset]),[['day',0,5,'$',null],['week',9,20,'$',null],['month',22,100,'$',null]]);
 assert.equal(p.end,Date.parse(payload.subscription.expires_at));
 const single=await read({...payload,subscription:{weekly_limit_usd:2,weekly_usage_usd:3,daily_limit_usd:null}});
 assert.equal(single[0].rows.length,1);
 for(const bad of [{balance:5},{mode:'restricted',remaining:9},{usage:{cost:3}},{...payload,isValid:false},{...payload,unit:'CNY'},{...payload,subscription:{}},{...payload,subscription:{daily_limit_usd:5}}])await assert.rejects(read(bad));
 let calls=0;
 await assert.rejects(query('ping',{key:'not-an-api-key'},epoch,()=>calls++));assert.equal(calls,0);
 for(const [status,reason] of [[401,'auth'],[403,'auth'],[404,'subscription'],[429,'rate']])
  await assert.rejects(query('ping',auth,epoch,async()=>new Response('denied',{status})),e=>e.reason===reason)
});
test('PingCodes preserves manual data until success and last-good readings after failure',async t=>{
 let fail=true;
 const lab=await generate(t,async(_,a)=>{assert.equal(a.provider,'ping');if(fail)throw Object.assign(Error('raw'),{reason:'subscription'});return {sealed:'private',plans:manual('ping',{rows:[{key:'day',used:1,limit:10}]})}});
 const id=await lab.add('ping','Claude');const prior=await lab.edit('manual',id,{snapshot:{rows:[{key:'week',used:2,limit:6}]}});
 await assert.rejects(lab.edit('bind',id),/订阅周期/);assert.deepEqual(await lab.center.list(),prior);
 fail=false;const {accounts:[a]}=await lab.edit('bind',id);assert(a.auto);assert(!JSON.stringify(a).includes('private'));
 lab.tick(300001);fail=true;const {accounts:[b]}=await lab.edit('due',id);
 assert.deepEqual(a.plans,b.plans);assert.equal(a.at,b.at);assert.match(b.error,/订阅周期/);
});
