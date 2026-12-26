import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,mkdir,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {startWorkflowRun} from '../../core/workflow-run.mjs';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';

// Previous releases permitted a pair of distinct Codex desktop threads.
// Seed an already confirmed legacy run to exercise its recovery and read-only checks.
async function legacyDesktop(f){
  const workflow={delivery:{review:{agent:'codex',model:'gpt-6.2-sol'}}};
  const {preview}=await f.runAction('preview',{workflow,visibility:'desktop',desktopProjectId:'native-project'});
  await assert.rejects(f.runAction('start',{workflow,visibility:'desktop',desktopProjectId:'native-project',
    confirmation:'confirmed',previewId:preview.id}),/更换型号/);
  return startWorkflowRun(f.home,{...f.draft,workflow,execution:{...preview,previewId:preview.id}});
}
async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'warp-execution-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoPath=join(home,'repo');
  await mkdir(repoPath);
  const calls=[],threads=new Map();
  let offline=false,lost=false,badEcho=false;
  const models=['gpt-6.2-astra','gpt-6.2-sol','auto'];
  const nativeTools=['list_projects','list_threads','read_thread','create_thread','send_message_to_thread']
    .map(name=>({namespace:'codex_app',name,inputSchema:{properties:{model:{enum:models}}}}));
  const desktopClient=()=>new DesktopClient({controllerThreadId:'host-controller',controllerTurnId:'controller-turn',
    discoverPipes:async()=>['fake-native-pipe'],version:async()=>'mock',
    config:async()=>({verifiedDesktopBuilds:['mock']}),
    rpc:async(_path,method,{tool,arguments:a}={})=>{
      if(offline)throw Error('Desktop disconnected');
      if(method==='tools/list')return {tools:nativeTools};
      let result;
      if(tool==='list_projects')result={projects:[{projectId:'native-project',projectKind:'local',hostId:'local',path:repoPath}]};
      else if(tool==='list_threads')result={threads:[...threads.values()].map(({thread})=>({...thread,projectId:'native-project'}))};
      else if(tool==='read_thread')result=threads.get(a.threadId);
      else{
        calls.push({agent:'desktop',tool,args:a});
        const threadId=a.threadId??'thread-'+calls.length,turnId='turn-'+calls.length;
        const entry=threads.get(threadId)??{thread:{id:threadId,kind:'codex',hostId:'local',cwd:repoPath,status:'idle'},turns:[]};
        entry.turns.unshift({id:turnId,status:'completed',items:[
          {type:'userMessage',text:badEcho?'other task':a.prompt},{type:'agentMessage',phase:'final_answer',text:'结果待复核'}]});
        threads.set(threadId,entry);
        if(lost)throw Error('ack lost after send');
        result={threadId,turnId};
      }
      return {success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]};
    }});
  const worker=agent=>({run:async(_scope,{jobId,prompt})=>{
    calls.push({agent,prompt});
    return {status:'answered',jobId,successVerified:true};
  }});
  const newRuntime=(workflowDesktopPolicy={beforeSend:async()=>({allowed:true,readOnly:true})})=>createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},
    adapters:{desktopClient:desktopClient(),codex:worker('background'),claude:worker('claude')},workflowDesktopPolicy});
  const rt=await newRuntime(),draft={goal:'采用本次设置',conversationId:'controller',repoPath};
  const runAction=(runAction,fields={},runtime=rt)=>runtime.callTool('agent_orchestrate',{action:'workflow_run',runAction,...draft,...fields});
  async function start(fields={}){
    const args={visibility:'desktop',desktopProjectId:'native-project',...fields};
    const {preview}=await runAction('preview',args);
    const {run}=await runAction('start',{...args,confirmation:'confirmed',previewId:preview.id});
    return run;
  }
  const send=(run,nodeId='backend',fields={},runtime=rt)=>runtime.callTool('codex_worker_run',{
    mode:'coding',prompt:'  原始派活\r\n下一行  ',conversationId:draft.conversationId,runId:run.runId,nodeId,...fields});
  const read=(run,taskId,nodeId='backend',runtime=rt)=>runtime.callTool('codex_desktop',{action:'task',
    conversationId:draft.conversationId,runId:run.runId,nodeId,taskId});
  return {home,repoPath,calls,rt,draft,newRuntime,runAction,start,send,read,
    disconnect:()=>{offline=true},reconnect:()=>{offline=false},loseAck:()=>{lost=true},badEcho:()=>{badEcho=true}};
}

test('rehearsal, panel preview, stale confirmation and cancellation do not dispatch or mutate presets',async t=>{
  const f=await fixture(t),config=join(f.home,'pipeline.json'),saved='{"trustLevel":"L2"}\n';
  await writeFile(config,saved);
  const settings={visibility:'hybrid',trustLevel:'L3',
    workflow:{activePreset:'triple_parallel',lanes:{advisor1:{agent:'codex',model:'auto'}}}};
  const panel=(runAction,fields={})=>f.rt.callTool('app_console_action',{action:'workflow_run',runAction,...f.draft,...settings,...fields});
  const plan=await f.rt.callTool('app_console_action',{action:'workflow_dry_run',goal:f.draft.goal,repoPath:f.repoPath,...settings});
  const {preview:missingProject}=await panel('preview');
  const blocked=await panel('start',{confirmation:'confirmed',previewId:missingProject.id});
  assert.equal(blocked.reason,'desktop_project_required');
  const project={desktopProjectId:'native-project'};
  const {preview}=await panel('preview',project);
  assert.deepEqual(plan.placements,preview.placements);
  assert.deepEqual(Object.fromEntries(preview.placements.filter(p=>p.agent==='codex').map(p=>[p.nodeId,p.location])),
    {adv1Plan:'background',designRev:'background',backend:'desktop'});
  const review=preview.placements.find(p=>p.nodeId==='delivery:review');
  assert.deepEqual([review.agent,review.location],['dsh','background']);
  assert.equal((await panel('start')).status,'confirmation_required');
  assert.equal((await panel('start',{...project,confirmation:'confirmed',previewId:preview.id,trustLevel:'L1'})).reason,'preview_changed');
  assert.deepEqual(await panel('start',{confirmation:'cancelled'}),{status:'cancelled',run:null});
  assert.equal((await f.runAction('status')).run,null);
  const {run}=await panel('start',{...project,confirmation:'confirmed',previewId:preview.id});
  assert.equal(run.execution.trustLevel,'L3');
  assert.equal(run.execution.visibility,'hybrid');
  assert.equal((await panel('start',{...project,confirmation:'confirmed',previewId:preview.id})).run.runId,run.runId);
  assert.equal(await readFile(config,'utf8'),saved);
  assert.deepEqual(f.calls,[]);
});

test('state-only and unfinished selection cannot use bound dispatch; L1 gates background dispatch',async t=>{
  const f=await fixture(t);
  const {run:legacy}=await f.runAction('start');
  await assert.rejects(f.send(legacy),/旧工作流/);
  await f.runAction('finish',{runId:legacy.runId,status:'cancelled'});
  await assert.rejects(f.send(legacy),/already finished/);
  const run=await f.start({visibility:'background',trustLevel:'L1'});
  await assert.rejects(f.send(run),/L1/);
  await assert.rejects(f.rt.callTool('codex_worker_run',{prompt:'o',conversationId:f.draft.conversationId}),/runId/);
  assert.equal((await f.send(run,'backend',{dispatchConfirmed:true})).status,'answered');
  assert.deepEqual(f.calls.map(c=>c.agent),['background']);
});

test('desktop sends raw work to the confirmed native project, keeps review separate and reattaches after restart',async t=>{
  const f=await fixture(t),run=await legacyDesktop(f);
  assert.equal((await f.rt.callTool('app_console_action',{action:'codex_projects'})).nativeProjects[0].projectId,'native-project');
  const receipt=await f.send(run);
  assert.equal(receipt.status,'submitted');
  assert.deepEqual(f.calls[0].args.target,{type:'project',projectId:'native-project',environment:{type:'local'}});
  assert.equal(f.calls[0].args.prompt,'  原始派活\r\n下一行  ');
  await assert.rejects(f.send(run,'backend',{mode:'review'}),/单独/);
  const review=await f.rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'codex',slot:'review',
    prompt:' 原始审查 ',runId:run.runId,nodeId:'delivery:review',conversationId:f.draft.conversationId});
  assert.equal(review.status,'submitted');
  assert.notEqual(review.threadId,receipt.threadId);
  assert.equal(f.calls[1].args.prompt,' 原始审查 ');
  assert.notEqual(f.calls[1].args.model,f.calls[0].args.model);
  const runtime=await f.newRuntime();
  const answer=await f.read(run,receipt.jobId,'backend',runtime);
  assert.equal(answer.status,'answered');
  assert.equal(answer.promptVerified,true);
  assert.equal(answer.successVerified,false);
  const resumed=await f.runAction('status',{runId:run.runId},runtime);
  const step=resumed.run.steps.find(s=>s.nodeId==='backend');
  assert.equal(resumed.run.execution.visibility,'desktop');
  assert.equal(step.desktopBinding.threadId,receipt.threadId);
  assert.equal(step.status,'degraded');
  assert.equal(f.calls.length,2);
});

test('desktop connection failures block and allow safe recovery; unknown acknowledgements cannot be retried',async t=>{
  const f=await fixture(t),run=await f.start();
  f.disconnect();
  const disconnected=await f.send(run);
  assert.equal(disconnected.status,'blocked');
  assert.equal(disconnected.reason,'desktop_project_unverified');
  assert.deepEqual(f.calls,[]);
  f.reconnect();
  f.loseAck();
  const receipt=await f.send(run);
  assert.equal(receipt.submissionStatus,'unknownSubmission');
  assert.equal(receipt.status,'blocked');
  const restarted=await f.newRuntime();
  const again=await f.send(run,'backend',{},restarted);
  assert.equal(again.jobId,receipt.jobId);
  assert.equal(again.status,'blocked');
  assert.equal(f.calls.length,1);
  assert.equal((await f.runAction('status',{runId:run.runId})).run.status,'blocked');
});

test('desktop native turn must contain the exact prompt before the answer can be used',async t=>{
  const f=await fixture(t),run=await f.start();
  f.badEcho();
  const receipt=await f.send(run),read=await f.read(run,receipt.jobId);
  assert.equal(read.status,'blocked');
  assert.equal(read.reason,'desktop_submission_unknown');
  await assert.rejects(f.runAction('step',{runId:run.runId,nodeId:'backend',stepStatus:'succeeded'}),/回读/);
  assert.equal(f.calls.length,1);
});

test('hybrid applies the preview routes and leaves non-Codex dispatch on its own adapter',async t=>{
  const f=await fixture(t);
  const run=await f.start({visibility:'hybrid',workflow:{activePreset:'triple_parallel',
    lanes:{advisor1:{agent:'codex',model:'auto'},advisor2:{agent:'claude',model:'auto'}}}});
  assert.equal((await f.send(run,'adv1Plan',{mode:'ask'})).status,'answered');
  const claude=await f.rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'claude',slot:'propose',
    prompt:'顾问原文',runId:run.runId,nodeId:'adv2Plan',conversationId:f.draft.conversationId});
  assert.equal(claude.status,'answered');
  assert.equal((await f.send(run)).status,'submitted');
  assert.deepEqual(f.calls.map(c=>c.agent),['background','claude','desktop']);
});

test('a review without a verified read-only host, or a reused development thread, cannot send',async t=>{
  const f=await fixture(t),run=await legacyDesktop(f);
  const noPolicy=await f.newRuntime({});
  const dev=await f.send(run,'backend',{},noPolicy);
  assert.equal(dev.status,'submitted');
  const reviewArgs={action:'dispatch_agent',agent:'codex',slot:'review',
    prompt:'独立审查',runId:run.runId,nodeId:'delivery:review',conversationId:f.draft.conversationId};
  const denied=await noPolicy.callTool('agent_orchestrate',reviewArgs);
  assert.equal(denied.reason,'desktop_read_only_unverified');
  const wrongRole=await f.newRuntime({beforeSend:async()=>({allowed:true,readOnly:true}),
    resolveBinding:async()=>({projectId:'native-project',threadId:dev.threadId})});
  const collision=await wrongRole.callTool('agent_orchestrate',reviewArgs);
  assert.equal(collision.reason,'desktop_review_not_independent');
  assert.equal(f.calls.length,1);
});

test('panel and MCP share control versions, scope, dispatch lock and the verified thread',async t=>{
  const f=await fixture(t), run=await f.start();
  const ref={action:'desktop_control',conversationId:f.draft.conversationId,runId:run.runId,nodeId:'backend',repoPath:f.repoPath};
  const control=(operation,version,extra={})=>f.rt.callTool('app_console_action',{...ref,operation,version,...extra});
  const inventory=await f.rt.callTool('app_console_action',{action:'desktop_projects'});
  assert.equal(inventory.projects[0].id,'native-project');
  assert.equal((await control('status',0)).mode,'auto');
  const contenders=await Promise.allSettled([control('takeover',0),control('takeover',0)]);
  assert.equal(contenders.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await f.send(run)).reason,'desktop_control_blocked');
  assert.equal(f.calls.length,0);
  await assert.rejects(control('release',1,{conversationId:'unrelated'}));
  await assert.rejects(control('release',0));
  const next=await f.newRuntime();
  assert.equal((await next.callTool('agent_orchestrate',{...ref,operation:'release',version:1})).mode,'auto');
  const receipt=await f.send(run);
  assert.equal(receipt.status,'submitted');assert.equal(f.calls.length,1);
  const held=await control('takeover',2);
  assert.equal(held.threadId,receipt.threadId);assert.equal(held.inFlight,true);
  assert.equal((await f.read(run,receipt.jobId)).status,'answered');
  assert.equal((await control('status',3)).mode,'manual');
  assert.equal((await control('release',3)).mode,'auto');
  assert.equal(f.calls.length,1);
});

test('native creation hides the delegation without outputs, read older items to recover exact input',async t=>{
  const f=await fixture(t),run=await f.start(),job=await f.send(run);
  const client=f.rt.desktopClient, original=client.call.bind(client), observed=[];
  client.call=async(tool,args,...rest)=>{
    const data=await original(tool,args,...rest);
    if(tool!=='read_thread')return data;
    observed.push(args);
    const turn=data.turns[0],prompt=turn.items[0].text;
    if(!args.itemCursor) return {...data,turns:[{...turn,items:turn.items.slice(1),nextItemCursor:'first'}]};
    const item={type:'functionCallOutput',namespace:'codex_app',name:'create_thread'};
    if(args.includeOutputs)item.output={text:`<codex_delegation>\n  <source_thread_id>host-controller</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>`,truncated:false};
    return {...data,turns:[{...turn,items:[item]}]};
  };
  const result=await f.read(run,job.jobId);
  assert.equal(result.status,'answered');assert.equal(result.promptVerified,true);
  assert.equal(observed.length,2);assert.equal(observed[1].includeOutputs,true);
  assert.equal(observed[1].maxOutputCharsPerItem,20000);
});

test('reordered ownership and a loop in item pagination must not produce a verified answer',async t=>{
  const f=await fixture(t),run=await f.start(),job=await f.send(run);
  const client=f.rt.desktopClient,original=client.call.bind(client);let moved=true,reads=0;
  client.call=async(tool,args,...rest)=>{
    if(tool==='list_threads'&&moved)return {threads:[]};
    const data=await original(tool,args,...rest);
    if(tool==='read_thread'){reads++;return {...data,turns:data.turns.map(t=>({...t,nextItemCursor:'same'}))};}
    return data;
  };
  assert.notEqual((await f.read(run,job.jobId)).status,'answered');assert.equal(reads,0);
  moved=false;assert.notEqual((await f.read(run,job.jobId)).status,'answered');assert.ok(reads<=2);
});

test('桌面锁定型号随工作流保存，重启后无证据或型号不符都不接受答复也不重发',async t=>{
  const f=await fixture(t),run=await f.start();
  const args={action:'dispatch_agent',agent:'codex',lane:'builder',slot:'backend',prompt:'原文',model:'gpt-6.2-astra',
    failoverPolicy:{lockModel:true},runId:run.runId,nodeId:'backend',conversationId:f.draft.conversationId};
  const receipt=await f.rt.callTool('agent_orchestrate',args);
  assert.equal(receipt.status,'submitted');
  const runtime=await f.newRuntime();let observed;
  runtime.adapters.desktop.evidence.read=async()=>observed&&{model:observed};
  const read=()=>f.read(run,receipt.jobId,'backend',runtime);
  const absent=await read();assert.equal(absent.reason,'desktop_model_unverified');assert.equal(absent.answer,undefined);
  observed='gpt-6.2-sol';const mismatch=await read();
  assert.equal(mismatch.reason,'desktop_model_mismatch');assert.equal(mismatch.answer,undefined);
  assert.equal(mismatch.observedModel,observed);assert.equal(mismatch.requestedModel,args.model);
  await runtime.callTool('agent_orchestrate',{...args,failoverPolicy:{lockModel:false}});
  assert.equal(f.calls.length,1);
  const {run:latest}=await f.runAction('status',{runId:run.runId},runtime);
  const step=latest.steps.find(s=>s.nodeId==='backend');
  assert.equal(step.status,'blocked');assert.equal(step.desktopBinding.retryable,false);
  assert.equal(step.desktopBinding.lockedModel,args.model);
  observed=args.model;assert.equal((await read()).status,'answered');assert.equal(f.calls.length,1);
});

test('replaced project invalidates the preview and blocks even a confirmed run',async t=>{
  const f=await fixture(t),args={visibility:'desktop',desktopProjectId:'native-project'};
  const {preview}=await f.runAction('preview',args);
  await rename(f.repoPath,f.repoPath+'-first');await mkdir(f.repoPath);
  const stale=await f.runAction('start',{...args,confirmation:'confirmed',previewId:preview.id});
  assert.equal(stale.reason,'preview_changed');
  const run=await f.start();
  await rename(f.repoPath,f.repoPath+'-second');await mkdir(f.repoPath);
  assert.equal((await f.send(run)).reason,'desktop_project_unverified');
  assert.deepEqual(f.calls,[]);
});
test('replace during authorization fails before desktop mutation; read-only asks require enforcement',async t=>{
  const f=await fixture(t),run=await f.start();
  const bare=await f.newRuntime({});
  assert.equal((await f.send(run,'backend',{mode:'ask'},bare)).reason,'desktop_read_only_unverified');
  const race=await f.newRuntime({beforeSend:async()=>{
    await rename(f.repoPath,f.repoPath+'-old');await mkdir(f.repoPath);
    return {allowed:true};
  }});
  assert.equal((await f.send(run,'backend',{},race)).status,'blocked');
  assert.deepEqual(f.calls,[]);
});

test('creation must match the actual desktop sender, complete input and one final answer',async t=>{
 const f=await fixture(t),run=await f.start(),receipt=await f.send(run);
 assert.equal(f.calls[0].args.title,'经纬 · backend · '+run.runId.slice(0,8));
 const native=f.rt.desktopClient,call=native.call.bind(native);
 let source='other',duplicate=false,unmarked=false;
 native.call=async(tool,...rest)=>{
   const raw=await call(tool,...rest);
   if(tool!=='read_thread')return raw;
   const result=structuredClone(raw),items=result.turns[0].items;
   const text='<codex_delegation><source_thread_id>'+source+'</source_thread_id><input>'+items[0].text+'</input></codex_delegation>';
   items[0]={type:'functionCallOutput',namespace:'codex_app',name:'create_thread',output:{text}};
   if(duplicate)items.push(items[1]);
   if(unmarked)delete items[1].phase;
   return result;
 };
 assert.equal((await f.read(run,receipt.jobId)).status,'blocked');
 source='host-controller';duplicate=true;
 assert.equal((await f.read(run,receipt.jobId)).status,'blocked');
 duplicate=false;unmarked=true;
 assert.equal((await f.read(run,receipt.jobId)).status,'blocked');
 unmarked=false;
 assert.equal((await f.read(run,receipt.jobId)).status,'answered');
 assert.equal(f.calls.length,1);
});

test('empty history is pending, temporary disconnection cannot destroy a verified creation',async t=>{
 const f=await fixture(t),run=await f.start(),job=await f.send(run);
 const native=f.rt.desktopClient,original=native.call.bind(native);
 native.call=async(tool,...args)=>{
   const r=await original(tool,...args);
   return tool==='read_thread'?{...r,turns:[]}:r;
 };
 assert.equal((await f.read(run,job.jobId)).status,'submitted');
 native.call=original;
 const good=await f.read(run,job.jobId);
 assert.equal(good.status,'answered');
 f.disconnect();
 const view=await f.rt.adapters.desktop.status(f.draft.conversationId,job.jobId);
 assert.equal(view.status,'unknownSubmission');assert.equal(view.answer,undefined);
 const saved=await f.rt.adapters.desktop.store.get(job.jobId);
 assert.equal(saved.status,'answered');assert.equal(saved.answer,good.answer);
});

test('during automatic follow-up an edit after authorization freezes the module before native send',async t=>{
  const f=await fixture(t),run=await f.start();
  const first=await f.send(run);
  assert.equal((await f.read(run,first.jobId)).status,'answered');
  const extra={runId:run.runId,nodeId:'next',parentNodeId:'backend',stepStatus:'running',dynamic:true};
  await f.runAction('step',extra);
  const client=f.rt.desktopClient,call=client.call.bind(client);
  let late=false;
  client.call=async(name,args,...options)=>{
    const r=await call(name,args,...options);
    if(name==='read_thread'){
      if(!args.includeOutputs)late=true;
      if(late)r.turns[0].items[0].text='人工刚刚修改了原文';
    }
    return r;
  };
  const next=await f.send(run,'next',{prompt:'再次确认'});
  assert.ok(late);
  assert.equal(f.calls.length,1);
  assert.equal(next.status,'blocked');
  const ctrl=(operation,version,acknowledged)=>f.rt.callTool('agent_orchestrate',{
    action:'desktop_control',runId:run.runId,conversationId:f.draft.conversationId,
    nodeId:'backend',operation,version,acknowledged});
  const paused=await ctrl('status');
  assert.equal(paused.mode,'attention');
  assert.equal(paused.reviewNodeId,'backend');
  assert.equal(paused.requiresAcknowledgement,true);
  assert.equal((await ctrl('release',paused.version,true)).mode,'auto');
  assert.equal((await f.send(run,'next',{prompt:'再次确认'})).status,'submitted');
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].args.threadId,first.threadId);
});

test('stop while a follow-up is preparing cannot send or reopen the original workflow',async t=>{
  const f=await fixture(t),run=await f.start(),first=await f.send(run);
  assert.equal((await f.read(run,first.jobId)).status,'answered');
  await f.runAction('step',{runId:run.runId,nodeId:'next',parentNodeId:'backend',stepStatus:'running',dynamic:true});
  const client=f.rt.desktopClient,call=client.call.bind(client);
  client.call=async(name,args,...options)=>{
    const r=await call(name,args,...options);
    if(name==='read_thread'&&!args.includeOutputs)
      await f.runAction('finish',{runId:run.runId,status:'cancelled'});
    return r;
  };
  assert.equal((await f.send(run,'next',{prompt:'no late send'})).status,'blocked');
  assert.equal(f.calls.length,1);
  assert.equal((await f.runAction('status',{runId:run.runId})).run.status,'cancelled');
});
