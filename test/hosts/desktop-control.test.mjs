import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DesktopClient,receiptDigest} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';
import {desktopControl} from '../../hosts/desktop-control.mjs';
async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'warp-control-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const binding={threadId:'dev',projectId:'p',role:'development',status:'answered',turnId:'origin',jobId:'job'};
  const run={runId:'test-run',status:'running',execution:{desktopProjectId:'p',placements:['a','b'].map(nodeId=>({nodeId,location:'desktop'}))},
    steps:[{nodeId:'a',desktopBinding:binding},{nodeId:'b'},{nodeId:'retry',dynamic:true,parentNodeId:'a'}]};
  const client={latest:'origin',opened:[],items:[{type:'userMessage',text:'fixture input'}],async verifyWorkflowThread(id,p){assert.equal(id,'dev');assert.equal(p,'p');},
    async read(id){return {thread:{id},turns:[{id:this.latest,status:'completed',items:this.items,nextItemCursor:this.nextItemCursor}]};},async call(tool,args,opts){assert.equal(tool,'navigate_to_codex_page');assert.equal(opts.mutation,true);this.opened.push(args.threadId);return {navigated:true};}};
  return {home,client,run,binding,inspect:(...args)=>desktopControl(home,client).inspect(run,...args)};
}
test('viewing never pauses, explicit takeover survives reload and only affects its module',async t=>{
  const {inspect,client}=await setup(t);
  assert.equal((await inspect('a','open')).opened,true);assert.deepEqual(client.opened,['dev']);
  assert.equal((await inspect('a','status')).mode,'auto');
  assert.equal((await inspect('a','takeover',0)).mode,'manual');
  assert.equal((await inspect('retry','beforeSend')).mode,'manual');
  assert.equal((await inspect('b','beforeSend')).mode,'auto');
  await assert.rejects(inspect('a','release',0));
  assert.equal((await inspect('a','release',1)).mode,'auto');
});
test('unexpected turn pauses retry and changed turn invalidates a pending hand-back',async t=>{
  const {inspect,client}=await setup(t);client.latest='human1';
  assert.equal((await inspect('retry','beforeSend')).mode,'attention');client.latest='human2';
  await assert.rejects(inspect('a','release',1));
  assert.equal((await inspect('retry','status')).version,2);
  assert.equal((await inspect('a','release',2,true)).mode,'auto');
  assert.equal((await inspect('retry','beforeSend')).mode,'auto');
  client.latest='new';assert.equal((await inspect('retry','beforeSend')).mode,'attention');
});
test('unverified head, active peers and mismatched bindings fail closed',async t=>{
  const {inspect,binding,client}=await setup(t);binding.status='sending';
  assert.equal((await inspect('retry','beforeSend')).mode,'attention');
  binding.status='answered';client.latest=null;
  assert.equal((await inspect('retry','beforeSend')).mode,'attention');
  binding.projectId='other';await assert.rejects(inspect('a','release',1));await assert.rejects(inspect('a','open'));
  assert.equal(client.opened.length,0);
});
test('a finished workflow still opens the original conversation but cannot restart automation',async t=>{
  const {inspect,run}=await setup(t);run.status='succeeded';
  assert.equal((await inspect('a','open')).opened,true);await assert.rejects(inspect('a','takeover',0));
  await assert.rejects(inspect('b','open'));
});

test('takeover preserves unreviewed messages and release requires confirmation of that version',async t=>{
  const {inspect,client}=await setup(t);client.latest='new1';
  const alert=await inspect('retry','beforeSend');
  const manual=await inspect('a','takeover',alert.version);
  assert.equal(manual.mode,'manual');assert.equal(manual.requiresAcknowledgement,true);
  await assert.rejects(inspect('a','release',manual.version));
  assert.equal((await inspect('a','status')).mode,'manual');
  client.latest='new2';await assert.rejects(inspect('a','release',manual.version,true));
  const current=await inspect('a','status');assert.equal(current.requiresAcknowledgement,true);
  await assert.rejects(inspect('a','release',current.version,false));
  assert.equal((await inspect('a','release',current.version,true)).mode,'auto');
});

test('a prior node can open its own thread but cannot confirm a newer review target',async t=>{
  const {inspect,client,run,binding}=await setup(t);
  run.steps[2].desktopBinding={...binding,threadId:'new',jobId:'second',turnId:'retry'};
  client.latest='unreviewed';client.verifyWorkflowThread=async id=>assert.ok(['dev','new'].includes(id));
  const alert=await inspect('a','beforeSend');
  assert.equal(alert.reviewNodeId,'retry');assert.equal(alert.reviewThreadId,'new');
  assert.equal((await inspect('a','open')).threadId,'dev');
  await assert.rejects(inspect('a','release',alert.version,true));
  assert.equal((await inspect('retry','release',alert.version,true)).mode,'auto');
});

test('same-turn edits and appended input freeze automation across reloads',async t=>{
  const {home,inspect,client}=await setup(t);
  const initial=await inspect('a','beforeSend');
  assert.equal(initial.mode,'attention');
  assert.equal((await inspect('a','release',initial.version,true)).mode,'auto');
  assert.equal((await inspect('retry','beforeSend')).mode,'auto');

  client.items[0].text='fixture edit in original turn';
  const edited=await inspect('retry','beforeSend');
  assert.equal(edited.mode,'attention');
  assert.equal(edited.requiresAcknowledgement,true);
  assert.equal((await inspect('a','status')).version,edited.version);

  client.items.push({type:'userMessage',text:'fixture appended input'});
  await assert.rejects(inspect('a','release',edited.version,true),/会话已更新/);
  const changed=await inspect('a','status');
  assert.equal(changed.version,edited.version+1);
  await assert.rejects(inspect('a','release',edited.version,true),/状态已变化/);
  await assert.rejects(inspect('a','release',changed.version,false),/请先核对/);
  assert.equal((await inspect('a','release',changed.version,true)).mode,'auto');

  const persisted=await readFile(join(home,'workflow-runs','test-run.controls.json'),'utf8');
  assert.doesNotMatch(persisted,/fixture|userMessage|agentMessage/);
  assert.match(JSON.parse(persisted)['module:a'].head.digest,/^[a-f0-9]{64}$/);
});

test('partial or missing head invalidates approval until a complete head is reviewed',async t=>{
  const {inspect,client,binding,run}=await setup(t);
  const watch=await inspect('a','beforeSend');
  await inspect('a','release',watch.version,true);
  const manual=await inspect('a','takeover',watch.version+1);
  client.nextItemCursor='partial';
  await assert.rejects(inspect('a','release',manual.version,true),/无法核对/);
  const incomplete=await inspect('a','status');
  assert.equal(incomplete.mode,'manual');
  assert.equal(incomplete.version,manual.version+1);

  client.nextItemCursor=undefined;
  client.items=undefined;
  await assert.rejects(inspect('a','release',incomplete.version,true),/无法核对/);
  client.items=[{type:'userMessage',text:'valid fixture'}];
  binding.turnId=null;
  await assert.rejects(inspect('a','release',incomplete.version,true),/无法核对/);
  delete run.steps[0].desktopBinding;
  await assert.rejects(inspect('a','release',incomplete.version,true),/无法核对/);
  run.steps[0].desktopBinding=binding;
  binding.turnId='origin';
  await assert.rejects(inspect('a','release',incomplete.version,true),/会话已更新/);
  const reconnected=await inspect('a','status');
  assert.equal(reconnected.version,incomplete.version+1);
  assert.equal((await inspect('a','release',reconnected.version,true)).mode,'auto');
});

test('legacy turn-only approvals must be rechecked after reload',async t=>{
  const {home,inspect}=await setup(t);
  const dir=join(home,'workflow-runs');
  await mkdir(dir);
  await writeFile(join(dir,'test-run.controls.json'),JSON.stringify({
    'module:a':{mode:'manual',version:6,takenOver:true,jobId:'job',seenTurn:'origin'}
  }));
  await assert.rejects(inspect('a','release',6,true),/会话已更新/);
  const migrated=await inspect('a','status');
  assert.equal(migrated.version,7);
  assert.equal(migrated.requiresAcknowledgement,true);
  assert.equal((await inspect('a','release',7,true)).mode,'auto');
  assert.equal((await inspect('retry','beforeSend')).mode,'auto');
});

test('an in-flight or late receipt cannot release takeover or reinstate approved content',async t=>{
  const {inspect,client,run,binding}=await setup(t);
  binding.status='running';
  const manual=await inspect('a','takeover',0);
  await assert.rejects(inspect('a','release',manual.version,true),/原任务回执/);
  assert.equal((await inspect('retry','beforeSend')).mode,'manual');

  binding.status='answered';
  binding.turnId='late-turn';
  client.latest='late-turn';
  await assert.rejects(inspect('a','release',manual.version,true),/会话已更新/);
  const checked=await inspect('a','status');
  await inspect('a','release',checked.version,true);
  client.items.push({type:'agentMessage',text:'fixture late result'});
  const late=await inspect('retry','beforeSend');
  assert.equal(late.mode,'attention');
  run.status='stopped';
  await assert.rejects(inspect('a','release',late.version,true),/流程已结束/);
});

test('long control head includes earlier delegated input and rejects incomplete pages',async()=>{
 const client=new DesktopClient(),thread={id:'t'};
 let cycle=false;
 client.call=async (name,args)=>{
   assert.equal(name,'read_thread');
   const first=!args.itemCursor;
   return {thread,turns:[{id:'turn',nextItemCursor:first||cycle?'earlier':null,
     items:first?[{type:'commandExecution',output:{text:'hidden'}}]:
       [{type:'functionCallOutput',name:'create_thread',namespace:'codex_app',output:{text:'original'}}]}]};
 };
 const {turns:[{items}]}=await client.readControlHead('t');
 assert.equal(items[0].output.text,'original');
 assert.equal(items[1].output,undefined);
 cycle=true;await assert.rejects(client.readControlHead('t'),/Incomplete/);
});

test('verified first receipt allows unchanged automatic follow-up but never accepts edited input',async t=>{
 const {client,binding,inspect}=await setup(t);
 const receipt=()=>receiptDigest({status:'completed',items:client.items});
 Object.assign(binding,{promptVerified:true,headDigest:receipt()});
 assert.equal((await inspect('retry','beforeSend')).mode,'auto');
 client.items[0].text='edited before next send';
 const paused=await inspect('retry','beforeSend');
 assert.equal(paused.mode,'attention');
 await inspect('a','release',paused.version,true);
 client.items[0].text='fixture input';
 assert.equal((await inspect('retry','beforeSend')).mode,'attention');
 client.items.push({type:'userMessage',text:'manual'});
 assert.equal(receipt(),null);
});

test('a new latest turn during item pagination invalidates the earlier head',async()=>{
  const client=new DesktopClient(),thread={id:'t'};
  let changed=false;
  client.call=async(name,args)=>{
    if(args.itemCursor)changed=true;
    const id=changed&&!args.itemCursor?'new':'original';
    return {thread,turns:[{id,status:'completed',nextItemCursor:args.itemCursor?null:'prev',
      items:[{type:'userMessage',text:id}]}]};
  };
  await assert.rejects(client.readControlHead('t'),/changed/);
});

test('an incomplete native input and an active manual turn cannot be handed back',async t=>{
  const {client,inspect}=await setup(t);
  const manual=await inspect('a','takeover',0);
  for(const content of [[{type:'text',text:'partial',truncated:true}],[{type:'text'}]]){
    client.items=[{type:'userMessage',content}];
    const status=await inspect('a','status');
    await assert.rejects(inspect('a','release',status.version,true),/无法核对/);
  }
  client.items=[{type:'userMessage',text:'manual'}];
  const read=client.read.bind(client);
  client.read=async id=>{const r=await read(id);r.turns[0].status='inProgress';return r;};
  const status=await inspect('a','status');
  await assert.rejects(inspect('a','release',status.version,true),/无法核对/);
  assert.equal((await inspect('a','status')).mode,manual.mode);
});
