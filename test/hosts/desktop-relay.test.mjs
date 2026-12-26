import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DesktopAdapter} from '../../adapters/codex-desktop-ipc/index.mjs';
import {desktopControl} from '../../hosts/desktop-control.mjs';
import {createMcpRuntime,handleJsonRpc} from '../../hosts/mcp-server.mjs';
import {worktreeGit} from '../../core/worktree.mjs';

const relay=rt=>(action,args={})=>rt.callTool('codex_desktop',{action,...args});
const jsonRpc=(rt,method,params)=>handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method,params});

async function fixture(t,{trustLevel='L2',visibility='desktop',folder=false}={}){
  const home=await realpath(await mkdtemp(join(tmpdir(),'warp-relay-')));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:30}));
  const repoPath=join(home,'repo'),otherRepo=join(home,'other');
  await Promise.all([repoPath,otherRepo].map(async dir=>{await mkdir(dir);if(!folder)await worktreeGit(dir,['init','-q']);}));
  const controllerThreadId='controller',controllerTurnId='host-turn';
  const config={stateHome:home,telemetryHome:home,controllerThreadId,controllerTurnId};
  const sender={kind:'claude',conversationId:'claude-session',repoPath};
  const native={connected:true,sends:[],authorizations:[],history:new Map(),ack:async value=>value};
  const runtime=(host,workflowDesktopPolicy,identity={})=>{
    const client={controllerThreadId,controllerTurnId,...identity,
      async discover(){
        this.pipe=native.connected?'simulated-pipe':null;
        this.tools=native.connected?[{name:'create_thread'}]:[];
        return native.connected;
      },
      async workflowProject(projectId,path){
        assert.equal(projectId,'native-project');
        assert.equal(path.toLowerCase(),repoPath.toLowerCase());
        return {projectId,repoPath};
      },
      async verifyWorkflowThread(id,projectId){
        if(!native.connected||native.history.get(id)?.thread.projectId!==projectId)throw Error('No project evidence');
      },
      async call(method,args,options){
        assert.equal(method,'create_thread');
        assert.equal(options.mutation,true);
        assert.deepEqual(args.target,{type:'project',projectId:'native-project',environment:{type:'local'}});
        const ref={threadId:'desktop-'+(native.sends.length+1),turnId:'turn-'+(native.sends.length+1)};
        native.sends.push(args.prompt);
        native.history.set(ref.threadId,{thread:{id:ref.threadId,kind:'codex',hostId:'local',cwd:repoPath,projectId:'native-project'},
          turns:[{id:ref.turnId,status:'completed',items:[{type:'userMessage',text:args.prompt},{type:'agentMessage',phase:'final_answer',text:'Finished fixture.'}]}]});
        return native.ack(ref);
      },
      async readTask(job){
        if(!native.connected)throw Error('Disconnected');
        return native.history.get(job.threadId);
      },
    };
    const desktop=new DesktopAdapter({home,client,evidence:{read:async()=>null}});
    return createMcpRuntime({config,configDir:home,adapters:{desktop,desktopClient:client},
      desktopRelayHost:host,workflowDesktopPolicy});
  };
  const owner=(decision={accepted:true,dispatchConfirmed:true},policy,identity)=>runtime({
    kind:'codex',controllerThreadId,controllerTurnId,async authorize(row){
      native.authorizations.push(row);
      return typeof decision==='function'?decision(row):decision;
    },
  },policy,identity);
  const source=await runtime(sender);
  async function start(rt=source,origin=sender){
    const input={action:'workflow_run',conversationId:origin.conversationId,repoPath:origin.repoPath,goal:'relay fixture',
      visibility,desktopProjectId:'native-project',trustLevel,workflow:{lanes:{builder:{agent:'codex',model:'auto',effort:''}}}};
    const step=runAction=>rt.callTool('agent_orchestrate',{...input,runAction});
    const {preview}=await step('preview');
    const {run}=await rt.callTool('agent_orchestrate',{...input,runAction:'start',confirmation:'confirmed',previewId:preview.id});
    return run;
  }
  const run=await start();
  const args={runId:run.runId,nodeId:'backend',requestKey:'origin-1',prompt:'  保持提示原文\r\n包括尾部空格  '};
  return {home,repoPath,otherRepo,sender,native,runtime,owner,source,start,run,args};
}

test('Claude Code 与 Antigravity 分别完成已授权桌面转交，原文、项目、任务和会话关联可回读',async t=>{
  const f=await fixture(t);
  const agyHost={...f.sender,kind:'antigravity',conversationId:'agy-session'};
  const agy=await f.runtime(agyHost),agyRun=await f.start(agy,agyHost);
  const desk=relay(await f.owner());
  for(const [source,host,request] of [
    [f.source,f.sender,f.args],[agy,agyHost,{...f.args,runId:agyRun.runId,prompt:'AGY 原文\n'}],
  ]){
    const origin=relay(source),queued=await origin('relay_request',request);
    const ids={relayId:queued.relayId};
    assert.equal(queued.status,'waiting');
    assert.equal(queued.sourceHost,host.kind);
    assert.equal(queued.threadId,null);
    assert.equal(Object.hasOwn(queued,'prompt'),false);
    const submitted=await desk('relay_accept',ids);
    assert.equal(submitted.status,'submitted');
    assert.equal(submitted.projectId,'native-project');
    assert.match(submitted.jobId,/^[0-9a-f]{64}$/);
    assert.match(submitted.threadId,/^desktop-/);
    assert.equal(f.native.authorizations.at(-1).prompt,request.prompt);
    assert.equal(f.native.authorizations.at(-1).origin.conversationId,host.conversationId);
    const answered=await desk('relay_reconcile',ids);
    assert.equal(answered.status,'answered');
    assert.equal(answered.promptVerified,true);
    assert.deepEqual(await origin('relay_status',ids),answered);
    assert.deepEqual(await origin('relay_request',request),answered);
  }
  assert.deepEqual(f.native.sends,[f.args.prompt,'AGY 原文\n']);
});

test('clientInfo、工具参数、旧桌面设置和错误作用域无法授权转交',async t=>{
  const f=await fixture(t,{trustLevel:'L1'});
  const unbound=await f.runtime();
  await jsonRpc(unbound,'initialize',{clientInfo:{name:'Claude Code'}});
  const spoof=await jsonRpc(unbound,'tools/call',{name:'codex_desktop',arguments:{action:'relay_request',...f.args}});
  assert.equal(spoof.result.isError,true);
  assert.match(spoof.result.structuredContent.error,/可信/);
  const origin=relay(f.source);
  await assert.rejects(origin('relay_request',{...f.args,conversationId:f.sender.conversationId,sourceHost:'claude'}),/参数/);
  const {relayId}=await origin('relay_request',f.args);
  await assert.rejects(origin('relay_request',{...f.args,prompt:'改了的原文'}),/幂等键/);
  const otherRun=await f.start(f.source,{...f.sender,repoPath:f.otherRepo});
  await assert.rejects(origin('relay_request',{...f.args,runId:otherRun.runId,requestKey:'other'}),/工作区/);
  for(const host of [{...f.sender,kind:'antigravity'},{...f.sender,conversationId:'other'},
    {...f.sender,repoPath:f.otherRepo}]){
    const other=relay(await f.runtime(host));
    await assert.rejects(other('relay_status',{relayId}),/不属于/);
    await assert.rejects(other('relay_cancel',{relayId}),/不属于/);
  }
  await jsonRpc(unbound,'initialize',{clientInfo:{name:'Codex Desktop'}});
  await assert.rejects(relay(unbound)('relay_accept',{relayId}),/授权 Codex/);
  const desk=relay(await f.owner({accepted:true,dispatchConfirmed:false}));
  await assert.rejects(desk('relay_accept',{relayId,dispatchConfirmed:true}),/参数/);
  await assert.rejects(desk('relay_accept',{relayId}),/L1/);
  await assert.rejects(relay(await f.owner(undefined,undefined,{controllerTurnId:'incorrect'}))('relay_accept',{relayId}),/匹配/);
  assert.equal((await relay(await f.owner({accepted:false}))('relay_accept',{relayId})).status,'rejected');
  assert.equal(f.native.sends.length,0);
});

test('断连限时等待，源端重建后可以续等，取消后迟到的批准无法发活',async t=>{
  const f=await fixture(t);
  f.native.connected=false;
  const origin=relay(f.source),desk=relay(await f.owner());
  const waiting=await origin('relay_request',{...f.args,timeoutMs:60000}),ids={relayId:waiting.relayId};
  assert.equal((await desk('relay_accept',ids)).reason,'desktop_disconnected');
  const short=await origin('relay_request',{...f.args,requestKey:'short',timeoutMs:5});
  const restarted=relay(await f.runtime(f.sender));
  const expired=await restarted('relay_status',{relayId:short.relayId,waitMs:300});
  assert.equal(expired.status,'timed_out');
  assert.equal(expired.canRenew,true);
  assert.equal((await restarted('relay_renew',{relayId:short.relayId,timeoutMs:60000})).status,'waiting');
  f.native.connected=true;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const late=relay(await f.owner(async()=>{entered.resolve();await release.promise;return {accepted:true};}));
  const accepted=late('relay_accept',ids);
  await entered.promise;
  assert.equal((await restarted('relay_cancel',ids)).status,'cancelled');
  release.resolve();
  assert.equal((await accepted).status,'cancelled');
  await assert.rejects(restarted('relay_renew',ids),/可以续等/);
  const submitted=await desk('relay_accept',{relayId:short.relayId});
  assert.equal(submitted.status,'submitted');
  assert.equal(f.native.sends.length,1);
});

test('并发请求和接受只发送一次，已越界的请求不会把迟到回执报告为已取消',async t=>{
  const f=await fixture(t),origin=relay(f.source);
  const first=relay(await f.owner()),second=relay(await f.owner());
  const queued=await Promise.all([origin('relay_request',f.args),origin('relay_request',f.args)]);
  assert.equal(queued[0].relayId,queued[1].relayId);
  const competing=await origin('relay_request',{...f.args,requestKey:'second-node-request',prompt:'不可接用另一任务的回执'});
  const ids={relayId:queued[0].relayId},sent=Promise.withResolvers(),release=Promise.withResolvers();
  f.native.ack=async ref=>{sent.resolve();await release.promise;return ref;};
  const accepts=[first('relay_accept',ids),second('relay_accept',ids)];
  await sent.promise;
  try{
    assert.equal((await origin('relay_status',ids)).status,'sending');
    await assert.rejects(origin('relay_cancel',ids),/发送边界/);
  }finally{release.resolve();}
  await Promise.all(accepts);
  assert.equal((await origin('relay_status',ids)).status,'submitted');
  const other=await second('relay_accept',{relayId:competing.relayId});
  assert.equal(other.status,'blocked');
  assert.equal(other.jobId,null);
  assert.equal(f.native.sends.length,1);
});

test('未知回执重连仅回读，丢失原生会话号时保留未知态且不重发',async t=>{
  const f=await fixture(t),origin=relay(f.source),desk=relay(await f.owner());
  f.native.ack=async()=>{throw Error('Simulated lost acknowledgement');};
  const {relayId}=await origin('relay_request',f.args);
  const unknown=await desk('relay_accept',{relayId});
  assert.equal(unknown.status,'submission_unknown');
  assert.equal(unknown.threadId,null);
  assert.match(unknown.jobId,/^[0-9a-f]{64}$/);
  const freshDesk=relay(await f.owner()),freshOrigin=relay(await f.runtime(f.sender));
  assert.equal((await freshDesk('relay_reconcile',{relayId})).status,'submission_unknown');
  assert.equal((await freshDesk('relay_accept',{relayId})).status,'submission_unknown');
  assert.equal((await freshOrigin('relay_status',{relayId})).jobId,unknown.jobId);
  assert.equal(f.native.sends.length,1);
});

test('桌面端接受后，发送前仍可取消，不留下已发送标记',async t=>{
  const f=await fixture(t),origin=relay(f.source);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const desk=relay(await f.owner(undefined,{async beforeSend(){
    entered.resolve();
    await release.promise;
    return {allowed:true};
  }}));
  const ids={relayId:(await origin('relay_request',f.args)).relayId};
  const accepted=desk('relay_accept',ids);
  await entered.promise;
  try{
    assert.equal((await origin('relay_status',ids)).status,'accepting');
    const cancelled=await origin('relay_cancel',ids);
    assert.equal(cancelled.status,'cancelled');
    assert.equal(cancelled.jobId,null);
  }finally{release.resolve();}
  assert.equal((await accepted).status,'cancelled');
  assert.equal(f.native.sends.length,0);
  const {run}=await f.source.callTool('agent_orchestrate',{action:'workflow_run',runAction:'status',
    runId:f.run.runId,conversationId:f.sender.conversationId,repoPath:f.repoPath});
  assert.equal(run.steps.find(step=>step.nodeId==='backend').desktopBinding,undefined);
});

test('重启后同一原生会话可从断连的回读恢复，错项目回执永远不暴露该会话',async t=>{
  const f=await fixture(t),origin=relay(f.source),desk=relay(await f.owner());
  f.native.ack=async ref=>{
    f.native.history.get(ref.threadId).thread.projectId='wrong-project';
    return ref;
  };
  const ids={relayId:(await origin('relay_request',f.args)).relayId};
  const unverified=await desk('relay_accept',ids);
  assert.equal(unverified.status,'submission_unknown');
  assert.equal(unverified.threadId,null);
  f.native.connected=false;
  const restarted=relay(await f.owner());
  assert.equal((await restarted('relay_reconcile',ids)).status,'submission_unknown');
  f.native.connected=true;
  assert.equal((await restarted('relay_reconcile',ids)).threadId,null);
  f.native.history.get('desktop-1').thread.projectId='native-project';
  const recovered=await restarted('relay_reconcile',ids);
  assert.equal(recovered.status,'answered');
  assert.equal(recovered.threadId,'desktop-1');
  assert.equal(recovered.jobId,unverified.jobId);
  assert.equal(f.native.sends.length,1);
});

test('沿用既有工作流可见性、人工接管和只读拒发',async t=>{
  const back=await fixture(t,{visibility:'background'});
  await assert.rejects(relay(back.source)('relay_request',back.args),/桌面/);
  const f=await fixture(t);
  const origin=relay(f.source),desk=relay(await f.owner());
  const readOnly=await origin('relay_request',{...f.args,readOnly:true});
  assert.equal((await desk('relay_accept',{relayId:readOnly.relayId})).reason,'desktop_read_only_unverified');
  const writable=await origin('relay_request',{...f.args,requestKey:'second'});
  await desktopControl(f.home,{}).inspect(f.run,'backend','takeover',0);
  assert.equal((await desk('relay_accept',{relayId:writable.relayId})).reason,'desktop_control_blocked');
  assert.equal(f.native.sends.length,0);
});
import {createRelayEndpoint} from '../../hosts/desktop-host.mjs';

test('普通目录经受限宿主端点发起，重新绑定、工具越权与身份切换被拒',async t=>{
  const f=await fixture(t,{folder:true});
  const config={stateHome:f.home,desktopProjectRoot:f.home};
  let live={...f.sender};
  const send=await createRelayEndpoint({host:{...live,current:async()=>live},config});
  await assert.rejects(send({action:'send'}),/不允许/);
  const row=await send({action:'relay_request',...f.args});
  live.conversationId='changed';
  await assert.rejects(send({action:'relay_status',relayId:row.relayId}),/已变化/);
  const desk=relay(await f.owner());
  assert.equal((await desk('relay_accept',{relayId:row.relayId})).status,'submitted');
  await worktreeGit(f.repoPath,['init','-q']);
  assert.notEqual((await desk('relay_reconcile',{relayId:row.relayId})).status,'answered');
  assert.equal(f.native.sends.length,1);
});

test('普通目录转交后新增损坏的 Git 标记拒发',async t=>{
  const f=await fixture(t,{folder:true});
  const {relayId}=await relay(f.source)('relay_request',f.args);
  await mkdir(join(f.repoPath,'.git'));
  await assert.rejects(relay(await f.owner())('relay_accept',{relayId}));
  assert.equal(f.native.sends.length,0);
});

test('宿主按实际能力注册，丢失回执时重新列清单，轮次变化不再访问',async t=>{
  const f=await fixture(t,{folder:true});
  const config={stateHome:f.home,desktopProjectRoot:f.home};
  const projects=[],tools=['list_projects','list_threads','read_thread','create_thread'].map(name=>({namespace:'codex_app',name}));
  const identity={controllerThreadId:'controller',controllerTurnId:'turn'};
  const host={...identity,kind:'codex',current:async()=>({...identity,tools}),authorize:async()=>({accepted:false}),
    call:async name=>{assert.equal(name,'list_projects');return {projects}}};
  const manual=await createRelayEndpoint({host,config});
  const action={action:'project_prepare',folderName:'new'};
  assert.equal((await manual({action:'projects'})).canRegister,false);
  assert.equal((await manual(action)).status,'registration_required');
  host.registerProject=async({path,requestId},caller)=>{
    assert.deepEqual(caller,identity);
    projects.push({path,projectKind:'local',hostId:'local',projectId:requestId});
    throw Error('ack lost');
  };
  const auto=await createRelayEndpoint({host,config});
  assert.equal((await auto({action:'projects'})).canRegister,true);
  const views=await Promise.all([auto(action),auto(action)]);
  assert.ok(views.every(x=>x.status==='linked'&&x.projectId===projects[0].projectId));
  assert.equal(projects.length,1);
  await assert.rejects(auto({action:'relay_request'}),/不允许/);
  identity.controllerTurnId='changed';
  await assert.rejects(auto(action),/已变化/);
});
test('嵌入式接收端核对真实来源、回复和项目，错误来源仅可回读',async t=>{
  const f=await fixture(t,{folder:true});
  const {relayId}=await relay(f.source)('relay_request',f.args);
  const identity={controllerThreadId:'caller',controllerTurnId:'current'};
  const tools=['list_projects','list_threads','read_thread','create_thread'].map(name=>({namespace:'codex_app',name}));
  let count=0,origin='other';
  const host={kind:'codex',...identity,current:async()=>({...identity,tools}),
    authorize:async row=>({accepted:row.prompt===f.args.prompt,dispatchConfirmed:true}),
    async call(method,args){
      const thread={kind:'codex',hostId:'local',id:'native',projectId:'native-project',cwd:f.repoPath};
      if(method==='list_projects')return {projects:[{...thread,path:f.repoPath,projectKind:'local'}]};
      if(method==='list_threads')return {threads:[thread]};
      if(method==='create_thread'){count++;assert.equal(args.prompt,f.args.prompt);return {threadId:thread.id};}
      assert.equal(method,'read_thread');
      return {thread,turns:[{status:'completed',id:'native-turn',items:[
        {type:'functionCallOutput',namespace:'codex_app',name:'create_thread',output:{
          text:'<codex_delegation><source_thread_id>'+origin+'</source_thread_id><input>'+f.args.prompt+'</input></codex_delegation>'}},
        {type:'agentMessage',phase:'final_answer',text:'Verified.'}]}]};
    },
  };
  const config={stateHome:f.home};
  const accept=await createRelayEndpoint({host,config});
  assert.equal((await accept({action:'relay_accept',relayId})).status,'submitted');
  const read=()=>accept({action:'relay_reconcile',relayId});
  assert.notEqual((await read()).status,'answered');
  origin='caller';
  assert.equal((await read()).status,'answered');
  assert.equal(count,1);
});

test('explicit refusal survives restart, replay and a delayed approval; defer is distinct',async t=>{
  const f=await fixture(t,{folder:true}),send=relay(f.source);
  const {relayId}=await send('relay_request',f.args),ref={relayId};
  const defer=relay(await f.owner({decision:'defer'}));
  assert.equal((await defer('relay_accept',ref)).status,'waiting');
  const reject=relay(await f.owner({accepted:false}));
  const delayed=relay(await f.owner(async()=>{
    assert.equal((await reject('relay_accept',ref)).status,'rejected');
    return {accepted:true,dispatchConfirmed:true};
  }));
  assert.equal((await delayed('relay_accept',ref)).status,'rejected');
  assert.equal((await relay(await f.owner())('relay_accept',ref)).status,'rejected');
  assert.equal((await relay(await f.runtime(f.sender))('relay_request',f.args)).status,'rejected');
  await assert.rejects(send('relay_renew',ref));
  assert.deepEqual(f.native.sends,[]);
});

test('领取箱只返回获准项目摘要，查阅原文与批准分离，发起端重建后可取回核对结果',async t=>{
  const f=await fixture(t,{folder:true}),send=relay(f.source);
  const {relayId}=await send('relay_request',f.args),ref={relayId},project={projectId:'native-project'};
  const desk=relay(await f.owner(row=>({accepted:true,dispatchConfirmed:true,repoPath:f.repoPath})));
  const denied=relay(await f.owner({accepted:false}));
  await assert.rejects(send('relay_inspect',ref));
  await assert.rejects(send('relay_inbox',project));
  await assert.rejects(denied('relay_inbox',project));
  await assert.rejects(denied('relay_inspect',ref));
  assert.deepEqual((await relay(await f.owner({accepted:true,repoPath:f.otherRepo}))('relay_inbox',project)).items,[]);
  const {items}=await desk('relay_inbox',project);
  assert.deepEqual(items.map(i=>i.relayId),[relayId]);
  assert.ok(!('prompt' in items[0])&&!('answer' in items[0]));
  const detail=await desk('relay_inspect',ref);
  assert.equal(detail.prompt,f.args.prompt);
  assert.equal(detail.origin.conversationId,f.sender.conversationId);
  assert.equal(detail.model,'auto');
  assert.equal(detail.readOnly,false);
  assert.deepEqual(f.native.sends,[]);
  await desk('relay_accept',ref);
  const check=f.native.authorizations.at(-1);
  assert.equal(check.model,detail.model);
  assert.equal(check.revision,detail.revision);
  assert.equal(check.operation,'accept');
  assert.equal((await desk('relay_inbox',project)).items[0].canReconcile,true);
  const received=await relay(await f.owner())('relay_reconcile',ref);
  assert.equal(received.status,'answered');
  assert.equal(received.answer,'Finished fixture.');
  assert.equal(received.successVerified,false);
  assert.equal((await denied('relay_accept',ref)).answer,undefined);
  assert.deepEqual(await relay(await f.runtime(f.sender))('relay_status',ref),received);
  assert.deepEqual((await desk('relay_inbox',project)).items,[]);
  assert.equal(f.native.sends.length,1);
});

test('失联无回执时提示人工核对，不提供续等、重派或未经核实的答复',async t=>{
  const f=await fixture(t,{folder:true}),send=relay(f.source),desk=relay(await f.owner());
  f.native.ack=async()=>{throw Error('lost')};
  const {relayId}=await send('relay_request',f.args);
  await desk('relay_accept',{relayId});
  const row=await desk('relay_reconcile',{relayId});
  assert.equal(row.canReconcile,true);
  assert.equal(row.manualCheck,true);
  assert.equal(row.canRenew,false);
  assert.equal(row.answer,undefined);
  await assert.rejects(send('relay_renew',{relayId}));
  await desk('relay_accept',{relayId});
  assert.equal(f.native.sends.length,1);
});

test('接收端等授权时切换轮次，原文不返回、旧拒绝不生效',async t=>{
  const f=await fixture(t,{folder:true}),send=relay(f.source);
  const {relayId}=await send('relay_request',f.args);
  const identity={controllerThreadId:'controller',controllerTurnId:'turn'};
  let current=identity;
  const host={kind:'codex',...identity,current:async()=>({...current,tools:[]}),
    authorize:async r=>{current={...identity,controllerTurnId:'new'};return {accepted:r.operation==='inspect'};},
    call:async()=>assert.fail('no send')};
  const receiver=await createRelayEndpoint({host,config:{stateHome:f.home}});
  for(const action of ['relay_inspect','relay_accept']){
    current=identity;
    await assert.rejects(receiver({action,relayId}),/轮次/);
    assert.equal((await send('relay_status',{relayId})).status,'waiting');
  }
});

test('接收进程在写入派发记录前中断，过期后只允许显式续等与重新审批',async t=>{
  const {desktopRelayStore}=await import('../../core/desktop-relay-store.mjs');
  const f=await fixture(t,{folder:true}),send=relay(f.source);
  const {relayId}=await send('relay_request',f.args);
  await desktopRelayStore(f.home).update(relayId,null,row=>({...row,status:'accepting',expiresAt:0}));
  const expired=await send('relay_status',{relayId});
  assert.equal(expired.status,'interrupted');
  assert.equal(expired.canRenew,true);
  const desk=relay(await f.owner());
  assert.equal((await desk('relay_accept',{relayId})).status,'interrupted');
  assert.equal((await send('relay_renew',{relayId})).status,'waiting');
  assert.deepEqual(f.native.sends,[]);
  assert.equal((await desk('relay_accept',{relayId})).status,'submitted');
  assert.equal(f.native.sends.length,1);
});

test('专用 Claude 入口锁定原任务，查询不能更换请求，重复提交只排一次',async t=>{
  const {bindClaudeRequest}=await import('../../hosts/claude-relay.mjs');
  const f=await fixture(t,{folder:true});
  let calls=0;
  const endpoint=await createRelayEndpoint({host:{...f.sender,current:async()=>f.sender},config:{stateHome:f.home}});
  const task={...f.args};
  const call=bindClaudeRequest(args=>{calls++;return endpoint(args);},task);
  task.prompt='不应改变';
  await assert.rejects(call('status'));
  await assert.rejects(call('relay_accept'));
  const [first,replay]=await Promise.all([call('queue'),call('queue')]);
  assert.equal(first.relayId,replay.relayId);
  assert.equal(calls,1);
  const desk=relay(await f.owner());
  const ref={relayId:first.relayId};
  await desk('relay_accept',ref);
  await desk('relay_reconcile',ref);
  assert.equal((await call('status')).answer,'Finished fixture.');
  assert.deepEqual(f.native.sends,[f.args.prompt]);
});

test('Claude 重开只能查询原编号，不可改成提交，也不能读取其他发起会话',async t=>{
  const {bindClaudeRequest}=await import('../../hosts/claude-relay.mjs');
  const f=await fixture(t,{folder:true}),send=relay(f.source);
  const {relayId}=await send('relay_request',f.args);
  const actions=[];
  const lookup=bindClaudeRequest(args=>{
    actions.push(args.action);return f.source.callTool('codex_desktop',args);
  },undefined,relayId);
  await assert.rejects(lookup('queue'));
  assert.throws(()=>bindClaudeRequest(send,f.args,relayId));
  assert.throws(()=>bindClaudeRequest(send,undefined,'bad-id'));
  const wrong=await f.runtime({...f.sender,conversationId:'wrong-session'});
  const other=bindClaudeRequest(args=>wrong.callTool('codex_desktop',args),undefined,relayId);
  await assert.rejects(other('status'),/不属于/);
  const desk=relay(await f.owner());
  await desk('relay_accept',{relayId});
  await desk('relay_reconcile',{relayId});
  const result=await lookup('status');
  assert.equal(result.answer,'Finished fixture.');
  assert.deepEqual(actions,['relay_status']);
  assert.equal(f.native.sends.length,1);
});

test('工具表接收端只新建，重连接收原回执，严格保留只读门槛',async t=>{
  const {createDesktopToolRelayEndpoint}=await import('../../hosts/desktop-host.mjs');
  for(const guard of [undefined,async()=>false,async()=>true]){
    const f=await fixture(t,{folder:true});
    const {relayId}=await relay(f.source)('relay_request',{...f.args,readOnly:true});
    const thread={id:'child',kind:'codex',hostId:'local',cwd:f.repoPath,projectId:'native-project'};
    const live={controllerThreadId:'master',controllerTurnId:'turn',tools:{}};
    const writes=[];
    const wrap=structuredContent=>({structuredContent});
    live.tools={
      mcp__codex_app__list_projects:async()=>wrap({projects:[{...thread,path:f.repoPath,projectKind:'local'}]}),
      mcp__codex_app__list_threads:async()=>wrap({threads:[thread]}),
      mcp__codex_app__create_thread:async args=>{
        writes.push(args.prompt);
        return {content:[{type:'text',text:JSON.stringify({threadId:thread.id})}]};
      },
      mcp__codex_app__send_message_to_thread:async()=>assert.fail('禁止续发'),
      mcp__codex_app__read_thread:async()=>wrap({thread,turns:[{id:'one',status:'completed',items:[
        {type:'functionCallOutput',namespace:'codex_app',name:'create_thread',output:{text:
          '<codex_delegation><source_thread_id>master</source_thread_id><input>'+f.args.prompt+'</input></codex_delegation>'}},
        {type:'agentMessage',phase:'final_answer',text:'ok'}]}]}),
    };
    const make=()=>createDesktopToolRelayEndpoint({config:{stateHome:f.home,telemetryHome:f.home},configDir:f.home,
      current:async()=>live,enforceReadOnly:guard,authorize:async r=>({accepted:r.prompt===f.args.prompt&&r.readOnly===true,dispatchConfirmed:true})});
    const endpoint=await make();
    await assert.rejects(endpoint({action:'relay_request'}),/不允许/);
    const accepted=await endpoint({action:'relay_accept',relayId});
    if(!guard||!await guard()){
      assert.equal(accepted.status,'blocked');assert.deepEqual(writes,[]);continue;
    }
    assert.equal(accepted.status,'submitted');
    live.controllerTurnId='later';
    await assert.rejects(endpoint({action:'relay_reconcile',relayId}),/变化/);
    const fresh=await make();
    assert.equal((await fresh({action:'relay_reconcile',relayId})).answer,'ok');
    await fresh({action:'relay_accept',relayId});
    assert.deepEqual(writes,[f.args.prompt]);
  }
});
