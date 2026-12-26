import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm,mkdir,writeFile,utimes,access} from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import {createMcpRuntime,handleJsonRpc,startStdioServer,TOOLS} from '../../hosts/mcp-server.mjs';
import {runDryRun} from '../../scripts/dry-run.mjs';
import {runCleanup} from '../../scripts/cleanup.mjs';

async function tempDir(t){
  const dir=await mkdtemp(join(tmpdir(),'mcp-e2e-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  return dir;
}

test('MCP stdio framing handles initialize, tools/list (8 tools), and error framing',async t=>{
  const home=await tempDir(t);
  const configDir=join(home,'cfg');
  await mkdir(configDir,{recursive:true});
  const runtime=await createMcpRuntime({config:{stateHome:home},configDir});
  const input=new PassThrough();
  const output=new PassThrough();
  const lines=[];
  output.setEncoding('utf8');
  output.on('data',chunk=>{for(const l of chunk.split('\n').filter(Boolean))lines.push(JSON.parse(l));});
  const srv=startStdioServer(runtime,{input,output});
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n');
  input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  input.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})+'\n');
  input.write(JSON.stringify({jsonrpc:'2.0',id:3,method:'unknown/method'})+'\n');
  input.end();
  await srv.done();
  assert.equal(lines.length,3);
  assert.equal(lines[0].result.serverInfo.name,'codex-dual-bridge');
  assert.deepEqual(lines[1].result.tools.map(x=>x.name),TOOLS.map(x=>x.name));
  assert.equal(lines[1].result.tools.length,8);
  assert.equal(lines[2].error.code,-32601);
});

test('agent_orchestrate covers pipeline update, dry_run folding, handoff card lifecycle, and custom prompts',async t=>{
  const home=await tempDir(t);
  const configDir=join(home,'cfg');
  await mkdir(configDir,{recursive:true});
  const runtime=await createMcpRuntime({config:{stateHome:home},configDir});

  // Update pipeline trust level & preset
  const upd=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:10,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'update_pipeline',preset:'p3',trustLevel:'L1'}}});
  assert.equal(upd.result.isError,false);
  assert.equal(upd.result.structuredContent.pipeline.trustLevel,'L1');
  assert.equal(upd.result.structuredContent.pipeline.defaultPreset,'p3');

  // Dry-run p3 (6 stages -> 5 folded groups because frontend+backend are both codex)
  const dry=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:11,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'dry_run',preset:'p3',prompt:'Build feature X'}}});
  assert.equal(dry.result.isError,false);
  assert.equal(dry.result.structuredContent.stageCount,6);
  assert.equal(dry.result.structuredContent.foldedGroupCount,5);

  // Handoff board lifecycle: publish -> list -> claim -> complete
  const pub=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:12,method:'tools/call',params:{name:'agent_orchestrate',arguments:{
    action:'handoff_publish',actor:'antigravity',codexThreadId:'11111111-2222-3333-4444-555555555555',
    card:{goal:'Ship V1',decisions_and_rejections:['Use neutral MCP'],anchors:['core/task-store.mjs'],blockers:[],next_action:'Run E2E'},
  }}});
  const cardId=pub.result.structuredContent.id;
  assert.equal(pub.result.structuredContent.status,'ready_for_handoff');
  const claimed=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:13,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'handoff_claim',cardId,actor:'dsh'}}});
  assert.equal(claimed.result.structuredContent.status,'claimed');
  const done=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:14,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'handoff_complete',cardId,actor:'dsh'}}});
  assert.equal(done.result.structuredContent.status,'completed');

  // Custom prompt append save -> preview -> reset
  const saved=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:15,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'prompt_save',agent:'codex',mode:'append',templateText:'Write concise Chinese comments.'}}});
  assert.equal(saved.result.structuredContent.saved,true);
  const prev=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:16,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'prompt_preview',agent:'codex',slot:'backend',prompt:'Fix bug'}}});
  assert.match(prev.result.structuredContent.prompt,/Write concise Chinese comments\./);
  const reset=await handleJsonRpc(runtime,{jsonrpc:'2.0',id:17,method:'tools/call',params:{name:'agent_orchestrate',arguments:{action:'prompt_reset',agent:'codex'}}});
  assert.equal(reset.result.structuredContent.reset,true);
});

test('codex_worker_run and agent_orchestrate dispatch mocked codex, dsh, and claude safely',async t=>{
  const home=await tempDir(t);
  const configDir=join(home,'cfg');
  await mkdir(configDir,{recursive:true});
  const calls=[];
  const mockCodex={
    run:async(scope,args)=>{calls.push(['codex',scope,args.prompt]);return {jobId:'j-codex',status:'answered',answer:'codex ok',successVerified:false};},
    status:async()=>({jobId:'j-codex',status:'answered',answer:'codex ok',successVerified:false}),
    cancel:async()=>({requested:true}),
    models:async()=>[{id:'gpt-6.2-astra'}],
    quota:async()=>({remaining:90}),
  };
  const mockClaude={
    run:async(scope,args)=>{calls.push(['claude',scope,args.prompt]);return {jobId:'j-claude',status:'answered',answer:'claude ok',observedModel:'claude-opus-5-5',successVerified:false};},
    status:async()=>({jobId:'j-claude',status:'answered',observedModel:'claude-opus-5-5',successVerified:false}),
    cancel:async()=>({requested:true}),
  };
  const runtime=await createMcpRuntime({config:{stateHome:home},configDir,adapters:{codex:mockCodex,claude:mockClaude}});

  // Dry run skips codex execution
  const dry=await runtime.callTool('codex_worker_run',{prompt:'test',dryRun:true,ir:{goal:'Refactor auth',scope:['src/auth.mjs'],forbidden:['.env'],rejected:[],acceptance:['npm test'],context:''}});
  assert.equal(dry.dryRun,true);
  assert.equal(calls.length,0);

  // Live mock dispatch to codex + claude
  const r1=await runtime.callTool('codex_worker_run',{scope:'s1',prompt:'Implement module'});
  assert.equal(r1.answer,'codex ok');
  const r2=await runtime.callTool('agent_orchestrate',{action:'dispatch_agent',scope:'s1',agent:'claude',slot:'advise',ir:{goal:'Review auth design',scope:[],forbidden:[],rejected:[],acceptance:[],context:''}});
  assert.equal(r2.observedModel,'claude-opus-5-5');
  assert.equal(calls.length,2);
  assert.match(calls[1][2],/<task>Review auth design<\/task>/);
});

test('scripts dry-run and cleanup archive old ledgers only with --apply',async t=>{
  const home=await tempDir(t);
  const runsDir=join(home,'runs');
  await mkdir(runsDir,{recursive:true});
  const oldFile=join(runsDir,'old-run.jsonl');
  await writeFile(oldFile,'{"type":"stage","slot":"backend","durationMs":10,"at":"2026-01-01T00:00:00Z"}\n','utf8');
  const oldDate=new Date(Date.now()-45*86400000);
  await utimes(oldFile,oldDate,oldDate);

  const preview=await runDryRun({preset:'p3',goal:'Demo task'});
  assert.equal(preview.foldedGroupCount,5);

  const cDry=await runCleanup({apply:false,days:30,home,worktreeDir:join(home,'no-wt')});
  assert.deepEqual(cDry.runsToArchive,['old-run.jsonl']);
  assert.deepEqual(cDry.runsArchived,[]);

  const cApply=await runCleanup({apply:true,days:30,home,worktreeDir:join(home,'no-wt')});
  assert.deepEqual(cApply.runsArchived,['old-run.jsonl']);
  await access(join(runsDir,'archive','old-run.jsonl'));
});

test('explicit model travels through worker and all dispatch routes; omitted stays omitted',async t=>{
  const home=await tempDir(t),fake={run:async(_,args)=>args};
  const rt=await createMcpRuntime({config:{stateHome:home},configDir:home,adapters:{codex:fake,claude:fake,agy:fake,dsh:fake}});
  for(const [name,args] of [['codex_worker_run',{}],...['codex','claude','gemini','dsh'].map(agent=>['agent_orchestrate',{action:'dispatch_agent',agent}])]){
    const params={...args,prompt:'check'};assert.equal(Object.hasOwn(await rt.callTool(name,params),'model'),false);
    assert.equal((await rt.callTool(name,{...params,model:'future model 2'})).model,'future model 2');
    await assert.rejects(rt.callTool(name,{...params,model:'invalid\nmodel'}));
  }
});
