// 派发回执落盘。服务重启后仍能凭任务编号取回原文，或明确说明状态未知。
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {atomicJson,readJson,safeId,withLock} from './task-store.mjs';
import {redact} from './redactor.mjs';
import {isProcessAlive} from './worker-guard.mjs';
import {classifyFailure} from './failover-policy.mjs';

const terminal=new Set(['answered','failed','cancelled','noResult','unknownSubmission']);
// blocked 也用于“正在确认停止”的过渡状态，带正文时才算最终答复。
const isFinal=r=>terminal.has(r.status)||['blocked','notExecuted'].includes(r.status)&&typeof r.answer==='string';
export const lockMismatch=(r,model)=>Boolean(model&&r?.status==='answered'&&r.observedModel&&r.observedModel!==model);
export const lockError='实际模型与锁定型号不匹配，未重新派发';
// 落盘前统一判断，避免重启后把未知当失败，或把型号不符当成功。
function normalize(r,model){
  if(lockMismatch(r,model))return {...r,status:'failed',error:lockError};
  if(r.notSent)return r;
  if(r.unknownSubmission||r.status==='failed'&&classifyFailure(r).ambiguousStop)return {...r,status:'unknownSubmission'};
  return r;
}
export const describeMaterial=(text,extra={})=>({chars:text.length,sha256:createHash('sha256').update(text).digest('hex'),...extra});
export class DispatchReceipts {
  constructor(home,{alive=isProcessAlive,now=Date.now}={}){this.dir=join(home,'dispatch-receipts');this.alive=alive;this.now=now;this.launching=new Set();}
  file(id){return join(this.dir,safeId(id)+'.json');}
  change(id,fn){const file=this.file(id);return withLock(file+'.lock',async()=>{const row=fn(await readJson(file));if(row)await atomicJson(file,row);return row;});}
  // 发送前登记。登记失败就不发送，避免出现查不到的任务。
  open(id,{scope,agent,slot=null,readOnly=false,prompt,material,lockedModel=null}){
    const text=redact(prompt);
    this.launching.add(id);
    return this.change(id,old=>{
      if(old)throw Error('任务编号已登记，请查询原任务');
      return {schema:1,jobId:id,scope,agent,slot,readOnly,state:'submitted',owner:process.pid,submittedAt:this.now(),
        ...(lockedModel?{lockedModel}:{}),
        material:describeMaterial(prompt,{...material,...(text!==prompt?{savedRedacted:true}:{})}),prompt:text};
    }).catch(e=>{this.launching.delete(id);throw e});
  }
  async settle(id,result){
    if(!result?.status)return null;
    const realId=result.jobId??id;
    const row=await this.change(id,old=>{
      if(!old||old.state!=='submitted'&&!(old.state==='unknown'&&typeof result.answer==='string'))return null;
      result=normalize(result,old.lockedModel);
      if(!isFinal(result))return {...old,...(realId!==id?{actualJobId:realId}:{}),status:result.status};
      return {...old,...(realId!==id?{actualJobId:realId}:{}),status:result.status,
        state:result.status==='unknownSubmission'?'unknown':result.notSent?'notSent':'completed',finishedAt:this.now(),
        answer:typeof result.answer==='string'?redact(result.answer):null,error:result.error?redact(result.error):null,
        sessionId:result.sessionId??result.threadId??null,observedModel:result.observedModel??null};
    });
    if(row&&realId!==id)await this.change(realId,old=>old&&old.state!=='submitted'&&typeof row.answer!=='string'?null:{...row,jobId:realId});
    return row;
  }
  // 派发抛错：能确定没发出的记为未发送，其余一律按状态未知处理。
  fail(id,e){
    const notSent=!e?.unknownSubmission&&(e?.notSent===true||e?.name==='NotInstalledError'||e?.code==='BUDGET_DENIED');
    return this.settle(id,{status:notSent?'failed':'unknownSubmission',notSent,error:String(e?.message??e)});
  }
  async find(scope,agent,id){
    const row=await readJson(this.file(id));
    if(!row||row.scope!==scope||row.agent!==agent)return null;
    const base={jobId:id,recovered:true,successVerified:false,sessionId:row.sessionId??null,observedModel:row.observedModel??null};
    if(['completed','notSent'].includes(row.state))
      return {...base,status:row.status,answer:row.answer??undefined,error:row.error??undefined,delivery:delivery(row)};
    if(row.state==='submitted'&&this.launching.has(id))
      return {...base,status:'running',delivery:{...delivery(row),note:'任务正在启动，请稍后用同一编号查询。'}};
    if(row.state==='submitted'&&row.owner!==process.pid&&this.now()-row.submittedAt<86400000&&this.alive(row.owner))
      return {...base,status:'running',delivery:{...delivery(row),note:'任务由另一个经纬服务执行，请稍后用同一编号查询。'}};
    return {...base,status:'unknownSubmission',unknownSubmission:true,retryable:false,
      error:row.error??'执行服务已退出，未收到最终结果。状态未知，未重发，请先核对原会话。',delivery:{...delivery(row),state:'unknown'}};
  }
}
export function delivery(row,started=false){
  return {state:row.state==='submitted'&&started?'started':row.state,material:row.material,submittedAt:row.submittedAt,
    ...(row.finishedAt?{finishedAt:row.finishedAt}:{})};
}
