import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';
import {DesktopAdapter} from '../../adapters/codex-desktop-ipc/index.mjs';
import {reconcileDesktop} from '../../hosts/desktop-receipt.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');

async function fixture(t){
 const home=await realpath(await mkdtemp(join(tmpdir(),'warp-reuse-')));
 t.after(()=>rm(home,{recursive:true,force:true,maxRetries:6}));
 const projectPath=join(home,'AGY'),repoPath=join(home,'integration');
 await mkdir(projectPath);await mkdir(repoPath);
 execFileSync('git',['init','-q',repoPath],{windowsHide:true});
 const prompt='只修改 '+repoPath+' 的指定文件。\n不改其他仓库。';
 const model='gpt-6.2-sol',threadId='previous',projectId='desktop',conversationId='main';
 const thread={kind:'codex',id:threadId,hostId:'local',cwd:projectPath,status:'idle'};
 const turns=[{id:'old',items:[{type:'userMessage',text:'original'}],status:'completed'}],sent=[];
 const info={projectPath,projectId,model,thread,turns};
 const native=new DesktopClient({controllerThreadId:conversationId,controllerTurnId:'active',version:async()=>'fake',
  config:async()=>({verifiedDesktopBuilds:['fake']}),discoverPipes:async()=>['fixture'],
  rpc:async(_,method,{tool,arguments:a})=>{
   if(method==='tools/list')return {tools:['read_thread','list_threads','list_projects','send_message_to_thread','create_thread']
    .map(name=>({namespace:'codex_app',name,inputSchema:{properties:{model:{enum:[model]}}}}))};
   let result;
   if(tool==='list_projects')result={projects:[{hostId:'local',projectKind:'local',projectId,path:info.projectPath}]};
   else if(tool==='list_threads')result={threads:[{...thread,projectId:info.projectId}]};
   else if(tool==='read_thread')result={thread,turns};
   else{
    sent.push(a);assert.equal(tool,'send_message_to_thread');
    turns.unshift(delegated());result={threadId,turnId:'turn'};
   }
   return {success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]};
  }});
 const evidence={read:async(id,turnId)=>({turnId,model:info.model,effort:'high',timestamp:new Date(info.ts).toISOString()})};
 const runtime=()=>createMcpRuntime({config:{stateHome:home,telemetryHome:home},configDir:home,
   adapters:{desktopClient:native,desktop:new DesktopAdapter({home,client:native,evidence})}});
 const rt=await runtime();
 const desktopReuse={projectPath,threadId,promptHash:hash(prompt),transport:'native'};
 const common={repoPath,conversationId},draft={...common,goal:'桌面复用',visibility:'desktop',trustLevel:'L3',
   desktopProjectId:projectId,workflow:{lanes:{builder:{agent:'codex',model}}}};
 const run=(runAction,opts={})=>rt.callTool('agent_orchestrate',{action:'workflow_run',runAction,...common,...opts});
 async function start(reuse=desktopReuse){
   const opts={...draft,...(reuse?{desktopReuse:reuse}:{})};
   const {preview}=await run('preview',opts);
   const {run:r}=await run('start',{...opts,confirmation:'confirmed',previewId:preview.id});
   const node={...common,runId:r.runId,nodeId:'backend'};
   await run('step',{...node,stepStatus:'running'});info.ts=Date.now();
   const args={...node,prompt,threadId,turnId:'turn',projectPath};
   return {node,args,send:(extra={})=>rt.callTool('codex_worker_run',{mode:'coding',prompt,...node,...extra}),
    status:async()=> (await run('status',{runId:r.runId})).run,
    reconcile:extra=>reconcileDesktop({home,client:native,evidence},{...args,...extra})};
 }
 function delegated(){
   return {id:'turn',status:'completed',startedAt:Math.floor(info.ts/1000),completedAt:Math.floor(info.ts/1000),items:[
    {type:'functionCallOutput',namespace:'codex_app',name:'send_message_to_thread',
      output:{text:'<codex_delegation>\n  <source_thread_id>'+conversationId+'</source_thread_id>\n  <input>'+prompt+'</input>\n</codex_delegation>'}},
    {type:'agentMessage',phase:'final_answer',text:'已交付实现及验证结果。'}]};
 }
 return {home,info,rt,run,draft,desktopReuse,repoPath,start,delegated,sent,runtime};
}
test('复现旧绑定拒绝跨目录，新预览固定会话、项目和原文，改动后须重新确认',async t=>{
 const f=await fixture(t);
 const opts={...f.draft,desktopReuse:f.desktopReuse};
 const {preview}=await f.run('preview',opts);
 for(const change of [{threadId:'other'},{projectPath:f.repoPath},{promptHash:'b'.repeat(64)},{transport:'host'}]){
   const r=await f.run('start',{...opts,desktopReuse:{...f.desktopReuse,...change},previewId:preview.id,confirmation:'confirmed'});
   assert.equal(r.reason,'preview_changed');
 }
 const old=await f.start(null);
 assert.equal((await old.send()).reason,'desktop_project_unverified');assert.equal(f.sent.length,0);
});
test('原生派发到已确认旧对话，重启回读原文与模型，重试不重复派发',async t=>{
 const f=await fixture(t),a=await f.start();
 const receipt=await a.send();
 assert.equal(receipt.status,'submitted',JSON.stringify(receipt));
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].threadId,f.desktopReuse.threadId);
 const read=async()=> (await f.runtime()).callTool('codex_desktop',{...a.node,action:'task',taskId:receipt.jobId});
 f.info.projectPath=f.repoPath;assert.notEqual((await read()).status,'answered');
 f.info.projectPath=f.desktopReuse.projectPath;
 assert.equal((await read()).status,'answered');
 assert.equal((await a.send()).status,'answered');assert.equal(f.sent.length,1);
 const run=await a.status();assert.equal(run.repoPath,f.repoPath);
 assert.equal(run.steps.find(s=>s.nodeId==='backend').desktopBinding.threadId,'previous');
});
test('未关联工作树、项目移动、模型替换和提示词变化均不派活',async t=>{
 const f=await fixture(t),a=await f.start();
 for(const opts of [{prompt:'other'},{model:'other'}])assert.notEqual((await a.send(opts)).status,'submitted');
 f.info.projectId='other';assert.notEqual((await a.send()).status,'submitted');
 assert.equal(f.sent.length,0);
});
test('宿主已有回执只回读不发送，错误来源与旧轮次被拒，并发核对只入账一次',async t=>{
 const f=await fixture(t),a=await f.start({...f.desktopReuse,transport:'host'});
 assert.notEqual((await a.send()).status,'submitted');assert.equal(f.sent.length,0);
 const turn=f.delegated();f.info.turns.unshift(turn);
 const original=turn.items[0].output.text;
 turn.items[0].output.text=original.replace('main','wrong');await assert.rejects(a.reconcile());
 turn.items[0].output.text=original;f.info.model='other';await assert.rejects(a.reconcile());f.info.model='gpt-6.2-sol';
 const ts=f.info.ts;f.info.ts-=60000;await assert.rejects(a.reconcile());f.info.ts=ts;
 await assert.rejects(a.reconcile({prompt:'other'}));
 const throughMcp=()=>f.rt.callTool('codex_desktop',{action:'reconcile',...a.args});
 const results=await Promise.all([throughMcp(),throughMcp()]);
 assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
 const step=(await a.status()).steps.find(s=>s.nodeId==='backend');
 assert.equal(step.status,'degraded');assert.equal(step.desktopBinding.promptVerified,true);
 assert.equal(step.desktopBinding.turnId,'turn');assert.match(step.desktopBinding.headDigest,/^[a-f0-9]{64}$/);assert.equal(f.sent.length,0);
 await f.run('step',{...a.node,stepStatus:'succeeded',summary:'已独立核对改动'});
 assert.equal((await a.status()).steps.find(s=>s.nodeId==='backend').status,'succeeded');
});
test('接管后交还仍有记录，桌面真实强度进入统计，取消不算通过',async t=>{
 const f=await fixture(t),a=await f.start({...f.desktopReuse,transport:'host'});
 f.info.turns.unshift(f.delegated());
 const {receipt}=await a.reconcile();
 const control=(operation,version)=>f.rt.callTool('agent_orchestrate',{action:'desktop_control',...a.node,operation,version});
 await control('takeover',0);await control('release',1);
 await f.run('step',{...a.node,stepStatus:'succeeded',summary:'checked',jobId:receipt.jobId,
   assessment:{difficulty:'hard',manualIntervention:false,reworkCount:0}});
 await f.run('finish',{runId:a.node.runId,status:'cancelled'});
 const result=await f.rt.callTool('agent_orchestrate',{action:'model_performance',repoPath:f.repoPath});
 const g=result.groups[0];
 assert.equal(g.effort,'high');assert.equal(g.channel,'codex_desktop');
 assert.equal(g.manualIntervention.tasks,1);assert.equal(g.firstPassRate,null);
 assert.equal(g.unverified,1);
});
test('历史失败只能附加核对记录，保留失败原因、完成时间和状态，不重新启动',async t=>{
 const f=await fixture(t),a=await f.start(null);
 f.info.turns.unshift(f.delegated());
 await f.run('step',{...a.node,stepStatus:'failed',error:'桌面未关联'});
 const {run}=await f.run('finish',{runId:a.node.runId,status:'failed',error:'桌面未关联'});
 await assert.rejects(a.reconcile());
 const historic=()=>reconcileDesktop({home:f.home,client:null},a.args);
 await assert.rejects(historic());
 const before=run.version;
 const first=await a.reconcile({historical:true});
 assert.equal(first.replayed,false);assert.equal((await a.reconcile({historical:true})).replayed,true);
 const after=await a.status(),step=after.steps.find(s=>s.nodeId==='backend');
 assert.equal(after.version,before+1);assert.equal(after.status,'failed');assert.equal(step.status,'failed');
 assert.equal(step.error,'桌面未关联');assert.equal(after.finishedAt,run.finishedAt);
 assert.equal(step.desktopBinding.origin,'historical');assert.equal(f.sent.length,0);
});

test('宿主接管、工作流取消和历史 MCP 越权均不能补记，不能覆盖其他任务',async t=>{
 const f=await fixture(t),a=await f.start({...f.desktopReuse,transport:'host'});
 f.info.turns.unshift(f.delegated());
 await f.rt.callTool('agent_orchestrate',{action:'desktop_control',...a.node,operation:'takeover',version:0});
 await assert.rejects(a.reconcile());
 await f.run('finish',{runId:a.node.runId,status:'cancelled'});
 await assert.rejects(a.reconcile());
 await assert.rejects(f.rt.callTool('codex_desktop',{action:'reconcile',...a.args,historical:true}));
 assert.equal((await a.status()).steps.find(s=>s.nodeId==='backend').desktopBinding,undefined);
 assert.equal(f.sent.length,0);
});
test('同工作树前缀的其他目录不能认领',async t=>{
 const f=await fixture(t),a=await f.start({...f.desktopReuse,promptHash:hash('只修改 '+f.repoPath+'-other')});
 assert.notEqual((await a.send({prompt:'只修改 '+f.repoPath+'-other'})).status,'submitted');
 assert.equal(f.sent.length,0);
});
test('原生回读拒绝其他主控的同文消息和截断回复',async t=>{
 const f=await fixture(t),a=await f.start();
 const receipt=await a.send();
 const read=()=>f.rt.callTool('codex_desktop',{...a.node,action:'task',taskId:receipt.jobId});
 const turn=f.info.turns[0],raw=turn.items[0].output.text;
 turn.items[0].output.text=raw.replace('main','other');
 assert.notEqual((await read()).status,'answered');
 turn.items[0].output.text=raw;turn.items[1].textTruncated=true;
 assert.notEqual((await read()).status,'answered');
 assert.equal(f.sent.length,1);
});

test('原生普通消息必须有发送回执中的同一轮次；缺基线、旧轮次与不明原文持久化为未核实',async t=>{
 const f=await fixture(t),a=await f.start();
 const receipt=await a.send();
 const {TaskStore}=await import('../../core/task-store.mjs');
 const store=new TaskStore(f.home);
 const read=async()=> (await f.runtime()).callTool('codex_desktop',{...a.node,action:'task',taskId:receipt.jobId});
 const turn=f.info.turns[0],native=structuredClone(await store.get(receipt.jobId));
 turn.items[0]={type:'userMessage',text:a.args.prompt};
 assert.equal((await read()).status,'answered');
 for(const change of [{baselineTurns:undefined},{baselineTurns:['turn']},{acknowledgedTurnId:null}]){
   await store.put({...native,...change});
   assert.notEqual((await read()).status,'answered');
   const job=await store.get(receipt.jobId);
   assert.equal(job.status,'unknownSubmission');assert.equal(job.promptVerified,false);
 }
 await store.put(native);
 turn.items.unshift({...f.delegated().items[0],output:{text:'wrong sender'}});
 assert.notEqual((await read()).status,'answered');
 assert.equal((await store.get(receipt.jobId)).status,'unknownSubmission');
 assert.equal(f.sent.length,1);
});

test('旧会话首次复用在发送前发生变化，原预览不可重试',async t=>{
  const f=await fixture(t),a=await f.start(),client=f.rt.desktopClient,call=client.call.bind(client);
  let edited=false;
  client.call=async(name,args,...options)=>{
    if(name==='read_thread'&&!args.includeOutputs){
      f.info.turns[0].items[0].text='new manual message';
      edited=true;
    }
    return call(name,args,...options);
  };
  const changed=await a.send();
  assert.ok(edited);
  assert.equal(changed.status,'blocked');
  assert.equal(changed.reason,'desktop_control_blocked');
  assert.notEqual((await a.send()).status,'submitted');
  assert.equal(f.sent.length,0);
});
