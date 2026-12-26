import test from 'node:test';
import assert from 'node:assert/strict';
import {attachSession,receiveAssociation} from '../../adapters/codex-session-handoff.mjs';
import {deliverLinks,parseLinks} from '../../hosts/codex-handoff.mjs';
import {makeHandoff,receiveHandoff,receiveLinkedHandoff} from '../../core/handoff-protocol.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const session={projectId:'project'};
const link={eventId:'e'.repeat(64),runId:'run',threadId:'chat',projectId:'project'};
function mockStore(){
  const thread={id:'chat',projectId:'project',archived:false,missing:false,title:'private'};
  return {state:{mode:'live',threads:[thread],operations:[],jobs:[],desktopInventory:{
    complete:true,projects:[{id:'project'}],threads:[{id:'chat',projectId:'project'}]}},
    metadataTransaction(fn){const next=structuredClone(this.state);fn(next);this.state=next}};
}
test('session receiver only stores a minimal association, rejects re-targeting and management operations',()=>{
  const store=mockStore(),original=structuredClone(store.state);
  assert.equal(attachSession(store,link).status,'applied');
  assert.deepEqual(store.state,{...original,warpLinks:[link]});
  assert.equal(attachSession(store,link).status,'already_applied');
  for(const change of [{runId:'another'},{title:'rename'},{archive:true},{packet:{}},{projectId:'other'},{threadId:'other'}])
    assert.throws(()=>attachSession(store,{...link,...change}));
  assert.deepEqual(store.state,{...original,warpLinks:[link]});
});
test('missing, archived, ambiguous, demo and incomplete desktop associations are never inferred from cwd',()=>{
  for(const edit of [s=>s.mode='demo',s=>s.desktopInventory.complete=false,s=>s.threads[0].archived=true,
    s=>s.threads[0].missing=true,s=>s.desktopInventory.threads[0].projectId='moved',
    s=>s.desktopInventory.threads.push(s.desktopInventory.threads[0]),s=>s.desktopInventory.projects=[]]){
    const store=mockStore();edit(store.state);
    assert.throws(()=>attachSession(store,link));assert.equal(store.state.warpLinks,undefined);
  }
});
test('disabled integrations never open a plugin and links reject unexpected capabilities',async()=>{
  for(const bad of [{goal:true},{session:{...session,rename:true}},{unknown:{}},{goal:{createdAt:'yesterday'}},null])
    assert.throws(()=>parseLinks(bad));
  assert.deepEqual(parseLinks({}),{});
  const result=await deliverLinks({links:{},targets:[],done:{},plugins:{goal:()=>assert.fail(),session:()=>assert.fail()}});
  assert.deepEqual(result,{});
});
const h='a'.repeat(64);
const packet=makeHandoff({bindingId:'id',epoch:1,projectRef:h,sessionRef:h,repoRef:h,worktreeRef:h,taskId:'task',
  runId:'run',requestId:'job',generation:1,treeHash:h,commit:h,goalRevision:1,issuedAt:1,expiresAt:10,
  checks:[{id:'test',outcome:'passed',evidenceRef:h}],requirements:[],constraints:[],decisions:[]});
const context={expected:packet,revision:1,now:5,required:['test'],authorized:true,stopped:false,enabled:true};
function house(t){
  const dir=mkdtempSync(join(tmpdir(),'warp-links-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}
test('plain receipts cannot be upgraded to writes on replay, linked receipts retain only original targets',t=>{
  const home=house(t);
  receiveHandoff(home,packet,context);
  assert.deepEqual(receiveLinkedHandoff(home,packet,context,['goal']).targets,[]);
  const other=house(t);
  const first=receiveLinkedHandoff(other,packet,context,['goal']);
  assert.deepEqual(first.targets,['goal']);
  assert.equal(first.receipt.decision,'suggest_review');
  assert.deepEqual(receiveLinkedHandoff(other,packet,context,['session','goal']).targets,['goal']);
  assert.deepEqual(receiveLinkedHandoff(other,packet,context,['session']).targets,[]);
  assert.equal(receiveHandoff(other,packet,context).decision,'receipt_only');
  for(const change of [{now:10},{stopped:true},{revision:2},{now:0.5}])
    assert.deepEqual(receiveLinkedHandoff(other,packet,{...context,...change},['goal']).targets,[]);
  assert.throws(()=>receiveLinkedHandoff(other,packet,context,['rename']));
});
test('fresh stopped and stale receipts have no outbox, even when later replayed as active',t=>{
  for(const change of [{stopped:true},{revision:2}]){
    const home=house(t);
    assert.deepEqual(receiveLinkedHandoff(home,packet,{...context,...change},['session']).targets,[]);
    assert.deepEqual(receiveLinkedHandoff(home,packet,context,['session']).targets,[]);
  }
});
test('service opt-in and expiry are enforced at the receiver, not inferred from registration',()=>{
  const before=process.env.WARP_SESSION_LINKS;
  const store=mockStore();
  const input={...link,expiresAt:Date.now()+60000};
  try{
    delete process.env.WARP_SESSION_LINKS;
    assert.throws(()=>receiveAssociation(store,input));
    process.env.WARP_SESSION_LINKS='1';
    assert.throws(()=>receiveAssociation(store,{...link,expiresAt:Date.now()}));
    assert.throws(()=>receiveAssociation(store,{...input,settings:{realWrites:true}}));
    assert.equal(store.state.warpLinks,undefined);
    assert.deepEqual(receiveAssociation(store,input),{...link,status:'applied'});
    assert.deepEqual(receiveAssociation(store,input),{...link,status:'already_applied'});
    assert.deepEqual(store.state.warpLinks,[link]);
  }finally{
    if(before===undefined)delete process.env.WARP_SESSION_LINKS;
    else process.env.WARP_SESSION_LINKS=before;
  }
});
test('a missing goal plugin does not break session linking, and wrong acknowledgements are not accepted',async()=>{
  const now=Date.now();
  const {version,digest,eventId,...fact}=packet;
  const fresh=makeHandoff({...fact,issuedAt:now,expiresAt:now+60000});
  const links=parseLinks({goal:{createdAt:new Date(now).toISOString()},session});
  const observed=[];
  const request={links,targets:['session','goal'],done:{},packet:fresh,sessionId:'chat',decision:'insufficient',
    projectRoot:tmpdir(),plugins:{goal:()=>{throw Error('private data')},session:async envelope=>{
      observed.push(envelope);const {expiresAt,...meta}=envelope;return {...meta,status:'applied'};
    }}};
  assert.deepEqual(await deliverLinks(request),{goal:{status:'unconfirmed'},session:{status:'applied'}});
  assert.deepEqual(observed,[{...link,eventId:fresh.eventId,expiresAt:fresh.expiresAt}]);
  request.plugins.session=()=>({...link,status:'applied'});
  assert.equal((await deliverLinks(request)).session.status,'unconfirmed');
});

test('goal SDK selection is pinned and never falls back after a broken import',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'warp-sdk-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const entry=version=>join(root,'.codex','plugins','cache','goal-assistant-local','goal-assistant',version,'src');
  const install=(version,src)=>{
    mkdirSync(entry(version),{recursive:true});
    writeFileSync(join(entry(version),'goal-ledger.mjs'),src);
  };
  const load=()=>execFileSync(process.execPath,['--input-type=module','-e',
    'import {loadGoalSdk} from '+JSON.stringify(new URL('../../hosts/codex-handoff.mjs',import.meta.url).href)+
    ';console.log((await loadGoalSdk()).readGoal())'],{env:{...process.env,HOME:root,USERPROFILE:root},
    windowsHide:true,stdio:'pipe',encoding:'utf8'}).trim();
  const sdk=tag=>'export const updateGoal=()=>{},readGoal=()=>'+JSON.stringify(tag);
  install('99.9.9',sdk('unknown'));
  assert.throws(load,/未安装兼容/);
  install('0.6.0-alpha.3',sdk('old'));
  assert.equal(load(),'old');
  install('0.7.0-alpha.2',sdk('current'));
  assert.equal(load(),'current');
  install('0.7.0-alpha.2','throw Error("broken SDK")');
  assert.throws(load,/broken SDK/);
  install('0.7.0-alpha.2','export const readGoal=()=>1');
  assert.throws(load,/无效/);
  install('0.7.0-alpha.2',sdk('current'));
  install('0.8.0-alpha.3',sdk('unverified'));
  assert.equal(load(),'current');
  install('0.8.0-alpha.2',sdk('verified'));
  assert.equal(load(),'verified');
  install('0.8.0-alpha.2','throw Error("broken 0.8 SDK")');
  assert.throws(load,/broken 0[.]8 SDK/);
  install('0.8.0-alpha.2','export const updateGoal=()=>{}');
  assert.throws(load,/无效/);
});
