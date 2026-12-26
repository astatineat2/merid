// The controller owns a private installation. Only an approval ID crosses the panel boundary.
import {createHash,randomUUID} from 'node:crypto';
import {readFile,lstat,readdir,statfs,realpath,mkdir,copyFile,rename,rm} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {entries,panelRequired,validBuild} from './release-status.mjs';
const hash=data=>createHash('sha256').update(data).digest('hex');
const keys=Object.keys(entries);
const same=(a,b)=>a?.build===b.build&&a.version===b.version;
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const tag=({version,build})=>({version,build});
const fresh=(r,now)=>Number.isSafeInteger(r?.at)&&r.at<=now&&now-r.at<=120000;
const uid=s=>typeof s==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const canonical=p=>process.platform==='win32'?p.toLowerCase():p;
const direct=async p=>canonical(await realpath(p))===canonical(resolve(p));
async function verify(folder,release){
  const {hashes}=release,files=Object.keys(hashes);
  check(validBuild(release)&&release.build.length===64&&files.includes('hosts/mcp-server.mjs'),'manifest');
  const names=await readdir(folder,{recursive:true,withFileTypes:true});
  check(!names.some(x=>x.isSymbolicLink())&&names.filter(x=>x.isFile()).length===files.length,'unexpected files');
  for(const name of files){
    check(/^(?:(?:core|adapters|hosts|scripts|templates|config)\/|package\.json$)/.test(name)&&
      !/[\\:]/.test(name)&&!name.split('/').some(s=>['','.','..'].includes(s)),'path');
    const file=join(folder,name);
    check(await direct(file)&&(await lstat(file)).isFile()&&hash(await readFile(file))===hashes[name],'digest '+name);
  }
  check(same(await readJson(join(folder,'core/build.json')),release),'stamp');
}
export async function stageRelease(root,{app,manifest},approvedDigest){
  check(hash(JSON.stringify(manifest))===approvedDigest&&validBuild(manifest),'unapproved');
  const dest=join(root,manifest.build);
  return withLock(join(root,'.stage'),async()=>{
    if(!await readJson(join(dest,'版本.json'))){
      const work=join(root,randomUUID());
      try{
      const bytes=(await Promise.all(Object.keys(manifest.hashes).map(async f=>(await lstat(join(app,f))).size))).reduce((a,b)=>a+b,0);
      const space=await statfs(root);
      check(space.bavail*space.bsize>bytes+1048576,'space');
      for(const name of Object.keys(manifest.hashes)){
        check(!/[\\:]/.test(name)&&!name.split('/').some(s=>['','.','..'].includes(s)),'path');
        const from=join(app,name),to=join(work,'app',name);
        check(await direct(from),'link');
        await mkdir(dirname(to),{recursive:true});
        await copyFile(from,to,1);
      }
      await verify(join(work,'app'),manifest);
      await atomicJson(join(work,'版本.json'),tag(manifest));
      await rename(work,dest);
      }catch(e){await rm(work,{recursive:true,force:true,maxRetries:3});throw e}
    }
    check(same(await readJson(join(dest,'版本.json')),manifest),'version');
    await verify(join(dest,'app'),manifest);
    return join(dest,'app');
  });
}
export function controller({root,source,target,probe,now=Date.now,checkpoint=()=>{}}){
  check(validBuild(source)&&validBuild(target)&&source.build!==target.build,'release pair');
  const locked=fn=>withLock(join(root,'.switch'),fn,{waitMs:30000});
  const file=join(root,'transaction.json'),pointer=join(root,'current.json');
  const entryPath=k=>join(root,k+'.json');
  const registration=(k,s)=>({entry:k,...tag(s)});
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const put=async(p,old,value)=>{
    const current=await readJson(p);
    if(equal(current,value))return;
    check(equal(current,old),'registration conflict');
    await atomicJson(p,value);
  };
  async function inspect(s){
    const dir=join(root,s.build);
    check(same(await readJson(join(dir,'版本.json')),s),'version');
    await verify(join(dir,'app'),s);
  }
  async function read(){
    const t=await readJson(file);
    check(uid(t?.id)&&same(t.from,source)&&same(t.to,target)&&keys.every(k=>equal(t.before[k],registration(k,source))),'journal');
    return t;
  }
  async function restore(t){
    t.phase='restoring';await atomicJson(file,t);
    await inspect(source);
    const conflicts=[];
    for(const k of keys){
      try{await put(entryPath(k),registration(k,target),t.before[k])}
      catch{conflicts.push(k)}
    }
    await put(pointer,t.to,t.from);
    t.phase=conflicts.length?'conflict':'restored';t.conflicts=conflicts;t.receipts={};
    await atomicJson(file,t);return t;
  }
  async function apply(t){
    if(t.phase==='restoring')return restore(t);
    if(t.phase!=='switching')return t;
    try{
      await inspect(target);
      check(await probe(join(root,target.build,'app'),tag(target))===true,'probe');
      await put(pointer,t.from,t.to);await checkpoint('pointer');
      for(const k of keys){
        await put(entryPath(k),t.before[k],registration(k,target));
        await checkpoint(k);
      }
      await inspect(target);
      check(await probe(join(root,target.build,'app'),tag(target))===true,'post-check');
      t.phase='installed';await atomicJson(file,t);return t;
    }catch(e){
      t.failure=e.message.slice(0,100);
      return restore(t);
    }
  }
  return {
    bootstrap:()=>locked(async()=>{
      await inspect(source);
      check(!await readJson(file),'already enrolled');
      for(const k of keys)await put(entryPath(k),null,registration(k,source));
      await put(pointer,null,tag(source));
    }),
    resolveEntry:k=>locked(async()=>{
      check(keys.includes(k),'entry');
      const active=await readJson(pointer),s=same(active,source)?source:target;
      check(same(active,s)&&equal(await readJson(entryPath(k)),registration(k,s)),'pending');
      const t=await readJson(file);
      check(!t||['offered','installed','restored','conflict'].includes(t.phase),'resume required');
      await inspect(s);return join(root,s.build,'app');
    }),
    offer:()=>locked(async()=>{
      const prior=await readJson(file);
      if(prior&&prior.phase!=='restored'&&!(prior.phase==='offered'&&prior.until<=now()))return read();
      await inspect(source);await inspect(target);
      check(equal(await readJson(pointer),tag(source)),'source');
      const before={};
      for(const k of keys){
        before[k]=await readJson(entryPath(k));
        check(equal(before[k],registration(k,source)),'custom registration');
      }
      const t={id:randomUUID(),from:tag(source),to:tag(target),before,phase:'offered',until:now()+120000,receipts:{}};
      await atomicJson(file,t);return t;
    }),
    confirm:id=>locked(async()=>{
      const t=await read();check(id===t.id,'approval');
      if(t.phase==='offered'){
        check(now()<t.until&&equal(await readJson(pointer),t.from),'expired or changed');
        t.phase='switching';await atomicJson(file,t);
      }
      return apply(t);
    }),
    renew:id=>locked(async()=>{
      const t=await read();check(t.id===id&&t.phase==='installed'&&equal(await readJson(pointer),t.to),'approval');
      await inspect(target);t.until=now()+120000;
      for(const [key,r] of Object.entries(t.receipts))if(!fresh(r,now()))delete t.receipts[key];
      await atomicJson(file,t);return t;
    }),
    resume:()=>locked(async()=>apply(await read())),
    rollback:id=>locked(async()=>{
      const t=await read();check(id===t.id&&['installed','restoring','conflict','restored'].includes(t.phase),'rollback');
      return t.phase==='restored'?t:restore(t);
    }),
    // A channel owns its initial identities and holds admission until after the swap.
    activate:(id,channel)=>locked(async()=>{
      const t=await read(),{entry,connection}=channel;
      check(id===t.id&&t.phase==='installed'&&keys.includes(entry)&&uid(connection),'connection');
      if(t.receipts[connection]?.entry===entry&&fresh(t.receipts[connection],now())&&t.receipts[connection].original===channel.original){
        check(t.receipts[connection].instance===channel.expectedInstance,'stale acknowledgement');
        return t.receipts[connection];
      }
      check(!t.receipts[connection]&&now()<t.until,'expired');
      if(!channel.hold)return {state:'manual'};
      return channel.hold(async()=>{
        const readAll=async()=> {
          const records=await channel.inspect();
          check(Array.isArray(records)&&records.length>0&&records.every(r=>fresh(r,now())&&
            r.connection===connection&&r.entry===entry&&r.instance===channel.original&&uid(r.instance)&&
            r.probe===false&&r.jobs===0&&r.draft===false&&r.editing===false&&r.ready===true),'busy');
          const ids=records.map(r=>r.view);
          check(!panelRequired(entry)||ids.every(uid)&&new Set(ids).size===records.length,'views');
          return ids.sort();
        };
        const first=await readAll();
        let committed=false;
        try{
          const next=await channel.prepare(id,t.to);
          check(uid(next?.instance)&&(!channel.expectedInstance||next.instance===channel.expectedInstance),'candidate');
          check(equal(first,await readAll())&&now()<t.until,'changed');
          const reply=await channel.commit(id,next);
          check(now()<t.until&&fresh(reply,now())&&reply.id===id&&reply.connection===connection&&reply.entry===entry&&
            reply.instance===next.instance&&uid(reply.instance)&&reply.instance!==channel.original&&reply.probe===false&&
            reply.ready===true&&same(reply.service,target)&&(!panelRequired(entry)||
            (same(reply.panel,target)&&equal(reply.previousViews,first))),'unverified');
          const row={entry,connection,original:channel.original,instance:reply.instance,at:reply.at,state:'confirmed'};
          t.receipts[connection]=row;await atomicJson(file,t);committed=true;return row;
        }finally{if(!committed)await channel.revert()}
      });
    }),
    // Only the local controller holds this capability. Never accept a target path from a view.
    withInstalled:(id,entry,action)=>locked(async()=>{
      const t=await read();
      check(id===t.id&&t.phase==='installed'&&keys.includes(entry),'approval');
      async function verifyActive(){
        check(equal(await readJson(pointer),t.to)&&equal(await readJson(entryPath(entry)),registration(entry,target)),'registration');
        await inspect(target);
      }
      await verifyActive();
      return action({from:tag(source),to:tag(target),verifyActive});
    }),
    status:async()=>{
      const t=await read();
      return {...t,entries:keys.map(entry=>({entry,confirmed:Object.values(t.receipts).filter(r=>r.entry===entry&&fresh(r,now())).length}))};
    }
  };
}
