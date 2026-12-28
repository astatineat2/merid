import { link, lstat, mkdtemp, open, readdir, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveConfigDir, stateHome } from '../adapters/adapter-contract.mjs';
import { localPath } from '../core/project-settings.mjs';

const configFiles = ['config.json','pipeline.json','project-settings.json'];
const stateFiles = ['active-workers.json','collab-cooldown.json','collab-lexicon.json','connectivity.json',
  'execution-route.json','handoff-board.jsonl','mcp-bindings.json','model-catalog.json','recent-worktrees.json'];
const samePath = (a,b) => relative(a,b) === '';

// 从卷根逐级验证，不通过联接、符号链接或别名读取、删除。
async function checked(path, directory = false, ancestor = false) {
  if (!localPath(path)) throw Error(`清理拒绝访问非本地路径：${path}`);
  const parent = dirname(path);
  if (parent !== path && !await checked(parent,true,true)) return null;
  const st = await lstat(path,{bigint:true}).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return null;
  if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1n)) {
    throw Error(`清理拒绝访问链接或非预期类型：${path}`);
  }
  if (!ancestor) {
    const real = await realpath(path);
    const aliasOk = samePath(path,real) || (process.platform === 'win32' && identity(st) === identity(await lstat(real,{bigint:true})));
    if (!aliasOk) throw Error(`清理拒绝访问链接或非预期类型：${path}`);
  }
  return st;
}
const identity = st => st ? `${st.dev}:${st.ino}` : null;
const fingerprint = st => `${identity(st)}:${st.size}:${st.mtimeNs}`;

async function jsonHasId(path, key, id) {
  try { return JSON.parse(await readFile(path,'utf8'))?.[key] === id; }
  catch (e) { if (e instanceof SyntaxError) return false; throw e; }
}
async function isRunLog(path, id) {
  const file = await open(path,'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const {bytesRead} = await file.read(buffer);
    const lf = buffer.subarray(0,bytesRead).indexOf(10);
    if (lf < 0) return false;
    try { return JSON.parse(buffer.toString('utf8',0,lf))?.runId === id; }
    catch (e) { if (e instanceof SyntaxError) return false; throw e; }
  } finally { await file.close(); }
}

export async function planStatePurge({repoRoot = resolve(import.meta.dirname,'..'), configDir, env = process.env, homeDir = homedir(), move = rename} = {}) {
  const effectiveConfigDir = resolveConfigDir({root:repoRoot, configDir, env}), defaultState = stateHome({},homeDir);
  const files = [], notices = [];
  const result = () => ({files:files.map(({path,size}) => ({path,size})), notices, apply:() => applyStatePurge(files,move)});
  const add = async (path, owns = () => true) => {
    const st = await checked(path);
    if (st && await owns(path)) files.push({path,size:st.size,fingerprint:fingerprint(st),ctimeNs:st.ctimeNs});
  };
  const scan = async (dir, pattern, visit) => {
    if (!await checked(dir,true)) return;
    for (const name of (await readdir(dir)).sort()) {
      const match = pattern.exec(name);
      if (match) await visit(join(dir,name),match[1]);
    }
  };
  for (const file of configFiles) await add(join(effectiveConfigDir,file));
  // config/prompts/ 可能含用户手工编辑或备份的文件，无法确认归属，一律保留
  notices.push('保留 config/prompts/ 下的提示词文件（可能含手工修改）；如需删除请自行处理。');
  const configPath = join(effectiveConfigDir,'config.json');
  let config = {};
  if (files.some(f => f.path === configPath)) {
    try { config = JSON.parse(await readFile(configPath,'utf8')) ?? {}; }
    catch (e) { if (!(e instanceof SyntaxError)) throw e; notices.push('本机配置无法解析；保留状态目录。'); return result(); }
  }
  if (config.stateHome && (typeof config.stateHome !== 'string' || !samePath(stateHome(config,homeDir),defaultState))) {
    notices.push('设置了自定义状态目录，保留该目录及默认状态目录。');
    return result();
  }
  const stateAt = async root => {
    for (const file of stateFiles) await add(join(root,file));
    for (const [dir,key] of [['tasks','id'],['workflow-runs','runId'],['activity','id']]) {
      if (dir !== 'activity') await add(join(root,dir,'index.json'));
      await scan(join(root,dir),/^([a-zA-Z0-9_-]{1,128})\.json$/,async (path,id) => {
        if (id !== 'index') await add(path,p => jsonHasId(p,key,id));
      });
    }
    for (const dir of ['runs','runs/archive']) {
      await scan(join(root,dir),/^([a-zA-Z0-9_-]{1,128})\.jsonl$/,(path,id) => add(path,p => isRunLog(p,id)));
    }
  };
  await add(join(defaultState,'installation.json'),async path =>
    await jsonHasId(path,'appRoot',resolve(repoRoot)) && await jsonHasId(path,'stateHome',defaultState));
  await add(join(defaultState,'update-check.json'));
  await add(join(defaultState,'update-preferences.json'));
  await stateAt(defaultState);
  await scan(join(defaultState,'projects'),/^[a-f0-9]{64}$/,stateAt);
  await scan(join(defaultState,'slots'),/^[a-f0-9]{64}$/,dir => scan(dir,/^(?:codex|claude)-w\d+\.json$/,path => add(path)));
  return result();
}

async function applyStatePurge(files, move) {
  const validate = async file => {
    const st = await checked(file.path);
    if (!st || fingerprint(st) !== file.fingerprint || st.ctimeNs !== file.ctimeNs) {
      throw Error(`清理目标已变化，请重新预览：${file.path}`);
    }
  };
  // 先复核整份计划，避免已知变化导致部分清理。
  for (const file of files) await validate(file);
  for (const file of files) {
    await validate(file);
    await isolateAndRemove(file,move);
  }
}

async function isolateAndRemove(file, move) {
  const changed = `清理目标已变化，请重新预览：${file.path}`;
  const parent = dirname(file.path), parentId = identity(await checked(parent,true));
  if (!parentId) throw Error(changed);
  const dir = await mkdtemp(join(parent,'.warp-purge-'));
  const isolated = join(dir,'entry');
  let dirId, moved = false;
  const checkDir = async () => {
    if (!dirId || identity(await checked(parent,true)) !== parentId || identity(await checked(dir,true)) !== dirId) {
      throw Error(changed);
    }
  };
  try {
    dirId = identity(await checked(dir,true));
    await checkDir();
    await move(file.path,isolated);
    moved = true;
    await checkDir();
    const st = await lstat(isolated,{bigint:true});
    // 重命名可能更新 ctime；移动前比较完整指纹，移动后比较不受重命名影响的字段。
    if (!st.isFile() || st.nlink !== 1n || fingerprint(st) !== file.fingerprint) throw Error(changed);
    await checkDir();
    await unlink(isolated);
    moved = false;
  } catch (e) {
    if (moved) {
      try {
        await checkDir();
        const st = await lstat(isolated,{bigint:true});
        // 目录、链接等非普通文件无法原子且不覆盖地移回，原样保留在隔离位置，提示手动处理。
        if (!st.isFile()) throw Error(changed);
        {
          // 用不可覆盖的硬链接恢复普通文件；原路径被占用时保留隔离文件。
          await link(isolated,file.path);
          await checkDir();
          for (const path of [isolated,file.path]) {
            if (identity(await lstat(path,{bigint:true})) !== identity(st)) throw Error(changed);
          }
          await unlink(isolated);
        }
        moved = false;
      } catch (restoreError) {
        throw Error(`${changed}；未能安全恢复，请检查隔离位置：${isolated}`, {cause:restoreError});
      }
    }
    throw e;
  } finally {
    if (!moved) {
      // 只移除仍是原对象的空隔离目录；不递归清理。
      await checkDir().then(() => rmdir(dir)).catch(() => {});
    }
  }
}
