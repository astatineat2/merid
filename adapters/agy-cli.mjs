import {safeWriteTaskArchive} from '../core/archive-writer.mjs';
import {redact} from '../core/redactor.mjs';
import {stat,mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {dispatchIdentity} from '../core/execution-route.mjs';
import {AgentAdapter,Jobs,NotInstalledError,capture,seconds} from './adapter-contract.mjs';
import {locateBinary} from './codex-app-server/binary-locator.mjs';
import {assessAnswer} from '../core/verifier.mjs';
import {ensureSafeDir,resolveWorkspaceLayout} from '../core/workspace-layout.mjs';
import {createWorktree,worktreeGit} from '../core/worktree.mjs';
import {safeId} from '../core/task-store.mjs';
import {classifyFailure} from '../core/failover-policy.mjs';

export async function agyDesktopInstalled(env=process.env){
  const roots=[env.LOCALAPPDATA&&join(env.LOCALAPPDATA,'Programs'),env.ProgramFiles].filter(Boolean);
  for(const root of roots){
    if(await stat(join(root,'Antigravity','Antigravity.exe')).then(f=>f.isFile(),()=>false))return true;
  }
  return null; // Other installation directories and platforms remain unknown.
}
const taskTimeoutMs=900000;
const noCredits={useG1Credits:false,modelProvider:''};
function cliEnvironment(){
  const env={...process.env,WARP_WORKER:'1'};
  for(const key of Object.keys(env)){
    if(/^(GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|ANTIGRAVITY_API_KEY)$/i.test(key))delete env[key];
  }
  return env;
}
// CLI 1.6.4 不支持拒绝 schedule 与 invoke_subagent（已实测），子代理会继承下面的拒绝规则。
const echoPolicy={...noCredits,toolPermission:'strict',allowNonWorkspaceAccess:false,
  permissions:{deny:['command','read_file','write_file','read_url','execute_url','mcp'].map(k=>k+'(*)')}};
// 发出后异常退出时，只有明确的登录、额度或请求错误才算失败，其余都不能证明上游没有执行。
const unsettled=e=>/timed out|^Exit |output too large/i.test(e.message)||
  e.exitCode!==undefined&&(/\bcrash|\bpanic\b|segfault|fatal error/i.test(e.message)||['process_crash','network_or_timeout','unknown'].includes(classifyFailure(e).category));
export function parseAgyResponse(json){
  if(!json||typeof json!=='object')throw Error('Antigravity 返回了无效的 JSON');
  const modern=Object.hasOwn(json,'response');
  if(json.error || ((modern||json.status!==undefined)&&json.status!=='SUCCESS'))
    throw Error('Antigravity 未成功完成请求，请检查登录、额度及模型权限');
  const answer=modern?json.response:json.result??json.text;
  if(typeof answer!=='string'||!answer.trim())throw Error('Antigravity 没有返回有效文本');
  return {answer:redact(answer),observedModel:typeof json.model==='string'?redact(json.model).slice(0,100):null};
}
// 长材料走标准输入，避开 Windows 命令行长度限制。
export function parseAgyStream(raw){
  const rows=String(raw??'').split(/\r?\n/).filter(l=>l.trim()).map(l=>{try{return JSON.parse(l)}catch{throw Error('Antigravity 返回了无效的 JSON')}});
  const results=rows.filter(r=>r?.event==='result');
  if(results.length!==1)throw Error('Antigravity 没有返回唯一的最终结果');
  return {...results[0].result,model:rows.find(r=>r?.event==='init')?.init?.model};
}
async function opinion(invoke,bin,{prompt,model,onChild}){
  const cwd=await mkdtemp(join(tmpdir(),'warp-agy-'));
  try{
    const args=['--no-server','--disable-slash-commands','--settings',JSON.stringify(echoPolicy),...(model?['--model',model]:[]),
      '--input-format','stream-json','--output-format','stream-json','-p',''];
    const raw=await invoke(bin,args,{cwd,env:cliEnvironment(),timeout:taskTimeoutMs,maxOutput:16*2**20,onChild,
      input:JSON.stringify({event:'user',message:{role:'user',content:prompt}})+'\n'});
    if((await readdir(cwd)).length)throw Error('Antigravity 在只读任务中写入了文件，结果已作废');
    return parseAgyStream(raw);
  }finally{await rm(cwd,{recursive:true,force:true,maxRetries:3}).catch(()=>{});}
}
async function echo(invoke,bin){
  const cwd=await mkdtemp(join(tmpdir(),'warp-agy-'));
  try{
    const opts={cwd,env:cliEnvironment(),timeout:8000};
    const login=await invoke(bin,['login','--status'],opts).catch(()=>null);
    if(!/Google OAuth/i.test(login??''))throw Error('未确认 Google OAuth 登录，请先运行 agy login');
    const args=['--no-server','--disable-slash-commands','--settings',JSON.stringify(echoPolicy),
      '--model','gemini-4-neon-low','--print-timeout','45s','--output-format','json',
      '-p','Do not use tools or access files. Reply with exactly: WARP-OK'];
    return await invoke(bin,args,{...opts,timeout:50000}).catch(e=>{
      throw Error(/timeout|timed out/i.test(e.message)?'Antigravity 回显超时，结果未知':'Antigravity 回显失败，请检查模型权限、额度或 CLI 版本');
    });
  }finally{await rm(cwd,{recursive:true,force:true,maxRetries:3}).catch(()=>{});}
}
export class AgyAdapter extends AgentAdapter{
 constructor({config={},locate=locateBinary,invoke=capture,ledger=null}={}){super('agy',{cancel:true,independentOpinion:true});this.locate=locate;this.invoke=invoke;this.config=config;this.ledger=ledger;this.jobs=new Jobs()}
 async models(){
   const {available,bin}=await this.health();
   if(!available)return [];
   const raw=await this.invoke(bin,['models'],{timeout:7000,env:cliEnvironment()});
   const ids=new Set();
   for(const line of raw.split(/\r?\n/)){
     const id=/^([a-z0-9][a-z0-9._-]{0,79})(?:\t+| {2,})\S/i.exec(line.trim())?.[1];
     if(id&&ids.size<150)ids.add(id);
   }
   return [...ids];
 }
 async health(){
   const cli=await this.locate('agy',{custom:this.config.agyBin});
   return {...cli,desktopInstalled:await agyDesktopInstalled(),cli:{...cli,connection:'unverified'},desktopHelper:{available:null,connection:'unverified'},readOnlySupported:false,independentOpinion:true};
 }
 async run(scope,{prompt,jobId,model,role,repoPath,title,slot,routeId,batchId,readOnly,mode,permissionMode,review,isolatedBuild=false,syncWaitSec=120}){
   const wait=seconds(syncWaitSec);
   // 独立意见只依据发送的材料，在空目录运行，读写文件、命令、网页与 MCP 均被拒绝。审查岗位仍不支持。
   const advising=slot==='propose'&&readOnly===true&&!review&&role!=='review'&&!isolatedBuild;
   if(!advising&&(readOnly||review===true||role==='review'||['review','propose'].includes(slot)||
     ['ask','review','read-only'].includes(mode)||permissionMode==='read-only'))
     throw Error('agy CLI 无法强制只读隔离，已拒绝派发');
   const probing=scope==='connectivity-probe'&&slot==='probe';
   if(!prompt?.trim())throw Error('Prompt required');const bin=await this.health();if(!bin.available)throw new NotInstalledError(bin.nextStep);const r=this.jobs.begin(scope,jobId),started=Date.now();
   r.started=started;r.slot=slot??'gemini';r.model=model??null;
   const work=async()=>{
   let cwd,answer,error,observedModel,worktreePath,status='failed';
   try{
     await this.ledger?.append(r.jobId,{type:'dispatch',agent:'gemini',...(role?{role}:{}),...await dispatchIdentity(repoPath??(routeId?process.cwd():undefined),{routeId,batchId})});
     if(repoPath!=null&&!advising){if(typeof repoPath!=='string'||!repoPath.trim()||!(await stat(repoPath)).isDirectory())throw Error('Invalid working directory');cwd=resolve(repoPath);}
     if(isolatedBuild){
       if(!cwd||probing||slot!=='backend')throw Error('Antigravity 开发必须绑定 Git 项目');
       if((await worktreeGit(cwd,['rev-parse','--show-prefix'])).trim())throw Error('请使用 Git 项目根目录');
       const {base,workspaceRoot}=resolveWorkspaceLayout({repoPath:cwd,config:this.config});
       const dir=await ensureSafeDir(workspaceRoot,join(base,'antigravity','worktrees'));
       const wt=await createWorktree({repo:cwd,path:join(dir,safeId(r.jobId))});
       cwd=worktreePath=wt.path;
     }
     const settings=bin.version||isolatedBuild?['--settings',JSON.stringify(isolatedBuild?
       {...noCredits,allowNonWorkspaceAccess:false}:noCredits)]:[];
     const env=isolatedBuild?cliEnvironment():{...process.env,WARP_WORKER:'1'};
     if(isolatedBuild)settings.push('--no-server','--disable-slash-commands');
     const onChild=child=>{r.child=child;if(r.cancelRequested)(child.stopTree??child.kill).call(child)};
     if(r.cancelRequested)throw Error('已在发送前停止');
     r.sent=true;
     let json;
     if(advising)json=await opinion(this.invoke,bin.bin,{prompt,model,onChild});
     else{const raw=probing?await echo(this.invoke,bin.bin):
       await this.invoke(bin.bin,['-p',prompt,'--output-format','json',...settings,...(model?['--model',model]:[])],{timeout:taskTimeoutMs,env,onChild,...(cwd?{cwd}:{})});
     try{json=JSON.parse(raw)}catch{throw Error('Antigravity 返回了无效的 JSON')}}
     ({answer,observedModel}=parseAgyResponse(json));
     status=assessAnswer(answer,{prompt}).status;
   }catch(e){
     error=redact(e.message);
     if(r.cancelRequested){status='cancelled';answer=undefined;}
     else if(r.sent&&!probing&&unsettled(e)){r.unknownSubmission=true;error=/timed out/i.test(e.message)?'Antigravity 等待超时，结果未知，未重发。':'Antigravity 发出后异常退出，结果未知，未重发。'+(/^Exit /.test(e.message)?'':'原始提示：'+error.trim().slice(-200));}
   }
   if(r.cancelRequested){status='cancelled';answer=undefined;}
   const meta={title:redact(title??prompt.trim().split(/\r?\n/)[0]).slice(0,80),slot:slot??'gemini',role,model,observedModel,cwd,status,durationMs:Date.now()-started};
   try{await this.ledger?.append(r.jobId,{type:'stage',agent:'gemini',...meta,...(error?{error:error.slice(0,300)}:{})});}catch(e){error=redact(e.message);status='failed';}
   await safeWriteTaskArchive({...meta,agent:'antigravity',repoPath,config:this.config,jobId:r.jobId,prompt,answer,error,status});
   this.jobs.end(r,status,{answer,error,observedModel,worktreePath});
   };
   void work().catch(e=>this.jobs.end(r,'failed',{error:redact(e.message)}));
   await this.jobs.poll(r,wait);
   return this.status(scope,r.jobId)}
 view(r){return {...this.jobs.view(r),...(r.worktreePath?{worktreePath:r.worktreePath}:{}),...(r.unknownSubmission?{unknownSubmission:true,retryable:false}:{})};}
 status(scope,id,{waitSec=0}={}){
   const r=this.jobs.get(scope,id);
   return waitSec&&r.status==='running'?this.jobs.poll(r,waitSec).then(()=>this.view(r)):this.view(r);
 }
 async cancel(scope,id){
   const r=this.jobs.get(scope,id);
   if(r.status!=='running')return {requested:false};
   r.cancelRequested=true;
   return {requested:r.child?Boolean((r.child.stopTree??r.child.kill).call(r.child)):true};
 }
}
