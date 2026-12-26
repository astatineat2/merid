import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposable,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDesktopWorkflowRuntime} from '../../hosts/desktop-host.mjs';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';

async function sample(t){
  const tmp=await mkdtempDisposable(join(tmpdir(),'warp-live-'));
  t.after(()=>tmp.remove());
  const repoPath=join(tmp.path,'repo');await mkdir(repoPath);
  const projectId='local-project',threadId='child',conversationId='controller';
  const live={controllerThreadId:conversationId,controllerTurnId:'turn',tools:
    ['list_projects','list_threads','read_thread','create_thread','send_message_to_thread'].map(name=>({namespace:'codex_app',name}))};
  const thread={id:threadId,kind:'codex',hostId:'local',cwd:repoPath,projectId,status:{type:'idle'}};
  const turns=[],sent=[],approvals=[];
  const host={kind:'codex',...live,current:async()=>live,
    async authorize(request){approvals.push(request);return {accepted:true}},
    async call(name,args){
      if(name==='list_projects')return {projects:[{projectId,path:repoPath,projectKind:'local',hostId:'local'}]};
      if(name==='list_threads')return {threads:[thread]};
      if(name==='read_thread')return structuredClone({thread,turns});
      sent.push({name,args});const id='reply-'+sent.length;
      turns.unshift({id,status:'completed',items:[{type:'functionCallOutput',name,namespace:'codex_app',output:{text:
        '<codex_delegation><source_thread_id>controller</source_thread_id><input>'+args.prompt+'</input></codex_delegation>'}},
        {type:'agentMessage',phase:'final_answer',text:'echo-'+id}]});
      return {threadId};
    }};
  const runtime=()=>createDesktopWorkflowRuntime({host,configDir:tmp.path,config:{stateHome:tmp.path,telemetryHome:tmp.path}});
  const rt=await runtime();const scope={repoPath,conversationId,goal:'offline fixture'};
  const action=(runAction,fields={})=>rt.callTool('agent_orchestrate',{action:'workflow_run',...scope,runAction,...fields});
  const options={visibility:'desktop',desktopProjectId:projectId,trustLevel:'L3',workflow:{lanes:{builder:{agent:'codex',model:'auto'}}}};
  const {preview}=await action('preview',options);
  const {run}=await action('start',{...options,previewId:preview.id,confirmation:'confirmed'});
  const base={conversationId,runId:run.runId};
  const send=(nodeId='backend',prompt='one',mode='coding')=>rt.callTool('codex_worker_run',{...base,nodeId,mode,prompt,model:'auto'});
  const read=(taskId,nodeId='backend',instance=rt)=>instance.callTool('codex_desktop',{...base,action:'task',nodeId,taskId});
  const follow=async()=>{const first=await send();assert.equal((await read(first.jobId)).status,'answered');
    await action('step',{...base,nodeId:'more',parentNodeId:'backend',dynamic:true,stepStatus:'running'});};
  return {host,live,turns,rt,runtime,approvals,sent,send,read,follow};
}

test('live project reads require the same active host before and after the call',async t=>{
  const f=await sample(t);const projects=()=>f.rt.callTool('codex_desktop',{action:'projects'});
  assert.equal((await projects()).projects[0].id,'local-project');
  const call=f.host.call;f.host.call=async(...args)=>{const x=await call(...args);f.live.controllerTurnId='new';return x};
  await assert.rejects(projects(),/已变化/);assert.equal(f.sent.length,0);
});
test('native dispatch requires approval and excludes incidental writes',async t=>{
  const f=await sample(t);f.host.authorize=async()=>({accepted:false});
  await assert.rejects(f.rt.desktopClient.call('create_thread',{},{mutation:true}));
  assert.equal((await f.send('backend','one','ask')).status,'blocked');
  assert.equal((await f.send()).status,'blocked');assert.equal(f.sent.length,0);
});
test('same-module follow-up rechecks the head after host approval',async t=>{
  const f=await sample(t);await f.follow();
  f.host.authorize=async()=>{f.turns[0].items[1].text='human update';return {accepted:true}};
  assert.equal((await f.send('more','two')).status,'blocked');assert.equal(f.sent.length,1);
});
test('reuse pins the real delegation and survives reattachment without resending',async t=>{
  const f=await sample(t);await f.follow();const receipt=await f.send('more','two');
  assert.equal(receipt.status,'submitted');assert.deepEqual(f.sent.map(s=>s.name),['create_thread','send_message_to_thread']);
  assert.equal(f.approvals[1].args.prompt,'two');assert.equal(f.approvals[1].workflow.projectId,'local-project');
  assert.equal(f.sent[1].args.threadId,'child');const item=f.turns[0].items[0],text=item.output.text;
  item.output.text=text.replace('controller','other');assert.equal((await f.read(receipt.jobId,'more')).status,'blocked');
  item.output.text=text;const result=await f.read(receipt.jobId,'more',await f.runtime());
  assert.equal(result.answer,'echo-reply-2');assert.equal(result.promptVerified,true);assert.equal(f.sent.length,2);
});
test('switching active turn or losing the send tool during authorization never sends',async t=>{
  for(const which of ['turn','tools']){
    const f=await sample(t);await f.follow();f.host.authorize=async()=>{
      if(which==='turn')f.live.controllerTurnId='other';else f.live.tools=f.live.tools.filter(t=>t.name!=='send_message_to_thread');
      return {accepted:true};};
    assert.equal((await f.send('more','two')).status,'blocked');assert.equal(f.sent.length,1);
  }
});
test('standalone project lookup explains rejected app requests without inventing an empty list',async()=>{
  const c=new DesktopClient({rpc:async()=>{throw Object.assign(Error('Invalid app tool request'),{name:'DesktopRpcError'})}});
  c.pipe='fixture';c.tools=[{name:'list_projects'}];await assert.rejects(c.workflowProjects(),/宿主/);
});
test('loss of project membership during approval blocks the follow-up',async t=>{
  const f=await sample(t);await f.follow();const call=f.host.call;
  f.host.authorize=async()=>{
    f.host.call=async(name,...args)=>name==='list_threads'?{threads:[]}:call(name,...args);
    return {accepted:true};
  };
  assert.equal((await f.send('more','two')).status,'blocked');assert.equal(f.sent.length,1);
});
test('a lost host response cannot trigger a duplicate native send',async t=>{
  const f=await sample(t);await f.follow();const call=f.host.call;
  f.host.call=async(name,...args)=>{
    const result=await call(name,...args);
    if(name==='send_message_to_thread')throw Error('lost after send');
    return result;
  };
  const lost=await f.send('more','two');assert.equal(lost.reason,'desktop_submission_unknown');
  const recovered=await f.read(lost.jobId,'more');assert.equal(recovered.answer,'echo-reply-2');
  assert.equal(f.sent.length,2);assert.equal(f.approvals.length,2);
});
