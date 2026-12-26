import {createHash} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const idFor=(origin,key)=>hash(JSON.stringify([origin,key]));

// stateHome belongs to the local OS user. MCP caller identity is checked by the
// host, outside this store. No credentials or desktop caller turn go on disk.
export function desktopRelayStore(home,{now=Date.now}={}){
  async function transaction(id,scope,change,allowMissing=false){
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw Error('无效的桌面转交 ID');
    const file=join(home,'desktop-relay',id+'.json');
    return withLock(file+'.lock',async()=>{
      const original=await readJson(file);
      if(original&&(original.schema!==1||original.relayId!==id))throw Error('桌面转交记录不匹配');
      if(original&&scope&&JSON.stringify(original.request.origin)!==JSON.stringify(scope))
        throw Error('桌面转交不属于当前发起宿主、会话或工作区');
      const time=now();
      let row=original;
      if(row?.expiresAt<=time){
        if(row.status==='waiting')row={...row,status:'timed_out',reason:'desktop_wait_timeout'};
        if(row.status==='accepting')row={...row,status:'interrupted',reason:'desktop_acceptance_expired'};
      }
      row=change?change(row,time):row;
      if(!row){
        if(allowMissing)return null;
        throw Error('桌面转交不存在');
      }
      if(row===original)return row;
      const next={...row,revision:(original?.revision??0)+1,updatedAt:time};
      await atomicJson(file,next);
      return next;
    });
  }

  function create(request,timeoutMs){
    const relayId=idFor(request.origin,request.requestKey);
    return transaction(relayId,request.origin,(row,time)=>{
      if(row){
        if(JSON.stringify(row.request)!==JSON.stringify(request))throw Error('转交幂等键已绑定其他请求');
        return row;
      }
      return {schema:1,relayId,request,status:'waiting',createdAt:time,expiresAt:time+timeoutMs};
    });
  }

  // Read only the authorized workspace. Recheck the current version and
  // expiry under the row lock before offering a claim to the host.
  async function pending(matches){
    const dir=join(home,'desktop-relay');
    const names=await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    const rows=[];
    for(const entry of names){
      if(!entry.isFile()||!/^[a-f0-9]{64}[.]json$/.test(entry.name))continue;
      const id=entry.name.slice(0,-5);
      const candidate=await readJson(join(dir,entry.name));
      if(candidate?.relayId!==id||!matches(candidate))continue;
      const row=await transaction(id);
      if(matches(row))rows.push(row);
    }
    return rows.sort((a,b)=>a.createdAt-b.createdAt);
  }

  return {create,pending,find:(origin,key)=>transaction(idFor(origin,key),origin,null,true),
    get:(id,scope)=>transaction(id,scope),update:transaction};
}
