import test from 'node:test';
import assert from 'node:assert/strict';
import {taskId,transition,validateRetry} from '../../core/idempotency.mjs';
import {assessAnswer,resolveSelection,validateSelection} from '../../core/verifier.mjs';
import {redact,redactData} from '../../core/redactor.mjs';
test('SHA-256 identity is stable, scoped and unambiguous',()=>{
  const id=taskId('a','bc','d');assert.match(id,/^[a-f0-9]{64}$/);assert.equal(id,taskId('a','bc','d'));
  for(const keys of [['ab','c','d'],['a','bc','e'],['z','bc','d']])assert.notEqual(taskId(...keys),id);assert.throws(()=>taskId('a\0','b','c'));
});
test('uncertain send can reconcile but never resend; observed work sticks',()=>{
  const job={status:'queued'};assert.equal(transition(job,'failure').status,'failed');
  const sending=transition(job,'begin'), uncertain=transition(sending,'disconnect');assert.equal(uncertain.status,'unknownSubmission');
  assert.throws(()=>transition(uncertain,'begin'));assert.equal(transition(sending,'rejected').status,'failed');
  const done=transition(transition(transition(uncertain,'reconcile'),'observe'),'finish');assert.equal(done.workObserved,true);assert.equal(done.status,'answered');
});
const parent={status:'failed',requestKey:'old',workObserved:false,turnId:'turn'};
const snapshot={requestKey:'user2',successorId:null,latestTurnId:'turn',busy:false,needsInput:false};
for(const [gate,task,opts] of [['newRequest',{},{requestKey:'old'}],['noSuccessor',{},{successorId:'child'}],['retryableTerminal',{status:'unknownSubmission'},{}],['noWork',{workObserved:true},{}],['sameTurn',{},{latestTurnId:'later'}],['idle',{},{needsInput:true}]])test(`retry gate: ${gate}`,()=>{
  assert.deepEqual(validateRetry({...parent,...task},{...snapshot,...opts}),{ok:false,failedGates:[gate]});
});
test('retry requires positive idle and turn evidence',()=>{
  assert.equal(validateRetry(parent,snapshot).ok,true);assert.equal(validateRetry(parent,{}).ok,false);assert.equal(validateRetry(parent,{...snapshot,busy:true}).ok,false);
});
for(const [answer,prompt,status] of [['','','noResult'],['我在。','修复测试','notExecuted'],['blocked by policy','','blocked'],['我在。','你在吗','answered'],['Done.','Run tests','answered']])test(`answer ${status}: ${answer}`,()=>{
  const r=assessAnswer(answer,{prompt});assert.equal(r.status,status);assert.equal(r.successVerified,false);
});
test('three-tier resolution never inherits effort across different models',()=>{
  const cur={model:'A',thinking:'low'},bound={model:'B',thinking:'high'};
  assert.deepEqual(resolveSelection({}, {},cur),{model:null,thinking:null,expectedModel:'A',expectedEffort:'low',selectionSource:'desktop-inherited'});
  assert.equal(resolveSelection({},bound,cur).expectedEffort,'high');assert.equal(resolveSelection({model:'C'},bound,cur).expectedEffort,null);
  assert.equal(resolveSelection({thinking:'max'},{},cur).expectedModel,'A');assert.throws(()=>resolveSelection({thinking:'high'}));
  const catalog=new Map([['A',['low']]]);validateSelection('A','low',catalog);assert.throws(()=>validateSelection('A','max',catalog));assert.throws(()=>validateSelection('Z',null,catalog));
});
test('redaction covers credentials, dotenv and nested fields without mutating input',()=>{
  const src=['sk-test_abc','ghp_testtoken','Bearer hello.world','-----BEGIN RSA PRIVATE KEY-----\r\nprivate bytes\r\n-----END RSA PRIVATE KEY-----','export DATABASE_PASSWORD="secret with spaces"'].join('\r\n');
  assert.doesNotMatch(redact(src),/test_abc|testtoken|hello\.world|private bytes|secret with spaces/);
  const data={list:[{api_key:'plain',note:'keep'}]};assert.deepEqual(redactData(data),{list:[{api_key:'[REDACTED]',note:'keep'}]});assert.equal(data.list[0].api_key,'plain');
});
