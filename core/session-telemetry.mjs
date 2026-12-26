import {open,readdir,stat} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {redact} from './redactor.mjs';

export const text=(v,n=100)=>redact(typeof v==='string'?v:'').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,n);
export const number=v=>Number.isFinite(+v)&&+v>=0?+v:0;
export async function entries(dir){try{return await readdir(dir,{withFileTypes:true})}catch(e){if(['ENOENT','EACCES','EPERM','ENOTDIR'].includes(e.code))return [];throw e}}
export async function sessionFiles(home,app,since,limit=Infinity){
 const root=app==='codex'?join(home,'.codex','sessions'):join(home,'.claude','projects');const files=[];let remaining=Number.isFinite(limit)?12000:Infinity;
 async function walk(dir){for(const d of (await entries(dir)).sort((a,b)=>b.name.localeCompare(a.name))){
   if(--remaining<0)return;
   const path=join(dir,d.name);if(d.isDirectory())await walk(path);
   else if(d.isFile()&&d.name.endsWith('.jsonl')){const s=await stat(path).catch(()=>null);if(s&&s.mtimeMs>=since)files.push({path,mtimeMs:s.mtimeMs,size:s.size,ino:s.ino})}
 }}await walk(root);return files.sort((a,b)=>b.mtimeMs-a.mtimeMs).slice(0,limit);
}
// Stream complete frames only. A partial last record is retried at its original byte offset.
async function frames(file,start,end,visit,skipFirst=false){
 if(end<=start)return start;const h=await open(file,'r');let offset=start,parts=[],length=0;
 try{for await(const block of h.createReadStream({start,end:end-1,autoClose:false})){let pos=0;
   while(pos<block.length){const nl=block.indexOf(10,pos),piece=block.subarray(pos,nl<0?block.length:nl);length+=piece.length;
     if(!skipFirst&&length<=8*1024*1024)parts.push(piece);
     if(nl<0)break;
     if(!skipFirst&&length<=8*1024*1024){let obj;try{obj=JSON.parse(Buffer.concat(parts,length).toString())}catch{}if(obj)visit(obj)}
     offset+=length+1;length=0;parts=[];skipFirst=false;pos=nl+1;
   }
 }}finally{await h.close()}return offset;
}
function consume(app,s,e,usage){
 const p=e.payload??{},time=Date.parse(e.timestamp),msg=e.message??{};
 if(Number.isFinite(time)){s.first??=time;s.last=time}
 if(app==='codex'){
   if(e.type==='session_meta'){s.id=text(p.id,160)||s.id;s.cwd=text(p.cwd,240)}
   if(e.type==='turn_context'&&p.model)s.model=text(p.model);
   if(!s.title&&p.role==='user'&&Array.isArray(p.content)){const title=text(p.content.find(x=>x?.text)?.text,80);if(!/^<(?:environment_context|permissions instructions)/i.test(title))s.title=title}
   if(e.type==='event_msg'&&p.type==='user_message'&&!s.title)s.title=text(p.message,80);
   if(e.type!=='event_msg'||p.type!=='token_count')return;
   const u=p.info?.total_token_usage;if(!u)return;
   const curr=[number(u.input_tokens),number(u.cached_input_tokens),number(u.output_tokens)];
   const total=number(u.total_tokens??curr[0]+curr[2]);s.tokens=total;
   if(!usage||s.total===total||!Number.isFinite(time))return;
   const reset=s.total!==undefined&&total<s.total;
   const delta=curr.map((v,i)=>Math.max(0,v-(reset?0:s.prev[i])));s.prev=curr;s.total=total;
   if(!delta.some(Boolean))return;
   s.rows.push({time,app,sessionId:s.id,model:s.model,freshIn:Math.max(0,delta[0]-delta[1]),cacheRead:delta[1],cacheWrite:0,out:delta[2]});
 }else{
   s.id=text(e.sessionId,160)||s.id;s.cwd=text(e.cwd,240)||s.cwd;
   if(e.type==='user'&&!s.title)s.title=text(Array.isArray(msg.content)?msg.content.find(x=>x?.type==='text')?.text:msg.content,80);
   if(msg.model)s.model=text(msg.model);const u=msg.usage;
   if(!usage||e.type!=='assistant'||!u||!Number.isFinite(time))return;
   const key=msg.id?JSON.stringify([msg.id,e.requestId??'']):null;
   s.rows.push({key,time,app,sessionId:s.id,model:s.model,freshIn:number(u.input_tokens),cacheRead:number(u.cache_read_input_tokens),cacheWrite:number(u.cache_creation_input_tokens),out:number(u.output_tokens)});
 }
}
export function sessionReader(){
 const cache=new Map(),pending=new Map();
 async function load(key,app,f,usage){
 const old=cache.get(key);
 if(old?.size===f.size&&old.mtimeMs===f.mtimeMs&&old.ino===f.ino)return old;
 let s=usage&&old&&old.ino===f.ino&&old.size<f.size?{...old,rows:old.rows.slice()}:{id:basename(f.path,'.jsonl'),model:'未知',offset:0,prev:[0,0,0],rows:[]};
 const visit=e=>consume(app,s,e,usage),header=512*1024;
 if(usage||f.size<=header*3)s.offset=await frames(f.path,s.offset,f.size,visit);
 else{await frames(f.path,0,header,visit);await frames(f.path,f.size-header,f.size,visit,true)}
 Object.assign(s,f);cache.delete(key);cache.set(key,s);if(cache.size>512)cache.delete(cache.keys().next().value);return s;
 }
 // Different range/app queries can miss the report cache simultaneously. Coalesce
 // reads of the same file generation so an appended delta is never applied twice.
 return async(app,f,usage)=>{
   const key=`${usage}:${f.path}`,generation=JSON.stringify([key,f.ino,f.mtimeMs,f.size]);
   if(!pending.has(generation))pending.set(generation,load(key,app,f,usage).finally(()=>pending.delete(generation)));
   return pending.get(generation);
 };
}
