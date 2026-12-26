import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {blocked,transfer} from '../../hosts/web-console/activation/switch.mjs';
import {platformStatus,rowsFor} from '../../core/release-status.mjs';
import {mountActivation} from '../../hosts/mcp-app/src/activation.js';

const now=1800000000000;
const make=version=>({instance:randomUUID(),view:randomUUID(),version,build:version.endsWith('3')?'a'.repeat(64):'b'.repeat(64)});
const old=make('5.6.3'),next=make('5.6.4');
const receipt=({version,build,instance,view})=>{
 const tag={version,build};
 return {instance,view,service:tag,panel:tag,disk:tag,at:now,probe:false,entry:'web',checked:true,state:'已生效',draft:false,jobs:0};
};
test('only accepts fresh matching original view with zero tasks and no drafts',()=>{
 const r=receipt(old);
 assert.equal(blocked({receipt:r},old,now),null);
 for(const [reason,changes] of Object.entries({
  identity:[{entry:'codex'},{probe:true},{probe:undefined},{instance:next.instance},{view:next.view},{view:null}],
  stale:[{at:now-5001},{at:now+501},{at:null}],
  build:[{panel:null},{service:next},{disk:next},{panel:{...r.panel,build:next.build}}],
  workflow:[{checked:false},{state:'待核验'}],draft:[{draft:null},{draft:true}],tasks:[{jobs:null},{jobs:1},{jobs:'0'}]
 }))for(const patch of changes)assert.equal(blocked({receipt:{...r,...patch}},old,now),reason);
});
function fixture(){
 const events=[];
 function page(identity,label){
  return {identity,dispose:()=>events.push('dispose '+label),async inspect(){
   events.push(label);return {receipt:receipt(identity)};
  }};
 }
 const source=page(old,'old'),target=page(next,'new');
 const opts={source,destination:next,prepare:async()=>target,active:()=>true,clock:()=>now,freeze:b=>events.push(b?'freeze':'resume')};
 return {events,source,target,opts};
}
test('checks before blur and after freeze and keeps original alive until commit',async()=>{
 const {events,target,opts}=fixture();
 assert.equal(await transfer(opts),target);
 assert.deepEqual(events,['old','new','old','freeze','old','new']);
});
for(const [label,why,change] of [
 ['draft while loading','draft',({source})=>{source.inspect=async()=>({reason:'draft'})}],
 ['different window','identity',({target})=>{target.inspect=async()=>({receipt:receipt(make('5.6.4'))})}],
 ['unavailable page','timeout',({target})=>{target.inspect=async()=>{throw Error('timeout')}}],
 ['user cancelled','cancelled',({opts})=>{opts.active=()=>false}],
 ['wrong service','identity',({target})=>{target.identity=make('5.6.4')}],
 ['task appeared before commit','tasks',({source,opts})=>{opts.freeze=on=>{if(on)source.inspect=async()=>({receipt:{...receipt(old),jobs:1}})}}],
 ['target changed before commit','build',({target,opts})=>{opts.freeze=on=>{if(on)target.inspect=async()=>({receipt:{...receipt(next),disk:old}})}}]
])test(label+' keeps original',async()=>{
 const ctx=fixture();
 ctx.opts.prepare=async()=>{change(ctx);return ctx.target};
 await assert.rejects(transfer({...ctx.opts,active:()=>ctx.opts.active(),freeze:on=>ctx.opts.freeze(on)}),{message:why});
 assert.deepEqual(ctx.events.filter(x=>x.startsWith('dispose')),['dispose new']);
});
test('probe-only, concurrent, missed and expired reports cannot overwrite original status',()=>{
 const real=receipt(next),probe={...receipt(old),probe:true};
 const status=(...items)=>platformStatus(rowsFor(real.disk,items).filter(r=>r.entry==='web'),false);
 assert.deepEqual(status(probe),{states:['待核验'],versions:[],tone:'untested'});
 assert.equal(status(real,probe).tone,'ok');
 assert.deepEqual(status(real,probe).versions,['5.6.4']);
 assert.equal(status(real,receipt(old)).tone,'warn');
 assert.equal(status(real,{...receipt(old),expired:true}).tone,'ok');
 assert.equal(status(real,{...real,checked:false}).tone,'untested');
 assert.equal(platformStatus([{state:'已生效'}],true).tone,'untested');
});
test('no activation outside opted-in iframe, concurrent inspection and mid-request edits are blocked',async()=>{
 let inspect,dirty=false,finish;
 const args={view:old.view,inspect:()=>new Promise(ok=>{finish=ok}),guard:()=>dirty?'draft':null};
 globalThis.window={warpActivation:(view,fn)=>{assert.equal(view,old.view);inspect=fn}};
 try{
  window.parent=window;mountActivation(args);assert.equal(inspect,undefined);
  window.parent={};mountActivation(args);
  const first=inspect();
  assert.deepEqual(await inspect(),{reason:'busy'});
  dirty=true;finish(receipt(old));
  assert.deepEqual(await first,{reason:'draft'});
  assert.deepEqual(await inspect(),{reason:'draft'});
 }finally{delete globalThis.window}
});
