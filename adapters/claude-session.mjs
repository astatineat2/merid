// Official Claude Code background session. No TTY emulation, transcript scraping,
// credential changes, or re-use of a user's existing interactive session.
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {capture} from './adapter-contract.mjs';

const events=['SessionStart','UserPromptSubmit','PermissionRequest','PostToolUse','Stop','StopFailure','SessionEnd'];
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest=s=>createHash('sha256').update(s.replace(/\r\n/g,'\n').trim()).digest('hex');
const trustedPath=s=>{
  const val=s.replaceAll('\\','/');
  if(!/^[\p{L}\p{N}_. :/()+~-]+$/u.test(val))throw Error('无法安全创建 Claude 会话回执');
  return val;
};
// 用「程序 + 参数」形式直接启动，不经过 shell。整行命令在 Claude 选用 PowerShell 时会语法报错，回执写不出来。
export function receiptHooks(dir){
  const hook={type:'command',command:trustedPath(process.execPath),
    args:[trustedPath(fileURLToPath(import.meta.url)),'receipt',trustedPath(dir)],timeout:10};
  return Object.fromEntries(events.map(e=>[e,[{hooks:[hook]}]]));
}

// Only exact local argument parser errors qualify. A JSON result, HTTP rejection,
// unknown exit, ambiguous timeout or partial response must never launch another job.
export function printUnavailable({code,stdout,stderr}){
  return [1,2].includes(code)&&!stdout.trim()&&stderr.length<256&&
    /^(?:error: )?(?:unknown|unrecognized) option ['"](?:-p|--print|--output-format)['"]$/i.test(stderr.trim());
}
export function claudeError(message){
  if(/\b403\b/i.test(message)&&/only allows authorized Claude Code clients/i.test(message))
    return '403 渠道拒绝 Claude 后台调用，请核对渠道授权。未切换或重发。';
  if(/workspace not trusted/i.test(message))return 'Claude 工作区尚未获得信任，请在该项目中手动确认。未重发。';
  return message;
}
async function receive(dir){
  const spec=JSON.parse(await readFile(join(dir,'identity.json'),'utf8'));
  let raw='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin){raw+=chunk;if(raw.length>8*1024*1024)throw Error()}
  const e=JSON.parse(raw),kind=e.hook_event_name;
  if(!events.includes(kind)||typeof e.session_id!=='string'||!uuid.test(e.session_id)||resolve(e.cwd)!==spec.cwd)throw Error();
  if(e.agent_id)return;
  // Hooks may run before --bg returns. Keep receipts separate until the parent
  // has independently matched the CLI's full session ID.
  const file=key=>join(dir,e.session_id+'.'+key);
  if(kind==='UserPromptSubmit'){
    if(typeof e.prompt!=='string'||digest(e.prompt)!==spec.digest)throw Error();
    await writeFile(file('sent'),'1',{flag:'wx',mode:0o600});
    return;
  }
  const record={kind,id:e.session_id,at:Date.now()};
  if(kind==='Stop')record.answer=typeof e.last_assistant_message==='string'?e.last_assistant_message:'';
  if(kind==='StopFailure')record.error=String(e.error??'Claude 会话失败').slice(0,250);
  const temp=join(dir,randomUUID());
  await writeFile(temp,JSON.stringify(record),{mode:0o600,flag:'wx'});
  await rename(temp,file(kind));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href&&process.argv[2]==='receipt'){
  try{await receive(process.argv[3])}catch{process.stderr.write('无法核对当前经纬任务');process.exitCode=2}
}
async function optional(file){
  try{return await readFile(file,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
}
export async function runSession({bin,start,cwd,prompt,model,effort,readOnly,dirs,echo=false,cancelled,notify,deadlineMs=900000}){
  cwd=resolve(cwd||process.cwd());
  const name='warp-'+randomUUID(),dir=await mkdtemp(join(resolve(tmpdir()),'warp-claude-'));
  const call=(args,input='',timeout=6000)=>capture(bin,args,{start,cwd,input,timeout,
    env:{...process.env,WARP_WORKER:'1',...(echo?{CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',CLAUDE_CODE_MAX_RETRIES:'0',
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY:'1',CLAUDE_CODE_DISABLE_TERMINAL_TITLE:'1'}:{}),...(readOnly&&dirs.length?{CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD:'1'}:{})}});
  let id=null,short,before,launched=false,stopped=false,submitted=false,stopping=false;
  const list=async(all=true)=>{
    const items=JSON.parse(await call(['agents','--json',...(all?['--all']:[]),'--cwd',cwd]));
    if(!Array.isArray(items)||items.some(x=>!x||typeof x!=='object'))throw Error('Claude 会话查询不可用');
    // 同目录里用户自己打开的交互窗口没有短编号，不属于经纬任务，忽略即可。
    const jobs=items.filter(x=>x.kind!=='interactive');
    if(jobs.some(x=>typeof x.id!=='string'))throw Error('Claude 会话查询不可用');
    return jobs;
  };
  const owned=rows=>{
    const matches=rows.filter(x=>x.id===short||x.name===name||(id&&x.sessionId===id));
    if(!matches.length)return;
    const [row]=matches;
    if(matches.length!==1||row.id!==short||row.name!==name||row.kind!=='background'||
       !row.cwd||resolve(row.cwd)!==cwd||typeof row.sessionId!=='string'||!uuid.test(row.sessionId)||
       !row.sessionId.startsWith(short+'-')||(id&&id!==row.sessionId))throw Error('无法确认本次会话身份');
    return row;
  };
  const existed=key=>before.some(x=>x.id===key||x.sessionId?.startsWith(key+'-'));
  // A launch timeout does not prove the session was never created. Reconcile
  // without resending. Without the CLI short ID, also require a local hook
  // carrying this exact UUID, from this launch's private settings directory.
  const recover=async()=>{
    const until=Date.now()+10000;
    for(let attempt=0;attempt<8&&Date.now()<until;attempt++){
      if(attempt)await delay(400);
      const rows=await list().catch(()=>null);
      if(!rows)continue;
      const named=rows.filter(x=>x.name===name);
      if(!named.length)continue;
      const key=named[0].id;
      if(named.length!==1||!/^[a-f0-9]{8}$/.test(key)||existed(key)||(short&&short!==key))return;
      const hasStart=!!short;
      if(!hasStart){
        const uid=named[0].sessionId;
        if(typeof uid!=='string'||!uuid.test(uid))return;
        const start=await optional(join(dir,uid+'.SessionStart'));
        const hook=start&&JSON.parse(start);
        if(!(hook?.id===uid&&hook.kind==='SessionStart')&&!(await optional(join(dir,uid+'.sent'))))continue;
      }
      short=key;
      id=owned(rows).sessionId;
      return;
    }
  };
  const stop=async()=>{
    if(stopped||!launched||stopping)return;
    if(!id)await recover();
    if(!id)throw Error('未确认后台会话归属');
    stopping=true;
    const row=owned(await list());
    // A terminal label is not evidence of a correct answer. Cross-check the
    // active list, including when a session ended before its Stop hook was read.
    const active=async()=>owned(await list(false));
    if(!row||['done','stopped','completed','exited'].includes(row.state??row.status)){
      if(!await active()){stopped=true;return}
      if(!row)throw Error('Claude 会话状态不一致');
    }
    // The job may have finished between the two probes. A rejected stop
    // only counts as settled with independent evidence of natural exit.
    try{await call(['stop',short])}catch(error){
      const after=owned(await list());
      if(after&&['done','stopped','completed','exited'].includes(after.state??after.status)&&!await active()){
        stopped=true;return;
      }
      throw error;
    }
    for(let attempt=0;attempt<5;attempt++){
      if(!await active()){stopped=true;return}
      await delay(300);
    }
    throw Error('Claude 会话停止状态未确认');
  };
  try{
    const help=await call(['--help']);
    if(!prompt.trim()||prompt.includes('\0'))throw Error('任务正文无效');
    if(!['--bg','--settings','--name','--permission-mode','--tools','--strict-mcp-config'].every(v=>help.includes(v)))
      throw Error('本机 Claude Code 未提供所需后台会话接口');
    before=await list();
    if(before.some(x=>x.name===name))throw Error('会话名称已占用');
    const hooks=receiptHooks(dir);
    await writeFile(join(dir,'identity.json'),JSON.stringify({cwd,digest:digest(prompt)}),{flag:'wx',mode:0o600});
    const settings=join(dir,'hooks.json');
    await writeFile(settings,JSON.stringify(echo?{hooks,claudeMdExcludes:['**/*'],autoMemoryEnabled:false}:{hooks}),{flag:'wx',mode:0o600});
    const args=['--bg','--settings',settings,'--name',name,
      ...(model?['--model',model]:[]),...(effort?['--effort',effort]:[]),
      ...(echo?['--strict-mcp-config','--permission-mode','default','--no-chrome','--disable-slash-commands',
        '--prompt-suggestions','false','--tools','','--system-prompt','Return only the requested test string.',
        '--setting-sources','user']:readOnly?['--permission-mode','plan','--tools','Read,Glob,Grep','--strict-mcp-config']:[]),
      ...dirs.flatMap(d=>['--add-dir',d])];
    // The job ID identifies the starting event. Publish the session ID only
    // once the CLI and the session directory agree.
    await notify('starting');
    if(cancelled())return {status:'cancelled'};
    launched=true;
    let output;
    try{output=await call(args,prompt,15000)}catch(e){
      if(/^Workspace not trusted\b/i.test(e.message)){
        launched=false;throw e;
      }
      throw Error('无法确认 Claude 后台会话是否启动');
    }
    const starts=[...output.matchAll(/^\s*backgrounded\s*·\s*([a-f0-9]{8})\s*·\s*(.+)$/gm)];
    if(starts.length!==1||starts[0][2].trim()!==name)throw Error('无法核对 Claude 启动回执');
    short=starts[0][1];
    if(existed(short))throw Error('会话编号已占用');
    for(let attempt=0;attempt<5;attempt++){
      const row=owned(await list());
      if(row){id=row.sessionId;break}
      await delay(250);
    }
    if(!id)throw Error('未找到 Claude 新会话');
    const file=key=>join(dir,id+'.'+key);
    const until=Date.now()+deadlineMs;
    let permission=false;
    while(Date.now()<until){
      const receipt=async name=>{
        const s=await optional(file(name));if(!s)return;
        const r=JSON.parse(s);if(r.id!==id||r.kind!==name)throw Error('回执不匹配');return r;
      };
      const ended=await receipt('SessionEnd');
      if(cancelled()){await stop();return {status:'cancelled',sessionId:id}}
      if(!submitted&&await optional(file('sent'))){submitted=true;await notify('running',id)}
      const failure=await receipt('StopFailure'),done=await receipt('Stop');
      if(failure||done){
        await stop();
        if(cancelled())return {status:'cancelled',sessionId:id};
        if(failure)return {status:'failed',sessionId:id,error:claudeError(failure.error)};
        if(!submitted||!done.answer?.trim())throw Error('未确认 Claude 会话的完整答复');
        return {status:'answered',sessionId:id,answer:done.answer};
      }
      if(ended)throw Error('Claude 会话已退出，未收到最终答复');
      const request=await receipt('PermissionRequest');
      const waiting=!!request&&((await receipt('PostToolUse'))?.at??0)<request.at;
      if(waiting!==permission){permission=waiting;await notify(waiting?'permission':'running',id)}
      if(!submitted&&until-Date.now()<deadlineMs-20000)throw Error('未确认 Claude 已收到任务');
      await delay(300);
    }
    throw Error('Claude 会话超时');
  }catch(e){
    try{await stop()}catch{}
    if(launched)return {status:'failed',sessionId:id,unknownSubmission:true,unsettled:!stopped,
      error:'Claude 会话结果未确认，已停止自动重发。'+(stopped?'':'请核对原会话是否仍在运行。')};
    return {status:'failed',error:claudeError(e.message)};
  }finally{
    if(!launched||stopped)await rm(dir,{force:true,recursive:true}).catch(()=>{});
  }
}
