import {randomUUID,createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {isProcessAlive} from './worker-guard.mjs';

// Only identical local shortcut requests can share a server. No URL grants or user paths on disk.
export async function openOnce({home,root,hostName,tab,worktreePath,build,launch,now=Date.now}){
  const id=randomUUID(),scope=[resolve(root),hostName||'',tab||'pipeline',worktreePath||''];
  const file=join(home,'console-owners',createHash('sha256').update(JSON.stringify(scope)).digest('hex')+'.json');
  const lock=fn=>withLock(file+'.lock',fn,{waitMs:30000});
  const alive=row=>row&&Number.isSafeInteger(row.at)&&row.at<=now()&&now()-row.at<18000&&
    row.build===build&&isProcessAlive(row.pid)&&Number.isSafeInteger(row.port)&&row.port>0&&row.port<=65535;
  return lock(async()=>{
    const previous=await readJson(file);
    if(alive(previous)){
      return {reused:true,url:'http://127.0.0.1:'+previous.port+'/',stop:async()=>{}};
    }
    const app=await launch();
    const port=new URL(app.url).port;
    if(!app.opened)return app;
    let seen=now(),busy=false,closed=false;
    const save=()=>atomicJson(file,{id,pid:process.pid,build:app.activeBuild||build,port:Number(port),at:seen});
    try{await save()}catch(e){await app.stop();throw e}
    const timer=setInterval(async()=>{
      if(closed||busy)return;
      if(app.lastViewAt>seen)seen=app.lastViewAt;
      if(app.lastViewAt===-1){
        if(!seen)return;
        seen=0;
      }
      if(seen&&now()-seen>=18000)return;
      busy=true;
      try{
        await lock(async()=>{
          if((await readJson(file))?.id!==id){clearInterval(timer);return}
          if(!closed)await save();
          // A manual reload can check in again after pagehide.
        });
      }catch{/* A stale lease cannot block a new launch. */}
      finally{busy=false}
    },4000);
    timer.unref();
    app.server.once('close',()=>{
      closed=true;clearInterval(timer);
      void lock(async()=>{
        if((await readJson(file))?.id===id)await atomicJson(file,{id,closed:true});
      }).catch(()=>{});
    });
    return app;
  });
}
