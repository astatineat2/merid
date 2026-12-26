import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,appendFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {TurnEvidence} from '../../core/turn-evidence.mjs';
import {HandoffBoard} from '../../core/handoff-board.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {compilePrompt,validateTemplate,safetyBase} from '../../core/prompt-compiler.mjs';
async function temp(t){const dir=await mkdtemp(join(tmpdir(),'batch1-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return dir;}
const id='01234567-89ab-cdef-0123-456789abcdef', row=(type,payload)=>JSON.stringify({type,payload})+'\r\n';
test('10s negative cache, byte-split UTF-8, partial records and isolated metadata',async t=>{
  const root=await temp(t);let now=100;const reader=new TurnEvidence(root,{now:()=>now});assert.equal(await reader.locate(id),null);
  const dir=join(root,'2026','12');await mkdir(dir,{recursive:true});const file=join(dir,'rollout-'+id+'.jsonl');
  const data=Buffer.from(row('turn_context',{turn_id:'t1',model:'模型',effort:'high',extra:'never cache'}));const split=data.indexOf(Buffer.from('模'))+1;
  await writeFile(file,Buffer.concat([Buffer.from(row('session_meta',{id})+row('response_item',{message:'private'})+'bad json\n'),data.subarray(0,split)]));
  now+=9999;assert.equal(await reader.locate(id),null);now++;assert.equal(await reader.locate(id),file);
  assert.equal(await reader.read(id),null);await appendFile(file,data.subarray(split));const found=await reader.read(id,'t1');assert.equal(found.model,'模型');assert.equal(found.effort,'high');assert.equal(found.extra,undefined);
  found.model='mutated'; assert.equal((await reader.read(id)).model,'模型');await writeFile(file,row('session_meta',{id:'wrong'}));assert.equal(await reader.read(id),null);
});
test('board persists redacted append-only lifecycle, only one claimant, owner completes',async t=>{
  const home=await temp(t),board=new HandoffBoard(home),peer=new HandoffBoard(home);const card={goal:'x',decisions_and_rejections:[],anchors:['sk-example'],blockers:[],next_action:'review'};
  await assert.rejects(board.publish({goal:'x'}));const first=await board.publish(card,{codexThreadId:'thread'});assert.equal(first.status,'ready_for_handoff');
  const claims=await Promise.allSettled([board.claim(first.id,'A'),peer.claim(first.id,'B')]);assert.equal(claims.filter(r=>r.status==='fulfilled').length,1);
  const owner=(await peer.list())[0].recent_activity.actor;await assert.rejects(peer.complete(first.id,'wrong'));await peer.complete(first.id,owner);
  const text=await readFile(board.path,'utf8');assert.ok(!text.includes('sk-example'));assert.equal(text.trim().split('\n').length,3);
  const [last]=await board.list();assert.equal(last.codexThreadId,'thread');assert.equal(last.status,'completed');await assert.rejects(board.claim(first.id,'A'));
});
test('ledger reports weekly per-run hit rates, duration, rework and unused slots',async t=>{
  const ledger=new RunLedger(await temp(t)),now=Date.parse('2026-01-10T00:00:00Z');
  assert.equal((await ledger.weeklyReview([],now)).runs,0);
  const at='2026-01-09T00:00:00Z';for(const [run,event] of [['r',{type:'stage',slot:'code',durationMs:5}],['r',{type:'stage',slot:'code',durationMs:2}],['r',{type:'rework'}],['s',{type:'stage',slot:'review',durationMs:3}],['old',{at:'2026-01-01',type:'rework'}]])await ledger.append(run,{at,...event});
  assert.deepEqual(await ledger.weeklyReview(['code','review','ship'],now),{runs:2,reworkCount:1,durationMs:10,stageHitRate:{code:.5,review:.5,ship:0},unusedSlots:['ship']});
});
test('all four default templates render the six IR fields beneath immutable safety',async()=>{
  const ir=Object.fromEntries(['goal','scope','forbidden','rejected','acceptance','context'].map(k=>[k,'VALUE_'+k]));
  for(const agent of ['claude','codex','gemini','dsh']){const result=await compilePrompt({agent,slot:'write',ir});assert.ok(result.prompt.startsWith(safetyBase));for(const v of Object.values(ir))assert.ok(result.prompt.includes(v));
    const text=await readFile(new URL(`../../templates/defaults/${agent}.md`,import.meta.url),'utf8');assert.ok(text.trimEnd().split('\n').length<=25);}
});
test('template precedence, append, override, redaction, static checks and size warnings',async t=>{
  const configDir=await temp(t),dir=join(configDir,'prompts');await mkdir(dir);const args={configDir,agent:'claude',slot:'test',ir:{goal:'Bearer example'}};
  await writeFile(join(dir,'claude.md'),'generic {{goal}}');assert.match((await compilePrompt(args)).prompt,/<task>[\s\S]*generic Bearer \[REDACTED\]/);
  await writeFile(join(dir,'claude.test.md'),'slot {{goal}}'+'\nline'.repeat(31));const out=await compilePrompt({...args,mode:'override'});assert.ok(out.prompt.startsWith(safetyBase));assert.doesNotMatch(out.prompt,/<task>|generic|example/);assert.ok(out.warnings.length);
  assert.ok(validateTemplate('{{goal}}'+'x'.repeat(1000)).length);assert.throws(()=>validateTemplate('missing goal'));await assert.rejects(compilePrompt({...args,slot:'../x'}));
  await writeFile(join(dir,'claude.test.md'),'invalid');await assert.rejects(compilePrompt({...args,mode:'override'}),/requires/);
});

test('incomplete ledger tail is retained for reconciliation rather than joined to new events',async t=>{
  const root=await temp(t), ledger=new RunLedger(root);await ledger.append('run',{type:'stage',slot:'code'});
  const path=join(root,'runs','run.jsonl');await appendFile(path,'{"partial":');const before=await readFile(path,'utf8');
  await assert.rejects(ledger.append('run',{type:'rework'}),/Incomplete/);assert.equal(await readFile(path,'utf8'),before);
});

test('append accepts preferences without a goal placeholder and still warns on long text',async t=>{
  const configDir=await temp(t), dir=join(configDir,'prompts');await mkdir(dir);
  const file=join(dir,'codex.md'), preference='所有代码注释用中文';
  const args={agent:'codex',slot:'code',ir:{goal:'修复解析器'},configDir,mode:'append'};
  await writeFile(file,preference);const result=await compilePrompt(args);
  assert.ok(result.prompt.includes(args.ir.goal));assert.ok(result.prompt.endsWith(preference));assert.deepEqual(result.warnings,[]);
  for(const long of [Array(31).fill(preference).join('\n'),'字'.repeat(1001)]){
    await writeFile(file,long);assert.ok((await compilePrompt(args)).warnings.length);
  }
});
