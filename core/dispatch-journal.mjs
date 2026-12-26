import {redact} from './redactor.mjs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {atomicJson,readJson,withLock} from './task-store.mjs';

const keys=['projectKey','taskId','requestId','version','agent','role'];
const terminal=new Set(['answered','failed','stopped']);
const valid=s=>typeof s==='string'&&s.trim().length>0&&s.length<=1024&&!s.includes('\0');
function identity(ref){
  if(!keys.every(k=>valid(ref?.[k]))||!(ref.threadId===null||valid(ref.threadId)))throw Error('Invalid dispatch reference');
  return Object.fromEntries([...keys,'threadId'].map(k=>[k,ref[k]]));
}
function match(record,ref){
  if(!ref||keys.some(k=>record[k]!==ref[k]))throw Error('Dispatch reference mismatch');
}

// Use one immutable identity per originating request. An expired lease permits
// observation by a new owner, never a second submission of a sending request.
export class DispatchJournal {
  constructor(home,{now=Date.now,ttlMs=120000}={}){
    if(!Number.isSafeInteger(ttlMs)||ttlMs<=0)throw Error('Invalid lease duration');
    this.dir=join(home,'dispatch-journal');this.now=now;this.ttlMs=ttlMs;
  }
  async transaction(ref,change){
    const input=identity(ref);
    const file=join(this.dir,createHash('sha256').update(input.requestId).digest('hex')+'.json');
    return withLock(file+'.lock',async()=>{
      const old=await readJson(file);
      if(old){
        match(old,input);
        if(old.schema!==1||old.requestedThreadId!==input.threadId)throw Error('Dispatch target mismatch');
      }
      if(!change)return old;
      const now=this.now();
      if(!Number.isSafeInteger(now)||!Number.isSafeInteger(now+this.ttlMs))throw Error('Invalid lease time');
      const row=change(old,now,input);
      if(row!==old)await atomicJson(file,row);
      return row;
    });
  }
  inspect(ref){return this.transaction(ref);}
  claim(ref,owner){return this.transaction(ref,(old,now,input)=>{
    if(!valid(owner))throw Error('Invalid lease owner');
    if(old&&terminal.has(old.status))throw Error('Dispatch is terminal');
    if(old&&old.expiresAt>now)throw Error('Active lease');
    const row=old??{...input,schema:1,requestedThreadId:input.threadId,generation:0,status:'queued'};
    return {...row,owner,generation:row.generation+1,expiresAt:now+this.ttlMs};
  });}
  write(lease,from,change){
    const ref={...lease,threadId:lease.requestedThreadId};
    return this.transaction(ref,(row,now)=>{
      if(!row||row.owner!==lease.owner||row.generation!==lease.generation||row.expiresAt<=now||
         row.expiresAt!==lease.expiresAt||terminal.has(row.status))throw Error('Stale lease');
      if(row.status!==lease.status||row.threadId!==lease.threadId||!from.includes(row.status))throw Error('Invalid transition');
      return {...row,...change(row),expiresAt:now+this.ttlMs};
    });
  }
  renew(lease){return this.write(lease,['queued','sending','submitted'],()=>({}));}
  begin(lease){return this.write(lease,['queued'],()=>({status:'sending'}));}
  ack(lease,receipt){return this.write(lease,['sending'],row=>{
    match(row,receipt);
    if(!valid(receipt.jobId)||!valid(receipt.threadId)||(row.threadId!==null&&row.threadId!==receipt.threadId))
      throw Error('Dispatch acknowledgement mismatch');
    return {jobId:receipt.jobId,threadId:receipt.threadId,status:'submitted'};
  });}
  finish(lease,receipt){return this.write(lease,['submitted'],row=>{
    match(row,receipt);
    if(row.jobId!==receipt.jobId||row.threadId!==receipt.threadId)throw Error('Dispatch result mismatch');
    if(!['answered','failed'].includes(receipt.status))throw Error('Invalid dispatch result status');
    return {status:receipt.status,...(valid(receipt.observedModel)?{observedModel:redact(receipt.observedModel)}:{}),
      summary:redact(receipt.summary??'').trim().slice(0,2000)};
  });}
  // submit must accept our job id. lookup is read-only and must return the
  // same id. A transport error never implies that submission did not happen.
  async execute(ref,owner,{submit,lookup}){
    const previous=await this.inspect(ref);
    if(['answered','failed'].includes(previous?.status)||previous?.cancelConfirmed===true)return previous;
    let lease=await this.claim(ref,owner);
    try{
      let result,initial=false;
      if(lease.status==='queued'){
        lease=await this.begin(lease);
        initial=true;
        result=await submit(ref.requestId);
      }
      for(;;){
        if(!initial){
          lease=await this.renew(lease);
          result=await lookup(ref.requestId);
        }
        if(result?.jobId!==ref.requestId&&(!initial||result?.jobId!=null))throw Error('Dispatch job mismatch');
        if(result?.status==='cancelled'&&result.jobId===ref.requestId&&result.workerStopped!==false){
          if(lease.threadId&&result.threadId&&lease.threadId!==result.threadId)throw Error('Dispatch thread mismatch');
          return await this.write(lease,['sending','submitted'],()=>({status:'stopped',cancelConfirmed:true,
            jobId:ref.requestId,threadId:result.threadId??lease.threadId}));
        }
        if(!['running','answered','failed'].includes(result?.status))throw Error('派发结果未确认，已暂停，禁止重复发送');
        const threadId=result.threadId??lease.threadId;
        if(lease.threadId!==null&&lease.threadId!==threadId)throw Error('Dispatch thread mismatch');
        if(lease.status==='sending'&&valid(threadId))
          lease=await this.ack(lease,{...ref,jobId:ref.requestId,threadId});
        if(result.status==='running'){initial=false;continue;}
        if(lease.status!=='submitted')throw Error('派发会话未确认，请按原请求号核对宿主回执和会话，禁止重复发送');
        const summary=result.status==='answered'?result.answer:result.error;
        if(result.status==='answered'&&(result.error||typeof summary!=='string'||!summary.trim()))throw Error('实现者未给出有效摘要');
        return await this.finish(lease,{...ref,threadId,jobId:ref.requestId,status:result.status,observedModel:result.observedModel,summary});
      }
    }catch(error){
      // Relinquish only our own generation. The next owner may reconcile an
      // uncertain submission immediately but may never submit it again.
      await this.transaction(ref,(row,now)=>row?.generation===lease.generation&&row.owner===owner&&
        !terminal.has(row.status)?{...row,owner:null,expiresAt:now}:row);
      throw error;
    }
  }
  stop(ref){return this.transaction(ref,(row,now,input)=>{
    if(row&&terminal.has(row.status))return row;
    return {...(row??{...input,schema:1,requestedThreadId:input.threadId}),generation:(row?.generation??0)+1,
      status:'stopped',owner:null,expiresAt:now};
  });}
}
