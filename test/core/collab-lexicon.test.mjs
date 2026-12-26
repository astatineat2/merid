import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import {COLLAB_LEVELS, effectiveCooldown, evaluateCollabAdvice, evaluateAndRecord, acceptTaskAdvice, dismissTaskAdvice, restoreTaskAdvice, isRejection, isBuildStartIntent} from '../../core/collab-advisor.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {extractCandidateWords, matchLexiconWords, readLexicon, recordLexiconFeedback, updateLexicon, resetLexicon, PINNED_WORDS} from '../../core/collab-lexicon.mjs';
import {createConsoleHandler,consoleTools} from '../../hosts/app-console.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function temp(t){const dir=await mkdtemp(join(tmpdir(),'collab-lex-')); t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return dir;}
const day=86400000;
const advice=(level,userText,stage='pre_plan',extra={})=>evaluateCollabAdvice({workflow:{collabAdvice:{level}},userText,stage,...extra});
test('level policy migrates legacy booleans without weakening the closed schema',()=>{
  const config=c=>normalizeWorkflow({collabAdvice:c}).collabAdvice;
  assert.equal(config({}).level,2);
  for(const [enabled,level] of [[false,0],[true,2]]) assert.equal(config({enabled}).level,level);
  for(const level of [0,1,2,3,4,5]) assert.equal(config({level,enabled:false}).enabled,level>0);
  for(const c of [null,[],{enabled:1},{level:1,enabled:'yes'},{level:'2'},{level:-1},{level:6},{level:2.5},{typo:true},{cooldownMinutes:0},{cooldownMinutes:121},{cooldownTurns:21},{defaultAdvisor:'host'}])assert.throws(()=>config(c));
});
test('each level enables only its own triggers and scales both cooldowns',()=>{
  assert.deepEqual(COLLAB_LEVELS.map(x=>x.name),['从不','低','中','高','特高','总是']);
  const windows=[[null,null],[30,10],[15,5],[8,3],[4,2],[0,0]];
  for(let level=0;level<=5;level++){
    const [minutes,turns]=windows[level];assert.deepEqual(effectiveCooldown({level}),{level,minutes,turns});
    for(const [text,threshold] of [['不可逆',1],['架构',2],['方案'.padEnd(160,'a'),2],['方案'.padEnd(80,'a'),3],['接口'.padEnd(40,'a'),4],['普通请求',5]])assert.equal(advice(level,text).recommend,level>=threshold?'co_propose':'none');
    assert.equal(advice(level,'开工','pre_build').recommend,level?'route':'none');
    assert.equal(advice(level,'定稿','post_plan').recommend,level?'review':'none');
    assert.equal(advice(level,'你好，架构').recommend,'none');
  }
  assert.equal(advice(3,'不满意'.padEnd(40,'a'),'post_plan').recommend,'review');
  assert.deepEqual(advice(5,'架构').matchedWords,[]);
});
test('rejection distinguishes feedback from tasks and questions',()=>{
  for(const text of ['不对','不行','推倒重来','这版重做一下'])assert.equal(isRejection(text),true);
  for(const text of ['帮我重写这个函数','请重做这个模块','行不行？','对不对？',null])assert.equal(isRejection(text),false);
});

test('level 5 skips both conversation cooldowns but not per-task shown/dismissed',async t=>{
  const home=await temp(t),args={workflow:{collabAdvice:{level:5}},now:1,conversationId:'same'};
  const show=(userText,stage)=>evaluateAndRecord(home,{...args,userText,stage});
  const a=await show('one');assert.equal(a.recommend,'co_propose');assert.equal(a.level,5);
  assert.equal((await show('two')).recommend,'co_propose');assert.equal((await show('one')).recommend,'none');
  await dismissTaskAdvice(home,{...args,taskHash:a.taskHash});assert.equal((await show('one','post_plan')).recommend,'none');
  // w0 mutes the conversation, not just the dismissed sentence; restore re-enables advice.
  assert.equal((await show('two','post_plan')).recommend,'none');
  await restoreTaskAdvice(home,{...args,taskHash:a.taskHash});
  assert.equal((await show('two','post_plan')).recommend,'review');
});
test('extraction is curated or tech-shaped, bounded, deduplicated and literal',()=>{
  assert.deepEqual(extractCandidateWords('the NO YES TODO WIP FYI URL ID UI UX AI OS AM PM UTC PR JSON HTML CSS ordinary words 1234'),[]);
  const words=extractCandidateWords('微服务 REDIS redis asyncQueue TLS sha256 read-only snake_case foo/bar');
  for(const w of ['微服务','redis','asyncQueue','TLS','sha256','read-only','snake_case','foo/bar'])assert.ok(words.includes(w),w);
  assert.equal(words.filter(w=>w.toLowerCase()==='redis').length,1);
  assert.equal(extractCandidateWords(Array.from({length:23},(_,i)=>'token'+i).join(' ')).length,16);
  const entries=words=>words.map(word=>({word,enabled:true}));
  const lex={muted:[...entries(['安全边界','权限']),{word:'迁移',enabled:false}],learned:entries(['迁移','C++','c++','安全边界','权限','API.v1'])};
  assert.deepEqual(matchLexiconWords('安全边界 权限迁移 c++ architecture APIxv1 log_API.v1 apI.v1x microarchitecture',lex),{
    pinnedMatches:['安全边界'],builtinMatches:['迁移','architecture'],learnedMatches:['C++'],allMatches:['安全边界','迁移','architecture','C++']});
});
const raw=async home=>JSON.parse(await readFile(join(home,'collab-lexicon.json'),'utf8'));
test('three dismissals require distinct conversations and at least a full day; pinned words never mute',async t=>{
  const home=await temp(t),id='private conversation';
  const dismiss=(now,conversationId,words)=>recordLexiconFeedback(home,{decision:'w0',matchedWords:[...words,...PINNED_WORDS],now,conversationId});
  await dismiss(0,id,['权限','权限','架构']);await dismiss(day-1,id,['权限','架构']);
  assert.deepEqual((await dismiss(day-1,'other',['权限'])).autoMuted,[]);
  assert.deepEqual((await dismiss(day,id,['架构'])).autoMuted,[]);
  assert.deepEqual((await dismiss(day,id,['权限'])).autoMuted,['权限']);
  const data=await raw(home);assert.equal(data.stats['权限'].dismissTotal,4);
  assert.equal(data.stats['权限'].dismissConvs.length,2);assert.ok(data.stats['权限'].dismissConvs.includes(createHash('sha256').update(id).digest('hex').slice(0,16)));
  assert.ok(!JSON.stringify(data).includes(id));assert.ok(!('stats' in await readLexicon(home)));
  for(const word of PINNED_WORDS){assert.ok(!(word in data.stats));await assert.rejects(updateLexicon(home,{list:'muted',op:'add',word}),{status:400});}
});
test('accepts must satisfy the dismissal ratio and conversation gate; remove clears evidence',async t=>{
  const home=await temp(t),feedback=(decision,conversationId)=>recordLexiconFeedback(home,{decision,conversationId,userText:'redis hello TODO',matchedWords:['Redis'],now:10});
  await feedback('w0','a');await feedback('w0','a');
  for(const d of ['w1','w2','accept'])assert.deepEqual((await feedback(d,'a')).autoLearned,[]);
  assert.deepEqual((await feedback('w1','b')).autoLearned,['redis']);
  assert.equal((await raw(home)).stats.redis.dismissStreak,0);
  await updateLexicon(home,{list:'learned',op:'remove',word:'REDIS'});
  assert.ok(!('redis' in (await raw(home)).stats));assert.deepEqual((await feedback('accept','b')).learned,[]);
  await feedback('accept','b');assert.deepEqual((await feedback('accept','b')).autoLearned,[]);
  assert.deepEqual((await feedback('w2','a')).autoLearned,['redis']);
});
test('manual edits, disables, validation, prototype-like keys and reset policy',async t=>{
  const home=await temp(t),edit=(list,op,word)=>updateLexicon(home,{list,op,word,now:1});
  for(const w of [' ',null,'x'.repeat(33),'a\u0000b'])await assert.rejects(edit('learned','add',w),{status:400});
  assert.equal((await edit('learned','add','😀'.repeat(32))).learned.length,1);
  await assert.rejects(edit('learned','toggle','missing'),{status:404});
  await edit('learned','add',' Redis ');assert.equal((await edit('muted','add','REDIS')).learned.at(-1).enabled,false);
  assert.equal((await edit('learned','add','redis')).muted[0].enabled,false);
  assert.equal((await edit('learned','toggle','REDIS')).learned.at(-1).enabled,false);
  for(const [now,conversationId] of [[0,'a'],[1,'b'],[day,'a']])await recordLexiconFeedback(home,{decision:'w0',matchedWords:['redis','__proto__'],now,conversationId});
  for(let i=0;i<3;i++)await recordLexiconFeedback(home,{decision:'accept',userText:'grpc redis',conversationId:i%2,now:day});
  const v=await readLexicon(home);assert.equal(v.muted.find(x=>x.word==='REDIS').enabled,false);assert.equal(v.learned.find(x=>x.word==='redis').enabled,false);
  assert.equal(v.learned.find(x=>x.word==='grpc').source,'auto');assert.ok((await raw(home)).stats.__proto__.dismissTotal===3);
  const kept=await resetLexicon(home);assert.equal(kept.muted.length,1);assert.equal(kept.learned.length,2);assert.deepEqual((await raw(home)).stats,{});
  assert.deepEqual(await resetLexicon(home,{includeManual:true}),{version:1,pinned:[...PINNED_WORDS],builtins:['架构','选型','跨模块','重构','迁移','权限','architecture','migration','refactor'],muted:[],learned:[]});
});
test('Batch B: readLexicon exposes 9 builtins, adding muted builtin restores it without duplicating into learned, unmuting restores learned word',async t=>{
  const home=await temp(t);
  const initial=await readLexicon(home);
  assert.equal(initial.builtins.length,9);assert.ok(!initial.builtins.includes('不可逆'));assert.ok(initial.builtins.includes('权限'));
  const muted=await updateLexicon(home,{list:'muted',op:'add',word:'权限',now:1});
  assert.equal(muted.muted.some(x=>x.word==='权限'),true);
  const restored=await updateLexicon(home,{list:'learned',op:'add',word:'权限',now:2});
  assert.equal(restored.muted.some(x=>x.word==='权限'),false);
  assert.equal(restored.learned.some(x=>x.word==='权限'),false);
  const pinAdd=await updateLexicon(home,{list:'learned',op:'add',word:'不可逆',now:3});
  assert.equal(pinAdd.learned.length,0);
  await updateLexicon(home,{list:'learned',op:'add',word:'微前端',now:4});
  const mutedCustom=await updateLexicon(home,{list:'muted',op:'add',word:'微前端',now:5});
  assert.equal(mutedCustom.learned.find(x=>x.word==='微前端').enabled,false);
  const restoredCustom=await updateLexicon(home,{list:'muted',op:'remove',word:'微前端',now:6});
  assert.equal(restoredCustom.muted.length,0);
  assert.equal(restoredCustom.learned.find(x=>x.word==='微前端').enabled,true);
  await updateLexicon(home,{list:'learned',op:'toggle',word:'微前端',now:7});
  const noopRemove=await updateLexicon(home,{list:'muted',op:'remove',word:'微前端',now:8});
  assert.equal(noopRemove.learned.find(x=>x.word==='微前端').enabled,false);
  await updateLexicon(home,{list:'muted',op:'add',word:'微前端',now:9});
  await updateLexicon(home,{list:'muted',op:'toggle',word:'微前端',now:10});
  const delDisabledMute=await updateLexicon(home,{list:'muted',op:'remove',word:'微前端',now:11});
  assert.equal(delDisabledMute.learned.find(x=>x.word==='微前端').enabled,false);
});

for(const [list,cap,decision] of [['muted',32,'w0'],['learned',48,'accept']])test(list+' capacity evicts oldest auto, protects all manual and skips automatic overflow',async t=>{
  const home=await temp(t);
  const entries=Array.from({length:cap},(_,i)=>({word:'word'+i,source:[0,1].includes(i)?'auto':'manual',enabled:true,at:i===0?5:1}));
  await writeFile(join(home,'collab-lexicon.json'),JSON.stringify({version:1,muted:[],learned:[],stats:{},[list]:entries}));
  const add=word=>updateLexicon(home,{list,op:'add',word,now:10});
  const changed=(await add('first'))[list];assert.equal(changed.length,cap);assert.ok(!changed.some(x=>x.word==='word1'));assert.ok(changed.some(x=>x.word==='word0'));
  await add('second');await assert.rejects(add('third'),{status:400});await add('second');
  for(const [now,conversationId] of [[0,'a'],[1,'b'],[day,'a']])await recordLexiconFeedback(home,{decision,now,conversationId,matchedWords:['redis'],userText:'redis'});
  const kept=(await readLexicon(home))[list];assert.equal(kept.length,cap);assert.ok(kept.every(x=>x.source==='manual'));
});
test('stats expire after 30 days, cap at 200 by last use, bound both sets of hashes',async t=>{
  const home=await temp(t),now=32*day;
  const feedback=(opts)=>recordLexiconFeedback(home,{decision:'w0',now,...opts});
  await feedback({now:day,matchedWords:['expired']});await feedback({now:now-1,matchedWords:['oldest']});
  await feedback({matchedWords:Array.from({length:200},(_,i)=>'word'+i)});
  const stats=(await raw(home)).stats;assert.equal(Object.keys(stats).length,200);assert.ok(!('expired' in stats)&&!('oldest' in stats));
  for(let i=0;i<18;i++){
    await feedback({conversationId:i,decision:'accept',userText:'grpc'});
    await feedback({conversationId:i,matchedWords:['redis']});
  }
  const final=(await raw(home)).stats;assert.equal(final.redis.dismissConvs.length,16);assert.equal(final.grpc.acceptConvs.length,16);
});
test('decisions store only candidate words (no raw prompt text) and count a repeated decision only once',async t=>{
  const home=await temp(t);
  for(let i=0;i<3;i++){
    const args={userText:'架构 redis 内部会议纪要 sk-private '+('x'.repeat(260))+i,conversationId:'conv'+i,now:day};
    const a=await evaluateAndRecord(home,args);assert.deepEqual(a.matchedWords,['架构']);assert.equal('userTextSnippet' in a,false);
    await evaluateAndRecord(home,{...args,userText:'另一个任务',workflow:{collabAdvice:{level:5}}});
    const accept=()=>acceptTaskAdvice(home,{...args,taskHash:a.taskHash});assert.equal((await accept()).changed,true);assert.equal((await accept()).changed,false);
  }
  const data=await raw(home);assert.equal(data.stats.redis.acceptTotal,3);assert.deepEqual(data.learned.map(x=>x.word),['redis']);
  const cooldownRaw=await readFile(join(home,'collab-cooldown.json'),'utf8');
  assert.doesNotMatch(cooldownRaw,/sk-private|内部会议纪要/);
  assert.deepEqual((await evaluateAndRecord(home,{userText:'use redis',conversationId:'new'})).matchedWords,['redis']);
});
test('R1 regressions: candidate dismissals enforce ratio, route preserves advisor words, lexicon error is non-fatal',async t=>{
  const home=await temp(t);
  for(let i=0;i<2;i++)await recordLexiconFeedback(home,{decision:'w0',matchedWords:['架构'],candidateWords:['缓存'],conversationId:'c'+i,now:day});
  for(let i=0;i<3;i++)await recordLexiconFeedback(home,{decision:'accept',candidateWords:['缓存'],conversationId:'a'+i,now:day});
  assert.equal((await readLexicon(home)).learned.some(x=>x.word==='缓存'),false);
  await recordLexiconFeedback(home,{decision:'accept',candidateWords:['缓存'],conversationId:'a3',now:day});
  assert.equal((await readLexicon(home)).learned.some(x=>x.word==='缓存'),true);

  const text='开工 架构 缓存';
  const a1=await evaluateAndRecord(home,{userText:text,stage:'pre_plan',conversationId:'route-mix',now:day});
  assert.equal(a1.recommend,'co_propose');
  const a2=await evaluateAndRecord(home,{userText:text,stage:'pre_build',conversationId:'route-mix',now:day+20*60000,workflow:{collabAdvice:{level:5}}});
  assert.equal(a2.recommend,'route');
  const dismissed=await dismissTaskAdvice(home,{conversationId:'route-mix',taskHash:a1.taskHash,now:day+21*60000});
  assert.equal(dismissed.changed,true);
  assert.equal((await raw(home)).stats['架构'].dismissTotal,3);

  await writeFile(join(home,'collab-lexicon.json.lock'),'held');
  const a3=await evaluateAndRecord(home,{userText:'架构 kafka InternalCodenameX',conversationId:'lock-test',now:day});
  const res=await acceptTaskAdvice(home,{conversationId:'lock-test',taskHash:a3.taskHash,now:day});
  assert.equal(res.changed,true);
  assert.doesNotMatch(await readFile(join(home,'collab-cooldown.json'),'utf8'),/InternalCodenameX/);

  assert.deepEqual(advice(2,'权限 方案定稿','post_plan').matchedWords,[]);
  await rm(join(home,'collab-lexicon.json.lock'),{force:true});
  const a4=await evaluateAndRecord(home,{userText:'架构 redis',conversationId:'restore-test',now:day});
  assert.equal((await dismissTaskAdvice(home,{conversationId:'restore-test',taskHash:a4.taskHash,now:day})).changed,true);
  assert.equal((await restoreTaskAdvice(home,{conversationId:'restore-test',taskHash:a4.taskHash,now:day})).changed,true);
  assert.equal((await dismissTaskAdvice(home,{conversationId:'restore-test',taskHash:a4.taskHash,now:day})).changed,false);
});
test('only the app can read, edit and reset the lexicon or see it in state',async t=>{
  const home=await temp(t),rt={home,configDir:home,config:{telemetryHome:home},callTool:async(_,a)=>a.action==='get_pipeline'?{pipeline:{}}:a.action==='handoff_list'?{cards:[]}:{}};
  await writeFile(join(home,'model-catalog.json'),JSON.stringify({refreshedAt:Date.now(),observedAt:Date.now()}));
  const names=['collab_lexicon_get','collab_lexicon_update','collab_lexicon_reset'];
  for(const appOnly of [false,'true']){
    const ops=consoleOperations(rt,{appOnly});for(const name of names)assert.equal(ops.has(name),false);
    assert.ok(!('collabLexicon' in await ops.get('state')()));
  }
  const schema=consoleTools.find(x=>x.name==='app_console_action').inputSchema;
  assert.ok(names.every(x=>schema.properties.action.enum.includes(x)));
  const ops=consoleOperations(rt,{appOnly:true}),handle=createConsoleHandler(rt),call=(action,args={})=>handle('app_console_action',{action,...args});
  const added=await call(names[1],{list:'muted',op:'add',word:'架构'});
  assert.deepEqual((await ops.get('state')()).collabLexicon,added);assert.deepEqual(await call(names[0]),added);
  await assert.rejects(call(names[0],{word:'extra'}),{status:400});
  await assert.rejects(call(names[2],{includeManual:'true'}),{status:400});
  assert.deepEqual((await call(names[2],{includeManual:true})).muted,[]);
});

test('both scaled cooldown gates must expire before a different task is shown',()=>{
  const id=createHash('sha256').update('default').digest('hex');
  for(const level of [1,2,3,4]){
    const {minutes,turns}=effectiveCooldown({level});
    const show=(now,turn)=>advice(level,'不可逆','pre_plan',{now,cooldownState:{conversations:{[id]:{lastAt:0,lastTurn:0,turn,tasks:{}}}}}).recommend;
    assert.equal(show(minutes*60000-1,turns),'none');assert.equal(show(minutes*60000,turns-1),'none');assert.equal(show(minutes*60000,turns),'co_propose');
  }
});
test('acceptance restarts the timed dismissal streak, not the lifetime total',async t=>{
  const home=await temp(t),send=(decision,now,conversationId)=>recordLexiconFeedback(home,{decision,matchedWords:['架构'],now,conversationId});
  await send('w0',0,'a');assert.deepEqual((await send('w0',day,'b')).autoMuted,[]);
  await send('accept',day,'b');
  for(const id of ['a','b','c'])assert.deepEqual((await send('w0',2*day,id)).autoMuted,[]);
  assert.deepEqual((await send('w0',3*day,'c')).autoMuted,['架构']);assert.equal((await raw(home)).stats['架构'].dismissTotal,6);
});
test('Batch A regressions: Windows repoPath case matching, stems, spec non-rejection, hypothetical build intent, and co_propose word preservation',async t=>{
  const home=await temp(t);
  const ledger=new RunLedger(home);
  const sampleRepo=process.platform==='win32'?'C:\\Sample\\Repo':'/tmp/sample-repo';
  const queryRepo=process.platform==='win32'?'c:/sample/repo':'/tmp/sample-repo';
  await ledger.append('route-1',{type:'route',route:'waived',repoPath:sampleRepo,treeHash:'abc'});
  const report=await ledger.weeklyReview([],{repoPath:queryRepo});
  assert.equal(report.guardStats.waivedCount,1);

  assert.equal(isBuildStartIntent('建议后续开工时按 A → B 执行'),false);
  assert.equal(isBuildStartIntent('计划明天开始实现登录模块'),false);
  assert.equal(isBuildStartIntent('按计划开工'),true);
  assert.equal(isBuildStartIntent('按这个计划开始实现'),true);
  assert.equal(isBuildStartIntent('计划已确认现在开工'),true);
  assert.equal(isBuildStartIntent('准备好了，现在开始实现'),true);
  assert.equal(isBuildStartIntent('开始实现 Batch A'),true);

  assert.equal(isRejection('接口不接受过期令牌，需要返回 401 并在文档里说明错误码'),false);
  assert.equal(isRejection('接口不接受空值，但我不接受这版方案'),true);
  assert.equal(isRejection('这个接口不符合我的要求，请修改'),true);
  assert.equal(isRejection('你实现的接口不符合约定'),true);
  assert.equal(isRejection('我不接受这个方案'),true);

  const stems=matchLexiconWords('refactoring database migrations and architectural design, not microarchitecture',{learned:[{word:'__proto__',enabled:true}]});
  assert.deepEqual(stems.builtinMatches,['architecture','migration','refactor']);
  assert.deepEqual(stems.learnedMatches,[]);

  const text='架构 拍板';
  const a1=await evaluateAndRecord(home,{userText:text,stage:'pre_plan',conversationId:'keep-words',now:day});
  assert.deepEqual(a1.matchedWords,['架构']);
  await evaluateAndRecord(home,{userText:text,stage:'post_plan',conversationId:'keep-words',now:day+20*60000,workflow:{collabAdvice:{level:5}}});
  const d=await dismissTaskAdvice(home,{conversationId:'keep-words',taskHash:a1.taskHash,now:day+21*60000});
  assert.equal(d.changed,true);
  assert.equal((await raw(home)).stats['架构'].dismissTotal,1);
});
