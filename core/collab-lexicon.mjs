import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readJson,atomicJson,withLock} from './task-store.mjs';
import {redact} from './redactor.mjs';

export const PINNED_WORDS=Object.freeze(['不可逆','安全边界']);
export const BUILTIN_WORDS=Object.freeze(['架构','选型','跨模块','重构','迁移','权限','不可逆','安全边界','architecture','migration','refactor']);
export const CANDIDATE_TECH_WORDS=Object.freeze(['分布式','高并发','微服务','幂等','事务','一致性','缓存','消息队列','索引','分库分表','限流','熔断','降级','鉴权','加密','签名','隔离','沙箱','并发','竞态','死锁','状态机','协议','网关','负载均衡','多端同步','离线优先','灰度','回滚','热更新','插件化','解耦','抽象','接口设计','数据结构','存储模型','性能优化','内存泄漏','链路追踪','可观测性','容器化','部署架构','零停机','多租户','审计日志','合规','版本兼容','向后兼容','数据迁移','schema','graphql','grpc','websocket','oauth','jwt','rbac','crdt','cqrs','saga','sqlite','postgres','redis','kafka','docker','kubernetes','ci/cd','ssr','wasm','monorepo','worktree','mcp']);
const caps={muted:32,learned:48}, day=86400000;
const key=w=>w.trim().toLowerCase();
const pinned=new Set(PINNED_WORDS), builtin=new Set(BUILTIN_WORDS);
const stop=new Set('OK NO YES TODO WIP FYI URL ID UI UX AI OS AM PM UTC PR JSON HTML CSS REDACTED THE AND FOR BUT NOT YOU THIS THAT WITH FROM PLEASE THANKS'.toLowerCase().split(' '));
const valid=w=>typeof w==='string' && !!w.trim() && [...w.trim()].length<=32 && !/\p{Cc}/u.test(w);
const error=(message,status=400)=>Object.assign(new Error(message),{status});
const escapeRegExp=w=>w.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
const stemPatterns=Object.assign(Object.create(null),{refactor:'refactor(?:s|ed|ing)?',migration:'migrations?',architecture:'architectur(?:e|es|al)'});
function matches(text,word){
  if(!/^[\x20-\x7e]+$/.test(word))return text.toLowerCase().includes(key(word));
  const pat=stemPatterns[key(word)]??escapeRegExp(word);
  return new RegExp('(?<![A-Za-z0-9_])'+pat+'(?![A-Za-z0-9_])','i').test(text);
}
function unique(words){
  const map=new Map();
  for(const word of words)if(valid(word)&&!map.has(key(word)))map.set(key(word),word.trim());
  return [...map.values()];
}
export function extractCuratedCandidates(text){
  if(typeof text!=='string')return [];
  text=redact(text);
  return unique(CANDIDATE_TECH_WORDS.filter(w=>matches(text,w))).slice(0,16);
}
export function extractCandidateWords(text){
  if(typeof text!=='string')return [];
  text=redact(text);
  const words=CANDIDATE_TECH_WORDS.filter(w=>matches(text,w));
  for(const [w] of text.matchAll(/[A-Za-z0-9]+(?:[-_/][A-Za-z0-9]+)*/g)){
    if(w.length<3||w.length>24||stop.has(key(w))||!/[a-z]/i.test(w))continue;
    if(/[a-z][A-Z]|\d|[-_/]/.test(w)||/^[A-Z]{2,6}$/.test(w))words.push(w);
  }
  return unique(words).slice(0,16);
}
const active=list=>unique((list??[]).filter(x=>x?.enabled!==false).map(x=>x?.word));
export function matchLexiconWords(text,lexicon){
  const muted=new Set(active(lexicon?.muted).map(key).filter(k=>!pinned.has(k)));
  const pinnedMatches=PINNED_WORDS.filter(w=>matches(text,w));
  const builtinMatches=BUILTIN_WORDS.filter(w=>!pinned.has(w)&&!muted.has(w)&&matches(text,w));
  const learnedMatches=active(lexicon?.learned).filter(w=>!builtin.has(key(w))&&!muted.has(key(w))&&matches(text,w));
  return {pinnedMatches,builtinMatches,learnedMatches,allMatches:[...pinnedMatches,...builtinMatches,...learnedMatches]};
}
const file=home=>join(home,'collab-lexicon.json');
async function load(home){
  const raw=await readJson(file(home),{});
  const rawStats=raw&&typeof raw.stats==='object'&&!Array.isArray(raw.stats)?raw.stats:null;
  const data={version:1,stats:Object.assign(Object.create(null),rawStats)};
  for(const list of Object.keys(caps)){
    const entries=new Map();
    for(const x of Array.isArray(raw[list])?raw[list]:[]){
      if(!valid(x?.word)||!['auto','manual'].includes(x.source)||(list==='muted'&&pinned.has(key(x.word))))continue;
      entries.set(key(x.word),{word:x.word.trim(),source:x.source,enabled:x.enabled!==false,at:Number.isFinite(x.at)?x.at:0});
    }
    data[list]=[...entries.values()].slice(0,caps[list]);
  }
  return data;
}
const NON_PINNED_BUILTINS=Object.freeze(BUILTIN_WORDS.filter(w=>!pinned.has(w)));
const view=({muted,learned})=>({version:1,pinned:[...PINNED_WORDS],builtins:[...NON_PINNED_BUILTINS],muted,learned});
export const readLexicon=async home=>view(await load(home));
function change(home,fn){
  const p=file(home);
  return withLock(p+'.lock',async()=>{const data=await load(home);const result=fn(data);await atomicJson(p,data);return result;});
}
const find=(list,word)=>list.find(x=>key(x.word)===key(word));
function add(data,list,word,source,at){
  const entries=data[list],entry={word,source,enabled:true,at},existing=find(entries,word);
  if(existing){if(source==='auto')return false;Object.assign(existing,entry);return true;}
  if(entries.length>=caps[list]){
    const oldest=entries.reduce((best,x)=>x.source==='auto'&&(!best||x.at<best.at)?x:best,null);
    if(!oldest){if(source==='auto')return false;throw error('列表已满，不能自动移除手动词条');}
    entries.splice(entries.indexOf(oldest),1);
  }
  entries.push(entry);return true;
}
export async function updateLexicon(home,{list,op,word,now=Date.now()}){
  if(!['muted','learned'].includes(list)||!['add','remove','toggle'].includes(op)||!valid(word))throw error('无效词条操作');
  word=word.trim();
  if(list==='muted'&&op==='add'&&pinned.has(key(word)))throw error('固定词条不能静音');
  return change(home,data=>{
    const entry=find(data[list],word);
    if(op==='add'){
      if(list==='learned'&&builtin.has(key(word))){
        // Built-in keywords live in builtins; adding one restores it if muted without duplicating into learned.
        if(!pinned.has(key(word))){
          data.muted=data.muted.filter(x=>key(x.word)!==key(word));
          delete data.stats[key(word)];
        }
      }else{
        add(data,list,word,'manual',now);
        const other=find(data[list==='muted'?'learned':'muted'],word);if(other)other.enabled=false;
      }
    }else if(op==='remove'){
      data[list]=data[list].filter(x=>x!==entry);delete data.stats[key(word)];
      if(list==='muted'&&entry&&entry.enabled!==false){
        const other=find(data.learned,word);if(other&&other.enabled===false){other.enabled=true;other.at=now;}
      }
    }else{
      if(!entry)throw error('未找到词条',404);
      entry.enabled=!entry.enabled;entry.at=now;
    }
    return view(data);
  });
}
export async function resetLexicon(home,{includeManual=false}={}){
  if(typeof includeManual!=='boolean')throw error('includeManual 必须为布尔值');
  return change(home,data=>{
    data.stats={};
    for(const list of Object.keys(caps))data[list]=includeManual?[]:data[list].filter(x=>x.source==='manual');
    return view(data);
  });
}
function prune(stats,now){
  for(const [k,s] of Object.entries(stats))if(!Number.isFinite(s?.lastAt)||now-s.lastAt>30*day)delete stats[k];
  const oldest=Object.keys(stats).sort((a,b)=>stats[a].lastAt-stats[b].lastAt);
  for(const k of oldest.slice(0,-200))delete stats[k];
}
const remember=(convs,id)=>[...(Array.isArray(convs)?convs:[]).filter(x=>x!==id),id].slice(-16);
export function recordLexiconFeedback(home,{decision,matchedWords=[],candidateWords=null,userText='',conversationId='default',now=Date.now()}){
  const convHash=createHash('sha256').update(String(conversationId)).digest('hex').slice(0,16);
  const candidates=Array.isArray(candidateWords)?unique(candidateWords).slice(0,16):extractCandidateWords(userText);
  return change(home,data=>{
    const {stats}=data,autoMuted=[],autoLearned=[];
    prune(stats,now);
    const stat=w=>stats[key(w)]??={dismissStreak:0,dismissTotal:0,dismissConvs:[],acceptTotal:0,acceptConvs:[],lastAt:now};
    if(decision==='w0'){
      const matchedKeys=new Set();
      for(const w of unique(matchedWords)){
        matchedKeys.add(key(w));
        if(pinned.has(key(w)))continue;
        const s=stat(w);
        if(!s.dismissStreak){s.firstDismissAt=now;s.dismissConvs=[];}
        s.dismissStreak++;s.dismissTotal++;s.lastAt=s.lastDismissAt=now;s.dismissConvs=remember(s.dismissConvs,convHash);
        if(s.dismissStreak>=3&&s.dismissConvs.length>=2&&now-s.firstDismissAt>=day&&add(data,'muted',w,'auto',now))autoMuted.push(w);
      }
      for(const w of candidates){
        const k=key(w);
        if(matchedKeys.has(k)||builtin.has(k)||pinned.has(k))continue;
        const s=stat(w);s.dismissTotal++;s.lastAt=now;
      }
    }else if(['w1','w2','accept'].includes(decision)){
      for(const w of unique(matchedWords)){const s=stats[key(w)];if(s){s.dismissStreak=0;s.lastAt=now;}}
      for(const w of candidates){
        if(builtin.has(key(w))||find(data.muted,w)?.enabled)continue;
        const s=stat(w);s.acceptTotal++;s.lastAt=now;s.acceptConvs=remember(s.acceptConvs,convHash);
        if(s.acceptTotal>=3&&s.acceptConvs.length>=2&&s.acceptTotal>=2*s.dismissTotal&&add(data,'learned',w,'auto',now))autoLearned.push(w);
      }
    }
    prune(stats,now);
    return {pinned:[...PINNED_WORDS],muted:data.muted,learned:data.learned,autoMuted,autoLearned};
  });
}
