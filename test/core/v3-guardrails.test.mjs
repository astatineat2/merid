import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeWorkflow,compileWorkflowPlan} from '../../core/workflow-engine.mjs';

test('review policy normalizes relative paths and preserves delivery topology', async()=>{
  const w=normalizeWorkflow({activePreset:'supervised_full',delivery:{review:{protectedPaths:['core\\a.mjs','core/a.mjs']}}});
  assert.deepEqual(w.delivery.review.protectedPaths,['core/a.mjs']);
  const steps=(await compileWorkflowPlan(w)).phases.find(p=>p.id==='delivery').steps;
  assert.equal(steps.length,3);assert.ok(steps.every(s=>s.title));assert.equal(steps.find(s=>s.id==='review').directBudgetLines,80);
  for(const patch of [{directBudgetLines:9},{directBudgetLines:501},{directBudgetLines:10.1},{trigger:'sometimes'},...['../a','/root','C:/a',''].map(s=>({protectedPaths:[s]})),{protectedPaths:'a'},{protectedPaths:Array.from({length:41},(_,i)=>String(i))}])assert.throws(()=>normalizeWorkflow({delivery:{review:patch}}));
  for(const advice of [{defaultAdvisor:'master'},{cooldownMinutes:121},{cooldownTurns:0},{cooldownTurns:2.5},{enabled:0}])assert.throws(()=>normalizeWorkflow({collabAdvice:advice}));
});

import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve,dirname} from 'node:path';
import {mkdtemp,mkdir,rm,writeFile,readFile,chmod,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {extractUserOnlyExcerpt} from '../../core/workspace-conversations.mjs';
import {ClaudeAdapter} from '../../adapters/claude-cli.mjs';
import {evaluateCollabAdvice,evaluateAndRecord,readLatestAdvice,dismissTaskAdvice,restoreTaskAdvice} from '../../core/collab-advisor.mjs';
import {inspectStagedDiff,inspectWorkspaceRoute,hasUserWaiver,installCommitMsgHook,getGitHookStatus,checkCommitGuard} from '../../core/git-guard.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {reviewPassed} from '../../core/staged-review.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';

const exec=promisify(execFile),root=resolve(import.meta.dirname,'../..');
async function temp(t){const p=await mkdtemp(join(tmpdir(),'warp-v3-'));t.after(()=>rm(p,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return p;}
async function file(dir,p,s){const f=join(dir,p);await mkdir(dirname(f),{recursive:true});await writeFile(f,s);return f;}
const git=async(dir,...args)=>(await exec('git',['-C',dir,...args],{windowsHide:true})).stdout.trim();
async function repo(t){const p=await temp(t);await git(p,'init','-q');await git(p,'config','user.name','Fixture');await git(p,'config','user.email','fixture@example.invalid');await git(p,'config','core.autocrlf','false');await git(p,'config','commit.gpgsign','false');await git(p,'config','core.hooksPath','.fixture-hooks');return p;}
const rows=(...xs)=>xs.map(x=>JSON.stringify(x)).join('\n')+'\n';
const agyPath='.gemini/antigravity/brain/c1/.system_generated/logs/transcript.jsonl';
for(const source of ['agy','claude','codex'])test(source+' blind excerpt only contains redacted user text',async t=>{
  const home=await temp(t),u='需求 sk-mysecret',s='PLANNER_PRIVATE';
  if(source==='agy')await file(home,agyPath,rows({type:'USER_INPUT',content:'<USER_REQUEST>'+u+'<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA></USER_REQUEST>'},{type:'PLANNER_RESPONSE',content:s}));
  if(source==='claude')await file(home,'.claude/projects/a/c1.jsonl',rows({type:'user',message:{content:[{type:'tool_result',text:s},{type:'text',text:u}]}},{type:'assistant',message:{content:s}}));
  if(source==='codex')await file(home,'.codex/sessions/c1.jsonl',rows({type:'response_item',payload:{role:'user',type:'message',content:[{type:'input_text',text:u}]}},{type:'response_item',payload:{role:'assistant',type:'message',content:[{text:s}]}}));
  const result=await extractUserOnlyExcerpt({home,source,id:'c1'});assert.match(result,/需求/);assert.doesNotMatch(result,/hidden|PRIVATE|mysecret/);assert.match(result,/REDACTED/);
  assert.equal(await extractUserOnlyExcerpt({home,source,id:'c1',maxChars:2}),`\n\n[…已截断 ${result.length-2} 字…]\n\n${result.slice(-2)}`);
});
test('Claude read-only invocation has exact plan/tool/no-prompt/strict-mcp arguments',async()=>{
  const c=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});let argv;
  const a=new ClaudeAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'mock'}),start:(_,args)=>(argv=args,c),ledger:{append:async()=>{}}});
  const r=await a.run('s',{prompt:'审查',readOnly:true,syncWaitSec:0});assert.deepEqual(argv,['-p','--output-format','json','--permission-mode','plan','--tools','Read,Glob,Grep','--permission-prompts','none','--strict-mcp-config']);c.stdout.write('{"result":"passed"}');c.emit('close',0);await a.status('s',r.jobId,{waitSec:1});
});
test('local rule stages, trivial requests, brand/health fallback, call count and reply codes',()=>{
  const input={userText:'重构跨模块权限',hostBrand:'claude'},a=evaluateCollabAdvice(input);assert.equal(a.recommend,'co_propose');assert.equal(a.agent,'dsh');assert.equal(a.avoidedSameBrand,true);
  assert.match(a.markdown,/已避开同品牌宿主/);for(const c of ['w1','w2','w0'])assert.ok(a.markdown.includes(String.fromCharCode(96)+c+String.fromCharCode(96)));
  assert.equal(a.expectedCalls,1);assert.match(a.markdown,/预计调用 1 次/);assert.doesNotMatch(a.markdown,/\$|参考|首次估算/);assert.equal(a.costText,undefined);
  assert.equal(evaluateCollabAdvice({...input,health:{dsh:{available:false}}}).recommend,'none');assert.equal(evaluateCollabAdvice({...input,hostBrand:'gemini',health:{claude:{available:false}}}).agent,'dsh');
  for(const userText of ['你好','查一下命令','单文件小修','改一下文案'])assert.equal(evaluateCollabAdvice({userText}).recommend,'none');
  assert.equal(evaluateCollabAdvice({...input,workflow:{collabAdvice:{enabled:false}}}).recommend,'none');for(const extra of [{userText:'请拍板'},{userText:'继续',recentUserTexts:['不对','打回']}])assert.equal(evaluateCollabAdvice({stage:'post_plan',...extra}).recommend,'review');
});
test('atomic advice publication, time and turn cooldown, per-task dismissal and restore',async t=>{
  const home=await temp(t),base={userText:'架构选型',conversationId:'conv',now:2000000,workflow:{collabAdvice:{cooldownTurns:2,cooldownMinutes:1}}};
  const pair=await Promise.all([evaluateAndRecord(home,base),evaluateAndRecord(home,base)]);assert.equal(pair.filter(x=>x.recommend==='co_propose').length,1);
  const latest=await readLatestAdvice(home,'conv');assert.equal(latest.conversationId,'conv');
  await dismissTaskAdvice(home,base);assert.equal((await evaluateAndRecord(home,{...base,now:3000000})).recommend,'none');
  assert.equal((await evaluateAndRecord(home,{...base,conversationId:'other'})).recommend,'co_propose');await restoreTaskAdvice(home,base);
  assert.equal((await evaluateAndRecord(home,base)).recommend,'co_propose');assert.equal((await evaluateAndRecord(home,{...base,userText:'权限变更',now:3000000})).recommend,'none');
  assert.equal((await evaluateAndRecord(home,{...base,userText:'权限变更',now:3000000})).recommend,'co_propose');
});
test('unborn index, rename detection, exact/glob paths, generated/test exclusions',async t=>{
  const p=await repo(t);for(const f of ['dist/a','nest/dist/a','test/a','tests/a','src/app.test.ts','nested/package-lock.json','x.lock','pnpm-lock.yaml','yarn.lock'])await file(p,f,'x\n'.repeat(90));await file(p,'core/new.mjs','a\nb\n');await git(p,'add','.');
  const s=await inspectStagedDiff(p);assert.equal(s.totalFiles,10);assert.equal(s.effectiveLines,2);assert.deepEqual(s.protectedHits,['core/new.mjs']);assert.match(s.treeHash,/^[a-f\d]{40,64}$/);
  await git(p,'commit','-qm','base');await file(p,'core/new.mjs','b\nb\n');await git(p,'add','.');assert.equal((await inspectStagedDiff(p)).requiresReview,false);
  assert.deepEqual((await inspectStagedDiff(p,{protectedPaths:['**/new.*']})).protectedHits,['core/new.mjs']);await git(p,'commit','-qm','edit');await rename(join(p,'core/new.mjs'),join(p,'new file'));await git(p,'add','-A');
  const renamed=await inspectStagedDiff(p);assert.equal(renamed.totalFiles,1);assert.equal(renamed.effectiveLines,0);assert.deepEqual((await inspectStagedDiff(p,{protectedPaths:['core/*']})).protectedHits,['core/new.mjs']);
});
test('workspace preview includes unstaged and untracked work without modifying the index',async t=>{
  const p=await repo(t);await file(p,'a','a\n');await git(p,'add','.');await file(p,'a','b\n');await file(p,'core/fresh.mjs','x\n');const before=await git(p,'write-tree');const r=await inspectWorkspaceRoute(p);assert.ok(r.effectiveLines>=3);assert.deepEqual(r.protectedHits,['core/fresh.mjs']);assert.equal(await git(p,'write-tree'),before);
});
test('waiver must be a standalone trailer in final trailer paragraph',()=>{
  for(const m of ['subject\n\nReview-Waived: user\n\nmore','subject\n\nbody\nReview-Waived: user','mention Review-Waived: user','Review-Waived: other','fix: x\nReview-Waived: user','subject\n\nReview-Waived: user\nReview-Waived: false'])assert.equal(hasUserWaiver(m),false,m);
  assert.equal(hasUserWaiver('subject\r\n\r\nSigned-off-by: user\r\nreview-waived: USER  \r\n# git comment\r\n'),true);
});
test('guard binds approval to repo+baseTree+tree, revokes on re-review failure, and reports null unregistered without repoPath',async t=>{
  const p=await repo(t),ledger=new RunLedger(await temp(t)),msg=await file(await temp(t),'msg','title');await file(p,'core/new.mjs','one');await git(p,'add','.');const check=()=>checkCommitGuard({repoPath:p,commitMessageFile:msg,ledger});
  const s=await inspectStagedDiff(p),blocked=await check();assert.equal(blocked.allow,false);assert.ok(blocked.message.includes(s.treeHash.slice(0,7)));
  // Wrong repo or wrong baseTree must not authorize this commit.
  await ledger.append('run',{type:'review_receipt',repoPath:join(p,'other'),baseTreeHash:s.baseTreeHash,treeHash:s.treeHash,passed:true});
  assert.equal((await check()).allow,false);
  await ledger.append('run',{type:'review_receipt',repoPath:s.repoPath,baseTreeHash:'wrongbase',treeHash:s.treeHash,passed:true});
  assert.equal((await check()).allow,false);
  // Exact match authorizes, then a newer failing receipt revokes it!
  await ledger.append('run',{type:'review_receipt',repoPath:s.repoPath,baseTreeHash:s.baseTreeHash,treeHash:s.treeHash,passed:true});
  assert.equal((await check()).mode,'reviewed');
  await ledger.append('run',{type:'review_receipt',repoPath:s.repoPath,baseTreeHash:s.baseTreeHash,treeHash:s.treeHash,passed:false});
  assert.equal((await check()).allow,false);
  await file(p,'core/new.mjs','two');await git(p,'add','.');assert.equal((await check()).allow,false);await writeFile(msg,'title\n\nReview-Waived: user\n');assert.equal((await check()).mode,'waived');await git(p,'commit','-qm','initial');
  await file(p,'core/b.mjs','b');await git(p,'add','.');await file(p,'.git/MERGE_HEAD',await git(p,'rev-parse','HEAD'));assert.equal((await check()).mode,'direct');await rm(join(p,'.git/MERGE_HEAD'));await git(p,'commit','-qm','registered');await file(p,'a','z');await git(p,'add','.');await git(p,'commit','-qm','unregistered');
  const stats=(await ledger.weeklyReview([],{repoPath:p})).guardStats;assert.deepEqual([stats.reviewedCount,stats.waivedCount,stats.directCount,stats.unregisteredCount],[1,1,1,1]);
  assert.equal((await ledger.weeklyReview([])).guardStats.unregisteredCount,null);
});
test('custom hook chaining preserves original, exit status, and is idempotent',async t=>{
  const p=await repo(t);await git(p,'config','core.hooksPath','hook dir');const orig=await file(p,'hook dir/commit-msg','#!/bin/sh\nexit 43\n');await chmod(orig,0o755);assert.equal((await getGitHookStatus(p)).status,'not_installed');
  const a=await installCommitMsgHook(p);assert.equal(a.status,'chained');const before=await readFile(orig,'utf8');assert.equal(await readFile(orig+'.pre-warp','utf8'),'#!/bin/sh\nexit 43\n');await installCommitMsgHook(p);assert.equal(await readFile(orig,'utf8'),before);
  await file(p,'a','a');await git(p,'add','.');await assert.rejects(git(p,'commit','-qm','test'));await assert.rejects(git(p,'rev-parse','--verify','HEAD'));
});

test('hook stdout protocol, exact reply codes and silent malformed/unavailable input',async t=>{
  const dir=await temp(t),state=join(dir,'state');await file(dir,'config.json',JSON.stringify({stateHome:state}));await file(dir,'pipeline.json','{"workflow":{"activePreset":"daily"}}');
  const invoke=input=>{const r=spawnSync(process.execPath,[join(root,'scripts/collab-hook.mjs')],{input:typeof input==='string'?input:JSON.stringify(input),encoding:'utf8',windowsHide:true,env:{...process.env,WARP_CONFIG_DIR:dir}});assert.equal(r.status,0);assert.equal(r.stderr,'');return JSON.parse(r.stdout)};
  assert.deepEqual(invoke('{bad'),{});const msg={conversationId:'s',lastUserInput:'设计跨模块架构',transcriptPath:'never-follow-this',cwd:dir};
  await file(state,'connectivity.json',JSON.stringify({agents:{claude:{ok:true,checkedAt:Date.now()}}}));
  const injected=invoke(msg).injectSteps[0].systemMessage.systemMessage;assert.match(injected,/ask_question/);assert.match(injected,/w2/);assert.match(injected,/预计调用 1 次/);assert.doesNotMatch(injected,/\$|参考\s*[≈$]|首次估算/);assert.deepEqual(invoke(msg),{});assert.deepEqual(invoke({...msg,lastUserInput:'经纬：w0'}),{});assert.equal((await readLatestAdvice(state,'s')).dismissed,true);
  for(const text of ['不对','重来']){const r=invoke({conversationId:'two',lastUserInput:text});if(text==='重来')assert.match(r.injectSteps[0].systemMessage.systemMessage,/独立挑刺/)}
  await file(dir,'pipeline.json','bad');assert.deepEqual(invoke(msg),{});
});
test('blind MCP rejects mixed IR and drops prompt and prior session; missing original never calls adapter',async t=>{
  const p=await temp(t),calls=[];await file(p,agyPath,rows({type:'USER_INPUT',content:'用户 sk-hide'},{type:'PLANNER_RESPONSE',content:'draft'}));
  const rt=await createMcpRuntime({configDir:p,config:{stateHome:p,telemetryHome:p},adapters:{claude:{run:async(s,v)=>(calls.push(v),{status:'answered',answer:'sk-hide'})}}});
  const args={action:'dispatch_agent',agent:'claude',slot:'propose',conversationRef:{source:'agy',id:'c1'},prompt:'draft',sessionId:'draft'};
  await assert.rejects(rt.callTool('agent_orchestrate',{...args,ir:{goal:'draft'}}),/不可同时传入 conversationRef 与 ir/);
  const r=await rt.callTool('agent_orchestrate',args);assert.equal(r.blind,true);assert.match(calls[0].prompt,/用户/);assert.doesNotMatch(JSON.stringify([r,calls]),/sk-hide|draft/);assert.equal(calls[0].readOnly,true);
  await file(p,agyPath,rows({type:'PLANNER_RESPONSE',content:'draft'}));await assert.rejects(rt.callTool('agent_orchestrate',args));assert.equal(calls.length,1);
});
test('MCP and app guard actions share state and persist suggested/accepted/dismissed stats',async t=>{
  const p=await repo(t),home=await temp(t),rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{claude:{health:async()=>({available:true})}}}),call=(action,a={})=>rt.callTool('agent_orchestrate',{action,...a}),app=(action,a={})=>rt.callTool('app_console_action',{action,...a});
  await file(home,'connectivity.json',JSON.stringify({agents:{claude:{ok:true,checkedAt:Date.now()}}}));
  const advice=await call('collab_advice',{userText:'架构选型',conversationId:'s'});assert.equal(advice.recommend,'co_propose');assert.equal((await app('collab_advice_latest',{conversationId:'s'})).taskHash,advice.taskHash);
  await call('collab_advice',{conversationId:'s',decision:'w1'});await app('collab_dismiss',{conversationId:'s'});assert.equal((await app('collab_advice_latest',{conversationId:'s'})).dismissed,true);await app('collab_restore',{conversationId:'s'});
  await file(p,'core/new.mjs','x\n');assert.equal((await call('route_check',{repoPath:p})).requiresReview,true);assert.deepEqual(await app('route_check',{repoPath:p}),await call('route_check',{repoPath:p}));
  assert.equal((await call('install_git_hook',{repoPath:p})).status,'installed');assert.equal((await app('git_hook_status',{repoPath:p})).status,'installed');
  const stats=(await rt.ledger.weeklyReview()).guardStats;assert.deepEqual([stats.collabSuggested,stats.collabAccepted,stats.collabDismissed],[1,1,1]);
});
test('review verdicts strictly require explicit JSON passed=true and valid findings array',()=>{
  for(const bad of ['no answer','not passed','passed','PASS','No blockers found','PASS\nP0: risk','{}','{"passed":"true","findings":[]}','{"passed":true}','{"findings":[{"severity":"P2","message":"naming"}]}','{"passed":true,"findings":[{"severity":"P0","message":"bug"}]}','{"passed":true,"findings":[{"severity":"P1","message":"crash"}]}','{"passed":true,"blockers":[]}'])assert.equal(reviewPassed(bad),false,bad);
  for(const good of ['{"passed":true,"findings":[]}','{"passed":true,"findings":[{"severity":"P2","message":"naming"}],"summary":"ok"}','{"passed":true,"findings":[{"severity":"P3","message":"style"}],"summary":"ok"}','```json\n{"passed":true,"findings":[]}\n```','{"passed":true,"findings":[{"severity":"P2","message":"只在出现 P0/P1 时才判不通过，此处为 critical 路径上的命名建议"}]}'])assert.equal(reviewPassed(good),true,good);
});
test('review_staged filters generated bytes first, masks credentials/YAML, blocks binaries and dispatches only read-only adapters',async t=>{
  const p=await repo(t),home=await temp(t);await file(p,'hosts/mcp-app/dist/console.html','built'.repeat(20000));await file(p,'pnpm-lock.yaml','lock'.repeat(20000));await file(p,'core/new.mjs','API_TOKEN=private-fixture\nsk-fixture\n{"apiKey":"private-json-fixture"}\npassword: yaml-secret-fixture\n');await git(p,'add','-f','.');
  let calls=[],reply={status:'answered',answer:'{"passed":true,"findings":[]}'},worker={run:async(s,v)=>(calls.push(v),reply)};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{claude:worker,codex:worker,dsh:worker}});const review=()=>rt.callTool('agent_orchestrate',{action:'review_staged',repoPath:p});
  for(const agent of ['codex','claude','dsh']){
    await file(home,'pipeline.json',JSON.stringify({workflow:{lanes:{builder:{agent:agent==='codex'?'claude':'codex'}},delivery:{review:{agent,model:'fixture-model'}}}}));
    const r=await review();assert.equal(r.passed,true,r.reason);const opt=calls.at(-1);assert.equal(opt.model,'fixture-model');assert.doesNotMatch(opt.prompt,/private-fixture|private-json-fixture|yaml-secret-fixture|sk-fixture|builtbuilt|locklock/);assert.match(opt.prompt,/new\.mjs/);
    if(agent==='claude')assert.equal(opt.readOnly,true);if(agent==='dsh')assert.equal(opt.permissionMode,'read-only');if(agent==='codex')assert.deepEqual([opt.mode,opt.ephemeral],['review',true]);
  }
  await file(p,'core/new.mjs','new\n');await git(p,'add','.');for(const r of [{status:'running',answer:'{"passed":true,"findings":[]}'},{status:'failed',answer:'{"passed":true,"findings":[]}'},{status:'answered',answer:'passed'},{status:'answered',answer:'{"passed":false,"findings":[]}'}]){reply=r;const out=await review();assert.equal(out.passed,false);assert.equal((await rt.ledger.findReviewReceipt({repoPath:out.repoPath,baseTreeHash:out.baseTreeHash,treeHash:out.treeHash}))?.passed,false)}
  const n=calls.length;await file(p,'core/new.mjs','界'.repeat(17000));await git(p,'add','.');const tooBig=await review();assert.equal(tooBig.passed,false);assert.match(tooBig.reason,/48 KiB/);assert.equal(calls.length,n);
  await file(p,'core/new.mjs',Buffer.from([0,1,2,3,4]));await git(p,'add','.');const binOut=await review();assert.equal(binOut.passed,false);assert.match(binOut.reason,/二进制/);assert.equal(calls.length,n);
});
test('index changing during adapter review cannot receive a passing receipt',async t=>{
  const p=await repo(t),home=await temp(t);await file(p,'a','original');await git(p,'add','.');const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{dsh:{run:async()=>{await file(p,'a','modified');await git(p,'add','.');return {status:'answered',answer:'{"passed":true,"findings":[]}'}}}}});
  const r=await rt.callTool('agent_orchestrate',{action:'review_staged',repoPath:p});assert.equal(r.passed,false);assert.match(r.reason,/暂存树或基线/);assert.equal((await rt.ledger.findReviewReceipt({repoPath:r.repoPath,baseTreeHash:r.baseTreeHash,treeHash:r.treeHash}))?.passed,false);
});
test('Sol review regressions: compact summary excluded, shared hooksPath rejected, readOnly enforced on dsh/gemini, panel w1 suffix accepted',async t=>{
  // 1. Claude isCompactSummary excluded from blind user-only excerpt
  const home=await temp(t);
  await file(home,'.claude/projects/a/c2.jsonl',rows({type:'user',isCompactSummary:true,message:{content:'ASSISTANT_SUMMARY_LEAK'}},{type:'user',message:{content:'真实用户需求'}}));
  const ex=await extractUserOnlyExcerpt({home,source:'claude',id:'c2'});
  assert.match(ex,/真实用户需求/);assert.doesNotMatch(ex,/ASSISTANT_SUMMARY_LEAK/);
  // 2. Global shared core.hooksPath outside repo rejected
  const p=await repo(t),outside=await temp(t);await git(p,'config','core.hooksPath',outside);
  await assert.rejects(installCommitMsgHook(p),/共享 core\.hooksPath/);
  // 3. Rename from test/ into core/ triggers protectedHits and counts lines
  const p2=await repo(t);await file(p2,'test/helper.mjs','line1\nline2\nline3\n');await git(p2,'add','.');await git(p2,'commit','-qm','base');
  await mkdir(join(p2,'core'),{recursive:true});await rename(join(p2,'test/helper.mjs'),join(p2,'core/helper.mjs'));await git(p2,'add','-A');
  const moved=await inspectStagedDiff(p2);assert.ok(moved.protectedHits.includes('core/helper.mjs'));assert.ok(moved.effectiveLines>=3);
  // 4. dispatch_agent enforces readOnly on dsh and rejects gemini readOnly
  let dshOpts;const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{dsh:{run:async(s,o)=>(dshOpts=o,{status:'answered',answer:'ok'})}}});
  await rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'dsh',prompt:'审',readOnly:true,permissionMode:'workspace-write'});
  assert.equal(dshOpts.permissionMode,'read-only');
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'gemini',prompt:'审',readOnly:true}),/不支持强制只读/);
  // 5. collab-hook accepts panel w1(...) formatted reply
  const state=join(home,'hstate');await file(home,'config.json',JSON.stringify({stateHome:state}));await file(home,'pipeline.json','{"workflow":{"activePreset":"daily"}}');
  await file(state,'connectivity.json',JSON.stringify({agents:{claude:{ok:true,checkedAt:Date.now()}}}));
  const runHook=input=>JSON.parse(spawnSync(process.execPath,[join(root,'scripts/collab-hook.mjs')],{input:JSON.stringify(input),encoding:'utf8',windowsHide:true,env:{...process.env,WARP_CONFIG_DIR:home}}).stdout);
  assert.ok(runHook({conversationId:'panel-c',lastUserInput:'设计跨模块权限架构'}).injectSteps);
  assert.deepEqual(runHook({conversationId:'panel-c',lastUserInput:'w1（仅本次使用 claude / claude-opus-5-5）：请独立挑刺审查当前方案'}),{});
  assert.equal((await readLatestAdvice(state,'panel-c')).accepted,true);
});

test('route budget boundary, always trigger, and binary untracked preview',async t=>{
  const p=await repo(t);await file(p,'a','x\n'.repeat(10));await file(p,'blob',Buffer.from([0,1]));await git(p,'add','a');assert.equal((await inspectWorkspaceRoute(p,{directBudgetLines:10})).requiresReview,false);assert.ok((await inspectStagedDiff(p,{trigger:'always'})).requiresReview);
  await file(p,'a','x\n'.repeat(11));await git(p,'add','a');const result=await inspectStagedDiff(p,{directBudgetLines:10});assert.equal(result.requiresReview,true);assert.match(result.reasons.join(''),/超出 1 行/);
});
test('app guard actions are not exported to the HTTP operation registry',async t=>{
  const {consoleOperations}=await import('../../hosts/console-operations.mjs'),home=await temp(t),rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home}});
  const web=consoleOperations(rt),app=consoleOperations(rt,{appOnly:true});for(const action of ['collab_advice_latest','collab_restore','collab_dismiss','install_git_hook','git_hook_status','route_check']){assert.equal(web.has(action),false);assert.equal(app.has(action),true);}
});

test('installed commit-msg entry uses configured ledger, rejects then permits explicit waiver',async t=>{
  const p=await repo(t),dir=await temp(t),otherDir=await temp(t),home=join(dir,'state');
  await file(dir,'config.json',JSON.stringify({stateHome:home}));
  await installCommitMsgHook(p,dir);
  // Even if caller injects a different WARP_CONFIG_DIR, the pinned absolute configDir wins.
  const commit=msg=>exec('git',['-C',p,'commit','-qm',msg],{windowsHide:true,env:{...process.env,WARP_CONFIG_DIR:otherDir}});
  await file(p,'core/new.mjs','a');await git(p,'add','.');await assert.rejects(commit('not reviewed'),e=>e.stderr.includes('review_staged'));
  await commit('explicit\n\nReview-Waived: user');await file(p,'core/new.mjs','b');await git(p,'add','.');await commit('small edit');
  const stats=(await new RunLedger(home).weeklyReview([],{repoPath:p})).guardStats;assert.deepEqual([stats.waivedCount,stats.directCount,stats.unregisteredCount],[1,1,0]);
});
test('R2 hardening: protected file inside test/ is included in review diff and Claude review isolates cwd',async t=>{
  const p=await repo(t),home=await temp(t);
  await file(p,'test/critical.test.mjs','const check = "CRITICAL_SECURITY_ASSERT";\n');await git(p,'add','.');
  let captured;const worker={run:async(s,v)=>(captured=v,{status:'answered',answer:'{"passed":true,"findings":[]}'})};
  await file(home,'pipeline.json',JSON.stringify({workflow:{delivery:{review:{agent:'claude',model:'claude-opus-5-5',protectedPaths:['test/critical.test.mjs']}}}}));
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{claude:worker}});
  const out=await rt.callTool('agent_orchestrate',{action:'review_staged',repoPath:p});
  assert.equal(out.passed,true,out.reason);
  assert.match(captured.prompt,/CRITICAL_SECURITY_ASSERT/);
  assert.notEqual(resolve(captured.cwd),resolve(p));
});

import {resolveRepoIdentity,canonicalRepoKey,DEFAULT_TTL_MS,recordExecutionRoute,readExecutionRoute,completeActiveBatch,hasRouteChangedWaiver} from '../../core/execution-route.mjs';

test('同一会话的过期路由不影响唯一仍有效的仓库路由',async t=>{
  const home=await temp(t),a=join(home,'a'),b=join(home,'b'),conversationId='同一会话';
  for(const repo of [a,b]){await mkdir(repo);await exec('git',['init','-q',repo]);}
  for(const [repoPath,ttlMs] of [[a,10],[b,100]])await recordExecutionRoute(home,{repoPath,conversationId,mode:'direct',now:1000,ttlMs});
  assert.equal(await readExecutionRoute(home,{conversationId,now:1005}),null);
  const {realpath}=await import('node:fs/promises');
  assert.equal((await readExecutionRoute(home,{conversationId,now:1020}))?.repoPath?.toLowerCase(),(await realpath(b)).toLowerCase());
});

test('execution route persists by Git top and conversation, expires, clears and advances batches',async t=>{
  const home=await temp(t),repoPath=await repo(t),sub=join(repoPath,'sub');await mkdir(sub);
  const conversationId='route-test',q={conversationId,now:10};
  const route=await recordExecutionRoute(home,{...q,repoPath:sub,note:'sk-private',batches:[{id:'old',mode:'direct',status:'done'},{id:'one',mode:'formation'},{id:'two',mode:'direct_review',status:'active'}]});
  assert.equal(route.note,'[REDACTED]');assert.equal(route.mode,'formation');assert.equal(route.batchId,'one');assert.deepEqual(route.batches.map(b=>b.status),['done','active','pending']);
  const disk=JSON.parse(await readFile(join(home,'execution-route.json'),'utf8'));assert.equal(disk.repos[await resolveRepoIdentity(repoPath)].routeId,route.routeId);assert.match(Object.keys(disk.byConversation)[0],/^[a-f0-9]{64}$/);
  for(const query of [{repoPath},{repoPath:sub},{conversationId}])assert.deepEqual(await readExecutionRoute(home,{...query,now:10+DEFAULT_TTL_MS}),route);
  assert.equal(await readExecutionRoute(home,{repoPath:home,conversationId,now:10}),null);
  assert.equal(await readExecutionRoute(home,{repoPath,now:11+DEFAULT_TTL_MS}),null);
  const {next}=await completeActiveBatch(home,{repoPath:sub,now:20});assert.equal(next.batchId,'two');assert.equal(next.mode,'direct_review');assert.equal(next.expiresAt,20+DEFAULT_TTL_MS);assert.deepEqual(await readExecutionRoute(home,{conversationId,now:21}),next);
  assert.deepEqual(await completeActiveBatch(home,{repoPath,now:30}),{advanced:true,next:null});assert.deepEqual(await completeActiveBatch(home,{repoPath,now:31}),{advanced:false});
  await recordExecutionRoute(home,{repoPath,mode:'direct',conversationId});assert.equal((await recordExecutionRoute(home,{repoPath:sub,mode:'clear'})).cleared,true);assert.equal(await readExecutionRoute(home,{conversationId}),null);assert.deepEqual(JSON.parse(await readFile(join(home,'execution-route.json'),'utf8')).byConversation,{});
});
test('invalid route and batch payloads do not replace an existing decision',async t=>{
  const home=await temp(t),repoPath=home,r=await recordExecutionRoute(home,{repoPath,mode:'direct'}),good={id:'x',mode:'direct'};
  for(const patch of [{mode:'unknown'},{batches:[good,{...good,id:' x '}]},{mode:'formation',batches:[good]},{batches:[]},{batches:'bad'},{batches:Array(21).fill(good)},...[null,{...good,id:' '},{...good,id:'x'.repeat(65)},{...good,mode:'skip'},{...good,status:'next'}].map(x=>({batches:[x]}))])await assert.rejects(recordExecutionRoute(home,{repoPath,...patch}));
  assert.equal((await readExecutionRoute(home,{repoPath})).routeId,r.routeId);
});
test('formation requires independent review and builder evidence',async t=>{
  const repoPath=await repo(t),stateHome=await temp(t),ledger=new RunLedger(stateHome),commitMessageFile=await file(stateHome,'msg','implement');
  await file(repoPath,'core/new.mjs','code');await git(repoPath,'add','.');
  const args={stateHome,ledger,repoPath,commitMessageFile,now:100};
  const route=await recordExecutionRoute(stateHome,{repoPath,now:50,builderAgent:'codex',builderModel:'gpt-6.2-sol',batches:[{id:'1',mode:'formation'},{id:'2',mode:'direct'}]});
  const review=await createMcpRuntime({configDir:stateHome,config:{stateHome},adapters:{codex:{async run(scope,opts){assert.equal(opts.mode,'review');await ledger.append('review',{type:'dispatch',agent:'codex',model:'gpt-6.2-sol',repoPath});return {status:'answered',answer:'{"passed":true,"findings":[]}'}}}}});
  await file(stateHome,'pipeline.json',JSON.stringify({workflow:{delivery:{review:{agent:'codex',model:'gpt-6.2-sol'}}}}));
  assert.equal((await review.callTool('agent_orchestrate',{action:'review_staged',repoPath})).passed,false);
  await file(stateHome,'pipeline.json',JSON.stringify({workflow:{delivery:{review:{agent:'claude',model:'claude-opus'}}}}));
  const independent=await createMcpRuntime({configDir:stateHome,config:{stateHome},adapters:{claude:{run:async()=>({status:'answered',answer:'{"passed":true,"findings":[]}'})}}});
  assert.equal((await independent.callTool('agent_orchestrate',{action:'review_staged',repoPath})).passed,true);
  const event={type:'dispatch',agent:'codex',role:'builder',repoPath,routeId:route.routeId,batchId:route.batchId,at:new Date(50).toISOString()};
  for(const patch of [{routeId:undefined,batchId:undefined},{routeId:'replaced-route'},{batchId:'previous-batch'},{agent:'dsh'},{repoPath:stateHome},{at:new Date(49).toISOString()},{at:'invalid'},{type:'stage'}])await ledger.append('unrelated',{...event,...patch});
  const blocked=await checkCommitGuard(args);assert.equal(blocked.allow,false);assert.match(blocked.message,/formation/);assert.match(blocked.message,/codex/);
  await ledger.append('implementation',event);assert.equal((await checkCommitGuard(args)).allow,true);
  assert.equal((await readExecutionRoute(stateHome,{repoPath,now:100})).batchId,'1');await git(repoPath,'commit','-qm','first');
  assert.equal((await readExecutionRoute(stateHome,{repoPath,now:100})).batchId,'2');await file(repoPath,'small','next');await git(repoPath,'add','.');
  assert.equal((await checkCommitGuard(args)).allow,true);await git(repoPath,'commit','-qm','second');assert.equal(await readExecutionRoute(stateHome,{repoPath,now:101}),null);
});
test('route waiver is independent from review waiver and uses strict final trailers; host needs no dispatch',async t=>{
  const repoPath=await repo(t),stateHome=await temp(t),args={repoPath,stateHome,ledger:new RunLedger(stateHome),commitMessageFile:await file(stateHome,'msg','title')};
  await recordExecutionRoute(stateHome,{repoPath,mode:'formation',builderAgent:'codex'});
  for(const msg of ['Route-Changed: user','title\n\nRoute-Changed: user\nprose','title\n\nRoute-Changed: user\nRoute-Changed: bot','title\n\nRoute-Changed: user\n\nlater','title\n\nReview-Waived: user']){await writeFile(args.commitMessageFile,msg);assert.equal(hasRouteChangedWaiver(msg),false);assert.equal((await checkCommitGuard(args)).allow,false)}
  const valid='title\r\n\r\nSigned-off-by: dev\r\nRoute-Changed: USER\r\n# comment';await writeFile(args.commitMessageFile,valid);assert.ok(hasRouteChangedWaiver(valid));
  await file(repoPath,'core/new.mjs','code');await git(repoPath,'add','.');assert.equal((await checkCommitGuard(args)).allow,false);assert.ok(await readExecutionRoute(stateHome,{repoPath}));
  await writeFile(args.commitMessageFile,valid+'\nReview-Waived: user');assert.equal((await checkCommitGuard(args)).allow,true);await git(repoPath,'commit','-qm','changed route');assert.equal(await readExecutionRoute(stateHome,{repoPath}),null);
  await recordExecutionRoute(stateHome,{repoPath,mode:'formation',builderAgent:'host'});await writeFile(args.commitMessageFile,'title\n\nReview-Waived: user');assert.equal((await checkCommitGuard(args)).allow,true);
});
test('pre_build recommends once, counts only enabled external lanes and never estimates prices',async t=>{
  const input={stage:'pre_build',userText:'开工，启动 Batch 1',workflow:normalizeWorkflow({lanes:{builder:{agent:'codex',model:'gpt-6.2-sol'}},delivery:{review:{agent:'claude',model:'claude-opus-5-5'}}})};
  const advice=evaluateCollabAdvice(input);assert.equal(advice.recommend,'route');assert.equal(advice.expectedCallsFormation,2);assert.equal(advice.expectedCallsDirectReview,1);assert.equal(advice.builderAgent,'codex');assert.equal(advice.reviewerAgent,'claude');assert.doesNotMatch(JSON.stringify(advice),/\$|参考 ≈|costText/);
  for(const patch of [{activeRoute:{}},{userText:'开工，改一下错别字'},{userText:'改一下错别字'},{workflow:{stepsEnabled:{build:false}}}])assert.equal(evaluateCollabAdvice({...input,...patch}).recommend,'none');
  const local=evaluateCollabAdvice({...input,workflow:{lanes:{builder:{agent:'host'}},deliveryEnabled:{review:false}}});assert.equal(local.expectedCallsFormation,0);assert.equal(local.expectedCallsDirectReview,0);
  const home=await temp(t);assert.equal((await evaluateAndRecord(home,input)).recommend,'route');assert.equal((await evaluateAndRecord(home,input)).recommend,'none');
});
test('MCP route decision/status and pre-build hook share state and preserve prompt shape',async t=>{
  const home=await temp(t),repoPath=await repo(t),conversationId='hook-route';await file(home,'config.json',JSON.stringify({stateHome:home}));await file(home,'pipeline.json',JSON.stringify({workflow:{nodes:{backend:{overrideModel:'builder-override'}}}}));
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home}}),call=(action,extra={})=>rt.callTool('agent_orchestrate',{action,repoPath,conversationId,...extra});
  const invoke=(id,extra={})=>JSON.parse(spawnSync(process.execPath,[join(root,'scripts/collab-hook.mjs')],{input:JSON.stringify({conversationId:id,lastUserInput:'开工，启动 Batch 1',...extra}),encoding:'utf8',windowsHide:true,env:{...process.env,WARP_CONFIG_DIR:home}}).stdout);
  const msg=invoke('first',{cwd:repoPath}).injectSteps[0].systemMessage;assert.deepEqual(Object.keys(msg),['systemMessage']);for(const text of ['ask_question','(Recommended)','route_decide','routeMode','受保护路径','预计'])assert.ok(msg.systemMessage.includes(text));assert.doesNotMatch(msg.systemMessage,/\$|参考 ≈/);
  await call('route_decide',{batches:[{id:'1',mode:'formation'}]});const {route}=await call('route_status');assert.equal(route.mode,'formation');assert.equal(route.builderModel,'builder-override');assert.equal(route.decidedBy,'mcp_declared');
  assert.deepEqual(await rt.callTool('agent_orchestrate',{action:'route_status',conversationId}),{route});
  assert.deepEqual(await call('route_status',{repoPath:home}),{route:null});assert.deepEqual(invoke(conversationId),{});assert.deepEqual(invoke('another',{cwd:repoPath}),{});
  await call('route_decide',{routeMode:'clear'});assert.deepEqual(await call('route_status'),{route:null});
});

test('ledger selects latest qualifying builder by instant, agent and normalized repository',async t=>{
  const repoPath=await temp(t),ledger=new RunLedger(repoPath);
  const event={type:'dispatch',role:'builder',agent:'dsh',repoPath};
  await ledger.append('newer',{...event,at:'2025-01-02T00:00:00Z'});await ledger.append('older',{...event,at:'2025-01-02T05:00:00+08:00'});
  await ledger.append('last',{...event,agent:'claude',at:'2025-01-03T00:00:00Z'});
  assert.equal((await ledger.findBuilderDispatch({repoPath:process.platform==='win32'?repoPath.toUpperCase():repoPath,agent:'dsh'})).runId,'newer');
  assert.equal((await ledger.findBuilderDispatch({repoPath,agent:'host'})).runId,'last');assert.equal(await ledger.findBuilderDispatch({repoPath,agent:'codex'}),null);
});
test('route storage bounds both indexes and serializes conflicting batch completions',async t=>{
  const home=await temp(t),p=join(home,'execution-route.json'),repos={},byConversation={};
  for(let i=0;i<64;i++){const key=canonicalRepoKey(join(home,String(i)));repos[key]={decidedAt:i};byConversation['c'+i]={repoKey:key,decidedAt:i};}
  await writeFile(p,JSON.stringify({repos,byConversation}));const route=await recordExecutionRoute(home,{repoPath:home,now:100,batches:['a','b'].map(id=>({id,mode:'direct'}))});
  const disk=JSON.parse(await readFile(p,'utf8'));assert.equal(Object.keys(disk.repos).length,64);assert.equal(Object.keys(disk.byConversation).length,64);assert.equal(disk.byConversation.c0,undefined);
  const advance=()=>completeActiveBatch(home,{repoPath:home,now:110,expectedRoute:route});const results=await Promise.all([advance(),advance()]);assert.equal(results.filter(x=>x.advanced).length,1);assert.equal((await readExecutionRoute(home,{repoPath:home,now:110})).batchId,'b');
});
test('merge guard never consumes a pending route and expired routes do not advance',async t=>{
  const repoPath=await repo(t),stateHome=await temp(t);await recordExecutionRoute(stateHome,{repoPath,mode:'formation',builderAgent:'codex',now:10,ttlMs:1});
  await file(repoPath,'.git/MERGE_HEAD','');assert.equal((await checkCommitGuard({repoPath,stateHome,ledger:new RunLedger(stateHome),now:11})).allow,true);
  assert.ok(await readExecutionRoute(stateHome,{repoPath,now:11}));assert.deepEqual(await completeActiveBatch(stateHome,{repoPath,now:12}),{advanced:false});
});
test('MCP implementation slots reach real adapter ledgers; read-only and review jobs do not qualify',async t=>{
  const home=await temp(t),repoPath=await repo(t),ledger=new RunLedger(home);
  const {DshAdapter}=await import('../../adapters/dsh-headless.mjs'),{AppServerAdapter}=await import('../../adapters/codex-app-server/index.mjs'),{AgyAdapter}=await import('../../adapters/agy-cli.mjs');
  await git(repoPath,'commit','--allow-empty','-qm','fixture base');
  const locate=async()=>({available:true,bin:'fixture'}),start=()=>{
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});setImmediate(()=>{child.stdout.end('{"result":"ok"}\n');child.emit('close',0)});return child;
  };
  let n=0;const rpc=Object.assign(new EventEmitter(),{call:async method=>method==='thread/start'?{thread:{id:'th'+(++n)}}:method==='turn/start'?{turn:{id:'turn'+n}}:{}});
  const codex=new AppServerAdapter({config:{stateHome:home,codexChannelA:{groupDir:home}},ledger,connect:async()=>rpc});
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{codex,claude:new ClaudeAdapter({config:{stateHome:home},ledger,locate,start}),dsh:new DshAdapter({config:{stateHome:home,dshHome:home},ledger,locate,start}),agy:new AgyAdapter({config:{stateHome:home},ledger,locate,invoke:async()=>'{"result":"ok"}'})}});
  const route=await recordExecutionRoute(home,{repoPath,mode:'formation',batchId:'batch'});
  const dispatch=(agent,slot,extra={})=>rt.callTool('agent_orchestrate',{action:'dispatch_agent',prompt:'implement',agent,slot,repoPath,syncWaitSec:agent==='gemini'?30:0,...extra});
  for(const mode of ['review','ask'])await codex.run('read',{prompt:'review',role:'builder',mode,repoPath,ephemeral:true,syncWaitSec:0});
  for(const [agent,slot] of [['codex','backend'],['claude','builder'],['dsh','code'],['gemini','execute']]){
    if(agent==='gemini')await assert.rejects(dispatch(agent,'review'),/只读/);
    else {await dispatch(agent,slot,{readOnly:true});await dispatch(agent,'review');}
    assert.equal(await ledger.findBuilderDispatch({repoPath,agent}),null);
    const r=await dispatch(agent,slot,agent==='dsh'?{permissionMode:'workspace-write'}:{}),e=await ledger.findBuilderDispatch({repoPath,agent,routeId:route.routeId,batchId:'batch'});assert.equal(e?.runId,r.jobId,agent);
    assert.equal(e.routeId,route.routeId);assert.equal(e.batchId,'batch');assert.equal(e.repoPath,await resolveRepoIdentity(repoPath));
    assert.equal(await ledger.findBuilderDispatch({repoPath,agent,routeId:'different'}),null);assert.equal(await ledger.findBuilderDispatch({repoPath,agent,routeId:route.routeId,batchId:'different'}),null);
  }
});

test('installed commit-msg hook reconciles the MCP decision with the configured state home',async t=>{
  const repoPath=await repo(t),configDir=await temp(t),stateHome=join(configDir,'state');
  await file(configDir,'config.json',JSON.stringify({stateHome}));await installCommitMsgHook(repoPath,configDir);
  const rt=await createMcpRuntime({configDir,config:{stateHome}});
  const call=(action,opts={})=>rt.callTool('agent_orchestrate',{action,repoPath,...opts});
  await call('route_decide',{routeMode:'formation'});await file(repoPath,'small.txt','one');await git(repoPath,'add','.');
  await assert.rejects(git(repoPath,'commit','-qm','small change'),e=>e.stderr.includes('formation')&&e.stderr.includes('route_decide'));
  assert.equal((await call('route_status')).route.mode,'formation');
  await git(repoPath,'commit','-qm','small change\n\nRoute-Changed: user');assert.deepEqual(await call('route_status'),{route:null});
});

test('shared Git identity spans linked checkouts, subdirectories, and directory links, but never another repo',async t=>{
  const home=await temp(t),main=await repo(t),linked=join(home,'linked'),alias=join(home,'alias');
  await file(main,'f','main');await git(main,'add','.');await git(main,'commit','-qm','base');await git(main,'worktree','add','-q','--detach',linked);
  await mkdir(join(linked,'sub'));await (await import('node:fs/promises')).symlink(linked,alias,process.platform==='win32'?'junction':'dir');
  const r=await recordExecutionRoute(home,{repoPath:main,mode:'formation',conversationId:'old'});
  const key=await resolveRepoIdentity(main);assert.equal(key,canonicalRepoKey(await git(main,'rev-parse','--path-format=absolute','--git-common-dir')));
  for(const p of [linked,join(linked,'sub'),alias]){assert.equal(await resolveRepoIdentity(p),key);assert.equal((await readExecutionRoute(home,{repoPath:p})).routeId,r.routeId)}
  assert.equal(await readExecutionRoute(home,{repoPath:await repo(t),conversationId:'old'}),null);
  const ledger=new RunLedger(home);await ledger.append('job',{type:'dispatch',role:'builder',agent:'claude',repoPath:alias});assert.ok(await ledger.findBuilderDispatch({repoPath:main,agent:'claude'}));
  const r2=await recordExecutionRoute(home,{repoPath:alias,mode:'formation',conversationId:'new',decidedBy:'fixture'});assert.equal(r2.previousRouteId,r.routeId);assert.equal(r2.decidedBy,'fixture');assert.equal(await readExecutionRoute(home,{conversationId:'old'}),null);
  const clear=await recordExecutionRoute(home,{repoPath:linked,mode:'clear'});assert.equal(clear.previousRouteId,r2.routeId);assert.ok((await readFile(join(home,'execution-route.json'),'utf8')).includes(r2.routeId));
});
test('failed Git ref update retains the current batch; a changed HEAD reconciles it exactly once',async t=>{
  const repoPath=await repo(t),home=await temp(t),cfg=await temp(t);await file(cfg,'config.json',JSON.stringify({stateHome:home}));await installCommitMsgHook(repoPath,cfg);
  await file(repoPath,'f','one');await git(repoPath,'add','.');await git(repoPath,'commit','-qm','base');const base=await git(repoPath,'rev-parse','HEAD^{tree}');
  await recordExecutionRoute(home,{repoPath,builderAgent:'codex',batches:[{id:'one',mode:'formation'},{id:'two',mode:'direct'}]});
  await file(repoPath,'f','two');await git(repoPath,'add','.');const lock=join(repoPath,'.git',await git(repoPath,'symbolic-ref','HEAD'))+'.lock';await writeFile(lock,'');
  await assert.rejects(git(repoPath,'commit','-qm','attempt\n\nRoute-Changed: user'),e=>/lock/i.test(e.stderr));await rm(lock);
  const r=await readExecutionRoute(home,{repoPath});assert.equal(r.batchId,'one');assert.equal(r.pendingCommit.baseTreeHash,base);assert.equal(r.pendingCommit.treeHash,await git(repoPath,'write-tree'));
  await assert.rejects(git(repoPath,'commit','-qm','retry without waiver'),e=>e.stderr.includes('formation'));
  await git(repoPath,'commit','-qm','retry\n\nRoute-Changed: user');for(const route of await Promise.all([readExecutionRoute(home,{repoPath}),readExecutionRoute(home,{conversationId:'default'})])){assert.equal(route.batchId,'two');assert.equal(route.pendingCommit,undefined)}
});
test('review receipt exposes bounded redacted details without accepting a truncated verdict',async t=>{
  const repoPath=await repo(t),home=await temp(t);await file(repoPath,'f','code');await git(repoPath,'add','.');const ledger=new RunLedger(home);
  const findings=Array.from({length:11},(_,i)=>({severity:i===10?'P0':'info',message:'sk-private '+ 'x'.repeat(1000),file:'core/example.mjs',line:4,secret:'private-value'}));const answer=JSON.stringify({passed:true,summary:'sk-private '+'y'.repeat(240),findings});
  const {reviewStaged}=await import('../../core/staged-review.mjs');const r=await reviewStaged({repo:repoPath,config:{agent:'codex'},adapters:{codex:{run:async()=>({status:'answered',answer})}},ledger,scope:'test'});
  assert.equal(r.passed,false);assert.equal(r.findings.length,10);assert.ok(r.summary.length<=200);assert.match(r.summary,/REDACTED/);assert.equal(r.findings[0].file,'core/example.mjs');assert.equal(r.findings[0].line,4);assert.equal(r.findings[0].secret,'[REDACTED]');assert.ok(r.findings[0].message.length<1000);assert.doesNotMatch(JSON.stringify(r),/sk-private/);assert.deepEqual((await ledger.findReviewReceipt(r)).findings,r.findings);
});

test('failed review receipts name the failure mode instead of one generic reason',async t=>{
  const repoPath=await repo(t),home=await temp(t);await file(repoPath,'f','code');await git(repoPath,'add','.');const ledger=new RunLedger(home);
  const {reviewStaged}=await import('../../core/staged-review.mjs');
  const reason=async result=>(await reviewStaged({repo:repoPath,config:{agent:'codex'},adapters:{codex:{run:async()=>result}},ledger,scope:'test'})).reason;
  assert.match(await reason({status:'failed',error:'quota exhausted sk-secret-value'}),/审查未完成：审查代理状态为 failed：quota exhausted/);
  assert.doesNotMatch(await reason({status:'failed',error:'sk-secret-value-abcdefghijkl'}),/sk-secret-value-abcdefghijkl/);
  assert.match(await reason({status:'answered',answer:'看起来不错'}),/回复不是约定格式的 JSON/);
  assert.equal(await reason({status:'answered',answer:JSON.stringify({passed:false,findings:[{severity:'P1',message:'a'},{severity:'P0',message:'b'},{severity:'P2',message:'c'}]})}),'审查发现 2 个阻断问题（P0/P1）');
  assert.equal(await reason({status:'answered',answer:JSON.stringify({passed:false,findings:[]})}),'审查判定不通过');
});

test('AGY launch cwd follows the supplied working directory, never the common Git dir',async t=>{
  const {capture}=await import('../../adapters/adapter-contract.mjs'),{AgyAdapter}=await import('../../adapters/agy-cli.mjs');
  const repoPath=await repo(t),sub=join(repoPath,'sub');await mkdir(sub);const ledger=new RunLedger(await temp(t)),calls=[];
  const adapter=new AgyAdapter({config:{stateHome:await temp(t)},ledger,locate:async()=>({available:true,bin:'fixture'}),invoke:async(_,__,opts)=>{calls.push(opts);return '{"result":"ok"}'}});
  await adapter.run('s',{prompt:'ask'});assert.equal(Object.hasOwn(calls[0],'cwd'),false);
  await adapter.run('s',{prompt:'build',role:'builder',repoPath:sub});assert.equal(calls[1].cwd,sub);
  assert.equal((await adapter.run('s',{prompt:'build',role:'builder',repoPath:join(sub,'missing')})).status,'failed');assert.equal(calls.length,2);
  assert.equal((await ledger.findBuilderDispatch({repoPath,agent:'gemini'})).repoPath,await resolveRepoIdentity(repoPath));
  assert.equal(canonicalRepoKey((await capture(process.execPath,['-p','process.cwd()'],{cwd:sub})).trim()),canonicalRepoKey(sub));
});
test('coding worker receives the current decision and batch; review worker does not receive a builder role',async t=>{
  const home=await temp(t),repoPath=await repo(t),calls=[];const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{codex:{run:async(_,opts)=>{calls.push(opts);return {status:'answered'};}}}});
  const route=await recordExecutionRoute(home,{repoPath,batches:[{id:'b1',mode:'formation'}]});
  for(const mode of ['coding','review'])await rt.callTool('codex_worker_run',{prompt:'task',mode,repo:repoPath,project:'p'});
  assert.equal(calls[0].routeId,route.routeId);assert.equal(calls[0].batchId,'b1');assert.notEqual(calls[1].role,'builder');
});
test('an unrelated linked worktree HEAD cannot confirm an unsuccessful pending commit',async t=>{
  const main=await repo(t),home=await temp(t),repoPath=join(home,'other');await file(main,'f','main');await git(main,'add','.');await git(main,'commit','-qm','base');await git(main,'worktree','add','-q','--detach',repoPath);
  await file(main,'f','main-only');await git(main,'add','.');await git(main,'commit','-qm','diverge');
  await recordExecutionRoute(home,{repoPath:main,mode:'direct',conversationId:'c'});await file(repoPath,'f','worker');await git(repoPath,'add','.');
  assert.equal((await checkCommitGuard({repoPath,stateHome:home,ledger:new RunLedger(home)})).allow,true);
  for(const q of [{repoPath:main},{conversationId:'c'}])assert.ok((await readExecutionRoute(home,q)).pendingCommit);
  await git(repoPath,'commit','-qm','worker');assert.equal(await readExecutionRoute(home,{repoPath:main}),null);
});
test('commit checks hold the decision lock through allowance even when initially unconfigured',async t=>{
  const repoPath=await repo(t),stateHome=await temp(t),{stat}=await import('node:fs/promises');const lock=join(stateHome,'execution-route.json.lock');let write;
  const result=await checkCommitGuard({repoPath,stateHome,ledger:{async append(){
    assert.ok((await stat(lock)).isDirectory());write=recordExecutionRoute(stateHome,{repoPath,mode:'formation',builderAgent:'codex'});
  }}});
  assert.equal(result.allow,true);const decision=await write;assert.equal((await readExecutionRoute(stateHome,{repoPath})).routeId,decision.routeId);
  const msg=await file(stateHome,'msg','retry');assert.equal((await checkCommitGuard({repoPath,stateHome,commitMessageFile:msg,ledger:new RunLedger(stateHome)})).allow,false);
});

test('legacy worktree-root decisions migrate without losing an active route or reviving a stale alias',async t=>{
  const repoPath=await repo(t),home=await temp(t),p=join(home,'execution-route.json');
  const valid=await recordExecutionRoute(home,{repoPath,mode:'formation',conversationId:'history'});
  const disk=JSON.parse(await readFile(p,'utf8')),old=canonicalRepoKey(repoPath),link=Object.values(disk.byConversation)[0];
  link.repoKey=old;await writeFile(p,JSON.stringify({repos:{[old]:valid},byConversation:disk.byConversation}));
  assert.equal((await readExecutionRoute(home,{conversationId:'history'})).routeId,valid.routeId);
  const migrated=JSON.parse(await readFile(p,'utf8'));assert.equal(Object.values(migrated.byConversation)[0].repoKey,await resolveRepoIdentity(repoPath));
  Object.values(migrated.byConversation)[0].routeId='stale';await writeFile(p,JSON.stringify(migrated));
  assert.equal(await readExecutionRoute(home,{conversationId:'history'}),null);assert.equal((await readExecutionRoute(home,{repoPath})).routeId,valid.routeId);
});
test('R2 hardening: strictGit rejects non-git dirs; branch switch does not consume pendingCommit; empty commit advances',async t=>{
  const home=await temp(t),nonGit=await temp(t),repoPath=await repo(t);
  await assert.rejects(resolveRepoIdentity(nonGit,{strictGit:true}));
  await file(repoPath,'a','1');await git(repoPath,'add','.');await git(repoPath,'commit','-qm','c1');
  await git(repoPath,'checkout','-qb','alt');await file(repoPath,'b','2');await git(repoPath,'add','.');await git(repoPath,'commit','-qm','c2');
  await git(repoPath,'checkout','-q','master').catch(()=>git(repoPath,'checkout','-q','main'));
  await recordExecutionRoute(home,{repoPath,batches:[{id:'one',mode:'direct'},{id:'two',mode:'formation'}]});
  await file(repoPath,'c','3');await git(repoPath,'add','.');
  assert.equal((await checkCommitGuard({repoPath,stateHome:home,ledger:new RunLedger(home)})).allow,true);
  // Failed commit followed by switching to a branch with a different tree must NOT advance batch 'one'.
  await git(repoPath,'reset','--hard','-q');await git(repoPath,'checkout','-q','alt');
  assert.equal((await readExecutionRoute(home,{repoPath})).batchId,'one');
  // An allow-empty commit with unchanged tree DOES change HEAD commit with matching treeHash and advances.
  assert.equal((await checkCommitGuard({repoPath,stateHome:home,ledger:new RunLedger(home)})).allow,true);
  await git(repoPath,'commit','--allow-empty','-qm','empty');
  assert.equal((await readExecutionRoute(home,{repoPath})).batchId,'two');
});
