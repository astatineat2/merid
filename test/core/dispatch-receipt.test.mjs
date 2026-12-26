import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir,writeFile,mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DispatchReceipts} from '../../core/dispatch-receipt.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {AgyAdapter,parseAgyStream} from '../../adapters/agy-cli.mjs';
import {runSession} from '../../adapters/claude-session.mjs';
import {classifyFailure} from '../../core/failover-policy.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {Jobs,NotInstalledError} from '../../adapters/adapter-contract.mjs';

async function temp(t){const d=await mkdtemp(join(tmpdir(),'warp-receipt-'));t.after(()=>rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return d}
const stream=(answer,model='gemini-4-neon-low')=>[{event:'init',init:{model}},{event:'step_update'},{event:'result',result:{status:'SUCCESS',response:answer}}].map(x=>JSON.stringify(x)).join('\n');
class Fake{
  constructor(){this.jobs=new Jobs();this.calls=[]}
  async run(scope,o){this.calls.push(o);const r=this.jobs.begin(scope,o.jobId);return this.jobs.view(r)}
  async status(scope,id,{waitSec=0}={}){return this.jobs.poll(this.jobs.get(scope,id),waitSec)}
}
const runtime=(home,adapters)=>createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,archiveEnabled:false},adapters});
const act=(rt,action,args)=>rt.callTool('agent_orchestrate',{action,...args});

test('服务重启后凭编号取回完整原文，材料校验值可核对，其他作用域查不到',async t=>{
  const home=await temp(t),dsh=new Fake(),rt=await runtime(home,{dsh});
  const sent=await act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',prompt:'原始需求',scope:'a'});
  assert.equal(sent.status,'running');assert.equal(sent.delivery.state,'submitted');
  const prompt=dsh.calls[0].prompt;
  assert.equal(sent.delivery.material.sha256,createHash('sha256').update(prompt).digest('hex'));
  assert.equal(sent.delivery.material.chars,prompt.length);
  const answer='原文第一行\n'+'长'.repeat(30000);
  dsh.jobs.end(dsh.jobs.get('a',sent.jobId),'answered',{answer});
  for(let i=0;i<50&&JSON.parse(await readFile(join(home,'dispatch-receipts',sent.jobId+'.json'))).state!=='completed';i++)await new Promise(r=>setTimeout(r,20));
  const fresh=new Fake(),next=await runtime(home,{dsh:fresh});
  const got=await act(next,'agent_status',{agent:'dsh',jobId:sent.jobId,scope:'a'});
  assert.equal(got.answer,answer);assert.equal(got.recovered,true);assert.equal(got.successVerified,false);assert.equal(got.delivery.state,'completed');
  assert.equal(fresh.calls.length,0);
  await assert.rejects(act(next,'agent_status',{agent:'dsh',jobId:sent.jobId,scope:'b'}),/Unknown scoped job/);
  await assert.rejects(act(next,'agent_status',{agent:'claude',jobId:sent.jobId,scope:'a'}),/Unknown/);
});
test('执行服务已退出时报告状态未知，不算完成也不重发',async t=>{
  const home=await temp(t),store=new DispatchReceipts(home,{alive:()=>false});
  await store.open('job-1',{scope:'a',agent:'claude',prompt:'x'});
  await assert.rejects(store.open('job-1',{scope:'a',agent:'claude',prompt:'x'}),/已登记/);
  const file=store.file('job-1'),row=JSON.parse(await readFile(file));await writeFile(file,JSON.stringify({...row,owner:999999}));
  const r=await store.find('a','claude','job-1');
  assert.equal(r.status,'unknownSubmission');assert.equal(r.retryable,false);assert.equal(r.delivery.state,'unknown');
  const busy=await new DispatchReceipts(home,{alive:()=>true}).find('a','claude','job-1');
  assert.equal(busy.status,'running');
  await store.settle('job-1',{status:'answered',answer:'完成'});
  await store.settle('job-1',{status:'failed',error:'迟到'});
  assert.equal((await store.find('a','claude','job-1')).answer,'完成');
});
test('回执无法登记时不发送',async t=>{
  const home=await temp(t),dsh=new Fake(),rt=await runtime(home,{dsh});
  await writeFile(join(home,'dispatch-receipts'),'占用');
  await assert.rejects(act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',prompt:'需求'}));
  assert.equal(dsh.calls.length,0);
});
test('会话原话被截断时先提示，确认后才发送并记录遗漏字数',async t=>{
  const home=await temp(t),dsh=new Fake(),rt=await runtime(home,{dsh});
  const dir=join(home,'.gemini','antigravity','brain','c1','.system_generated','logs');await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'transcript.jsonl'),JSON.stringify({type:'USER_INPUT',content:'需'.repeat(70000)})+'\n');
  const args={agent:'dsh',slot:'propose',readOnly:true,conversationRef:{source:'agy',id:'c1'}};
  await assert.rejects(act(rt,'dispatch_agent',args),/材料不完整，未发送/);assert.equal(dsh.calls.length,0);
  const r=await act(rt,'dispatch_agent',{...args,acknowledged:true});
  assert.equal(r.delivery.material.omittedChars,10000);assert.equal(r.delivery.material.originalChars,70000);
});
test('Antigravity 独立意见走标准输入、空目录和拒绝规则，长材料完整送达',async t=>{
  const home=await temp(t);let seen;
  const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),invoke:async(_,args,o)=>{
    assert.deepEqual(await readdir(o.cwd),[]);seen={args,...o};return stream('独立方案正文')}});
  const rt=await runtime(home,{agy}),body='开头'+'材'.repeat(50000)+'结尾';
  const r=await act(rt,'dispatch_agent',{agent:'gemini',slot:'propose',readOnly:true,prompt:body,repoPath:undefined});
  assert.equal(r.status,'answered');assert.equal(r.answer,'独立方案正文');assert.equal(r.delivery.material.projectFiles,false);
  assert.ok(JSON.parse(seen.input).message.content.endsWith(body));
  assert.ok(seen.args.every(a=>!a.includes('材材')));
  const settings=JSON.parse(seen.args[seen.args.indexOf('--settings')+1]);
  for(const k of ['command(*)','write_file(*)','read_file(*)','mcp(*)'])assert.ok(settings.permissions.deny.includes(k));
  assert.equal(settings.useG1Credits,false);assert.equal(existsSync(seen.cwd),false);
  await assert.rejects(act(rt,'dispatch_agent',{agent:'gemini',slot:'review',prompt:'审'}),/不支持强制只读/);
});
test('Antigravity 写入文件则结果作废，超时为状态未知，取消会结束进程',async t=>{
  const make=invoke=>new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),invoke});
  const opts={prompt:'x',slot:'propose',readOnly:true};
  const wrote=await make(async(_,__,o)=>{await writeFile(join(o.cwd,'a'),'1');return stream('完成')}).run('s',opts);
  assert.equal(wrote.status,'failed');assert.match(wrote.error,/作废/);
  const late=await make(async()=>{throw Error('Probe timed out')}).run('s',opts);
  assert.equal(late.unknownSubmission,true);assert.equal(late.retryable,false);
  let stop,killed=0;const slow=make((_,__,o)=>new Promise((_,no)=>{stop=()=>{killed++;no(Error('Exit 1'))};o.onChild({stopTree:()=>{stop();return true}})}));
  const j=await slow.run('s',{...opts,syncWaitSec:0});assert.equal(j.status,'running');
  await new Promise(r=>setTimeout(r,50));
  assert.equal((await slow.cancel('s',j.jobId)).requested,true);
  assert.equal((await slow.status('s',j.jobId,{waitSec:2})).status,'cancelled');assert.equal(killed,1);
  assert.throws(()=>parseAgyStream('{"event":"init"}'),/最终结果/);
});
test('面板可停止运行中的 Antigravity 任务',async t=>{
  const home=await temp(t);let killed=0;
  const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),
    invoke:(_,__,o)=>new Promise((_,no)=>o.onChild({stopTree:()=>{killed++;no(Error('Exit 1'));return true}}))});
  const rt=await runtime(home,{agy});
  const j=await act(rt,'dispatch_agent',{agent:'gemini',slot:'propose',readOnly:true,prompt:'x',scope:'a',syncWaitSec:0});
  await new Promise(r=>setTimeout(r,100));
  const r=await rt.callTool('app_console_action',{action:'cancel_job',params:{agent:'gemini',jobId:j.jobId,scope:'a'}}).catch(()=>rt.callTool('app_console_action',{action:'cancel_job',agent:'gemini',jobId:j.jobId,scope:'a'}));
  assert.equal(r.requested,true);assert.equal(killed,1);
});
test('同目录有用户打开的 Claude 交互窗口时不再误判为查询失败',async()=>{
  const seen=[];
  const start=(_,args)=>{
    seen.push(args[0]);
    const c=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
    const out=args[0]==='--help'?'--bg --settings --name --permission-mode --tools --strict-mcp-config':
      args[0]==='agents'?JSON.stringify([{pid:1,kind:'interactive',sessionId:'x',name:'用户窗口'}]):'';
    queueMicrotask(()=>{c.stdout.end(out);setImmediate(()=>c.emit('close',0))});
    return c;
  };
  let notified=0;
  const r=await runSession({bin:'fake',start,prompt:'x',readOnly:true,dirs:[],cancelled:()=>notified>0,notify:async()=>{notified++}});
  assert.equal(r.status,'cancelled');assert.ok(!seen.includes('--bg'));
});
const restart=async(home,id)=>act(await runtime(home,{dsh:new Fake()}),'agent_status',{agent:'dsh',jobId:id,scope:'a'});
async function background(t,args,status,fields){
  const home=await temp(t),dsh=new Fake(),rt=await runtime(home,{dsh});
  const sent=await act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',readOnly:true,prompt:'需求',scope:'a',...args});
  dsh.jobs.end(dsh.jobs.get('a',sent.jobId),status,fields);
  const file=join(home,'dispatch-receipts',sent.jobId+'.json');
  for(let i=0;i<100&&JSON.parse(await readFile(file)).state==='submitted';i++)await new Promise(r=>setTimeout(r,20));
  return restart(home,sent.jobId);
}
test('判为受阻或未执行的答复，重启后仍能取回原文',async t=>{
  for(const status of ['blocked','notExecuted']){
    const r=await background(t,{},status,{answer:'目前尚未完成登录模块的改造'});
    assert.equal(r.status,status);assert.equal(r.answer,'目前尚未完成登录模块的改造');assert.equal(r.delivery.state,'completed');
  }
});
test('执行状态不明的失败，重启后仍为状态未知；明确失败保持失败',async t=>{
  for(const error of ['Request timed out','fetch failed']){
    const r=await background(t,{},'failed',{error});
    assert.equal(r.status,'unknownSubmission');assert.equal(r.retryable,false);assert.equal(r.error,error);
  }
  assert.equal((await background(t,{},'failed',{error:'403 forbidden'})).status,'failed');
});
test('锁定型号不匹配，重启后不会变成成功',async t=>{
  const r=await background(t,{model:'deepseek-v4.1-pro',failoverPolicy:{lockModel:true}},'answered',{answer:'正文',observedModel:'deepseek-v4.1-flash'});
  assert.equal(r.status,'failed');assert.match(r.error,/锁定型号/);
});
test('确定没发出的任务标为未发送，启动期间查询显示进行中',async t=>{
  const home=await temp(t),dsh=new Fake();let id,go;
  dsh.run=async(_,o)=>{id=o.jobId;await new Promise(r=>{go=r});throw new NotInstalledError('Install dsh')};
  const rt=await runtime(home,{dsh}),p=act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',readOnly:true,prompt:'x',scope:'a'});
  const rejected=assert.rejects(p,/Install dsh/);
  for(let i=0;i<200&&!go;i++)await new Promise(r=>setTimeout(r,20));
  assert.equal((await act(rt,'agent_status',{agent:'dsh',jobId:id,scope:'a'})).status,'running');
  go();await rejected;
  const r=await restart(home,id);assert.equal(r.status,'failed');assert.equal(r.delivery.state,'notSent');
});
test('校验值按实际发送内容计算，落盘内容脱敏，状态未知后可补录答复',async t=>{
  const store=new DispatchReceipts(await temp(t)),prompt='用 github_pat_abcDEF123 和 AIza'+'x'.repeat(35);
  const row=await store.open('j',{scope:'a',agent:'dsh',prompt});
  assert.equal(row.material.sha256,createHash('sha256').update(prompt).digest('hex'));assert.equal(row.material.savedRedacted,true);
  assert.doesNotMatch(await readFile(store.file('j'),'utf8'),/github_pat_abc|AIzax/);
  await store.settle('j',{status:'unknownSubmission'});await store.settle('j',{status:'answered',answer:'迟到的原文'});
  assert.equal((await store.find('a','dsh','j')).answer,'迟到的原文');
});
test('回执保存失败会提示，Antigravity 异常退出按状态未知处理',async t=>{
  const home=await temp(t),dsh=new Fake(),rt=await runtime(home,{dsh});
  dsh.run=async(scope,o)=>{await writeFile(join(home,'dispatch-receipts',o.jobId+'.json'),'坏');return {jobId:o.jobId,status:'answered',answer:'正文'}};
  const r=await act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',readOnly:true,prompt:'x',scope:'a'});
  assert.equal(r.answer,'正文');assert.match(r.receiptWarning,/未能保存/);
  const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),invoke:async()=>{throw Error('Exit 1')}});
  assert.equal((await agy.run('s',{prompt:'x',slot:'propose',readOnly:true})).unknownSubmission,true);
});
test('带项目目录的 Antigravity 任务，活动记录仍标为可停止',async t=>{
  const home=await temp(t),repo=await temp(t);let end;
  const agy=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),
    invoke:(_,__,o)=>new Promise((_,no)=>{end=()=>no(Error('Exit 1'));o.onChild({stopTree:()=>{end();return true}})})});
  const rt=await runtime(home,{agy});
  const j=await act(rt,'dispatch_agent',{agent:'gemini',slot:'propose',readOnly:true,prompt:'x',scope:'a',repoPath:repo,syncWaitSec:0});
  const {listActivities}=await import('../../core/activity-board.mjs');
  const row=(await listActivities(home,{pruneExpired:false})).find(r=>r.jobId===j.jobId);
  assert.equal(row.canCancel,true);
  await new Promise(r=>setTimeout(r,100));await act(rt,'agent_cancel',{agent:'gemini',jobId:j.jobId,scope:'a'});
});
test('当前进程对不明失败也报告状态未知，codex_worker_run 同样登记锁定型号',async t=>{
  const home=await temp(t),dsh=new Fake(),codex=new Fake(),rt=await runtime(home,{dsh,codex});
  dsh.run=async(_,o)=>({jobId:o.jobId,status:'failed',error:'fetch failed'});
  const r=await act(rt,'dispatch_agent',{agent:'dsh',slot:'propose',readOnly:true,prompt:'x',scope:'a'});
  assert.equal(r.status,'unknownSubmission');assert.equal(r.retryable,false);assert.equal(r.delivery.state,'unknown');
  codex.run=async(_,o)=>({jobId:o.jobId,status:'answered',answer:'正文',observedModel:'gpt-6.2-mini'});
  const c=await rt.callTool('codex_worker_run',{prompt:'x',scope:'a',model:'gpt-6.2-sol',failoverPolicy:{lockModel:true}});
  const saved=await new DispatchReceipts(home).find('a','codex',c.jobId);
  assert.equal(saved.status,'failed');assert.match(saved.error,/锁定型号/);
});
test('Antigravity 发出后崩溃为状态未知，明确的额度错误仍为失败',async t=>{
  const run=(message,exitCode)=>new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake'}),
    invoke:async()=>{throw Object.assign(Error(message),{exitCode})}}).run('s',{prompt:'x',slot:'propose',readOnly:true});
  assert.equal((await run('worker crashed',1)).unknownSubmission,true);
  assert.equal((await run('segfault',3)).unknownSubmission,true);
  assert.equal((await run('quota remaining 80%\nworker crashed',1)).unknownSubmission,true);
  assert.match((await run('not logged in',1)).error,/结果未知.*not logged in/);
  const quota=await run('429 quota exceeded',1);assert.equal(quota.status,'failed');assert.equal(quota.unknownSubmission,undefined);
});
test('标明未发送的错误不记成状态未知，未知后可补录受阻答复',async t=>{
  const store=new DispatchReceipts(await temp(t));
  await store.open('a',{scope:'s',agent:'dsh',prompt:'x'});await store.settle('a',{status:'failed',notSent:true,error:'未发送：--dump-config 超时'});
  assert.equal((await store.find('s','dsh','a')).delivery.state,'notSent');
  const kind=classifyFailure({status:'failed',notSent:true,error:'未发送：--dump-config 超时'});
  assert.equal(kind.ambiguousStop,false);assert.equal(kind.failoverEligible,false);
  await store.open('b',{scope:'s',agent:'dsh',prompt:'x'});await store.fail('b',Error('登记审查失败'));
  assert.equal((await store.find('s','dsh','b')).status,'unknownSubmission');
  await store.settle('b',{status:'blocked',answer:'受阻原文'});
  assert.equal((await store.find('s','dsh','b')).answer,'受阻原文');
});
