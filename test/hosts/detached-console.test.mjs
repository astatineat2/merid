import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {launchDetachedConsole} from '../../hosts/web-console/detached.mjs';
import {createMcpRuntime,handleJsonRpc} from '../../hosts/mcp-server.mjs';

const alive=pid=>{try{process.kill(pid,0);return true}catch{return false}};
const waitFor=async(fn,ms=8000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,100))}return false};

test('detached console outlives the launcher, never prints credentials, and exits when idle',async t=>{
  const res=await launchDetachedConsole({open:false,tab:'monitor',hostName:'claude',idleExitSec:2,timeoutMs:15000});
  t.after(()=>{if(res.pid&&alive(res.pid))process.kill(res.pid)});
  assert.match(res.origin,/^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(res.launched,false);assert.ok(res.pid);
  // Reachable after the launcher detached from its output; API still demands a credential.
  const r=await fetch(new URL('/api/health',res.origin));assert.equal(r.status,401);
  assert.equal(await waitFor(()=>!alive(res.pid),10000),true,'idle console should exit by itself');
});

test('launcher reports early exit and malformed announcements without hanging',async()=>{
  const fake=lines=>()=>{const c=new EventEmitter();c.stdout=new PassThrough();c.pid=1;c.unref=()=>{};
    setImmediate(()=>{for(const l of lines)if(l==='EXIT')c.emit('exit',3);else c.stdout.write(l+'\n')});return c};
  assert.match((await launchDetachedConsole({spawn:fake(['EXIT'])})).reason,/提前退出/);
  assert.match((await launchDetachedConsole({spawn:fake(['noise',JSON.stringify({warpConsole:1,origin:'http://evil.example/'})])})).reason,/未报告地址/);
  const ok=await launchDetachedConsole({spawn:fake(['noise',JSON.stringify({warpConsole:1,origin:'http://127.0.0.1:4000/',launched:true,mode:'edge_app'})])});
  assert.deepEqual({...ok,pid:undefined},{launched:true,mode:'edge_app',origin:'http://127.0.0.1:4000/',pid:undefined});
  assert.match((await launchDetachedConsole({spawn:()=>{throw Error('boom')}})).reason,/无法启动/);
});

test('open_console delegates to the out-of-process launcher when configured',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-detached-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const calls=[];
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},
    consoleLauncher:async opts=>{calls.push(opts);return {launched:true,mode:'edge_app',origin:'http://127.0.0.1:4000/'}},
    openWindow:()=>assert.fail('inline window must not open')});
  const cli=r=>handleJsonRpc(r,{jsonrpc:'2.0',id:1,method:'initialize',params:{clientInfo:{name:'claude-code'},capabilities:{}}});
  await cli(rt);
  const data=await rt.callTool('open_console',{tab:'monitor',worktreePath:' D:/repo '});
  assert.deepEqual(calls,[{tab:'monitor',worktreePath:'D:/repo',hostName:'claude'}]);
  assert.equal(data.detached,true);assert.equal(data.opened,true);assert.equal(data.origin,'http://127.0.0.1:4000/');assert.equal(data.worktreePath,'D:/repo');
  assert.match(data.note,/独立进程/);
  const failed=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},consoleLauncher:async()=>({launched:false,reason:'独立工作台启动超时'})});
  await cli(failed);
  const f=await failed.callTool('open_console',{});assert.equal(f.opened,false);assert.match(f.note,/启动超时.*console\.mjs/);
  // A hostile worktree path is never echoed into the shell command.
  const evil=await failed.callTool('open_console',{worktreePath:'D:/x$(calc)'});
  assert.ok(!evil.manualCommand.includes('calc'));assert.ok(!evil.note.includes('calc'));assert.match(evil.note,/重新选择工作树/);
});
