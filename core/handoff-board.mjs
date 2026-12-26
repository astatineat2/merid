import {readFile,appendFile,mkdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {safeId,withLock} from './task-store.mjs';
import {redactData} from './redactor.mjs';
export async function readLog(path){
  let text;try{text=await readFile(path,'utf8');}catch(e){if(e.code==='ENOENT')return [];throw e;}
  if(text && !text.endsWith('\n'))throw Error('Incomplete JSONL tail; reconcile before appending');
  return text.split('\n').filter(x=>x.trim()).map(x=>JSON.parse(x));
}
export async function appendRecord(path,row){await mkdir(dirname(path),{recursive:true});await appendFile(path,JSON.stringify(row)+'\n',{mode:0o600,flush:true});}
const fields=['goal','decisions_and_rejections','anchors','blockers','next_action'];
export class HandoffBoard {
  constructor(home){this.path=join(home,'handoff-board.jsonl');}
  async change(fn){return withLock(this.path+'.lock',async()=>{const rows=await readLog(this.path);const card=redactData(fn(rows));await appendRecord(this.path,card);return card;});}
  publish(data,{id=randomUUID(),codexThreadId=null,actor='controller'}={}){return this.change(rows=>{
    safeId(id);if(rows.some(r=>r.id===id))throw Error('Duplicate card');
    const card={};for(const k of fields){if(!(typeof data[k]==='string'||Array.isArray(data[k])))throw Error(`Missing field: ${k}`);card[k]=data[k];}
    return {...card,id,codexThreadId,status:'ready_for_handoff',recent_activity:{actor,at:new Date().toISOString()}};
  });}
  move(id,actor,status){return this.change(rows=>{
    const card=rows.findLast(r=>r.id===id);if(!actor||!(status==='claimed'&&card?.status==='ready_for_handoff'||status==='completed'&&card?.status==='claimed'&&card.recent_activity.actor===actor))throw Error('Invalid handoff transition or actor');
    return {...card,status,recent_activity:{actor,at:new Date().toISOString()}};
  });}
  claim(id,actor){return this.move(id,actor,'claimed');}complete(id,actor){return this.move(id,actor,'completed');}
  list(){return withLock(this.path+'.lock',async()=>[...new Map((await readLog(this.path)).map(r=>[r.id,r])).values()]);}
}
