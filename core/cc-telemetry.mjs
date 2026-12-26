import {readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {text,number} from './session-telemetry.mjs';

const defaults={ 'gpt-4o-mini':{inputCostPerMillion:0.15,outputCostPerMillion:0.60,cacheReadCostPerMillion:0.075} };
export async function pricing(home,configDir){const prices=new Map(Object.entries(defaults));
 for(const dir of [join(home,'.cc-switch'),configDir].filter(Boolean)){try{const p=JSON.parse(await readFile(join(dir,'model-pricing.json'),'utf8')),rows=p.models??p;
 for(const [id,v] of Object.entries(rows))if(v&&typeof v==='object')prices.set(v.modelId??id,v);
 }catch{/* Optional offline price catalog. */}}return prices;
}
export function estimate(r,prices){const p=prices.get(r.model);if(!p)return null;let cost=0;
 for(const [key,rate] of [['freshIn','input'],['out','output'],['cacheRead','cacheRead'],['cacheWrite','cacheCreation']]){
 if(!r[key])continue;const v=p[rate+'CostPerMillion'];if(v==null||v===''||!Number.isFinite(+v)||+v<0)return null;cost+=r[key]*v/1e6;
 }return cost;
}
const exists=async p=>{try{await stat(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
async function withCcSwitchDb(home,query,empty){
 const file=join(home,'.cc-switch','cc-switch.db'),wal=file+'-wal',shm=file+'-shm';let db;
 try{const {DatabaseSync}=await import('node:sqlite');
 if(!(await exists(file)))return empty;
 const hasWal=await exists(wal),hasShm=hasWal&&(await exists(shm));
 // Never copy the DB (which holds provider credentials) to temp storage, and never create sidecars.
 // In live WAL mode (-wal + -shm already present), open read-only directly; in rollback mode, open immutable.
 if(hasWal&&!hasShm)return empty;
 db=hasWal?new DatabaseSync(file,{readOnly:true}):new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true});
  db.exec('PRAGMA busy_timeout=1000');return query(db);
 }catch{return empty}finally{db?.close()}
}
export async function ccRows(home,start,end,app){
 return withCcSwitchDb(home,db=>{
 const cols=new Set(db.prepare('PRAGMA table_info(proxy_request_logs)').all().map(c=>c.name));
 if(!['app_type','created_at','model','input_tokens','output_tokens'].every(c=>cols.has(c)))return [];
 const optional=['actual_model','observed_model','request_model','requested_model','cache_read_tokens','cache_creation_tokens','total_cost_usd','duration_ms','latency_ms','input_token_semantics','session_id'];
 const query=`SELECT app_type,created_at,model,input_tokens,output_tokens,${optional.map(k=>cols.has(k)?k:`NULL AS ${k}`).join(',')} FROM proxy_request_logs WHERE created_at BETWEEN ? AND ? ${app==='all'?'':'AND app_type=?'}`;
 const rows=[];for(const r of db.prepare(query).iterate(Math.ceil(start/1000),Math.floor(end/1000),...(app==='all'?[]:[app]))){
 if(!['agy','codex','claude','dsh'].includes(r.app_type))continue;const cacheRead=number(r.cache_read_tokens),cacheWrite=number(r.cache_creation_tokens);
 const sem=r.input_token_semantics==null?null:Number(r.input_token_semantics);
 const subtract=sem===0?cacheRead+cacheWrite:sem===1?cacheRead:sem===2?0:(r.app_type==='codex'?cacheRead:0);
 rows.push({time:r.created_at*1000,app:r.app_type,source:'cc-switch',sessionId:text(r.session_id,160)||null,model:usageModel(r),freshIn:Math.max(0,number(r.input_tokens)-subtract),cacheRead,cacheWrite,out:number(r.output_tokens),durationMs:r.duration_ms==null&&r.latency_ms==null?null:number(r.duration_ms??r.latency_ms),costUsd:number(r.total_cost_usd)||null});
 }return rows;
 },[]);
}

export function usageModel(r){
 const pick=(...values)=>values.map(v=>text(v,64)).find(v=>v&&!/^(auto|default|unknown|未知|未归属|n\/a|-)$/i.test(v));
 const seen=pick(r.observedModel,r.observed_model,r.actual_model,r.model);
 const requested=pick(r.request_model,r.requested_model,r.requestedModel);
 return seen||(requested?requested+'（请求）':'未归属');
}

const emptyModels = () => ({codex:[],claude:[],dsh:[],gemini:[]});

// Collapse repeated calls in SQLite. Only model identifiers, status, and time
// leave the query; the catalog validates the identifiers before using them.
export async function readRecentModelCalls(home,{now=Date.now(),days=30}={},visit){
 return withCcSwitchDb(home,db=>{
   const cols=new Set(db.prepare('PRAGMA table_info(proxy_request_logs)').all().map(c=>c.name));
   const requested=['request_model','requested_model'].find(col=>cols.has(col))??'NULL';
   const observed=['observed_model','actual_model','model'].find(col=>cols.has(col))??'NULL';
   if(!cols.has('app_type')||!cols.has('created_at')||(requested==='NULL'&&observed==='NULL'))return;
   const status=cols.has('status_code')?`CASE
     WHEN CAST(status_code AS TEXT) GLOB '2[0-9][0-9]' THEN 'success'
     WHEN CAST(status_code AS TEXT) GLOB '[45][0-9][0-9]' THEN 'failure'
     ELSE 'unknown' END`:"'unknown'";
   const rows=db.prepare(`SELECT app_type, ${requested} AS requested_id, ${observed} AS observed_id,
       ${status} AS call_status, MAX(created_at) AS last_at
     FROM proxy_request_logs WHERE created_at BETWEEN ? AND ?
       AND app_type IN ('agy','gemini','codex','claude','dsh')
       AND (${requested} IS NOT NULL OR ${observed} IS NOT NULL)
     GROUP BY app_type, requested_id, observed_id, call_status
     ORDER BY last_at DESC, call_status, requested_id, observed_id`)
     .iterate(Math.ceil((now-days*86400000)/1000),Math.floor(now/1000));
   for(const row of rows)visit(row.app_type==='agy'?'gemini':row.app_type,{
     at:row.last_at*1000,requestedModel:row.requested_id,observedModel:row.observed_id,
     status:row.call_status,source:'cc-switch',
   });
 },undefined);
}

export async function recentModels(home,{days=30,limitPerApp=20,now=Date.now()}={}){
 return withCcSwitchDb(home,db=>{
   const result=emptyModels();
   const cols=new Set(db.prepare('PRAGMA table_info(proxy_request_logs)').all().map(c=>c.name));
   const okFilter=cols.has('status_code')?' AND (status_code IS NULL OR (status_code >= 200 AND status_code < 400))':'';
   const rows=db.prepare(`SELECT app_type, model, MAX(created_at) AS last_at, COUNT(*) AS cnt
     FROM proxy_request_logs WHERE created_at BETWEEN ? AND ? AND model IS NOT NULL AND TRIM(model) != ''${okFilter}
     GROUP BY app_type, model ORDER BY last_at DESC`).iterate(Math.ceil((now-days*86400000)/1000),Math.floor(now/1000));
   for(const {app_type,model} of rows){
     const agent=app_type==='agy'?'gemini':app_type;
     if(!Object.hasOwn(result,agent)||typeof model!=='string')continue;
     const ids=result[agent],id=model.trim();
     if(id && ids.length<limitPerApp && !ids.includes(id))ids.push(id);
   }
   return result;
 },emptyModels());
}

export async function catalogModels(home,{limit=500}={}) {
  return withCcSwitchDb(home,db=>{
    const result=emptyModels();
    const columns=new Set(db.prepare('PRAGMA table_info(model_pricing)').all().map(c=>c.name));
    const col=['model_id','model'].find(name=>columns.has(name));
    if (!col || !Number.isSafeInteger(limit) || limit<=0) return result;
    // Filter supported vendor prefixes in SQL before LIMIT so unsupported models never starve results.
    // Intentionally omit gemini-* from model_pricing: Google AI Studio IDs are not guaranteed for Antigravity CLI.
    const vendorClauses=[
      ['claude',`LOWER(TRIM(${col})) LIKE 'claude-%'`],
      ['codex',`(LOWER(TRIM(${col})) LIKE 'gpt-%' OR LOWER(TRIM(${col})) GLOB 'o[0-9]*')`],
      ['dsh',`LOWER(TRIM(${col})) LIKE 'deepseek-%'`],
    ];
    for (const [agent,clause] of vendorClauses) {
      const rows=db.prepare(`SELECT DISTINCT TRIM(${col}) AS model FROM model_pricing WHERE ${col} IS NOT NULL AND TRIM(${col}) != '' AND ${clause} ORDER BY model LIMIT ?`).iterate(limit);
      for (const {model} of rows) {
        if (typeof model === 'string' && model) result[agent].push(model);
      }
    }
    return result;
  },emptyModels());
}

// Match an explicitly confirmed single-request receipt, never a time interval or session total.
export async function ccBudgetReceipt(home,requestId){
  return withCcSwitchDb(home,db=>{
    const rows=db.prepare(`SELECT total_cost_usd,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,
      created_at,model,request_model,cost_multiplier,pricing_model FROM proxy_request_logs WHERE request_id=? LIMIT 2`).all(requestId);
    if(rows.length!==1)return null;
    const r=rows[0];
    if(!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(String(r.total_cost_usd))||!Number.isFinite(+r.total_cost_usd))return null;
    return {amount:+r.total_cost_usd,usage:{source:'cc-switch',basis:'cc_usd',at:r.created_at*1000,
      model:r.model,requestModel:r.request_model,input:r.input_tokens,output:r.output_tokens,
      cacheRead:r.cache_read_tokens,cacheWrite:r.cache_creation_tokens,multiplier:r.cost_multiplier,
      pricingModel:r.pricing_model,priceVersion:null}};
  },null);
}
