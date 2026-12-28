import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {promisify} from 'node:util';
import {localConfig,resolveConfigDir,stateHome} from '../adapters/adapter-contract.mjs';
import {readInstallation} from './installation.mjs';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {maskInstallPath} from './update-guide.mjs';
import {readUpdateWorkload} from './update-workload.mjs';
import {OFFICIAL_REPO_URL,compareVersions,latestRelease,officialOrigin} from './updater.mjs';

const source=OFFICIAL_REPO_URL+'.git';
const hour=3600000,day=24*hour;
const validVersion=value=>typeof value==='string'&&/^\d+\.\d+\.\d+$/.test(value);
const execute=promisify(execFile);
const defaultGit=(args,options)=>execute('git',args,options);
const flags=['--no-optional-locks','--no-replace-objects','-c','core.hooksPath=/dev/null','-c','gc.auto=0','-c','core.fsmonitor=false'];

function gitOptions(cwd,env,protocol,timeout) {
  const clean=Object.fromEntries(Object.entries(env).filter(([key])=>!/^(?:GIT_|SSH_ASKPASS)/i.test(key)));
  return {cwd,timeout,maxBuffer:1024*1024,windowsHide:true,env:{...clean,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',
    GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:protocol,GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',LC_ALL:'C'}};
}

async function stdout(runGit,args,options) {
  const result=await runGit(args,options);
  const text=typeof result==='string'?result:result?.stdout;
  if(typeof text!=='string'||Buffer.byteLength(text)>options.maxBuffer) throw Object.assign(Error(),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'});
  return text.replace(/\r?\n$/,'');
}

export async function probeLatestRelease({runGit=defaultGit,timeoutMs=8000,allowLocalOrigin=null,env=process.env}={}) {
  const local=allowLocalOrigin!==null;
  if(local&&(typeof allowLocalOrigin!=='string'||!isAbsolute(allowLocalOrigin)||/^[\\/]{2}|[\x00-\x1f]/.test(allowLocalOrigin)))
    return {ok:false,errorCode:'invalid_output'};
  const args=[...flags,'-c','http.followRedirects=false','-c','credential.helper=','-c','credential.interactive=false',
    '-c','core.askPass=','-c','http.sslVerify=true','-c','http.lowSpeedLimit=1','-c','http.lowSpeedTime=8','ls-remote','--tags',allowLocalOrigin??source];
  try {
    const output=await stdout(runGit,args,gitOptions(tmpdir(),env,local?'file':'https',timeoutMs));
    const latest=latestRelease(output);
    return latest?{ok:true,latest}:{ok:false,errorCode:'invalid_output'};
  } catch(error) {
    const code=error?.code;
    const errorCode=code==='ENOENT'?'git_missing':code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'?'invalid_output':
      error?.killed||code==='ETIMEDOUT'||error?.name==='TimeoutError'?'timeout':code==='EBUSY'?'busy':'network';
    return {ok:false,errorCode};
  }
}

async function exists(path) {
  try {await lstat(path);return true;}
  catch(error) {if(error.code==='ENOENT') return false;throw error;}
}

async function gitIdentity(root,version,env,runGit=defaultGit) {
  const git=(...args)=>stdout(runGit,[...flags,...args],gitOptions(root,env,'',8000));
  const blockers=[];
  let official=false;
  try {
    const top=await git('rev-parse','--show-toplevel');
    if(relative(root,await realpath(top))) throw Error();
    const origin=await git('config','--get-all','remote.origin.url').catch(error=>{
      if(error.code===1) return '';
      throw error;
    });
    if(!officialOrigin(origin)) return {kind:'fork',blockers};
    official=true;
    const shallow=await git('rev-parse','--is-shallow-repository');
    if(!['true','false'].includes(shallow)) throw Error();
    if(shallow==='true') blockers.push('shallow');
    if(await git('status','--porcelain=v1','--untracked-files=no','--ignore-submodules=none')) blockers.push('dirty');
    const branch=await git('rev-parse','--abbrev-ref','HEAD');
    if(branch==='HEAD') {
      const refs=await git('for-each-ref','--points-at','HEAD','--format=%(refname)','refs/tags','refs/merid-update');
      if(!refs.split(/\r?\n/).some(ref=>/^refs\/tags\/v\d+\.\d+\.\d+$/.test(ref)||ref==='refs/merid-update/v'+version)) blockers.push('branch');
    } else if(branch!=='main') blockers.push('branch');
  } catch {
    if(!official) blockers.push('origin_unverified');
    blockers.push('git_unavailable');
  }
  return {kind:blockers.length?'public-blocked':'public-ready',blockers};
}

const defaultRoot=resolve(import.meta.dirname,'..');
async function installation({repoRoot=defaultRoot,configDir,homeDir,env=process.env}) {
  let home,version=null,channel=null;
  try {
    const root=await realpath(repoRoot);
    if(!configDir&&env.MERID_CONFIG_DIR&&env.WARP_CONFIG_DIR&&relative(env.MERID_CONFIG_DIR,env.WARP_CONFIG_DIR)) throw Error();
    const config=resolveConfigDir({root,configDir,env});
    const settings=await localConfig(join(config,'config.json'));
    if(!settings||typeof settings!=='object'||Array.isArray(settings)) throw Error();
    home=stateHome(settings,homeDir);
    const build=await readJson(join(root,'core/build.json'));
    if(validVersion(build?.version)) version=build.version;
    if(typeof build?.channel==='string') channel=build.channel;
    if(channel!=='public'||!version||await exists(join(root,'..','版本.json'))) throw Error();
    const record=await readInstallation(home);
    if(record===null) {
      if(await exists(join(home,'installation.json'))) throw Error();
    } else if(record.installMode!=='single-dir'||
      (record.appRoot!=null&&relative(root,await realpath(record.appRoot)))||
      (record.configDir!=null&&relative(config,record.configDir))||
      (record.stateHome!=null&&relative(home,record.stateHome))) throw Error();
    return {root,home,version,channel,kind:await exists(join(root,'.git'))?'git':'zip'};
  } catch {return {home,version,channel,kind:'managed'};}
}

function permissions(local,env) {
  const kind=typeof local==='string'?local:local.kind;
  const unverified=Array.isArray(local?.blockers)&&local.blockers.includes('origin_unverified');
  const disabledBy=kind==='managed'?'managed':env.MERID_DISABLE_UPDATE_CHECK==='1'?'environment':kind==='fork'?'fork':unverified?'origin_unverified':null;
  return {allowRemoteCheck:!disabledBy||disabledBy==='fork',allowAutoCheck:!disabledBy,allowAutoPrompt:!disabledBy,disabledBy};
}

export async function resolveUpdatePolicy(options={}) {
  const {env=process.env,runGit}=options;
  const identity=await installation(options);
  const local=identity.kind==='git'?await gitIdentity(identity.root,identity.version,env,runGit):{kind:identity.kind,blockers:[]};
  return {...identity,...local,...permissions(local,env)};
}

const validTime=value=>Number.isSafeInteger(value)&&value>=0;
const recent=(time,now,duration)=>validTime(time)&&time<=now&&now-time<duration;
const errorCodes=new Set(['git_missing','timeout','network','invalid_output','busy']);
const emptyCache={schema:1,source,latest:null,checkedAt:null,lastAttemptAt:null,failureCount:0,lastErrorCode:null};
const defaults={schema:1,autoCheck:true,skippedVersion:null,prompt:null};

async function readCache(home) {
  if(!home) return emptyCache;
  const cache=await readJson(join(home,'update-check.json')).catch(()=>null);
  if(cache?.schema!==1||cache.source!==source) return emptyCache;
  const {latest,checkedAt,lastAttemptAt,failureCount,lastErrorCode}=cache;
  if(!validTime(lastAttemptAt)||!Number.isSafeInteger(failureCount)||failureCount<0||
    (failureCount?!errorCodes.has(lastErrorCode):lastErrorCode!==null)) return emptyCache;
  if(latest===null) return checkedAt===null&&failureCount?{...emptyCache,lastAttemptAt,failureCount,lastErrorCode}:emptyCache;
  if(!validTime(checkedAt)||!validVersion(latest?.version)||latest.tag!=='v'+latest.version||
    typeof latest.commit!=='string'||!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(latest.commit)) return emptyCache;
  const {version,tag,commit}=latest;
  return {schema:1,source,latest:{version,tag,commit},checkedAt,lastAttemptAt,failureCount,lastErrorCode};
}

async function readPreferences(home) {
  const value=home?await readJson(join(home,'update-preferences.json'),defaults).catch(()=>null):null;
  const {autoCheck,skippedVersion,prompt}=value??{};
  if(value?.schema!==1||typeof autoCheck!=='boolean'||(skippedVersion!==null&&!validVersion(skippedVersion))||
    (prompt!==null&&(!validVersion(prompt?.version)||!validTime(prompt.shownAt)||
      (prompt.snoozedUntil!==null&&!validTime(prompt.snoozedUntil)))))
    return {prefs:{...defaults,autoCheck:false},invalid:true};
  return {prefs:{schema:1,autoCheck,skippedVersion,prompt},invalid:false};
}

function relationTo(local,latest) {
  if(local.kind==='managed'||!validVersion(local.version)) return 'incomparable';
  if(!latest) return 'unknown';
  const comparison=compareVersions(latest.version,local.version);
  return comparison>0?'newer':comparison<0?'ahead':'current';
}

async function snapshot(local,now,checking=false) {
  const {home,version,channel,kind,blockers}=local;
  const [cache,{prefs,invalid},updating]=await Promise.all([readCache(home),readPreferences(home),
    home&&exists(join(home,'update.lock')).catch(()=>true)]);
  const {latest,checkedAt,lastAttemptAt,failureCount,lastErrorCode}=cache;
  const {autoCheck,skippedVersion,prompt}=prefs;
  const relation=relationTo(local,latest);
  const fresh=recent(checkedAt,now,day);
  const backoff=[0,hour,6*hour,day][Math.min(failureCount,3)];
  const cached=failureCount?recent(lastAttemptAt,now,backoff):fresh;
  const samePrompt=prompt&&prompt.version===latest?.version;
  const snoozedUntil=samePrompt?prompt.snoozedUntil:null;
  const cooling=samePrompt&&(recent(prompt.shownAt,now,day)||snoozedUntil>now);
  const disabledBy=local.disabledBy??(invalid?'invalid_preferences':!autoCheck?'preferences':null);
  const shouldAutoCheck=local.allowAutoCheck&&autoCheck&&!checking&&!updating&&!cached;
  const shouldAutoPrompt=local.allowAutoPrompt&&autoCheck&&!checking&&!updating&&!lastErrorCode&&fresh&&
    relation==='newer'&&skippedVersion!==latest.version&&!cooling;
  const state=lastErrorCode?'error':!latest?'unknown':fresh?'fresh':'stale';
  const status={ok:true,schema:1,checking,local:{version,channel,kind,blockers,pathDisplay:maskInstallPath(local.root)},
    remote:{state,latest,checkedAt,errorCode:lastErrorCode},relation,
    policy:{autoCheck,disabledBy,shouldAutoCheck,shouldAutoPrompt,skippedVersion,snoozedUntil}};
  return {status,cache,prefs,invalid,updating,cached,manualCooldown:recent(lastAttemptAt,now,30000)};
}

function checkState(mode,local,current) {
  if(!local.allowRemoteCheck||mode==='auto'&&(!local.allowAutoCheck||!current.prefs.autoCheck)) return 'disabled';
  if(current.status.checking||mode==='auto'&&current.updating) return 'busy';
  if(mode==='manual'&&current.manualCooldown) return 'cooldown';
  if(mode==='auto'&&current.cached) return 'cached';
  return 'checking';
}

function validAction(body) {
  if(!body||typeof body!=='object'||Array.isArray(body)||!Object.hasOwn(body,'action')) return false;
  const keys=Object.keys(body);
  if(body.action==='clear_skip') return keys.length===1;
  if(keys.length!==2) return false;
  if(body.action==='set_auto_check') return keys.includes('enabled')&&typeof body.enabled==='boolean';
  return ['skip','snooze','claim_prompt'].includes(body.action)&&keys.includes('version')&&validVersion(body.version);
}

function lockOptions(now,isProcessAlive) {
  if(!isProcessAlive) return {now};
  return {now,probe:pid=>{
    if(isProcessAlive(pid)===false) throw Object.assign(Error(),{code:'ESRCH'});
  }};
}

export function createUpdateController(options={}) {
  const {now=Date.now,readWorkload=readUpdateWorkload,adapters,isProcessAlive,runGit,env}=options;
  const locks=lockOptions(now,isProcessAlive);
  let inFlight=null;

  async function inspect() {
    const local=await resolveUpdatePolicy(options);
    const time=now();
    const current=await snapshot(local,time,!!inFlight);
    try {
      if(!local.home) throw Error();
      current.status.workload=await readWorkload({adapters,stateHome:local.home,now:time});
    } catch {
      current.status.workload={state:'unknown',activeCount:0,jobCount:0,workflowCount:0,uncertainCount:0,
        failedSources:['workload'],checkedAt:time};
    }
    return {local,current};
  }

  async function triggerCheck(body) {
    if(!['auto','manual'].includes(body?.mode)||Object.keys(body).length!==1) return {ok:false,errorCode:'invalid_request'};
    const {mode}=body;
    const {local,current}=await inspect();
    const state=checkState(mode,local,current);
    if(state!=='checking'||inFlight) return {ok:true,state:inFlight?'busy':state,status:current.status};
    const started=Promise.withResolvers();
    const busy={ok:true,state:'busy',status:current.status};
    inFlight=withLock(join(local.home,'update-check.lock'),async()=>{
      const latestLocal=await resolveUpdatePolicy(options);
      const locked=await snapshot(latestLocal,now());
      const next=latestLocal.home===local.home?checkState(mode,latestLocal,locked):'disabled';
      const status={...locked.status,workload:current.status.workload};
      if(next!=='checking') {started.resolve({ok:true,state:next,status});return;}
      status.checking=true;
      status.policy.shouldAutoCheck=false;
      status.policy.shouldAutoPrompt=false;
      started.resolve({ok:true,state:'checking',status});
      const result=await probeLatestRelease({runGit,env});
      const lastAttemptAt=now();
      const cache=result.ok?{...emptyCache,latest:result.latest,checkedAt:lastAttemptAt,lastAttemptAt}:
        {...locked.cache,lastAttemptAt,failureCount:locked.cache.failureCount+1,lastErrorCode:result.errorCode};
      await atomicJson(join(local.home,'update-check.json'),cache);
    },{...locks,waitMs:0}).catch(()=>started.resolve(busy)).finally(()=>{inFlight=null;});
    return started.promise;
  }

  async function updatePreferences(body) {
    if(!validAction(body)) return {ok:false,errorCode:'invalid_request'};
    const {action,version,enabled}=body;
    const local=action==='claim_prompt'?await resolveUpdatePolicy(options):await installation(options);
    const denied=action==='claim_prompt'?{ok:true,granted:false}:{ok:false,errorCode:'disabled'};
    if(local.kind==='managed'||action==='claim_prompt'&&!local.allowAutoPrompt) return denied;
    try {
      return await withLock(join(local.home,'update-preferences.lock'),async()=>{
        const disk=await installation(options);
        if(disk.home!==local.home||disk.kind==='managed') return denied;
        const time=now();
        let prefs;
        if(action==='claim_prompt') {
          if((disk.kind==='zip')!==(local.kind==='zip')) return denied;
          const policy={...local,version:disk.version,...permissions(local,env??process.env)};
          const current=await snapshot(policy,time,!!inFlight);
          if(!current.status.policy.shouldAutoPrompt||current.status.remote.latest.version!==version) return denied;
          prefs=current.prefs;
        } else {
          const current=await readPreferences(local.home);
          if(current.invalid&&action!=='set_auto_check') return {ok:false,errorCode:'invalid_preferences'};
          prefs=current.prefs;
        }
        if(action==='set_auto_check') prefs.autoCheck=enabled;
        else if(action==='skip') prefs.skippedVersion=version;
        else if(action==='clear_skip') prefs.skippedVersion=null;
        else prefs.prompt={version,shownAt:time,snoozedUntil:action==='snooze'?time+day:null};
        await atomicJson(join(local.home,'update-preferences.json'),prefs);
        return action==='claim_prompt'?{ok:true,granted:true}:{ok:true};
      },locks);
    } catch {return {ok:false,errorCode:'busy'};}
  }

  return {getStatus:async()=>(await inspect()).current.status,triggerCheck,updatePreferences,waitForIdle:async()=>{await inFlight;}};
}
