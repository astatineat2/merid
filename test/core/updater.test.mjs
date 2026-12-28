import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {runUpdate, latestRelease, officialOrigin, canonicalOfficialOrigin, OFFICIAL_REPO_URL, compareVersions} from '../../core/updater.mjs';
import {updateCli} from '../../scripts/update.mjs';

const gitEnv = {...process.env, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'test@example.org', GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'test@example.org'};
function git(cwd,...args) {
  return execFileSync('git',args,{cwd,encoding:'utf8',env:gitEnv,windowsHide:true,stdio:['ignore','pipe','pipe']}).trim();
}
async function put(file,value) {
  await mkdir(dirname(file),{recursive:true});
  await writeFile(file,typeof value==='string'?value:JSON.stringify(value));
}
async function snapshot(root) {
  const rows=[];
  for (const name of (await readdir(root,{recursive:true})).sort()) {
    const path=join(root,name), info=await lstat(path);
    rows.push([name,info.mtimeMs,info.isFile()?(await readFile(path)).toString('base64'):null]);
  }
  return rows;
}
async function fixture(t,{post=0,extra={},engine='24.x',channel='public',version='1.10.0'}={}) {
  const base=await mkdtemp(join(tmpdir(),'merid-update-'));
  t.after(()=>rm(base,{recursive:true,force:true,maxRetries:6}));
  const repoRoot=join(base,'repo'), origin=join(base,'origin.git'), home=join(base,'state');
  const source=join(base,'source'), configDir=join(repoRoot,'config');
  git(base,'init','-b','main',source);
  async function revision(number,parent) {
    await put(join(source,'package.json'),{version:number,engines:{node:engine}});
    await put(join(source,'core/build.json'),{version:parent?version:number,channel:parent?channel:'public'});
    git(source,'add','-f','.');
    const sha=git(source,'commit-tree',git(source,'write-tree'),...parent?['-p',parent]:[],'-m',number);
    git(source,'update-ref','refs/heads/main',sha);
    return sha;
  }
  await put(join(source,'.gitignore'),'config/\nlocal/\n');
  const old=await revision('1.9.0');
  git(source,'tag','v1.9.0',old);
  git(base,'clone','--bare',source,origin);
  git(base,'clone',origin,repoRoot);
  await put(join(source,'scripts/setup.mjs'),post==='crash'?"throw Error('crash')":
    `if(process.argv.slice(2).join(' ')!=='--check --json')throw Error();console.log(JSON.stringify({status:'${['clean','drift','error'][post]}',exitCode:${post}}));process.exitCode=${post};`);
  for (const [name,value] of Object.entries(extra)) await put(join(source,name),value);
  const target=await revision('1.10.0',old);
  git(source,'tag','-a','v1.10.0','-m','release',target);
  git(source,'push',origin,'refs/tags/v1.10.0');
  await put(join(configDir,'config.json'),{stateHome:home});
  const run=options=>runUpdate({repoRoot,configDir,allowedOrigins:[origin],...options});
  const head=()=>git(repoRoot,'rev-parse','HEAD');
  return {base,repoRoot,origin,configDir,home,old,target,run,head};
}

test('strict origins and version ordering including peeled tags',()=>{
  for (const url of ['https://github.com/astatineat2/merid.git','git@github.com:astatineat2/warp','ssh://git@github.com/astatineat2/merid']) assert.ok(officialOrigin(url));
  for (const url of ['https://user@github.com/astatineat2/merid','https://github.com.evil/astatineat2/merid','https://github.com/astatineat2/warp-more','ext::bad','file:///repo','git@github.com:evil/astatineat2/warp']) assert.equal(officialOrigin(url),false);
  const sha='a'.repeat(40), other='b'.repeat(40);
  const release=latestRelease(['v9.0.0-rc','v2.9.8','v2.10.0^{}','v2.10.0','v3.0'].map(tag=>(tag.endsWith('{}')?sha:other)+'\trefs/tags/'+tag).join('\n'));
  assert.equal(release.tag,'v2.10.0');
  assert.equal(release.commit,sha);
});

test('shared release helpers and human-only long task warning',async t=>{
  assert.equal(OFFICIAL_REPO_URL,'https://github.com/astatineat2/merid');
  assert.equal(compareVersions('1.9007199254740993.0','1.9007199254740992.0'),1);
  const {repoRoot,configDir,origin}=await fixture(t);
  for(const json of [false,true]) {
    let text='';
    const code=await updateCli(json?['--check','--json']:['--check'],{repoRoot,configDir,
      allowedOrigins:[origin],input:{isTTY:false},output:{write:chunk=>{text+=chunk;}}});
    assert.equal(code,0);
    if(json) assert.equal(JSON.parse(text).status,'update_available');
    else assert.match(text,/更新前请先停止所有经纬长任务，更新期间不要启动新任务；完成后请重启对应宿主。/);
  }
});

test('check and preview leave worktree, git metadata and state untouched',async t=>{
  const data=await fixture(t), before=await snapshot(data.repoRoot);
  const inherited={GIT_DIR:join(data.base,'invalid'),GIT_INDEX_FILE:join(data.base,'invalid-index'),
    GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'remote.origin.url',GIT_CONFIG_VALUE_0:'file:///invalid',GIT_SSL_NO_VERIFY:'1'};
  const original={...process.env};
  t.after(()=>{
    for (const key of Object.keys(inherited)) {
      if (original[key]===undefined) delete process.env[key]; else process.env[key]=original[key];
    }
  });
  Object.assign(process.env,inherited);
  const check=await data.run({check:true,yes:true});
  assert.equal(check.status,'update_available',JSON.stringify(check));
  assert.equal(check.plan.commit,data.target);
  assert.equal((await data.run()).status,'preview');
  assert.deepEqual(await snapshot(data.repoRoot),before);
  await assert.rejects(lstat(data.home),{code:'ENOENT'});
});

test('recheck local edits after confirmation; refuse unrelated history and untagged detached HEAD',async t=>{
  const data=await fixture(t);
  const result=await data.run({confirm:async()=>{
    await put(join(data.repoRoot,'.gitignore'),'local-change');
    return true;
  }});
  assert.equal(result.exitCode,2);
  assert.equal(data.head(),data.old);
  const other=git(data.repoRoot,'commit-tree',git(data.repoRoot,'write-tree'),'-m','independent');
  await put(join(data.repoRoot,'.gitignore'),'config/\nlocal/\n');
  git(data.repoRoot,'update-ref','refs/heads/main',other);
  assert.equal((await data.run({yes:true})).exitCode,2);
  git(data.repoRoot,'switch','--detach',other);
  assert.equal((await data.run({check:true})).exitCode,2);
  assert.equal(data.head(),other);
});

for (const detached of [false,true]) test('annotated release fast-forward, backup and repeat check: detached='+detached,async t=>{
  const data=await fixture(t);
  if (detached) git(data.repoRoot,'switch','--detach','v1.9.0');
  await put(join(data.configDir,'nested/sample'),'private-value');
  const result=await data.run({yes:true});
  assert.equal(result.status,'updated',JSON.stringify(result));
  assert.equal(data.head(),data.target);
  assert.equal(git(data.repoRoot,'branch','--show-current'),detached?'':'main');
  assert.equal(await readFile(join(result.plan.backupDir,'nested/sample'),'utf8'),'private-value');
  assert.doesNotMatch(JSON.stringify(result),/private-value/);
  assert.equal((await data.run({check:true})).status,'up_to_date');
  await assert.rejects(lstat(join(data.home,'update.lock')),{code:'ENOENT'});
});

test('reject managed, stable, nested, ZIP and non-official origins before network',async t=>{
  const data=await fixture(t), {repoRoot,base,home,run}=data;
  const blocked=async()=>assert.equal((await run({yes:true})).exitCode,2);
  await put(join(base,'版本.json'),{}); await blocked(); await rm(join(base,'版本.json'));
  await put(join(home,'installation.json'),{installMode:'managed'}); await blocked(); await rm(join(home,'installation.json'));
  const nested=join(repoRoot,'nested');
  await put(join(nested,'core/build.json'),{version:'1.0.0',channel:'public'});
  assert.equal((await run({repoRoot:nested,check:true})).exitCode,2);
  git(repoRoot,'remote','set-url','origin','https://example.invalid/astatineat2/merid'); await blocked();
  await rename(join(repoRoot,'.git'),join(base,'metadata'));
  assert.equal((await run({yes:true})).status,'zip_install');
  assert.equal((await run({check:true})).status,'update_available');
  await put(join(repoRoot,'core/build.json'),{version:'1.9.0',channel:'stable'});
  assert.equal((await run({check:true})).exitCode,2);
});

test('dirty, Git operations, shallow, sparse, branch and concurrent lock are refused',async t=>{
  const {run,repoRoot,home,old}=await fixture(t);
  const blocked=async()=>assert.equal((await run({yes:true})).exitCode,2);
  for (const name of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','BISECT_LOG','rebase-merge/current','rebase-apply/applying','index.lock','shallow']) {
    await put(join(repoRoot,'.git',name),old+'\n'); await blocked();
    await rm(join(repoRoot,'.git',name.split('/')[0]),{recursive:true});
  }
  git(repoRoot,'config','core.sparseCheckout','true'); await blocked();
  git(repoRoot,'config','core.sparseCheckout','false');
  git(repoRoot,'switch','-c','topic'); await blocked(); git(repoRoot,'switch','main');
  await put(join(home,'update.lock'),'owned'); await blocked();
  assert.equal(await readFile(join(home,'update.lock'),'utf8'),'owned');
  await rm(join(home,'update.lock'));
  await put(join(repoRoot,'.gitignore'),'dirty'); await blocked();
});

test('offline never reports current; backup failure and changed tag abort before switching',async t=>{
  const data=await fixture(t), {origin,home,run,old,repoRoot}=data;
  await rename(origin,origin+'.gone');
  assert.equal((await run({check:true})).exitCode,1);
  await rename(origin+'.gone',origin);
  await put(join(home,'update-backups'),'occupied');
  assert.notEqual((await run({yes:true})).exitCode,0);
  assert.equal(git(repoRoot,'for-each-ref','refs/merid-update'),'');
  await rm(join(home,'update-backups'));
  const changed=await run({confirm:async()=>{git(origin,'update-ref','refs/tags/v1.10.0',old);return true;}});
  assert.equal(changed.exitCode,1,JSON.stringify(changed));
  assert.equal(data.head(),old);
});

test('untracked and ignored files, case and directory collisions are never overwritten',async t=>{
  const data=await fixture(t,{extra:{'local/Cache':'new','thing/file':'new','folder':'new'}});
  for (const name of ['local/cache','thing','folder/child']) {
    const file=join(data.repoRoot,name);
    await put(file,'mine');
    const result=await data.run({yes:true});
    assert.equal(result.exitCode,2,JSON.stringify(result));
    assert.equal(await readFile(file,'utf8'),'mine');
    await rm(file);
  }
});

test('linked backup path, unsafe state and local junction collision fail closed',async t=>{
  const {base,home,repoRoot,run,head,old,configDir}=await fixture(t,{extra:{'junction/new':'test'}});
  const outside=join(base,'outside');
  await mkdir(outside);
  await mkdir(home);
  await symlink(outside,join(home,'update-backups'),'junction');
  assert.equal((await run({yes:true})).exitCode,2);
  assert.deepEqual(await readdir(outside),[]);
  await rm(join(home,'update-backups'));
  await put(join(configDir,'config.json'),{stateHome:join(repoRoot,'state')});
  assert.equal((await run({yes:true})).exitCode,2);
  await assert.rejects(lstat(join(repoRoot,'state')),{code:'ENOENT'});
  await put(join(configDir,'config.json'),{stateHome:home});
  await symlink(outside,join(repoRoot,'junction'),'junction');
  assert.equal((await run({yes:true})).exitCode,2);
  assert.deepEqual(await readdir(outside),[]);
  assert.equal(head(),old);
});

test('non-interactive JSON CLI previews by default and prints an exact rollback command on failure',async t=>{
  const data=await fixture(t,{post:'crash'});
  git(data.repoRoot,'switch','--detach','v1.9.0');
  const invoke=async(args,code)=>{
    let text='';
    const result=await updateCli([...args,'--json'],{repoRoot:data.repoRoot,configDir:data.configDir,
      allowedOrigins:[data.origin],input:{isTTY:false},output:{write:chunk=>{text+=chunk;}}});
    assert.equal(result,code,text);
    return JSON.parse(text);
  };
  assert.equal((await invoke([],0)).status,'preview');
  assert.equal(data.head(),data.old);
  const failure=await invoke(['--yes'],1);
  assert.ok(failure.rollbackCommand.endsWith('switch --detach '+data.old));
  assert.equal(data.head(),data.target);
});

for (const invalid of [{channel:'stable'},{version:'0.0.0'},{engine:'18.x'}]) test('reject invalid target '+JSON.stringify(invalid),async t=>{
  const data=await fixture(t,invalid);
  assert.equal((await data.run({yes:true})).exitCode,1);
  assert.equal(data.head(),data.old);
});

for (const post of [1,2,'crash']) test('post-check distinguishes drift from failure: '+post,async t=>{
  const data=await fixture(t,{post});
  let asked=false;
  const result=await data.run({yes:true,confirmRollback:async()=>{asked=true;return true;}});
  assert.equal(asked,post!==1,JSON.stringify(result));
  assert.equal(data.head(),post===1?data.target:data.old);
  assert.equal(result.exitCode,post===1?0:1);
  if(post===1) assert.match(result.message,/npm run setup/);
});

test('legacy official warp origins canonicalize to merid without redirects and stale locks self-heal',async t=>{
  assert.equal(canonicalOfficialOrigin('https://github.com/astatineat2/warp'),'https://github.com/astatineat2/merid.git');
  assert.equal(canonicalOfficialOrigin('https://github.com/astatineat2/warp.git'),'https://github.com/astatineat2/merid.git');
  assert.equal(canonicalOfficialOrigin('git@github.com:astatineat2/warp.git'),'git@github.com:astatineat2/merid.git');
  assert.equal(canonicalOfficialOrigin('ssh://git@github.com/astatineat2/warp'),'ssh://git@github.com/astatineat2/merid.git');
  assert.equal(canonicalOfficialOrigin('https://github.com/other/warp.git'),null);

  const data=await fixture(t);
  await mkdir(data.home,{recursive:true});
  const lockPath=join(data.home,'update.lock');
  await writeFile(lockPath,JSON.stringify({pid:process.pid,at:Date.now()}));
  const busy=await data.run({yes:true});
  assert.equal(busy.exitCode,2);
  assert.ok(busy.message.includes('update.lock'),busy.message);

  // Use a non-existent high PID so processAlive returns false and stale lock auto-recovers
  await writeFile(lockPath,JSON.stringify({pid:99999999,at:Date.now()-60000}));
  const recovered=await data.run({yes:true});
  assert.equal(recovered.exitCode,0,JSON.stringify(recovered));
  assert.equal(recovered.status,'updated');
});

test('updater has no destructive fallback',async()=>{
  for(const path of ['core/updater.mjs','scripts/update.mjs']) {
    const source=await readFile(resolve(import.meta.dirname,'../..',path),'utf8');
    assert.doesNotMatch(source,/--hard|git\(\s*['"](?:clean|stash|checkout)['"]|git\s+(?:clean|stash|checkout\s+-f)/);
  }
});
