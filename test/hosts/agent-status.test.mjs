import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {quickIntent,examples} from '../../core/quick-intent.mjs';
import {computeHookAdvice} from '../../core/collab-hook-core.mjs';
import {readFile} from 'node:fs/promises';
import {diagnostics} from '../../hosts/mcp-app/src/agent-status.js';
test('explicit requests only, preserve negations and questions',()=>{
  assert.deepEqual(examples.map(t=>quickIntent(t)?.kind),['propose','pair','critique','build','review','cost']);
  for(const x of ['不要让 Claude 也独立出一版','怎么让另外两个模型看看','让 Codex 实现这个需求？','让 Claude 也独立出一版，但不要调用外部模型','只读，帮我检查刚才的改动','“帮我找一下方案漏洞”'])assert.equal(quickIntent(x),null);
});
test('host advice is read only and never replays raw text or worker prompts',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'intent-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,'config.json'),JSON.stringify({stateHome:dir}));
  const run=(worker='0')=>computeHookAdvice({conversationId:'test',userText:examples[0]+' X_PRIVATE',configDir:dir,hostProfile:{mcpTool:'my_tool'},env:{WARP_WORKER:worker}});
  const x=await run();assert.match(x.text,/my_tool.*dispatch_agent.*readOnly=true/);assert.doesNotMatch(x.text,/X_PRIVATE/);
  assert.ok((await run('1')).silent);
  const {evaluateAndRecord,dismissTaskAdvice}=await import('../../core/collab-advisor.mjs');
  await evaluateAndRecord(dir,{conversationId:'test',userText:'设计跨模块架构'});
  await dismissTaskAdvice(dir,{conversationId:'test'});
  assert.ok((await run()).silent);
  await writeFile(join(dir,'pipeline.json'),JSON.stringify({workflow:{collabAdvice:{level:0}}}));
  assert.ok((await run()).silent);
});
test('installation, sign-in, quotas and echo remain independent',()=>{
  const state={health:{codex:{available:true}},agentAvailability:{agents:{codex:{status:'ok',label:'已连通',checkedAt:10}}},connectivity:{agents:{codex:{checkedAt:10}},ttlMs:20}};
  const pools=[{channels:['codex'],status:'available',stale:true}];
  const [row,b]=diagnostics(state,pools,[],12);
  assert.equal(row.cli,'已安装');assert.equal(row.echo,'已连通');assert.equal(row.login,'未知');assert.equal(row.quota,'池快照失效');assert.equal(b.cli,'未知');
  assert.equal(diagnostics(state,pools,[],50)[0].echo,'已过期');
  state.agentAvailability.agents.codex={status:'fail',reason:'401'};
  assert.equal(diagnostics(state,[],[],11)[0].login,'需核验');
});
test('阵型页不再有一句话协作入口，诊断并入代理连通，聊天识别保留',async()=>{
  const html=await readFile(new URL('../../hosts/mcp-app/src/template.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/一句话协作|assistInput|agentDiag/);
  assert.match(html,/id="connBar"[^]*?id="agentRows"[^]*?id="releaseBox"/);
  assert.equal(quickIntent('让 Claude 也独立出一版').kind,'propose');
});
test('过期结果保留实测时间但不算可用，未安装给出原因',()=>{
  const base={health:{codex:{available:true},agy:{available:false}},agentAvailability:{agents:{codex:{status:'ok',label:'已连通',checkedAt:10},gemini:{status:'fail',reason:'无法启动 agy',desktopInstalled:true}}},connectivity:{agents:{codex:{checkedAt:10}},ttlMs:20}};
  const old=diagnostics(base,[],[],50),codex=old.find(r=>r.id==='codex'),agy=old.find(r=>r.id==='gemini');
  assert.equal(codex.ok,false);assert.equal(codex.testedAt,10);assert.match(codex.summary,/过期/);
  assert.equal(agy.name,'Antigravity');assert.equal(agy.bad,true);assert.equal(agy.summary,'无法启动 agy');assert.equal(agy.desktop,true);
});
