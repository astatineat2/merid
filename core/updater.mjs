import {execFile} from 'node:child_process';
import {lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {promisify} from 'node:util';
import {configDirEnv, localConfig, resolveConfigDir, stateHome} from '../adapters/adapter-contract.mjs';
import {readInstallation} from './installation.mjs';

const execute = promisify(execFile);
export const OFFICIAL_REPO_URL = 'https://github.com/astatineat2/merid';
const versionPattern = /^\d+\.\d+\.\d+$/;
const releaseRef = /^refs\/tags\/v(\d+)\.(\d+)\.(\d+)(\^\{\})?$/;
const managed = '此安装由发布流程管理，请使用受管发布流更新。';
const migration = 'ZIP 安装不能原地更新。请另行克隆官方仓库，迁移配置并运行 npm run setup。';

function stop(message, status='blocked', exitCode=2) {
  throw Object.assign(new Error(message),{status,exitCode});
}

const officialOriginPattern = /^(https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)astatineat2\/(merid|warp)(\.git)?$/i;
export function officialOrigin(url) {
  return officialOriginPattern.test(url);
}
export function canonicalOfficialOrigin(url) {
  const match = officialOriginPattern.exec(url);
  if (!match) return null;
  return `${match[1].toLowerCase()}astatineat2/merid.git`;
}

export function compareVersions(left,right) {
  const other = right.split('.').map(BigInt);
  for (const [index,part] of left.split('.').entries()) {
    const difference = BigInt(part) - other[index];
    if (difference) return difference > 0 ? 1 : -1;
  }
  return 0;
}

export function latestRelease(output) {
  const tags = new Map();
  for (const line of output.split(/\r?\n/)) {
    const [sha,ref] = line.split('\t');
    const match = releaseRef.exec(ref);
    if (!match || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(sha)) continue;
    const version = match.slice(1,4).join('.');
    if (match[4] || !tags.has(version)) tags.set(version,{version,tag:'v'+version,commit:sha});
  }
  return [...tags.values()].sort((left,right)=>compareVersions(right.version,left.version))[0];
}

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function gitClient(root,timeout,local) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',
    GIT_ALLOW_PROTOCOL:local?'file':'https:ssh',GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',LC_ALL:'C'});
  const flags = ['--no-optional-locks','--no-replace-objects','-c','core.hooksPath=/dev/null','-c','gc.auto=0',
    '-c','core.fsmonitor=false','-c','submodule.recurse=false','-c','merge.autoStash=false','-c','http.followRedirects=false',
    '-c','credential.helper=','-c','credential.interactive=false','-c','http.sslVerify=true'];
  return async function git(...args) {
    try {
      const network = ['ls-remote','fetch'].includes(args[0]);
      const result = await execute('git',[...flags,...args],{cwd:root,env:network?env:{...env,GIT_ALLOW_PROTOCOL:''},
        timeout:network?timeout:30000,windowsHide:true,maxBuffer:32*1024*1024});
      return result.stdout.replace(/\r?\n$/,'');
    } catch (error) {
      if (['ls-remote','fetch'].includes(args[0])) {
        const offline = /could not resolve|network is unreachable|unable to access|does not appear to be a git repository/i.test(error.stderr);
        stop('无法访问发行仓库或请求超时，请检查网络后重试。',offline?'offline':'network_error',1);
      }
      throw Object.assign(new Error(`Git ${args[0]} 执行失败，请检查本地仓库。`),{code:error.code});
    }
  };
}

async function preflight(root,git,version) {
  const top = await git('rev-parse','--show-toplevel');
  if (relative(root,await realpath(top))) stop('当前目录不是 Git 工作树根目录。');
  const gitDir = await git('rev-parse','--absolute-git-dir');
  for (const marker of ['MERGE_HEAD','rebase-apply','rebase-merge','CHERRY_PICK_HEAD','REVERT_HEAD','sequencer','BISECT_LOG','BISECT_START','index.lock']) {
    if (await info(join(gitDir,marker))) stop(`Git 操作尚未结束：${marker}。`);
  }
  if (await git('rev-parse','--is-shallow-repository') !== 'false') stop('不支持浅克隆。');
  if (await git('config','--bool','--default=false','core.sparseCheckout') !== 'false') stop('不支持稀疏检出。');
  const branch = await git('rev-parse','--abbrev-ref','HEAD');
  const head = await git('rev-parse','--verify','HEAD');
  if (branch === 'HEAD') {
    const refs = await git('for-each-ref','--points-at',head,'--format=%(refname)','refs/tags','refs/merid-update');
    if (!refs.split(/\r?\n/).some(ref=>/^refs\/tags\/v\d+\.\d+\.\d+$/.test(ref) || ref === 'refs/merid-update/v'+version)) stop('分离 HEAD 必须精确位于正式版本标签。');
  } else if (branch !== 'main') stop('仅支持 main 分支或正式版本标签。');
  const entries = await git('ls-files','-v','-z');
  if (entries.split('\0').some(entry=>/^(?:[a-z]|S) /.test(entry))) stop('索引包含隐藏的工作树改动标记。');
  if (await git('status','--porcelain=v1','--untracked-files=no','--ignore-submodules=none')) stop('工作树或暂存区存在已跟踪的修改。');
  return {branch,head};
}

async function remoteUrl(git,allowedOrigins,zip=false) {
  let url = allowedOrigins[0] ?? OFFICIAL_REPO_URL+'.git';
  if (!zip) {
    try { url = await git('config','--get-all','remote.origin.url'); }
    catch { stop('缺少 origin，无法确认官方仓库。'); }
  }
  const local = isAbsolute(url) && allowedOrigins.some(path=>isAbsolute(path) && !relative(path,url));
  if (!local && !officialOrigin(url)) stop('origin 不是官方 Merid 仓库。');
  if (await git('ls-remote','--get-url',url) !== url) stop('拒绝被 Git 配置重写的远端地址。');
  if (!local) {
    const canonical = canonicalOfficialOrigin(url);
    if (canonical !== url && await git('ls-remote','--get-url',canonical) !== canonical) stop('拒绝被 Git 配置重写的远端地址。');
    url = canonical;
  }
  return url;
}

function inside(root,path) {
  const a = process.platform === 'win32' ? root.toLowerCase() : root;
  const b = process.platform === 'win32' ? path.toLowerCase() : path;
  const part = relative(a,b);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..'+sep);
}

async function canonicalPath(target) {
  const tail = [];
  let cur = resolve(target);
  while (true) {
    try { return join(await realpath(cur), ...tail); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(cur);
      if (parent === cur) return resolve(target);
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

async function verifyDirectories(path) {
  const parent = dirname(path);
  if (parent !== path) await verifyDirectories(parent);
  const entry = await info(path);
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) stop('配置或备份路径含链接或非目录，已中止。');
}

async function backup(source,destination) {
  await mkdir(destination,{mode:0o700});
  if (!await info(source)) return;
  for (const name of await readdir(source)) {
    const from = join(source,name), to = join(destination,name);
    const entry = await lstat(from);
    if (entry.isDirectory()) await backup(from,to);
    else if (entry.isFile()) await writeFile(to,await readFile(from),{flag:'wx',mode:0o600});
    else stop('配置包含链接或特殊文件，无法安全备份。');
  }
}

function supportsNode(range) {
  const major = Number(process.versions.node.split('.')[0]);
  return typeof range === 'string' && range.split('||').some(group=>group.trim().split(/\s+/).every(term=>{
    const match = /^(>=|<=|>|<|=|\^|~)?(\d+)(?:\.(?:\d+|x|\*)){0,2}$/.exec(term);
    if (!match) return false;
    const target = Number(match[2]);
    switch (match[1]) {
      case '>=': return major >= target;
      case '<=': return major <= target;
      case '>': return major > target;
      case '<': return major < target;
      default: return major === target;
    }
  }));
}

async function fetchRelease(git,url,{tag,commit,version,head}) {
  const ref = 'refs/merid-update/'+tag;
  await git('fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules','--no-auto-maintenance',url,`refs/tags/${tag}:${ref}`);
  if (await git('rev-parse','--verify',ref+'^{commit}') !== commit) stop('远端标签在检查后发生变化。','verification_failed',1);
  const pkg = JSON.parse(await git('show',commit+':package.json'));
  const build = JSON.parse(await git('show',commit+':core/build.json'));
  if (pkg.version !== version || build.version !== version || build.channel !== 'public' || !supportsNode(pkg.engines?.node)) {
    stop('发行版本、渠道或 Node.js 主版本校验失败。','verification_failed',1);
  }
  try { await git('merge-base','--is-ancestor',head,commit); }
  catch (error) { if (error.code === 1) stop('目标版本无法从当前提交快进。'); throw error; }
}

async function checkCollisions(root,git,head,commit) {
  const paths = output=>output.split('\0').filter(Boolean);
  const fold = path=>path.replace(/\/$/,'').normalize('NFC').toLowerCase();
  const changed = paths(await git('diff','--no-ext-diff','--no-renames','--name-only','--diff-filter=AMT','-z',head,commit));
  const local = new Set(paths(await git('ls-files','--others','-z')).map(fold));
  const parents = new Set();
  function ancestors(path,visit) {
    for (let index=path.indexOf('/'); index!==-1; index=path.indexOf('/',index+1)) visit(path.slice(0,index));
  }
  for (const file of local) ancestors(file,path=>parents.add(path));
  const checked = new Set();
  const reject = ()=>stop('目标路径与未跟踪或忽略的本地文件冲突，请先手动迁移。');
  for (const name of changed) {
    const file = fold(name);
    if (local.has(file) || parents.has(file)) reject();
    ancestors(file,path=>{ if (local.has(path)) reject(); });
    let current = root;
    for (const component of name.split('/')) {
      current = join(current,component);
      if (checked.has(current)) continue;
      const entry = await info(current);
      if (entry?.isSymbolicLink()) reject();
      if (!entry?.isDirectory()) break;
      checked.add(current);
    }
  }
}

async function postCheck(root,configDir,timeout) {
  let output, code=0;
  try {
    const child = await execute(process.execPath,['scripts/setup.mjs','--check','--json'],{
      cwd:root,env:configDirEnv(configDir),timeout,windowsHide:true,maxBuffer:4*1024*1024});
    output = child.stdout;
  } catch (error) {
    if (error.code !== 1 || error.signal || error.killed) return 2;
    output = error.stdout;
    code = 1;
  }
  try {
    const report = JSON.parse(output);
    if (report.exitCode === code && report.status === ['clean','drift'][code]) return code;
  } catch {}
  return 2;
}

async function switchAndCheck(root,git,plan,configDir,timeout,confirmRollback) {
  const {branch,head,commit} = plan;
  const current = await preflight(root,git,plan.currentVersion);
  if (current.head !== head || current.branch !== branch) stop('当前提交或分支已变化，请重新检查。');
  await checkCollisions(root,git,head,commit);
  if (branch === 'main') await git('merge','--ff-only',commit);
  else await git('switch','--detach',commit);
  const result = await postCheck(root,configDir,timeout);
  if (result < 2) return {status:'updated',exitCode:0,plan,postCheck:result,message:result === 1 ?
    '更新完成，宿主注册存在漂移。请运行 npm run setup 后重启宿主。' : '更新完成，请重启宿主并用 health 复核。'};
  const rollback = branch === 'main' ? ['reset','--keep',head] : ['switch','--detach',head];
  const rollbackCommand = 'git -c core.hooksPath=/dev/null -c gc.auto=0 -c core.fsmonitor=false '+rollback.join(' ');
  const failure = {status:'post_check_failed',exitCode:1,plan,postCheck:2,rollbackCommand,
    message:'更新后校验失败。保留用户配置；请在安装目录核对后回滚：'+rollbackCommand};
  try {
    if (await confirmRollback?.(failure)) {
      const after = await preflight(root,git,plan.version);
      if (after.head !== commit || after.branch !== branch) return failure;
      await checkCollisions(root,git,commit,head);
      await git(...rollback);
      return {...failure,status:'rolled_back',message:'更新后校验失败，已回滚代码，未还原用户配置。'};
    }
  } catch { return failure; }
  return failure;
}

async function isZip(root) {
  for (let path=root; ; path=dirname(path)) {
    if (await info(join(path,'.git'))) return false;
    if (dirname(path) === path) return true;
  }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid,0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

async function acquireUpdateLock(lockPath) {
  const payload = JSON.stringify({pid:process.pid,at:Date.now()})+'\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath,'wx',0o600);
      await handle.writeFile(payload,'utf8');
      return handle;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const raw = await readFile(lockPath,'utf8');
        const parsed = JSON.parse(raw);
        if (Number.isSafeInteger(parsed?.pid) && parsed.pid > 0 && !processAlive(parsed.pid)) stale = true;
      } catch {}
      if (stale && attempt === 0) {
        await unlink(lockPath).catch(e=>{ if (e.code !== 'ENOENT') throw e; });
        continue;
      }
      stop(`另一更新正在进行，未获取更新锁（锁文件：${lockPath}）。如确认无更新进程运行，可手动删除该锁文件后重试。`);
    }
  }
}

export async function runUpdate({repoRoot=resolve(import.meta.dirname,'..'),configDir,homeDir,
  check=false,yes=false,confirm,confirmRollback,allowedOrigins=[],timeout=30000}={}) {
  let plan;
  try {
    const root = await realpath(repoRoot);
    const build = await localConfig(join(root,'core/build.json'));
    if (build?.channel !== 'public' || await info(resolve(root,'../版本.json'))) stop(managed,'managed');
    if (!versionPattern.test(build.version)) stop('无法识别当前版本。');
    const config = resolveConfigDir({root,configDir});
    const home = stateHome(await localConfig(join(config,'config.json')),homeDir);
    if ((await readInstallation(home))?.installMode === 'managed') stop(managed,'managed');
    const zip = await isZip(root);
    if (zip && !check) stop(migration,'zip_install');
    const git = gitClient(root,timeout,allowedOrigins.length>0);
    const current = zip ? {branch:null,head:null} : await preflight(root,git,build.version);
    const url = await remoteUrl(git,allowedOrigins,zip);
    const target = latestRelease(await git('ls-remote','--tags',url));
    if (!target) stop('未能找到正式版本标签。','verification_failed',1);
    const backupRoot = join(home,'update-backups');
    const backupDir = join(backupRoot,new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8));
    plan = {...current,currentVersion:build.version,...target,releaseUrl:OFFICIAL_REPO_URL+'/releases/tag/'+target.tag,backupDir};
    if (compareVersions(build.version,target.version)>=0) return {status:'up_to_date',exitCode:0,plan,message:'当前已是最新版本。'};
    if (check) return {status:'update_available',exitCode:0,plan,message:zip?migration:'发现新版本。'};
    if (!yes && !await confirm?.({...plan})) return {status:'preview',exitCode:0,plan,message:'仅预览，未修改文件。'};

    const realHome = await canonicalPath(home), realConfig = await canonicalPath(config);
    const realBackupDir = join(realHome,'update-backups',basename(backupDir));
    if (inside(root,realHome) || inside(realConfig,realBackupDir)) stop('状态目录不能位于仓库内，备份目录不能位于配置目录内。');
    await verifyDirectories(backupRoot);
    await verifyDirectories(config);
    await mkdir(home,{recursive:true,mode:0o700});
    const lockPath = join(home,'update.lock');
    const lock = await acquireUpdateLock(lockPath);
    try {
      if (await info(resolve(root,'../版本.json')) || (await readInstallation(home))?.installMode === 'managed') stop(managed,'managed');
      if (stateHome(await localConfig(join(config,'config.json')),homeDir) !== home) stop('配置中的状态目录已变化，请重试。');
      await mkdir(backupRoot,{recursive:true,mode:0o700});
      await backup(config,backupDir);
      if (await remoteUrl(git,allowedOrigins) !== url) stop('origin 已变化，请重新检查。');
      await fetchRelease(git,url,plan);
      return await switchAndCheck(root,git,plan,config,timeout,confirmRollback);
    } finally {
      await lock.close().catch(()=>{});
      await unlink(lockPath).catch(()=>{});
    }
  } catch (error) {
    return {status:error.status ?? 'failed',exitCode:error.exitCode ?? 1,plan,
      message:error.status ? error.message : '更新执行失败，请检查本地配置、备份目录权限和 Git 仓库状态。'};
  }
}
