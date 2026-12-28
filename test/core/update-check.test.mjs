import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {hostname,tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createUpdateController,probeLatestRelease,resolveUpdatePolicy} from '../../core/update-check.mjs';
import {OFFICIAL_REPO_URL} from '../../core/updater.mjs';
import {withLock} from '../../core/task-store.mjs';

const hour=3600000, day=24*hour, sha='f'.repeat(40);
const tags=version=>`${sha}\trefs/tags/v${version}\n`;
const release=version=>({tag:'v'+version,version,commit:sha});
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'merid-check-'));
  t.after(()=>rm(base,{recursive:true,force:true,maxRetries:4}));
  const repoRoot=join(base,'repo'), home=join(base,'state'), build=join(repoRoot,'core/build.json');
  const put=async(path,value)=>{
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,typeof value==='string'?value:JSON.stringify(value));
  };
  const install=version=>put(build,{channel:'public',version});
  await install('1.0.0');
  await put(join(repoRoot,'config/config.json'),{stateHome:home});
  let time=1800000000000,calls=0;
  const options={repoRoot,homeDir:base,env:{},now:()=>time,runGit:async()=>{calls++;return tags('2.0.0');}};
  const controller=extra=>createUpdateController({...options,...extra});
  const run=async(client,mode='auto')=>{
    const result=await client.triggerCheck({mode});
    await client.waitForIdle();
    return result.state;
  };
  return {base,build,home,put,install,options,controller,run,advance:ms=>{time+=ms;},calls:()=>calls,
    cache:join(home,'update-check.json'),prefs:join(home,'update-preferences.json')};
}

test('identity defaults to managed for missing, malformed, conflicting and non-public builds; environment forbids manual checks too',async t=>{
  const {base,build,home,put,install,options,controller,calls,run}=await fixture(t);
  const denied=async(disabledBy='managed')=>{
    const policy=await resolveUpdatePolicy(options);
    if(disabledBy==='managed') assert.equal(policy.kind,'managed');
    assert.equal(policy.disabledBy,disabledBy);
    for(const key of ['allowAutoCheck','allowRemoteCheck','allowAutoPrompt']) assert.equal(policy[key],false);
    for(const mode of ['auto','manual'])assert.equal(await run(controller(),mode),'disabled');
    assert.equal(calls(),0);
  };
  await rm(build); await denied();
  for(const invalid of ['{',{version:'1.0.0'},{channel:'stable',version:'1.0.0'},{channel:'public',version:'1.0.0-rc'}]) {
    await put(build,invalid); await denied();
  }
  await install('5.1.0');
  assert.equal((await resolveUpdatePolicy(options)).kind,'zip');
  const marker=join(base,'版本.json'),record=join(home,'installation.json');
  await put(marker,{}); await denied(); await rm(marker);
  for(const conflict of ['{',{installMode:'managed'},{installMode:'single-dir',appRoot:base}]) {
    await put(record,conflict); await denied();
  }
  await rm(record);
  options.env.MERID_DISABLE_UPDATE_CHECK='1'; await denied('environment');
});

test('Git classification is live even with fresh cache; forks require a manual check',async t=>{
  const {options,controller,run}=await fixture(t);
  await mkdir(join(options.repoRoot,'.git'));
  let origin=OFFICIAL_REPO_URL,shallow='false',dirty='',branch='main',refs='',probes=0;
  options.runGit=async(args,{env})=>{
    assert.equal(env.GIT_OPTIONAL_LOCKS,'0');
    if(args.includes('ls-remote')) {probes++;return tags('2.0.0');}
    assert.equal(env.GIT_ALLOW_PROTOCOL,'');
    if(args.includes('--show-toplevel'))return options.repoRoot;
    if(args.includes('remote.origin.url')) {
      if(origin===null)throw Object.assign(Error(),{code:1});
      return origin;
    }
    if(args.includes('--is-shallow-repository'))return shallow;
    if(args.includes('status'))return dirty;
    if(args.includes('--abbrev-ref'))return branch;
    if(args.includes('for-each-ref'))return refs;
    throw Error('unexpected command');
  };
  const client=controller();
  assert.equal((await client.getStatus()).local.kind,'public-ready');
  origin=null;
  assert.equal((await resolveUpdatePolicy(options)).kind,'fork');
  origin='https://example.invalid/fork.git';
  assert.equal(await run(client),'disabled');
  assert.equal(await run(client,'manual'),'checking');
  assert.equal((await client.getStatus()).policy.shouldAutoPrompt,false);
  origin=OFFICIAL_REPO_URL; shallow='true'; dirty=' M file'; branch='topic';
  const blocked=await client.getStatus();
  assert.equal(blocked.local.kind,'public-blocked');
  assert.deepEqual(blocked.local.blockers,['shallow','dirty','branch']);
  assert.equal(blocked.policy.shouldAutoPrompt,true);
  shallow='false'; dirty=''; branch='HEAD'; refs='refs/tags/v1.0.0';
  assert.equal((await client.getStatus()).local.kind,'public-ready');
  refs='refs/tags/v1.0.0-dev';
  assert.deepEqual((await client.getStatus()).local.blockers,['branch']);
  const missing=await resolveUpdatePolicy({...options,runGit:async()=>{throw Object.assign(Error(),{code:'ENOENT'});}});
  assert.deepEqual(missing.blockers,['origin_unverified','git_unavailable']);
  assert.equal(missing.allowRemoteCheck,false);
  assert.equal(missing.allowAutoCheck,false);
  assert.equal(missing.allowAutoPrompt,false);
  assert.equal(missing.disabledBy,'origin_unverified');
  assert.equal(probes,1);
});

test('probe has a fixed destination, isolated Git config, strict limits and bounded failures',async()=>{
  let seen;
  const result=await probeLatestRelease({env:{GIT_DIR:'bad',git_ssl_no_verify:'1',PATH:'preserved'},runGit:async(args,options)=>{
    seen={args,options};return {stdout:tags('1.9.0')+tags('1.10.0'),stderr:'private'};
  }});
  assert.deepEqual(result,{ok:true,latest:release('1.10.0')});
  const {args,options:{timeout,maxBuffer,cwd,env}}=seen;
  assert.deepEqual(args.slice(-3),['ls-remote','--tags',OFFICIAL_REPO_URL+'.git']);
  assert.equal(timeout,8000);assert.equal(maxBuffer,1024*1024);assert.equal(cwd,tmpdir());
  assert.deepEqual(env,{PATH:'preserved',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',
    GIT_ALLOW_PROTOCOL:'https',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',LC_ALL:'C'});
  for(const flag of ['--no-optional-locks','--no-replace-objects','core.hooksPath=/dev/null','gc.auto=0','core.fsmonitor=false',
    'http.followRedirects=false','credential.helper=','credential.interactive=false','http.sslVerify=true','http.lowSpeedLimit=1','http.lowSpeedTime=8'])assert.ok(args.includes(flag),flag);
  for(const [code,errorCode] of [['ENOENT','git_missing'],['ETIMEDOUT','timeout'],['ERR_CHILD_PROCESS_STDIO_MAXBUFFER','invalid_output'],['EBUSY','busy'],[128,'network']]) {
    const failure=await probeLatestRelease({runGit:async()=>{throw Object.assign(Error('private'),{code,stderr:'private'});}});
    assert.deepEqual(failure,{ok:false,errorCode});
  }
  assert.equal((await probeLatestRelease({runGit:async()=>'garbage'})).errorCode,'invalid_output');
  for(const allowLocalOrigin of ['relative','https://example.invalid','//server/share']) {
    let called=false;
    assert.equal((await probeLatestRelease({allowLocalOrigin,runGit:async()=>{called=true;}})).ok,false);
    assert.equal(called,false);
  }
});

test('actual git probe accepts only explicitly injected local repository in offline tests',async t=>{
  const {base}=await fixture(t);
  const git=(...args)=>execFileSync('git',args,{cwd:base,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q');
  const commit=git('-c','user.name=Fixture','-c','user.email=test@example.org','commit-tree',git('write-tree'),'-m','release');
  git('update-ref','refs/tags/v1.2.3',commit);
  assert.deepEqual(await probeLatestRelease({allowLocalOrigin:base}),{ok:true,latest:{...release('1.2.3'),commit}});
});

test('local Git status reads the real index without changing it or invoking a remote operation',async t=>{
  const {options,controller,install,home}=await fixture(t);
  const git=(...args)=>execFileSync('git',args,{cwd:options.repoRoot,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('add','core/build.json');
  const commit=git('-c','user.name=Fixture','-c','user.email=test@example.org','commit-tree',git('write-tree'),'-m','public');
  git('update-ref','refs/heads/main',commit);
  const client=controller({env:process.env,runGit:undefined});
  assert.equal((await client.getStatus()).local.kind,'fork');
  git('remote','add','origin',OFFICIAL_REPO_URL);
  const index=join(options.repoRoot,'.git/index'),before=await stat(index);
  assert.equal((await client.getStatus()).local.kind,'public-ready');
  await install('1.0.1');
  assert.deepEqual((await client.getStatus()).local.blockers,['dirty']);
  assert.equal((await stat(index)).mtimeMs,before.mtimeMs);
  await assert.rejects(readdir(home),{code:'ENOENT'});
});

test('a policy change while reading jobs must stop the pending launch, even for manual calls',async t=>{
  const {options,controller,calls,run,put,base}=await fixture(t);
  const client=controller({readWorkload:async()=>{
    options.env.MERID_DISABLE_UPDATE_CHECK='1';
    return {state:'clear'};
  }});
  assert.equal(await run(client,'manual'),'disabled');
  delete options.env.MERID_DISABLE_UPDATE_CHECK;
  const changed=controller({readWorkload:async()=>{
    await put(join(base,'版本.json'),{});
    return {state:'clear'};
  }});
  const result=await changed.triggerCheck({mode:'auto'});
  await changed.waitForIdle();
  assert.equal(result.state,'disabled');
  assert.equal(result.status.local.kind,'managed');
  assert.equal(calls(),0);
});

test('status never creates state or probes; TTL, manual cooldown and disk version are independent',async t=>{
  const {controller,run,home,cache,install,calls,advance,put}=await fixture(t);
  const client=controller();
  const initial=await client.getStatus();
  assert.ok(initial.policy.shouldAutoCheck);
  assert.equal(initial.relation,'unknown');
  assert.equal(calls(),0);
  await assert.rejects(readdir(home),{code:'ENOENT'});
  assert.equal(await run(client),'checking');
  const stored=JSON.parse(await readFile(cache));
  assert.deepEqual(Object.keys(stored).sort(),['checkedAt','failureCount','lastAttemptAt','lastErrorCode','latest','schema','source']);
  assert.equal((await client.getStatus()).relation,'newer');
  await install('2.0.0'); assert.equal((await client.getStatus()).relation,'current');
  await install('3.0.0'); assert.equal((await client.getStatus()).relation,'ahead');
  advance(29999); assert.equal(await run(client,'manual'),'cooldown');
  advance(1); assert.equal(await run(client,'manual'),'checking');
  advance(day-1); assert.equal(await run(client),'cached');
  advance(1); assert.equal(await run(client),'checking');
  advance(-1); assert.equal(await run(client),'checking');
  assert.equal(calls(),4);
  for(const broken of ['{',{...stored,source:'foreign'},{...stored,latest:{...stored.latest,tag:'v9.8.7'}}]) {
    await put(cache,broken);
    const status=await client.getStatus();
    assert.equal(status.remote.latest,null);
    assert.ok(status.policy.shouldAutoCheck&&!status.policy.shouldAutoPrompt);
  }
});

test('failed attempts back off 1/6/24 hours, manual bypasses backoff, success resets failures',async t=>{
  const {controller,run,advance,cache}=await fixture(t);
  let fail=true;
  const client=controller({runGit:async()=>{if(fail)throw Error('do not leak');return tags('2.0.0');}});
  for(const delay of [hour,6*hour,day,day]) {
    assert.equal(await run(client),'checking');
    const status=await client.getStatus();
    assert.equal(status.remote.errorCode,'network');
    assert.equal(status.relation,'unknown');
    advance(delay-1);assert.equal(await run(client),'cached');advance(1);
  }
  assert.equal(await run(client),'checking');
  advance(30000);fail=false;
  assert.equal(await run(client,'manual'),'checking');
  assert.equal(JSON.parse(await readFile(cache)).failureCount,0);
  advance(day);fail=true;await run(client);
  const stale=await client.getStatus();
  assert.equal(stale.remote.latest.version,'2.0.0');
  assert.equal(stale.policy.shouldAutoPrompt,false);
  advance(hour);assert.ok((await client.getStatus()).policy.shouldAutoCheck);
});

test('corrupt preferences fail closed without repair on status or manual probe; actions have exact schemas',async t=>{
  const {controller,run,prefs,put}=await fixture(t),client=controller();
  for(const invalid of ['{',null,{schema:1,autoCheck:'true'},{schema:1,autoCheck:true,skippedVersion:null,prompt:{}}]) {
    await put(prefs,invalid);
    const before=await readFile(prefs,'utf8'),status=await client.getStatus();
    assert.equal(status.policy.disabledBy,'invalid_preferences');
    assert.equal(status.policy.autoCheck,false);
    assert.equal(await run(client),'disabled');
    assert.equal(await readFile(prefs,'utf8'),before);
  }
  assert.equal(await run(client,'manual'),'checking');
  assert.equal((await client.getStatus()).policy.autoCheck,false);
  for(const bad of [null,{}, {action:'set_auto_check',enabled:1},{action:'clear_skip',path:'x'},
    {action:'claim_prompt',version:'2.0.0',url:'x'},{action:'skip',version:'v2.0.0'},{action:'snooze',version:'2.0.0\n'}])
    assert.equal((await client.updatePreferences(bad)).ok,false);
  await client.updatePreferences({action:'set_auto_check',enabled:true});
  assert.ok((await client.getStatus()).policy.shouldAutoPrompt);
});

test('check returns before slow Git; other controllers see busy, preference writes stay independent',async t=>{
  const {controller,home,run,calls}=await fixture(t);
  const pending=Promise.withResolvers();
  const client=controller({runGit:async(args,options)=>{
    assert.equal(options.timeout,8000);
    return pending.promise;
  }});
  const other=controller();
  const timeout=setTimeout(()=>pending.resolve(''),8000);
  const start=Date.now();
  try {
    const result=await client.triggerCheck({mode:'auto'});
    assert.equal(result.state,'checking'); assert.equal(result.status.checking,true);
    assert.equal((await client.triggerCheck({mode:'manual'})).state,'busy');
    assert.equal(await run(other),'busy');
    assert.ok((await other.updatePreferences({action:'set_auto_check',enabled:false})).ok);
    assert.ok(Date.now()-start<3000);
  } finally {clearTimeout(timeout);pending.resolve(tags('2.0.0'));await client.waitForIdle();}
  const status=await other.getStatus();
  assert.ok(!status.checking&&!status.policy.autoCheck&&!status.policy.shouldAutoPrompt);
  assert.equal(status.relation,'newer');assert.equal(calls(),0);
  assert.deepEqual((await readdir(home)).sort(),['update-check.json','update-preferences.json']);
});

test('update lock prevents auto launch and lock owners are retained unless demonstrably dead',async t=>{
  const {controller,home,run,put,options,calls}=await fixture(t);
  const updating=join(home,'update.lock'), lock=join(home,'update-check.lock');
  await put(updating,'owned');
  assert.equal(await run(controller()),'busy');await rm(updating);
  const owner=join(lock,'owner.json');
  await put(owner,{pid:12345,host:hostname(),createdAt:new Date(options.now()-day).toISOString()});
  for(const isProcessAlive of [()=>true,()=>undefined,()=>{throw Error('unverifiable');}]) {
    assert.equal(await run(controller({isProcessAlive})),'busy');
    assert.ok(await readFile(owner));
  }
  assert.equal(calls(),0);
  assert.equal(await run(controller({isProcessAlive:()=>false})),'checking');
});

test('prompt grants are atomic across controllers and recheck disk after acquiring preference lock',async t=>{
  const {controller,run,home,install,advance}=await fixture(t);
  const client=controller(),other=controller(); await run(client);
  const claim={action:'claim_prompt',version:'2.0.0'};
  const results=await Promise.all([client.updatePreferences(claim),other.updatePreferences(claim)]);
  assert.deepEqual(results.map(row=>row.granted).sort(),[false,true]);
  advance(day-1); assert.equal((await client.updatePreferences(claim)).granted,false);
  advance(1); await run(client);
  let waiting;
  await withLock(join(home,'update-preferences.lock'),async()=>{
    waiting=other.updatePreferences(claim);
    await install('2.0.0');
  });
  assert.deepEqual(await waiting,{ok:true,granted:false});
  await install('1.0.0');
  assert.equal((await client.updatePreferences({...claim,version:'9.0.0'})).granted,false);
  assert.deepEqual(await client.updatePreferences(claim),{ok:true,granted:true});
  await client.updatePreferences({...claim,action:'snooze'});
  advance(day-1);assert.equal((await client.getStatus()).policy.shouldAutoPrompt,false);
  advance(1);await run(client);assert.ok((await client.getStatus()).policy.shouldAutoPrompt);
  await client.updatePreferences({...claim,action:'skip'});
  assert.equal((await client.updatePreferences(claim)).granted,false);
  advance(day);await run(controller({runGit:async()=>tags('2.0.1')}));
  assert.ok((await client.getStatus()).policy.shouldAutoPrompt);
  await client.updatePreferences({action:'clear_skip'});
  assert.equal((await client.getStatus()).policy.skippedVersion,null);
});
