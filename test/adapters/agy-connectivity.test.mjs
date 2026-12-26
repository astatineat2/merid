import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgyAdapter,parseAgyResponse} from '../../adapters/agy-cli.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {computeAgentAvailability,probeConnectivity} from '../../core/agent-availability.mjs';

async function temp(t){
 const home=await mkdtemp(join(tmpdir(),'warp-561-'));
 t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
 return home;
}
test('modern CLI response, legacy format and failure receipts are distinct',()=>{
 assert.equal(parseAgyResponse({status:'SUCCESS',response:'WARP-OK'}).answer,'WARP-OK');
 assert.equal(parseAgyResponse({result:'ok'}).answer,'ok');
 for(const row of [{error:'error',result:'WARP-OK'},{status:'FAILED',response:'WARP-OK'},{response:'WARP-OK'},{status:'SUCCESS',response:''}]){
   assert.throws(()=>parseAgyResponse(row));
 }
});
test('single agy probe uses OAuth, an empty directory, fixed echo and no paid overflow', async t=>{
 const home=await temp(t),calls=[];
 let folder;
 const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({bin:'fake',available:true,version:'1.6.1'}),
   invoke:async(_,args,{cwd,env})=>{
     calls.push(args);folder=cwd;
     assert.deepEqual(await readdir(cwd),[]);
     assert.notEqual(cwd,process.cwd());assert.equal(env.GEMINI_API_KEY,undefined);
     if(args[0]==='login')return 'Signed in (Google OAuth).';
     assert.ok(args.includes('--disable-slash-commands'));
     const settings=JSON.parse(args[args.indexOf('--settings')+1]);
     assert.equal(settings.useG1Credits,false);assert.equal(settings.modelProvider,'');assert.equal(settings.toolPermission,'strict');
     assert.ok(settings.permissions.deny.includes('command(*)'));
     assert.equal(args[args.indexOf('--model')+1],'gemini-4-neon-low');
     return JSON.stringify({status:'SUCCESS',response:'WARP-OK'});
   }});
 const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{agy}});
 const r=await rt.callTool('agent_orchestrate',{action:'connectivity_probe',agents:['gemini','gemini']});
 assert.equal(r.results.gemini.ok,true);assert.equal(r.expectedCalls,1);
 assert.equal(r.results.gemini.observedModel,null);assert.equal(calls.length,2);
 await assert.rejects(stat(folder),{code:'ENOENT'});
 const s=await rt.callTool('agent_orchestrate',{action:'connectivity_status'});
 assert.equal(s.agentAvailability.agents.gemini.status,'ok');assert.equal(calls.length,2);
});
test('desktop detection never proves CLI, stale model success expires, unavailable CLI skips dispatch',async t=>{
 const home=await temp(t),health={agy:{available:false,desktopInstalled:true}};
 const c=await probeConnectivity({home,health,agents:['gemini'],adapters:{},now:1});
 assert.equal(c.expectedCalls,0);assert.equal(c.availability.agents.gemini.cliAvailable,false);
 assert.equal(c.availability.agents.gemini.desktopInstalled,true);
 assert.equal(c.availability.testedExternalCount,0);
 assert.match(c.availability.agents.gemini.reason,/agy/);
 const connectivity={ttlMs:10,agents:{gemini:{ok:true,checkedAt:10}}};
 assert.equal(computeAgentAvailability({health,connectivity,now:11}).agents.gemini.status,'fail');
 health.agy.available=true;
 const g=computeAgentAvailability({health,connectivity,now:25}).agents.gemini;
 assert.equal(g.label,'待复测');assert.notEqual(g.status,'ok');
});
test('login failure and wrong model answers never count as connected',async t=>{
 const home=await temp(t);
 const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({bin:'fake',available:true}),invoke:async(_,args)=>{
   assert.deepEqual(args,['login','--status']);return 'signed out';
 }});
 const probe=()=>probeConnectivity({home,health:{agy:{available:true}},agents:['gemini'],adapters:{agy}});
 assert.match((await probe()).results.gemini.error,/agy login/);
 agy.invoke=async(_,args)=>args[0]==='login'?'Google OAuth':'{"status":"SUCCESS","response":"not OK"}';
 assert.equal((await probe()).availability.agents.gemini.status,'fail');
});
test('Windows rejects batch shims before probing and records observed model in the stage ledger',async()=>{
 const {locateBinary}=await import('../../adapters/codex-app-server/binary-locator.mjs');
 const f=await locateBinary('agy',{platform:'win32',env:{AGY_BIN:join(tmpdir(),'agy.cmd')},probe:()=>assert.fail()});
 assert.equal(f.available,false);assert.match(f.diagnostics[0],/agy.exe/);
 const rows=[];
 const adapter=new AgyAdapter({config:{archiveEnabled:false},ledger:{append:async (_,data)=>rows.push(data)},
   locate:async()=>({available:true,bin:'mock',version:'1.6.1'}),
   invoke:async()=>JSON.stringify({status:'SUCCESS',model:'observed',response:'fixture'})});
 const r=await adapter.run('test',{prompt:'fixture',model:'requested'});
 assert.equal(r.observedModel,'observed');assert.equal(rows.at(-1).model,'requested');
 assert.equal(rows.at(-1).observedModel,'observed');
});
test('four-agent test addresses agy once, default legacy callers never start agy',async t=>{
 const home=await temp(t),sent=[];
 const adapters=Object.fromEntries(['agy','codex','claude','dsh'].map(a=>[a,{run:async()=>{sent.push(a);return {status:'answered',answer:'WARP-OK'}}}]));
 await probeConnectivity({home,adapters});assert.equal(sent.includes('agy'),false);
 const r=await probeConnectivity({home,adapters,agents:['gemini','claude','codex','dsh']});
 assert.equal(r.expectedCalls,4);assert.equal(r.availability.connectedExternalCount,4);assert.equal(sent.filter(x=>x==='agy').length,1);
});

import {antigravityCatalog,readCachedModelCatalog} from '../../core/model-discovery.mjs';
import {agyVariants} from '../../hosts/mcp-app/src/workflow.js';
import {normalizeWorkflow,MODEL_CATALOG} from '../../core/workflow-engine.mjs';
test('Antigravity models reads the catalogue only and ignores noise, duplicates and secrets',async t=>{
 const home=await temp(t);
 const cli=new AgyAdapter({locate:async()=>({available:true,bin:'fake'}),invoke:async(bin,args)=>{
   assert.deepEqual(args,['models']);assert.equal(bin,'fake');
   return 'Fetching available models...\r\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\r\nclaude-opus-5-5-high\tsecond\nsk-not-for-display\tbad\nnew-id  new model\n';
 }});
 const base=(await readCachedModelCatalog(home)).agents;
 const results=await antigravityCatalog(cli)(base);
 assert.deepEqual(results.gemini.cliIds,['claude-opus-5-5-high','new-id']);
 assert.deepEqual(results.gemini.models,results.gemini.cliIds);
 assert.equal(results.claude.models.includes('claude-opus-5-5-high'),false);
 assert.equal(results.gemini.families[0].versions[0].trust,'available');
 assert.equal(results.gemini.families.at(-1).key,'other');
});
test('Antigravity groups 23 IDs into seven families, selects exact IDs and leaves effort empty',async t=>{
 const base=(await readCachedModelCatalog(await temp(t))).agents;
 const {gemini:g}=await antigravityCatalog({models:async()=>MODEL_CATALOG.gemini.models})(base);
 assert.equal(g.models.length,23);assert.equal(g.label,'Antigravity');
 assert.deepEqual(g.families.map(f=>[f.label,f.versions.length]),[
  ['Gemini Neon',4],['Gemini Carbon',3],['Gemini Helium',4],['Gemini Hydrogen',4],
  ['Orchestrator',2],['Claude Opus 5.5',3],['Claude Sonnet 5.5',3]]);
 assert.deepEqual(agyVariants(g,'gemini-pro-orchestrator').map(v=>v.label),['Neon','Carbon']);
 assert.deepEqual(agyVariants(g,'gemini-4-carbon-high').map(v=>v.label),['Low','Medium','High']);
 assert.equal(agyVariants(g,'gemini-helium-medium').at(-1).id,'gemini-helium-xhigh');
 for(const id of g.models){
   const w=normalizeWorkflow();Object.assign(w.lanes.advisor1,{agent:'gemini',model:id,effort:''});
   const a=normalizeWorkflow(JSON.parse(JSON.stringify(w))).lanes.advisor1;
   assert.equal(a.agent,'gemini');assert.equal(a.model,id);assert.equal(a.effort,'');
 }
});
test('Antigravity refresh coalesces, preserves custom models and distinguishes stale/failed/live',async t=>{
 const base=(await readCachedModelCatalog(await temp(t))).agents;
 let count=0,now=0,result=[];
 const read=antigravityCatalog({models:async()=>{count++;if(!result)throw Error('offline');return result}},{clock:()=>now});
 assert.equal((await read(base)).gemini.directory,'fallback');
 assert.ok((await read(base)).gemini.families.every(f=>f.versions.every(v=>v.trust==='reference')));
 assert.equal(count,1);
 result=['gemini-helium-low'];now=31000;
 await Promise.all([read(base),read(base)]);assert.equal(count,2);
 assert.deepEqual((await read(base)).gemini.models,result);
 result=null;
 const stale=await read(base,true);assert.equal(stale.gemini.directory,'cached');
 assert.equal(stale.gemini.families[0].versions[0].trust,'reference');
 result=['claude-sonnet-5-5-medium'];
 base.gemini.entries.push({id:'manual',source:'custom'});
 const next=await read(base,true);
 assert.equal(next.gemini.directory,'live');assert.deepEqual(next.gemini.models,[...result,'manual']);
 assert.equal(count,4);
});
