import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readJson,atomicJson,withLock} from './task-store.mjs';
import {entries,panelRequired,validBuild} from './release-status.mjs';

const uid=id=>typeof id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const same=(a,b)=>validBuild(a)&&a.build===b.build&&a.version===b.version;
const fresh=(r,now)=>Number.isSafeInteger(r?.at)&&r.at<=now&&now-r.at<=120000;
const wait=reason=>({state:'waiting',reason});
const matches=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const idle=r=>r.draft===false&&r.editing===false&&r.saving===false&&r.jobs===0;

// The host supplies a complete inventory independently of the UI heartbeat filter.
// All views including hidden drawers must belong to this exact transport generation.
export function inventory(s,channel,now=Date.now()){
  if(!s||s.complete!==true||s.connection!==channel.connection||s.generation!==channel.generation||
    s.entry!==channel.entry||!uid(s.instance)||!fresh(s,now)||s.probe!==false||
    !validBuild(s.service)||s.workflow!==true||!Array.isArray(s.views))return wait('unknown');
  if(s.jobs!==0)return wait('tasks');
  if(panelRequired(s.entry)&&!s.views.length&&!(s.entry==='codex'&&channel.serviceOnly===true))return wait('panel');
  const ids=new Set();
  for(const v of s.views){
    if(!uid(v.id)||ids.has(v.id)||v.instance!==s.instance||!fresh(v,now)||v.ready!==true||
      v.probe!==false||!validBuild(v.panel))return wait('unknown-view');
    if(!idle(v))return wait(v.draft?'draft':v.editing?'input':v.saving?'saving':'tasks');
    ids.add(v.id);
  }
  return {state:'ready',views:s.views.map(v=>[v.id,v.panel.build]).sort(),instance:s.instance,build:s.service.build};
}

// Internal API only. Drivers are pinned by the embedding host, never by a page.
export function coordinator({home,manager,drivers,clock=Date.now}){
  return async function reconnect({trigger,approval,connection}){
    if(!['installed','manual'].includes(trigger)||!uid(connection)||!uid(approval))throw Error('invalid event');
    const c=drivers.get(connection);
    if(!c||!Object.hasOwn(entries,c.entry)||c.connection!==connection||!uid(c.generation)||
      !c.hostVersion||c.enabled!==true||c.scope!=='warp'||typeof c.hold!=='function')return {state:'manual'};
    return manager.withInstalled(approval,c.entry,async({from,to,verifyActive})=>{
      const path=join(home,connection+'.json');
      return withLock(join(home,connection+'.lock'),()=>c.hold(async()=>{
        let record=await readJson(path);
        if(record?.state==='confirmed'&&record.approval!==approval&&record.target===from.build&&
          record.entry===c.entry&&record.generation===c.generation){
          const live=await c.inspect();
          if(live.instance===record.candidate&&same(live.service,from))record=null;
        }
        if(record?.state==='restored'&&record.approval!==approval&&record.entry===c.entry&&record.generation===c.generation){
          const live=await c.inspect();
          if(same(live.service,from)&&matches(inventory(live,c,clock()),record.before))record=null;
        }
        const save=async data=>{await atomicJson(path,data);return data};
        async function reconcile(op){
          // A lost commit reply is never a reason to send the operation a second time.
          const proof=await Promise.resolve().then(()=>c.observe(op.id)).catch(()=>null);
          const checked=inventory(proof,c,clock());
          const unknown={state:'unknown',id:op.id};
          if(checked.state!=='ready'||proof.settled!==true||proof.operation!==op.id||proof.at<op.started||
            !matches(checked.views.map(v=>v[0]),op.before.views.map(v=>v[0])))return unknown;
          if(proof.instance===op.candidate&&same(proof.service,to)&&proof.views.every(v=>same(v.panel,to))){
            await verifyActive();
            await c.finish(op.id);
            return save({...op,state:'confirmed',at:clock()});
          }
          if(matches(checked,op.before)){
            await c.discard(op.id);
            return save({...op,state:'restored',at:clock()});
          }
          return unknown;
        }
        if(record){
          if(record.target!==to.build||record.approval!==approval||record.generation!==c.generation||record.entry!==c.entry||
            !uid(record.id)||!uid(record.candidate)||!record.before?.views)throw Error('journal mismatch');
          if(record.state==='submitted')return reconcile(record);
          if(record.state==='confirmed'||record.state==='restored'){
            const current=await c.inspect(),view=inventory(current,c,clock());
            if(view.state!=='ready')return view;
            if(record.state==='confirmed'?current.instance===record.candidate&&same(current.service,to)&&
              current.views.every(v=>same(v.panel,to)):matches(view,record.before))return record;
          }
          return {state:'unknown',id:record.id};
        }
        const first=await c.inspect(),before=inventory(first,c,clock());
        if(before.state!=='ready')return before;
        const panelOnly=same(first.service,to);
        if(panelOnly&&first.views.every(v=>same(v.panel,to)))return {state:'current'};
        if(!panelOnly&&!same(first.service,from))return wait('unexpected-source');
        if((panelOnly?c.canRefresh:c.canReplace)!==true)return {state:'manual'};
        const id=randomUUID(),started=clock();
        let submitted=false;
        try{
          const next=await c.prepare({id,target:to,panelOnly});
          if(!uid(next?.instance)||panelOnly!==(next.instance===before.instance)||
            !same(next.service,to)||next.compatible!==true||next.jobs!==0||next.workflow!==true)return wait('incompatible');
          await verifyActive();
          const op={approval,id,target:to.build,entry:c.entry,generation:c.generation,candidate:next.instance,before,started,state:'submitted'};
          if(!matches(before,inventory(await c.inspect(),c,clock()))||clock()-started>20000)return wait('changed');
          await save(op);
          submitted=true;
          // commit must compare the inventory again while the host's admission gate is closed.
          try{await c.commit(id,before)}catch{/* Reconcile via the original channel. */}
          return reconcile(op);
        }finally{if(!submitted)await c.discard(id)}
      }));
    });
  };
}

// Only an approved installation can arm automatic retries. Never retry an ambiguous submit.
export async function applyInstalled(options,approval,{signal,onStatus=()=>{},interval=1500,attempts=20}={}){
  const {manager,drivers}=options;
  const release=await manager.status();
  if(!uid(approval)||release.id!==approval||release.phase!=='installed')throw Error('no approved installation');
  const reconnect=coordinator(options),result=new Map();
  const keys=[...drivers.keys()];
  for(let i=0;i<attempts&&!signal?.aborted;i++){
    let retry=false;
    for(const key of keys){
      if(signal?.aborted)break;
      const prev=result.get(key);
      if(prev&&prev.state!=='waiting')continue;
      const row=await reconnect({trigger:'installed',approval,connection:key}).catch(()=>({state:'unknown'}));
      if(row.state==='waiting'&&row.reason!=='incompatible'&&row.reason!=='unexpected-source')retry=true;
      else if(row.state==='waiting')row.state='manual';
      result.set(key,row);
      if(prev?.state!==row.state||prev?.reason!==row.reason)onStatus(key,row.state,row.reason);
    }
    if(!retry)break;
    if(i+1<attempts)await new Promise(done=>setTimeout(done,interval));
  }
  return result;
}
