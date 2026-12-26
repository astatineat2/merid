import {isDeepStrictEqual as equal} from 'node:util';
import {inventory} from './reconnect.mjs';

// This host-owned driver has no command parser, executable path or global reload operation.
// A persistent host pipe supplies the generation, capability policy and original-channel checks.
export function stableLauncher({entry,connection,generation,hostVersion,serviceOnly=false,
  initial,start,allow,views,host,notify,enabled=false}){
  let active=initial,pending=null,held=false,settled=null;
  const requests=new Map(),cleanupIssues=new Set();
  function retire(service){
    const id=service.identity.instance;
    const timer=setTimeout(()=>cleanupIssues.add(id),3000);
    timer.unref();
    Promise.resolve().then(()=>service.stop()).then(()=>cleanupIssues.delete(id),()=>cleanupIssues.add(id))
      .finally(()=>clearTimeout(timer));
  }
  function listen(service){
    service.listen(message=>{
      if(service===active&&!pending?.submitted&&message?.id===undefined&&allow(message,'out'))notify(message);
    });
  }
  listen(initial);
  async function forward(message){
    if(message?.jsonrpc!=='2.0'||typeof message.method!=='string'||
       (message.id!==undefined&&typeof message.id!=='string'&&!Number.isSafeInteger(message.id))||!allow(message,'in'))throw Error('permission');
    if(message.method==='notifications/cancelled'){
      const owner=requests.get(message.params?.requestId);
      if(owner)return owner.rpc(message);
      return;
    }
    if(pending?.submitted||active.closed)throw Error('pending');
    if(held)throw Object.assign(Error('service switching, request not submitted'),{code:'BUSY',retryable:true});
    const id=message.id??Symbol();
    if(requests.has(id))throw Error('duplicate');
    const service=active;
    requests.set(id,service);
    try{
      const reply=await service.rpc(message);
      if(message.id!==undefined&&reply?.id!==id)throw Error('mismatched reply');
      return reply;
    }finally{requests.delete(id)}
  }
  async function inspect(){
    const core=active;
    const [s,v]=await Promise.all([core.inspect(),views()]);
    if(core!==active||core.closed||s.instance!==core.identity.instance)throw Error('identity');
    return {...s,connection,generation,entry,complete:v.complete,views:v.items,
      jobs:requests.size?requests.size:s.jobs};
  }
  const driver={entry,connection,generation,hostVersion,enabled,scope:'warp',serviceOnly,
    canRefresh:false,canReplace:true,inspect,
    async hold(fn){
      if(held)throw Error('busy');
      held=true;
      try{return await fn()}finally{held=false}
    },
    async prepare({id,target}){
      if(pending)throw Error('candidate pending');
      const next=await start(target);
      if(!next||next===active)throw Error('invalid candidate');
      pending={id,next,previous:active};
      listen(next);
      const [oldApi,newApi,s]=await Promise.all([active.describe(),next.describe(),next.inspect()]);
      const compatible=['protocol','tools','resources','notifications','cancellation','permissions'].every(k=>
        oldApi[k]!=null&&equal(oldApi[k],newApi[k]));
      return {...s,compatible:compatible&&!next.closed&&s.instance===next.identity.instance};
    },
    async commit(id,before){
      const p=pending;
      if(!held||!p||p.id!==id||p.submitted||p.committing)throw Error('commit');
      p.committing=true;
      try{
        const [candidate,current]=await Promise.all([p.next.inspect(),inspect()]);
        if(!held||p!==pending||p.id!==id||p.next.closed||candidate.instance!==p.next.identity.instance||candidate.jobs!==0||candidate.workflow!==true||
          !equal(before,inventory(current,driver))||requests.size)return;
        p.submitted=true;
      }finally{
        // No host operation exists before this point. Keep serving the original pipe.
        if(!p.submitted&&pending===p)await driver.discard(id);
      }
      // The embedder compares the original pipe, open views and task state atomically.
      const result=await host.swap({id,connection,generation,before,next:p.next.identity});
      if(result==='rejected'){p.failed=true;return}
      if(result==='applied')active=p.next;
    },
    async observe(id){
      if(!pending&&id===settled)return {...await inspect(),operation:id,settled:true};
      const p=pending;
      if(!p||p.id!==id)throw Error('no correspondence');
      const proof=await host.readOriginal(id);
      if(proof?.connection!==connection||proof.generation!==generation||proof.operation!==id||
        proof.workflow!==true||proof.settled!==true)throw Error('unconfirmed pipe');
      if(proof.instance===p.next.identity.instance&&!p.failed)active=p.next;
      else if(proof.instance===p.previous.identity.instance)active=p.previous;
      else throw Error('unknown service');
      const s=await inspect();
      if(proof.instance!==s.instance||proof.build!==s.service?.build)throw Error('unverified');
      return {...s,operation:id,settled:true};
    },
    async finish(id){
      if(settled===id)return;
      if(!pending||pending.id!==id||active!==pending.next)throw Error('no transition');
      retire(pending.previous);settled=id;pending=null;
    },
    async discard(id){
      if(pending?.id!==id)return;
      if(active!==pending.previous)throw Error('cannot discard active service');
      retire(pending.next);settled=id;pending=null;
    }
  };
  return {driver,forward,get cleanupIssues(){return [...cleanupIssues]},get instance(){return active.identity.instance}};
}
