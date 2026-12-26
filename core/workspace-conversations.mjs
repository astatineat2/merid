import {open,readFile,stat} from 'node:fs/promises';
import {basename,join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {canonicalRepoKey as normKey} from './execution-route.mjs';
import {entries,sessionFiles,sessionReader,text} from './session-telemetry.mjs';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {redact} from './redactor.mjs';

const DAY=86400000;
const SAFE_CONV_ID=/^[a-zA-Z0-9._-]{1,160}$/;
const exists=async p=>{try{await stat(p);return true}catch(e){if(['ENOENT','ENOTDIR'].includes(e.code))return false;throw e}};
const isDir=async p=>{try{return (await stat(p)).isDirectory()}catch{return false}};
const iso=t=>Number.isFinite(t)?new Date(t).toISOString():null;

function parseTime(v){
  if(typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v!=='string'||!v.trim())return 0;
  // SQLite datetime strings from Antigravity look like "2026-12-05 14:36:48.0732658+00:00"
  const normalized=v.trim().replace(' ','T').replace(/(\.\d{3})\d+/,'$1');
  const t=Date.parse(normalized);
  return Number.isFinite(t)?t:0;
}

function uriToLocalPath(raw){
  if(typeof raw!=='string'||!raw.trim())return null;
  const s=raw.trim();
  if(/^file:\/\//i.test(s)){
    try{return resolve(fileURLToPath(s))}catch{return null}
  }
  return resolve(s);
}

function parseWorkspaceUris(raw){
  if(typeof raw!=='string'||!raw.trim())return [];
  try{
    const parsed=JSON.parse(raw);
    if(Array.isArray(parsed))return parsed.map(uriToLocalPath).filter(Boolean);
  }catch{}
  const single=uriToLocalPath(raw);
  return single?[single]:[];
}

async function openReadOnlySqlite(file){
  const wal=file+'-wal',shm=file+'-shm';
  if(!(await exists(file)))return null;
  const hasWal=await exists(wal),hasShm=hasWal&&(await exists(shm));
  if(hasWal&&!hasShm)return null;
  const {DatabaseSync}=await import('node:sqlite');
  const db=hasWal?new DatabaseSync(file,{readOnly:true}):new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true});
  db.exec('PRAGMA busy_timeout=1000');
  return db;
}

export async function readAntigravitySummaries(home=homedir(),limit=40){
  const file=join(home,'.gemini','antigravity','conversation_summaries.db');
  let db;
  try{
    db=await openReadOnlySqlite(file);
    if(!db)return [];
    const cols=new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(c=>c.name));
    if(!['conversation_id','last_modified_time'].every(c=>cols.has(c)))return [];
    const hasSteps=cols.has('step_count'),hasParent=cols.has('parent_conversation_id');
    const where=[hasSteps?'step_count > 0':'1=1',hasParent?"(parent_conversation_id = '' OR parent_conversation_id IS NULL)":'1=1'].join(' AND ');
    const sel=['conversation_id',cols.has('title')?'title':"'' AS title",cols.has('preview')?'preview':"'' AS preview",
      cols.has('workspace_uris')?'workspace_uris':"'' AS workspace_uris",'last_modified_time'].join(',');
    const rows=db.prepare(`SELECT ${sel} FROM conversation_summaries WHERE ${where} ORDER BY last_modified_time DESC LIMIT ?`).all(limit);
    return rows.map(r=>{
      const id=String(r.conversation_id??'').trim();
      if(!SAFE_CONV_ID.test(id))return null;
      const workspaces=parseWorkspaceUris(r.workspace_uris);
      const updatedMs=parseTime(r.last_modified_time);
      const title=text(r.title,90)||text(r.preview,90)||`Antigravity 对话 ${id.slice(0,8)}`;
      return {id,title,workspaces,updatedMs,updatedAt:iso(updatedMs)};
    }).filter(Boolean);
  }catch{return []}finally{db?.close()}
}

async function readBridgeWorktrees(stateHome){
  const out=[];
  if(!stateHome)return out;
  const recent=await readJson(join(stateHome,'recent-worktrees.json'),[]);
  if(Array.isArray(recent)){
    for(const item of recent){
      if(item&&typeof item.path==='string'&&item.path.trim()){
        out.push({path:resolve(item.path),source:'recent',updatedMs:parseTime(item.updatedAt)||Date.now(),title:'最近读取'});
      }
    }
  }
  for(const dir of ['runs','tasks']){
    const ledger=dir==='runs';
    for(const d of await entries(join(stateHome,dir))){
      if(!d.isFile()||!d.name.endsWith(ledger?'.jsonl':'.json')||d.name==='index.json')continue;
      const file=join(stateHome,dir,d.name);
      try{
        const body=await readFile(file,'utf8');
        if(ledger){
          for(const line of body.split('\n').slice(0,-1)){
            let r;try{r=JSON.parse(line)}catch{continue}
            if(typeof r.cwd==='string'&&r.cwd.trim())out.push({path:resolve(r.cwd),source:'bridge',updatedMs:parseTime(r.at),title:text(r.title,60)||'经纬任务'});
          }
        }else{
          const r=JSON.parse(body);
          if(typeof r.cwd==='string'&&r.cwd.trim())out.push({path:resolve(r.cwd),source:'bridge',updatedMs:parseTime(r.endedAt??r.updatedAt),title:text(r.title,60)||'经纬任务'});
        }
      }catch{}
    }
  }
  return out;
}

export async function recordRecentWorktree(stateHome,worktreePath){
  if(!stateHome||typeof worktreePath!=='string'||!worktreePath.trim())return;
  const full=resolve(worktreePath);
  const file=join(stateHome,'recent-worktrees.json');
  await withLock(file+'.lock',async()=>{
    const prev=await readJson(file,[]);
    const list=Array.isArray(prev)?prev.filter(x=>x&&typeof x.path==='string'&&normKey(x.path)!==normKey(full)):[];
    list.unshift({path:full,updatedAt:new Date().toISOString()});
    await atomicJson(file,list.slice(0,12));
  });
}

const SOURCE_LABELS={recent:'最近读取',agy:'Antigravity',bridge:'经纬任务',codex:'Codex',claude:'Claude'};

export async function listRecentWorktrees({home=homedir(),stateHome,maxItems=20,now=Date.now}={}){
  const raw=[];
  const [agyList,bridgeList]=await Promise.all([readAntigravitySummaries(home,40),readBridgeWorktrees(stateHome)]);
  for(const c of agyList){
    for(const ws of c.workspaces)raw.push({path:ws,source:'agy',updatedMs:c.updatedMs,title:c.title});
  }
  raw.push(...bridgeList);

  const read=sessionReader();
  const since=now()-30*DAY;
  for(const app of ['codex','claude']){
    const files=await sessionFiles(home,app,since,25);
    for(const f of files){
      const s=await read(app,f,false).catch(()=>null);
      if(s?.cwd)raw.push({path:resolve(s.cwd),source:app,updatedMs:s.last??s.mtimeMs,title:s.title||''});
    }
  }

  raw.sort((a,b)=>(b.updatedMs||0)-(a.updatedMs||0));
  const byKey=new Map();
  for(const item of raw){
    const key=normKey(item.path);
    const existing=byKey.get(key);
    if(!existing){
      byKey.set(key,{path:item.path,sources:[item.source],updatedMs:item.updatedMs||0,title:item.title});
    }else{
      if(!existing.sources.includes(item.source))existing.sources.push(item.source);
      if((item.updatedMs||0)>existing.updatedMs){existing.updatedMs=item.updatedMs;if(item.title)existing.title=item.title}
    }
  }

  const verified=[];
  for(const entry of byKey.values()){
    if(verified.length>=maxItems)break;
    if(!(await isDir(entry.path)))continue;
    const isGit=await exists(join(entry.path,'.git'));
    const tags=entry.sources.slice(0,2).map(s=>SOURCE_LABELS[s]??s).join(' / ');
    verified.push({
      path:redact(entry.path),
      name:redact(basename(entry.path)||entry.path),
      source:entry.sources[0],
      sourceLabel:tags,
      isGit,
      updatedAt:iso(entry.updatedMs),
    });
  }
  verified.sort((a,b)=>Number(b.isGit)-Number(a.isGit)||(b.updatedAt??'').localeCompare(a.updatedAt??''));
  return verified;
}

async function listAgyConversations(home,limit){
  const summaries=await readAntigravitySummaries(home,limit*2);
  const byId=new Map(summaries.map(s=>[s.id,s]));
  const brainDir=join(home,'.gemini','antigravity','brain');
  const results=[];
  for(const s of summaries){
    const transcript=join(brainDir,s.id,'.system_generated','logs','transcript.jsonl');
    const st=await stat(transcript).catch(()=>null);
    if(!st?.isFile())continue;
    const updatedMs=Math.max(s.updatedMs||0,st.mtimeMs||0);
    results.push({
      key:`agy:${s.id}`,source:'agy',id:s.id,
      title:s.title,
      workspace:s.workspaces[0]?redact(basename(s.workspaces[0])):null,
      updatedMs,updatedAt:iso(updatedMs),
    });
    if(results.length>=limit)break;
  }
  // Fallback when conversation_summaries.db is absent (e.g. isolated test homes or custom setups).
  if(!results.length){
    for(const d of await entries(brainDir)){
      if(!d.isDirectory()||!SAFE_CONV_ID.test(d.name)||byId.has(d.name))continue;
      const transcript=join(brainDir,d.name,'.system_generated','logs','transcript.jsonl');
      const st=await stat(transcript).catch(()=>null);
      if(!st?.isFile())continue;
      results.push({
        key:`agy:${d.name}`,source:'agy',id:d.name,
        title:`Antigravity 对话 ${d.name.slice(0,8)}`,
        workspace:null,
        updatedMs:st.mtimeMs,updatedAt:iso(st.mtimeMs),
      });
    }
    results.sort((a,b)=>(b.updatedMs||0)-(a.updatedMs||0));
  }
  return results.slice(0,limit);
}

export async function listRecentConversations({home=homedir(),limit=20,now=Date.now}={}){
  const read=sessionReader();
  const since=now()-14*DAY;
  const perSource=Math.max(8,Math.ceil(limit*0.8));
  const [agy,codexFiles,claudeFiles]=await Promise.all([
    listAgyConversations(home,perSource),
    sessionFiles(home,'codex',since,perSource),
    sessionFiles(home,'claude',since,perSource),
  ]);
  const items=[...agy];
  for(const [app,files] of [['codex',codexFiles],['claude',claudeFiles]]){
    const seen=new Set();
    for(const f of files){
      const s=await read(app,f,false).catch(()=>null);
      if(!s||!SAFE_CONV_ID.test(s.id)||seen.has(s.id))continue;
      seen.add(s.id);
      const updatedMs=s.last??s.mtimeMs;
      items.push({
        key:`${app}:${s.id}`,source:app,id:s.id,
        title:s.title||`${SOURCE_LABELS[app]} 会话 ${s.id.slice(0,8)}`,
        workspace:s.cwd?redact(basename(s.cwd)):null,
        updatedMs,updatedAt:iso(updatedMs),
      });
    }
  }
  items.sort((a,b)=>(b.updatedMs||0)-(a.updatedMs||0));
  return items.slice(0,limit).map(({updatedMs,...rest})=>rest);
}

async function readTailWindow(file,maxBytes=2*1024*1024){
  const st=await stat(file);
  if(st.size<=maxBytes)return {text:await readFile(file,'utf8'),truncatedHead:false};
  const h=await open(file,'r');
  try{
    const start=st.size-maxBytes;
    const buf=Buffer.allocUnsafe(maxBytes);
    const {bytesRead}=await h.read(buf,0,maxBytes,start);
    const str=buf.subarray(0,bytesRead).toString('utf8');
    const nl=str.indexOf('\n');
    return {text:nl>=0?str.slice(nl+1):str,truncatedHead:true};
  }finally{await h.close()}
}

async function readHeadLines(file,maxBytes=256*1024){
  const st=await stat(file);
  const len=Math.min(st.size,maxBytes);
  const h=await open(file,'r');
  try{
    const buf=Buffer.allocUnsafe(len);
    const {bytesRead}=await h.read(buf,0,len,0);
    return buf.subarray(0,bytesRead).toString('utf8').split('\n');
  }finally{await h.close()}
}

function cleanUserText(raw){
  if(typeof raw!=='string')return '';
  const m=raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const inner=m?m[1]:raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,'').replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g,'[前文已压缩]');
  return inner.trim();
}

function packTurns(turns,maxChars){
  if(!turns.length)return '';
  const firstUser=turns.find(t=>t.role==='user');
  const recent=turns.slice(-18);
  const selected=firstUser&&!recent.includes(firstUser)?[firstUser,...recent]:recent;
  const blocks=selected.map(t=>`[${t.role==='user'?'用户':'助手'}] ${t.text.slice(0,1200)}`);
  let out=blocks.join('\n\n');
  if(out.length>maxChars)out=out.slice(out.length-maxChars);
  return redact(out);
}

async function extractAgyExcerpt(home,id,maxChars){
  const file=join(home,'.gemini','antigravity','brain',id,'.system_generated','logs','transcript.jsonl');
  const [{text:tailText,truncatedHead},headLines,summaries]=await Promise.all([
    readTailWindow(file,2*1024*1024),
    readHeadLines(file,128*1024),
    readAntigravitySummaries(home,60),
  ]);
  const meta=summaries.find(s=>s.id===id);
  const turns=[];
  if(truncatedHead){
    for(const line of headLines){
      let o;try{o=JSON.parse(line)}catch{continue}
      if(o?.type==='USER_INPUT'&&typeof o.content==='string'){
        const cleaned=cleanUserText(o.content);
        if(cleaned){turns.push({role:'user',text:cleaned});break}
      }
    }
  }
  for(const line of tailText.split('\n')){
    let o;try{o=JSON.parse(line)}catch{continue}
    if(o?.type==='USER_INPUT'&&typeof o.content==='string'){
      const cleaned=cleanUserText(o.content);
      if(cleaned)turns.push({role:'user',text:cleaned});
    }else if(o?.type==='PLANNER_RESPONSE'&&typeof o.content==='string'&&o.content.trim()){
      turns.push({role:'assistant',text:o.content.trim()});
    }
  }
  const header=[
    `来源：Antigravity 对话 (${id.slice(0,8)})`,
    meta?.title?`标题：${meta.title}`:'',
    meta?.workspaces?.[0]?`工作区：${redact(meta.workspaces[0])}`:'',
  ].filter(Boolean).join('\n');
  const body=packTurns(turns,Math.max(2000,maxChars-header.length-20));
  if(!body)throw Object.assign(Error('该 Antigravity 对话暂无可提取的文本内容'),{status:400});
  return {title:meta?.title||`Antigravity 对话 ${id.slice(0,8)}`,workspace:meta?.workspaces?.[0]?redact(meta.workspaces[0]):null,excerpt:`${header}\n\n${body}`};
}

async function findSessionFileById(home,app,id){
  const read=sessionReader();
  const files=await sessionFiles(home,app,0,120);
  for(const f of files){
    if(basename(f.path,'.jsonl')===id)return f.path;
  }
  for(const f of files){
    const s=await read(app,f,false).catch(()=>null);
    if(s?.id===id)return f.path;
  }
  return null;
}

async function extractSessionExcerpt(home,app,id,maxChars){
  const file=await findSessionFileById(home,app,id);
  if(!file)throw Object.assign(Error(`未找到对应的 ${SOURCE_LABELS[app]??app} 会话`),{status:404});
  const {text:tailText}=await readTailWindow(file,2*1024*1024);
  const turns=[];
  let cwd=null,title='';
  for(const line of tailText.split('\n')){
    let e;try{e=JSON.parse(line)}catch{continue}
    if(app==='codex'){
      const p=e.payload??{};
      if(e.type==='session_meta'&&p.cwd)cwd=text(p.cwd,240);
      if(e.type==='event_msg'&&p.type==='user_message'&&typeof p.message==='string'&&p.message.trim()){
        const msg=p.message.trim();
        if(!title)title=text(msg,90);
        turns.push({role:'user',text:msg});
      }else if(e.type==='response_item'&&p.type==='message'&&Array.isArray(p.content)){
        const joined=p.content.map(c=>c?.text).filter(Boolean).join('\n').trim();
        if(!joined)continue;
        if(p.role==='user'&&!/^<(?:environment_context|permissions instructions|AGENTS)/i.test(joined)){
          if(!title)title=text(joined,90);
          turns.push({role:'user',text:joined});
        }else if(p.role==='assistant'){
          turns.push({role:'assistant',text:joined});
        }
      }
    }else{
      if(e.cwd)cwd=text(e.cwd,240);
      const msg=e.message??{};
      if(e.type==='user'){
        const t=Array.isArray(msg.content)?msg.content.filter(x=>x?.type==='text'&&x.text).map(x=>x.text).join('\n').trim():typeof msg.content==='string'?msg.content.trim():'';
        if(t){if(!title)title=text(t,90);turns.push({role:'user',text:t})}
      }else if(e.type==='assistant'){
        const t=Array.isArray(msg.content)?msg.content.filter(x=>x?.type==='text'&&x.text).map(x=>x.text).join('\n').trim():typeof msg.content==='string'?msg.content.trim():'';
        if(t)turns.push({role:'assistant',text:t});
      }
    }
  }
  const header=[
    `来源：${SOURCE_LABELS[app]} 会话 (${id.slice(0,8)})`,
    title?`标题：${title}`:'',
    cwd?`工作区：${redact(cwd)}`:'',
  ].filter(Boolean).join('\n');
  const body=packTurns(turns,Math.max(2000,maxChars-header.length-20));
  if(!body)throw Object.assign(Error('该会话暂无可提取的对话文本'),{status:400});
  return {title:title||`${SOURCE_LABELS[app]} 会话 ${id.slice(0,8)}`,workspace:cwd?redact(cwd):null,excerpt:`${header}\n\n${body}`};
}

export async function extractConversationExcerpt({home=homedir(),source,id,maxChars=12000}={}){
  if(!['agy','codex','claude'].includes(source))throw Object.assign(Error('不支持的对话来源'),{status:400});
  if(typeof id!=='string'||!SAFE_CONV_ID.test(id))throw Object.assign(Error('无效的对话 ID'),{status:400});
  if(source==='agy')return extractAgyExcerpt(home,id,maxChars);
  return extractSessionExcerpt(home,source,id,maxChars);
}

export function validConversationRef(ref){
  return ['agy','codex','claude'].includes(ref?.source)&&typeof ref.id==='string'&&SAFE_CONV_ID.test(ref.id)&&!/^\.+$/.test(ref.id);
}

// Blind proposals consume only allowlisted user records, never conversation titles or summaries.
export async function extractUserOnlyExcerpt(options){return (await extractUserMaterial(options)).text}
// 同时返回遗漏字数，让派发前能提示材料不完整。
export async function extractUserMaterial({home=homedir(),source,id,maxChars=8000}={}) {
  if(!validConversationRef({source,id})||!Number.isInteger(maxChars)||maxChars<1)throw Error('无效的原话请求');
  const file=source==='agy'?join(home,'.gemini','antigravity','brain',id,'.system_generated','logs','transcript.jsonl'):await findSessionFileById(home,source,id);
  if(!file)throw Error('未找到对应会话');
  const {text,truncatedHead}=await readTailWindow(file,64*1024*1024), messages=[];
  for(const line of text.split('\n')){
    let e;try{e=JSON.parse(line)}catch{continue}
    const p=e?.payload;let msg;
    if(source==='agy'&&e?.type==='USER_INPUT'&&typeof e.content==='string')msg=cleanUserText(e.content.replace(/<(ADDITIONAL_METADATA|CONTEXT_SUMMARY)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,''));
    if(source==='codex'&&e?.type==='event_msg'&&p?.type==='user_message')msg=p.message;
    if(source==='codex'&&e?.type==='response_item'&&p?.type==='message'&&p.role==='user'&&Array.isArray(p.content))msg=p.content.filter(c=>!c?.type||c.type==='input_text').map(c=>c?.text).join('\n');
    if(source==='claude'&&e?.type==='user'&&(!e.message?.role||e.message.role==='user')&&!e.isMeta&&!e.isCompactSummary&&!e.isSynthetic){const c=e.message?.content;msg=Array.isArray(c)?c.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):c;}
    if(typeof msg==='string'&&msg.trim()&&!/^<(?:environment_context|permissions instructions|AGENTS)/i.test(msg.trim())&&messages.at(-1)!==msg.trim())messages.push(msg.trim());
  }
  if(!messages.length)throw Error('未找到用户原话，已停止盲写');
  const excerpt=redact(messages.join('\n\n'));
  const base={messages:messages.length,originalChars:excerpt.length,headUnread:truncatedHead};
  if(excerpt.length<=maxChars)return {...base,text:excerpt,omittedChars:0};
  const head=Math.floor(maxChars/4),tail=maxChars-head,omitted=excerpt.length-maxChars;
  return {...base,omittedChars:omitted,text:`${excerpt.slice(0,head)}\n\n[…已截断 ${omitted} 字…]\n\n${excerpt.slice(-tail)}`};
}
