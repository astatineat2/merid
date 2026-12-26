import {readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {entries,sessionFiles,sessionReader,text} from './session-telemetry.mjs';
import {ccRows,estimate,pricing,usageModel} from './cc-telemetry.mjs';
import {redactData} from './redactor.mjs';
import {inferProjectKey,localPath,optionalRepoPath,projectKey} from './project-settings.mjs';

const DAY=86400000,iso=t=>Number.isFinite(t)?new Date(t).toISOString():null;
const invalid=()=>{throw Object.assign(Error('无效的查询参数'),{status:400})};
function pagination({page=1,pageSize=20}){
 if(!Number.isSafeInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>50)invalid();
 return {page,pageSize};
}
// Use one stable effective page size throughout a result set. Unlike dropping rows
// from an overflowing page, this still lets the caller reach every matching row.
const maxBytes=new WeakMap();
function page(rows,args,budget=62*1024){
 const params=pagination(args);let largest=maxBytes.get(rows);
 if(largest===undefined){largest=1;for(const row of rows)largest=Math.max(largest,Buffer.byteLength(JSON.stringify(row))+1);maxBytes.set(rows,largest)}
 const pageSize=Math.min(params.pageSize,Math.max(1,Math.floor(budget/largest))),offset=(params.page-1)*pageSize;
 return {rows:rows.slice(offset,offset+pageSize),total:rows.length,page:params.page,pageSize};
}
function bounded(data){const result=redactData(data);if(Buffer.byteLength(JSON.stringify(result))>65536)throw Error('分页超出字节限制');return result}
const totals=()=>({totalRequests:0,totalCostUsd:0,unpricedCount:0,realTokens:0,cacheRead:0,input:0,cacheHitRate:0});
function add(t,r){if(r.source==='bridge-ledger'){t.aggregateTokens=(t.aggregateTokens??0)+(r.aggregateTokens??0);if(r.aggregateTokens==null)t.missingUsage=(t.missingUsage??0)+1}t.totalRequests++;if(r.costUsd===null)t.unpricedCount++;else t.totalCostUsd+=r.costUsd;t.realTokens+=r.freshIn+r.cacheWrite+r.out;t.cacheRead+=r.cacheRead;t.input+=r.freshIn+r.cacheRead+r.cacheWrite;t.cacheHitRate=t.input?t.cacheRead/t.input:0}
const terminal=new Set(['answered','completed','succeeded','success','failed','cancelled','canceled','interrupted','noResult','notExecuted','blocked','needsFollowUp','unverified']);
const agentToApp=a=>a==='gemini'?'agy':['agy','codex','claude','dsh'].includes(a)?a:'codex';
function historyItem(r,origin){return {id:text(r.id,80),origin,agent:text(r.agent,20),model:origin==='external'?usageModel(r):usageModel({observedModel:r.observedModel??r.observed_model,requestedModel:r.requestedModel||r.model}),title:text(r.title,80)||'未命名任务',status:text(r.status,30),startedAt:text(r.startedAt,32)||null,endedAt:text(r.endedAt,32)||null,durationMs:Number.isFinite(r.durationMs)?r.durationMs:null,tokens:Number.isFinite(r.tokens)?r.tokens:null,cwd:text(r.cwd,96)||null,threadId:text(r.threadId??r.sessionId,80)||null}}
const projectFields=({projectKey,repoPath,cwd,gitDir})=>({projectKey,repoPath,cwd,gitDir});
async function bridgeEntries(home){const rows=[];if(!home)return rows;
 for(const dir of ['runs','tasks'])for(const d of await entries(join(home,dir))){const ledger=dir==='runs';if(!d.isFile()||!d.name.endsWith(ledger?'.jsonl':'.json')||d.name==='index.json')continue;
 const path=join(home,dir,d.name);try{const body=await readFile(path,'utf8');if(ledger){let start;
 for(const line of body.split('\n').slice(0,-1)){let r;try{r=JSON.parse(line)}catch{continue}if(r.type==='dispatch')start=r;
 if(r.type==='stage'&&r.status)rows.push({item:historyItem({...start,...r,id:r.runId,agent:r.agent??start?.agent??r.slot,startedAt:r.startedAt??start?.at??iso(Date.parse(r.at)-r.durationMs),endedAt:r.at},'bridge'),project:projectFields({...start,...r}),costUsd:typeof r.costUsd==='number'&&Number.isFinite(r.costUsd)?r.costUsd:null,time:Date.parse(r.at)})}
 }else{const r=JSON.parse(body);if(terminal.has(r.status)){const ended=r.endedAt??r.updatedAt??iso((await stat(path)).mtimeMs);rows.push({item:historyItem({...r,agent:r.agent??'codex',endedAt:ended},'bridge'),project:projectFields(r),costUsd:typeof r.costUsd==='number'&&Number.isFinite(r.costUsd)?r.costUsd:null,time:Date.parse(ended)})}}
 }catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e}}
 return rows;
}
export function createTelemetry({home=homedir(),stateHome,configDir,now=Date.now}={}){
 const read=sessionReader(),cache=new Map();
 async function history(a={}){const {includeExternal=true,showExternalTitles=false,agent='all',status}=a;
 if(typeof includeExternal!=='boolean'||typeof showExternalTitles!=='boolean'||!['all','codex','claude','dsh','gemini'].includes(agent)||status!==undefined&&typeof status!=='string')invalid();
 pagination(a);
 const key=await projectKey(optionalRepoPath(a.repoPath));
 const rows=await bridgeEntries(stateHome);
 const externalIds=new Set();
 if(includeExternal&&(!status||status==='外部会话'))for(const app of ['codex','claude'].filter(s=>agent==='all'||agent===s)){
 const since=now()-14*DAY;for(const f of await sessionFiles(home,app,since,100)){const s=await read(app,f,false).catch(()=>null);if(!s||(s.last??s.mtimeMs)<since)continue;
 if(s.id)externalIds.add(s.id);
 rows.push({externalId:s.id,project:{cwd:s.cwd},item:historyItem({id:s.id,threadId:showExternalTitles?s.id:null,agent:app,model:s.model,durationMs:s.last-s.first,tokens:s.tokens,status:'外部会话',title:(showExternalTitles&&s.title)||`外部会话 · ${s.model}`,cwd:showExternalTitles?s.cwd:null,startedAt:iso(s.first),endedAt:iso(s.last??s.mtimeMs)},'external')})}}
 const filtered=[],keys=new Map(),ids=new Set();
 for(const {item:r,project:p,externalId} of rows){
   const matches=(agent==='all'||r.agent===agent)&&(!status||r.status===status);
   // 不符合筛选的桥接记录只在可能遮住同线程外部会话时参与项目归属判断。
   if(externalId&&ids.has(externalId))continue;
   if(!matches&&(!externalIds.has(r.threadId)||ids.has(r.threadId)))continue;
   let known;
   if(key){
     const signature=JSON.stringify(p);
     if(!keys.has(signature)){
       const explicit=[p.projectKey,p.repoPath].find(localPath);
       keys.set(signature,explicit?await projectKey(explicit):await inferProjectKey(p.cwd,p.gitDir));
     }
     known=keys.get(signature);
     if(known&&known!==key)continue;
   }
   ids.add(externalId??r.threadId);
   if(matches)filtered.push(key&&!known?{...r,projectKnown:false}:r);
 }
 filtered.sort((a,b)=>(b.endedAt??'').localeCompare(a.endedAt??''));return bounded(page(filtered,a));}
 async function collect(start,end,app,days,scope){
 const allRows=await ccRows(home,start,end,app),sources=Object.fromEntries(allRows.map(r=>[r.app,'cc-switch'])),prices=await pricing(home,configDir);
 for(const provider of ['codex','claude']){if(sources[provider]||(app!=='all'&&provider!==app))continue;const seen=new Set();
 for(const f of await sessionFiles(home,provider,start)){const s=await read(provider,f,true).catch(e=>{if(['ENOENT','EACCES','EPERM'].includes(e.code))return null;throw e});for(const r of s?.rows??[]){if(r.time<start||r.time>end||r.key&&seen.has(r.key))continue;if(r.key)seen.add(r.key);const {key,...row}=r;allRows.push({...row,source:'jsonl',durationMs:null});sources[provider]='jsonl'}}}
 let rows=allRows,activeSources=sources;
 if(scope==='bridge'){
   const norm=id=>typeof id==='string'&&id?id.replace(/^codex_/,''):null;
   const bEntries=await bridgeEntries(stateHome);
   const session=(agent,id)=>id?agent+':'+norm(id):null;
   const bridgeIds=new Set(bEntries.map(x=>session(agentToApp(x.item.agent),x.item.threadId)).filter(Boolean));
   if(process.env.ANTIGRAVITY_CONVERSATION_ID)bridgeIds.add(session('agy',process.env.ANTIGRAVITY_CONVERSATION_ID));
   const bridgeTimes=bEntries.map(x=>x.time).filter(Number.isFinite);
   const agySpans=new Map();
   for(const r of allRows){
     if(r.app!=='agy'||!r.sessionId)continue;
     const s=agySpans.get(r.sessionId)??{min:r.time,max:r.time};
     if(r.time<s.min)s.min=r.time;if(r.time>s.max)s.max=r.time;
     agySpans.set(r.sessionId,s);
   }
   const hostAgyIds=new Set();
   for(const [sid,{min,max}] of agySpans){
     if(bridgeIds.has(session('agy',sid))||bridgeTimes.some(t=>t>=min-300000&&t<=max+300000))hostAgyIds.add(sid);
   }
   const matchedIds=new Set();
   rows=[]; activeSources={};
   for(const r of allRows){
     const nid=session(r.app,r.sessionId);
     if(nid&&bridgeIds.has(nid)){matchedIds.add(nid);rows.push(r);activeSources[r.app]=r.source}
     else if(r.app==='agy'&&r.sessionId&&hostAgyIds.has(r.sessionId)){rows.push(r);activeSources.agy=r.source}
   }
   for(const {item,costUsd,time} of bEntries){
     if(!Number.isFinite(time)||time<start||time>end)continue;
     const nid=session(agentToApp(item.agent),item.threadId);
     if(nid&&matchedIds.has(nid))continue;
     const mapped=agentToApp(item.agent);
     if(app!=='all'&&mapped!==app)continue;
     rows.push({time,app:mapped,source:'bridge-ledger',model:item.model,aggregateTokens:item.tokens,freshIn:0,cacheRead:0,cacheWrite:0,out:0,durationMs:item.durationMs,costUsd});
     if(!activeSources[mapped])activeSources[mapped]='bridge-ledger';
   }
 }
 const span=days===1?DAY/24:DAY,buckets=Array.from({length:days===1?24:days},(_,i)=>({time:iso(start+i*span),realTokens:0})),models=new Map(),summary=totals();
 rows.sort((a,b)=>b.time-a.time);
 const cleanRows=rows.map(raw=>{
   const {sessionId,...r}=raw;
   if(r.model==='未知')r.model='未归属';
   if(r.source!=='bridge-ledger'&&!r.model.endsWith('（请求）'))r.costUsd??=estimate(r,prices);add(summary,r);
   if(!models.has(r.model))models.set(r.model,{model:r.model,...totals()});
   add(models.get(r.model),r);
   const idx=Math.min(buckets.length-1,Math.max(0,Math.floor((r.time-start)/span)));
   buckets[idx].realTokens+=r.freshIn+r.cacheWrite+r.out;
   r.time=iso(r.time);
   return r;
 });
 return {summary,buckets,rows:cleanRows,models:[...models.values()].sort((a,b)=>b.realTokens-a.realTokens),sources:activeSources,syncedAt:iso(end)};
 }
 async function usage(a={}){const end=now(),{range='today',app='all',scope='all',tzOffsetMinutes=new Date(end).getTimezoneOffset()}=a,days={today:1,'7d':7,'30d':30}[range];if(![1,7,30].includes(days)||!['all','agy','codex','claude','dsh'].includes(app)||!['all','bridge'].includes(scope)||!Number.isInteger(tzOffsetMinutes)||Math.abs(tzOffsetMinutes)>840)invalid();
 pagination(a);const shift=tzOffsetMinutes*60000,start=Math.floor((end-shift)/DAY)*DAY+shift-(days-1)*DAY,key=JSON.stringify([start,range,app,scope]);
 for(const [k,v] of cache)if(end-v.at>=15000)cache.delete(k);if(!cache.has(key)){if(cache.size>=32)cache.delete(cache.keys().next().value);cache.set(key,{at:end,value:collect(start,end,app,days,scope)})}
 let data;try{data=await cache.get(key).value}catch(e){cache.delete(key);throw e}const {summary,buckets,sources,syncedAt,rows,models}=data;
 const byModel=page(models,a,24*1024);
 return bounded({...summary,scope,buckets,sources,syncedAt,...page(rows,a,32*1024),byModel:byModel.rows,modelPageSize:byModel.pageSize,modelCount:models.length});}
 return {history,usage};
}
