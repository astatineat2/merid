import {join,isAbsolute,resolve} from 'node:path';
import {realpath,readdir} from 'node:fs/promises';
import {readJson} from '../core/task-store.mjs';
import {runSession,printUnavailable,claudeError} from './claude-session.mjs';
import {capture} from './adapter-contract.mjs';
import {effortReceipt,isEffortRejection,parseClaudeHelpEfforts,validateEffort} from '../core/effort.mjs';
import {acquireSlot,releaseSlot} from '../core/slot-pool.mjs';
import {resolveWorkspaceLayout,ensureSafeDir} from '../core/workspace-layout.mjs';
import {safeWriteTaskArchive} from '../core/archive-writer.mjs';
import {dispatchIdentity} from '../core/execution-route.mjs';
import {validateModel} from '../core/workflow-engine.mjs';
import {AgentAdapter,Jobs,NotInstalledError,startProcess,stateHome,seconds} from './adapter-contract.mjs';
import {locateBinary} from './codex-app-server/binary-locator.mjs';
import {assessAnswer} from '../core/verifier.mjs';
import {RunLedger} from '../core/run-ledger.mjs';
import {redact} from '../core/redactor.mjs';

export function parseClaudeJson(raw){
  const lines=String(raw??'').trim().split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  let payload=null;
  for(let i=lines.length-1;i>=0;i--){
    if(!lines[i].startsWith('{'))continue;
    try{payload=JSON.parse(lines[i]);break;}catch{/* try earlier line */}
  }
  if(!payload||typeof payload!=='object')throw Error('Malformed Claude JSON output');
  const usage=payload.modelUsage&&typeof payload.modelUsage==='object'?payload.modelUsage:{};
  const firstKey=Object.keys(usage)[0]??null;
  const observedModel=(firstKey&&usage[firstKey]?.canonicalModel)||firstKey||null;
  const isError=payload.is_error===true||payload.terminal_reason==='api_error'||Boolean(payload.api_error);
  const answer=typeof payload.result==='string'?payload.result:'';
  const error=isError?String(payload.result||payload.api_error||payload.terminal_reason||'Claude execution failed'):null;
  return {
    answer,
    isError,
    error,
    sessionId:typeof payload.session_id==='string'?payload.session_id:null,
    observedModel,
    costUsd:typeof payload.total_cost_usd==='number'?payload.total_cost_usd:null,
    tokens:payload.usage?['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].reduce((n,k)=>n+(Number(payload.usage[k])||0),0):null,
    durationMs:typeof payload.duration_ms==='number'?payload.duration_ms:null,
  };
}

class CliJobs extends Jobs {
  view(row,page){return {...super.view(row,page),...row.receipt,...(row.claudeMode?{claudeMode:row.claudeMode,sessionState:row.sessionState}:{}),...(row.unknownSubmission?{unknownSubmission:true,retryable:false}:row.retryable===false?{retryable:false}:{})};}
}
export class ClaudeAdapter extends AgentAdapter{
  effortsByBin=new Map();
  constructor({config={},locate=locateBinary,start=startProcess,detectEfforts=bin=>capture(bin,['--help'],{start}).then(parseClaudeHelpEfforts),ledger=new RunLedger(stateHome(config))}={}){
    super('claude',{cancel:true});
    Object.assign(this,{config,locate,start,ledger});
    this.jobs=new CliJobs();this.detectEfforts=detectEfforts;
  }
  health(){return this.locate('claude',{custom:this.config.claudeBin});}
  async run(scope,{prompt,jobId,signal,role,repoPath,routeId,batchId,model,effort:requested,title,slot,sessionId,cwd,project,addDirs=[],readOnly=false,syncWaitSec=120}={}){
    const wait=seconds(syncWaitSec);
    if(!prompt?.trim())throw Error('Invalid Claude request: prompt required');
    const effort=validateEffort(requested,'claude');
    if(model!==undefined)validateModel(model);
    if(sessionId&&!/^[a-zA-Z0-9_-]+$/.test(sessionId))throw Error('Invalid Claude sessionId');
    const binary=await this.health();
    if(!binary.available)throw new NotInstalledError(binary.nextStep);
    const args=['-p','--output-format','json',...(model?['--model',model]:[]),...(sessionId?['--session-id',sessionId]:[])];
    if(effort){
      const bin=binary.bin,cacheKey=`${bin}\0${binary.version??''}`;
      if(!this.effortsByBin.has(cacheKey))this.effortsByBin.set(cacheKey,Promise.resolve().then(()=>this.detectEfforts(bin)).catch(e=>{this.effortsByBin.delete(cacheKey);throw e}));
      try{const lv=await this.effortsByBin.get(cacheKey);if(!lv.includes(effort))throw Error('CLI 不支持此档位');}
      catch(e){await this.ledger.append(jobId??crypto.randomUUID(),{type:'stage',agent:'claude',slot:slot||'claude',status:'failed',...effortReceipt(effort,null,true)});throw Object.assign(Error('Claude effort '+effort+' 未发送：'+e.message),{notSent:true});}
      args.push('--effort',effort);
    }
    if(readOnly===true)args.push('--permission-mode','plan','--tools','Read,Glob,Grep','--permission-prompts','none','--strict-mcp-config');
    if(jobId&&this.jobs.rows.has(jobId))throw Object.assign(Error('Claude 任务编号已存在，请查询原任务'),{unknownSubmission:true,jobId});
    const r=this.jobs.begin(scope,jobId);
    r.receipt=effortReceipt(effort);
    const rawTitle=(typeof title==='string'&&title.trim()?title.trim():prompt.split(/\r?\n/).find(l=>l.trim())||prompt).trim();
    Object.assign(r,{title:redact(rawTitle).slice(0,80),slot:typeof slot==='string'&&slot.trim()?slot.trim():'claude',model:model??null,started:Date.now()});
    await this.ledger.append(r.jobId,{type:'dispatch',agent:'claude',...(role?{role}:{}),...await dispatchIdentity(repoPath??(routeId?process.cwd():undefined),{routeId,batchId})});
    let lease,localLaunch=false,official=false,echo=false;
    let stdout='',stderr='',finished=false;
    const finish=async(code)=>{
      if(finished)return;
      finished=true;
      let status='failed',answer='',err='',observedModel=null,sid=null,costUsd=null,tokens=null;
      const cancelled=()=>r.cancelRequested||signal?.aborted;
      if(cancelled()){
        status='cancelled';
      }else if(official||(localLaunch&&this.config.claudeTerminalFallback===true&&!sessionId&&
        !/^\s*[!/]/.test(prompt)&&printUnavailable({code,stdout,stderr}))){
        r.claudeMode='background';r.child=null;
        if(official)r.receipt.printDenied=true;
        const notify=async(state,id)=>{
          r.sessionState=state;r.sessionId=id;
          r.trace.push({type:'claude_session',state});
          await this.ledger.append(r.jobId,{type:'claude_session',agent:'claude',state,threadId:id});
        };
        const result=await runSession({bin:binary.bin,start:this.start,cwd,prompt,model,effort,readOnly,echo,
          dirs:readOnly?[...new Set([repoPath,...addDirs].filter(Boolean))]:[],cancelled,notify})
          .catch(()=>({status:'failed',error:'未能准备 Claude 后台会话'}));
        r.unknownSubmission=!!result.unknownSubmission;
        r.sessionState=result.unsettled?'unconfirmed':result.status;
        sid=result.sessionId??null;
        status=result.status;err=result.error??'';
        if(status==='answered'){
          answer=result.answer;
          status=assessAnswer(answer,{prompt}).status;
        }
        if(lease&&result.unsettled)lease=null; // Keep the workspace reserved until the original handler is accounted for.
      }else{
        try{
          const parsed=parseClaudeJson(stdout);
          observedModel=parsed.observedModel;
          sid=parsed.sessionId;
          costUsd=parsed.costUsd;tokens=parsed.tokens;
          if(parsed.isError || code!==0){
            err=parsed.error||stderr.trim()||'Claude 执行失败';
            status='failed';
          }else{
            answer=parsed.answer;
            status=assessAnswer(answer,{prompt}).status;
          }
          r.trace.push({type:'result',observedModel,costUsd});
        }catch(e){
          err=stderr.trim()||e.message||`Exit ${code}`;
          status='failed';
        }
      }
      if(err)err=claudeError(err);
      if(/\b40[13]\b|workspace not trusted|尚未获得信任/i.test(err))r.retryable=false;
      r.receipt={...(official?{printDenied:true}:{}),...effortReceipt(effort,null,(!r.child&&!r.claudeMode)||(status==='failed'&&isEffortRejection(effort,err)))};
      if(lease){try{await releaseSlot(lease);}catch(e){status='failed';err=err||e.message;}}
      try{
        await this.ledger.append(r.jobId,{type:'stage',slot:r.slot,agent:'claude',status,...(err?{error:redact(err).slice(0,300)}:{}),observedModel,...(r.claudeMode?{claudeMode:r.claudeMode,sessionState:r.sessionState,unknownSubmission:r.unknownSubmission}:{}),...r.receipt,model:model??null,threadId:sid??sessionId??null,cwd,title:r.title,costUsd,tokens,durationMs:Date.now()-r.started});
      }catch(e){
        err=err||e.message;
        status='failed';
      }
      await safeWriteTaskArchive({...r,agent:'claude',config:this.config,role,repoPath,cwd,prompt,answer,error:err,status,sessionId:sid??sessionId,observedModel,costUsd,tokens,durationMs:Date.now()-r.started});
      this.jobs.end(r,status,{
        answer:redact(answer),
        error:err?redact(err):undefined,
        observedModel,
        sessionId:sid,
        costUsd,
      });
    };
    try{
      if(readOnly===true&&(repoPath||addDirs.length)){
        const layout=resolveWorkspaceLayout({repoPath:repoPath??addDirs[0],config:this.config});
        cwd||=await ensureSafeDir(layout.workspaceRoot,layout.claudeDir);
        for(const dir of new Set([repoPath,...addDirs].filter(Boolean)))args.push('--add-dir',dir);
      }else if(role==='builder'&&!readOnly&&repoPath&&!cwd){
        const rented=await acquireSlot({repo:repoPath,agent:'claude',project,jobId:r.jobId,config:this.config});
        cwd=rented.worktree.path;r.worktreePath=cwd;r.slotIndex=rented.slotIndex;
        lease={repo:repoPath,agent:'claude',jobId:r.jobId,home:stateHome(this.config),slotIndex:r.slotIndex,worktreePath:cwd};
      }
      if(signal?.aborted||r.cancelRequested){r.cancelRequested=true;await finish(0);return this.jobs.poll(r,wait);}
      // Select a transport before dispatch. Never replay a rejected or ambiguous job.
      if(this.config.claudeTerminalFallback===true&&!sessionId&&!/^\s*[!/]/.test(prompt)){
        const home=stateHome(this.config);
        const pref=await readJson(join(home,'claude-client.json'),null);
        if(pref?.mode==='background'&&pref.printStatus===403){
          echo=scope==='connectivity-probe'&&slot==='probe'&&readOnly===true&&
            prompt==='Reply with exactly: WARP-OK'&&!repoPath&&!addDirs.length;
          if(echo){
            const dir=pref.probeDirectory;
            if(typeof dir!=='string'||!isAbsolute(dir)||await realpath(dir)!==resolve(dir)||(await readdir(dir)).length)
              throw Error('Claude 独立测试目录不可用或非空，未发送测试。');
            cwd=resolve(dir);
          }
          const prior=(await readJson(join(home,'connectivity.json'),{})).agents?.claude;
          official=echo||(prior?.ok===true&&prior.claudeMode==='background'&&prior.printDenied===true&&!prior.uncertain);
          // 只发材料的独立意见不需要项目目录。使用用户已信任的空目录，避免落到未信任的启动目录。
          if(official&&readOnly===true&&!cwd&&!repoPath&&!addDirs.length&&typeof pref.probeDirectory==='string'&&isAbsolute(pref.probeDirectory)&&
            await realpath(pref.probeDirectory).then(p=>p===resolve(pref.probeDirectory),()=>false))cwd=resolve(pref.probeDirectory);
          if(official){
            void finish(0);
            return this.jobs.poll(r,wait);
          }
        }
      }
      if(signal?.aborted||r.cancelRequested){r.cancelRequested=true;await finish(0);return this.jobs.poll(r,wait);}
      const c=r.child=this.start(binary.bin,args,{
        ...(cwd?{cwd}:{}),
        env:{...process.env,WARP_WORKER:'1',...(readOnly&&(repoPath||addDirs.length)
          ?{CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD:'1'}:{})},
      });
      localLaunch=true;
      c.stdout.setEncoding('utf8');
      c.stderr.setEncoding('utf8');
      c.stdout.on('data',s=>{
        stdout+=s;
        if(stdout.length>8*2**20){stderr='Claude output exceeded 8 MiB';(c.stopTree??c.kill).call(c);}
      });
      c.stderr.on('data',s=>{if(stderr.length+s.length>8192)localLaunch=false;stderr=(stderr+s).slice(-8192);});
      c.on('error',e=>{localLaunch=false;stderr=e.message;void finish(1);});
      c.once('close',code=>void finish(code));
      c.stdin.on('error',e=>{stderr=e.message;});
      // Always pass prompt via stdin and close immediately to avoid empty-stdin 3s warning & Windows quoting issues.
      c.stdin.end(prompt);
    }catch(e){
      stderr=e.message;
      await finish(1);
    }
    return this.jobs.poll(r,wait);
  }
  status(scope,id,{waitSec=0,...page}={}){return this.jobs.poll(this.jobs.get(scope,id),waitSec,page);}
  async cancel(scope,id){
    const r=this.jobs.get(scope,id);
    if(r.status!=='running')return {requested:false};
    r.cancelRequested=true;
    if(!r.child)return {requested:true};
    return {requested:(r.child.stopTree??r.child.kill).call(r.child)};
  }
}
