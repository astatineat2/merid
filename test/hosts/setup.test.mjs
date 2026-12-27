import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { planStatePurge } from '../../scripts/setup-purge.mjs';
import { runSetup } from '../../scripts/setup.mjs';
import { runVerify } from '../../scripts/verify.mjs';
import { doctor } from '../../scripts/doctor.mjs';
import { applyHostSetup, inspectHostRegistrations, planHostSetup } from '../../core/host-installer.mjs';

const name = 'codex-dual-bridge';
const skill = `skills/${name}/SKILL.md`;
const text = path => readFile(path, 'utf8');
async function put(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'warp-setup-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:30}));
  const repoRoot = join(root, 'repo'), homeDir = join(root, 'home');
  const dshHome = join(homeDir, 'dsh'), codexHome = join(homeDir, 'codex');
  const env = {repoRoot, homeDir, dshHome, codexHome, dshDesktopLaunchers:[], locate:async bin => ({available:true, bin})};
  for (const file of [skill, 'plugin.json', 'hooks.json', 'mcp_config.json', 'hosts/dsh-plugin/package.json']) {
    await put(join(repoRoot, file), await text(resolve(import.meta.dirname, '../..', file)));
  }
  for (const file of ['hosts/mcp-server.mjs', 'scripts/collab-hook.mjs']) await put(join(repoRoot, file), '');
  const dsh = join(dshHome, '@wingsky-1/dsh-mcp-manager/mcp.json');
  const float = join(dshHome, 'profiles/web/package.json');
  const installedSkill = join(homeDir, '.claude', skill);
  const calls = [];
  const runCli = async (bin, args, options) => {
    calls.push({bin, args, env:options.env});
    if (bin === 'claude') {
      const target = join(homeDir, '.claude.json');
      await put(target, {mcpServers: args[1] === 'add' ? {[name]:{command:'node', args:[args.at(-1)]}} : {}});
    } else if (bin === 'dsh') await put(float, {dependencies:{}});
    else assert.fail('不应调用该宿主');
  };
  const context = {...env, runCli, invoke:async (bin, args) => {
    assert.deepEqual([bin, args], ['git', ['--version']]);
    return 'git version 2.50';
  }};
  async function run(args, {tty = false, reply = () => {}, options = {}} = {}) {
    let outputText = '';
    const input = new PassThrough();
    const output = new Writable({write(chunk, encoding, callback) {
      outputText += chunk;
      reply(chunk.toString(), input);
      callback();
    }});
    input.isTTY = output.isTTY = tty;
    const code = await runSetup(args, {...context, ...options, input, output});
    input.destroy();
    return {code, output:outputText};
  }
  return {root, repoRoot, homeDir, context, dsh, float, installedSkill, calls, run};
}

test('交互回车只选择已检出宿主，安装后显示对应口令',async t=>{
  const data=await fixture(t);
  const result=await data.run([],{tty:true,options:{locate:async bin=>({available:bin==='claude',bin})},reply(line,input){
    if(line.startsWith('请选择宿主'))input.write('\n');
    if(line.startsWith('确认执行'))input.write('是\n');
  }});
  assert.equal(result.code,0);
  assert.match(result.output,/已检出.*claude/);
  assert.doesNotMatch(result.output,/codex\/mcp|dsh\/mcp/);
  assert.match(result.output,/Claude Code：\/merid（兼容 \/warp）或调用 open_console/);
  assert.match(result.output,/npm run setup -- --uninstall/);
});

test('未检出默认宿主时回车不创建任何注册',async t=>{
  const data=await fixture(t);
  const result=await data.run([],{tty:true,options:{locate:async()=>({available:false})},reply(line,input){
    if(line.startsWith('请选择宿主'))input.end('\n');
  }});
  assert.equal(result.code,0);
  assert.match(result.output,/未检出默认宿主/);
  assert.deepEqual(await readdir(data.root),['repo']);
});

test('已失效的 WARP 注册可迁移，写入前保留原始字节',async t=>{
  const data=await fixture(t),args=['--host','claude','--yes'];
  assert.equal((await data.run(args)).code,0);
  const target=join(data.homeDir,'.claude.json'),old=await text(target);
  const moved=join(data.root,'moved');
  await rename(data.repoRoot,moved);
  const result=await data.run(args,{options:{repoRoot:moved}});
  assert.equal(result.code,0,result.output);
  assert.match(result.output,/失效旧路径/);
  assert.match(await text(target),/moved\/hosts/);
  const backup=(await readdir(data.homeDir)).find(file=>file.startsWith('.claude.json.warp-bak-'));
  assert.equal(await text(join(data.homeDir,backup)),old);
});

test('受管登记和独立运行区禁止静默接管，失效路径仅提示迁移',async t=>{
  const data=await fixture(t),old=join(data.root,'old');
  const record=join(data.homeDir,'.local/state/agent-orchestrator/installation.json');
  await put(record,{appRoot:old,installMode:'managed'});
  const blocked=await data.run(['--host','claude','--yes']);
  assert.equal(blocked.code,1);
  assert.match(blocked.output,/受管.*保护|保护.*受管/);
  assert.deepEqual(data.calls,[]);
  await put(record,{appRoot:data.repoRoot,installMode:'single-dir'});
  await put(data.dsh,{servers:[{name,command:'node',args:[join(old,'hosts/mcp-server.mjs')]}]});
  assert.match((await data.run(['--host','dsh'])).output,/失效旧路径.*统一迁移.*\.warp-bak-/);
  await put(join(old,'hosts/mcp-server.mjs'),'export {};');
  const other=await data.run(['--host','claude','--yes']);
  assert.equal(other.code,1);
  assert.match(other.output,/dsh.*old/);
  assert.deepEqual(data.calls,[]);
  const confirmed=await data.run(['--host','claude','--yes'],{tty:true,reply(line,input){if(line.includes('请输入「迁移」'))input.write('迁移\n')}});
  assert.equal(confirmed.code,0);
  assert.equal(data.calls.length,1);
  assert.equal(await text(join(old,'hosts/mcp-server.mjs')),'export {};');
});

test('非交互默认预览三宿主，指定 --host 和 --yes 才执行', async t => {
  const f = await fixture(t);
  const preview = await f.run([]);
  assert.equal(preview.code, 0);
  assert.match(preview.output, /Node\.js 24.*满足/);
  assert.match(preview.output, /预览模式/);
  assert.match(preview.output, /claude\/mcp/);
  assert.match(preview.output, /codex\/mcp/);
  assert.match(preview.output, /dsh\/mcp/);
  assert.doesNotMatch(preview.output, /antigravity\/|dsh-float\//);
  assert.deepEqual(await readdir(f.root), ['repo']);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.run(['--yes'])).code, 1);
  const done = await f.run(['--host', 'claude', '--yes']);
  assert.equal(done.code, 0);
  assert.deepEqual(f.calls.map(c => c.bin), ['claude']);
  assert.equal(await text(f.installedSkill), await text(join(f.repoRoot, skill)));
  const registration=JSON.parse(await text(join(f.homeDir,'.local/state/agent-orchestrator/installation.json')));
  assert.equal(registration.appRoot,f.repoRoot);
  assert.deepEqual(registration.installedHosts,['claude']);
  assert.match(done.output, /重启.*claude/);
  assert.match(done.output, /open_console/);
});

test('交互选择可选宿主，拒绝则不写，收到确认才执行已预览的计划', async t => {
  const f = await fixture(t);
  for (const answer of ['否', '是']) {
    const result = await f.run([], {tty:true, reply(line, input) {
      if (line.startsWith('请选择宿主')) input.write('antigravity\n');
      if (line.startsWith('确认执行')) input.write(`${answer}\n`);
    }});
    assert.equal(result.code, 0);
    assert.match(result.output, /antigravity\/plugin/);
    assert.doesNotMatch(result.output, /claude\/mcp/);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(await text(join(f.homeDir, `.gemini/config/plugins/${name}`, skill)), await text(join(f.repoRoot, skill)));
});

test('交互留空采用默认宿主，输入结束不会视为同意', async t => {
  const f = await fixture(t);
  const result = await f.run([], {tty:true, reply(line, input) {
    if (line.startsWith('请选择宿主')) input.write('\n');
    if (line.startsWith('是否安装')) input.write('\n');
    if (line.startsWith('确认执行')) input.end();
  }});
  assert.match(result.output, /claude\/mcp[\s\S]*codex\/mcp/);
  assert.doesNotMatch(result.output, /dsh\/mcp/);
  assert.match((await f.run(['--host','all'])).output,/claude\/mcp[\s\S]*codex\/mcp[\s\S]*dsh\/mcp/);
  assert.deepEqual(await readdir(f.root), ['repo']);
});

test('诊断必需项不足及冲突均阻止写入，向导不接受 --force', async t => {
  const f = await fixture(t);
  const args = ['--host', 'claude', '--yes'];
  const blocked = await f.run(args, {options:{invoke:async () => { throw Error('没有 Git'); }}});
  assert.equal(blocked.code, 1);
  assert.match(blocked.output, /Git.*不满足/);
  await put(f.installedSkill, '保留旧内容');
  const conflict = await f.run(args);
  assert.equal(conflict.code, 1);
  assert.match(conflict.output, /--force/);
  assert.equal((await f.run([...args, '--force'])).code, 1);
  assert.equal(await text(f.installedSkill), '保留旧内容');
  assert.deepEqual(f.calls, []);
});

test('离线检查区分路径与文件内容漂移，且不启动任何命令', async t => {
  const f = await fixture(t);
  const checked = () => f.run(['--check'], {options:{invoke:() => assert.fail('检查不应启动命令')}});
  assert.equal((await checked()).code, 0);
  await applyHostSetup(await planHostSetup({...f.context, hosts:'antigravity'}), {dryRun:false});
  const healthy = await checked();
  assert.equal(healthy.code, 0);
  // 健康的已注册宿主也列出注册路径，便于确认指向哪个仓库副本
  assert.ok(healthy.output.includes(join(f.homeDir, `.gemini/config/plugins/${name}/mcp_config.json`).replaceAll('\\','/')), '健康宿主未列出注册路径');
  await put(join(f.homeDir, '.claude.json'), {mcpServers:{[name]:{command:'node', args:['/旧仓库/hosts/mcp-server.mjs']}}});
  await put(f.installedSkill, '旧技能');
  await put(join(f.homeDir, 'codex', skill), await text(join(f.repoRoot, skill)));
  await put(join(f.homeDir, `.gemini/config/plugins/${name}/plugin.json`), {name});
  const result = await checked();
  assert.equal(result.code, 1);
  assert.match(result.output, /claude.*路径漂移/);
  assert.match(result.output, /claude.*内容不一致.*skill/i);
  assert.match(result.output, /antigravity.*内容不一致.*插件/);
  assert.match(result.output, /codex.*内容一致/);
  assert.match(result.output, /runtime_version_status/);
  for (const file of [join(f.homeDir,'.claude.json'), f.installedSkill, join(f.homeDir,`.gemini/config/plugins/${name}/plugin.json`)]) {
    assert.ok(result.output.includes(file.replaceAll('\\','/')), `未列出目标路径：${file}`);
  }
  assert.equal(await text(f.installedSkill), '旧技能');
  assert.deepEqual(f.calls, []);
});

test('卸载仅包含有记录的宿主，识别未链接的浮窗并保留无关配置', async t => {
  const f = await fixture(t);
  await applyHostSetup(await planHostSetup({...f.context, hosts:'antigravity'}), {dryRun:false});
  const path = join(f.repoRoot, 'hosts/dsh-plugin').replaceAll('\\','/');
  await put(f.float, {dependencies:{'dsh-plugin-warp-console':`link:${path}`}});
  await put(f.dsh, {version:1, servers:[{name:'other'}]});
  const config = join(f.repoRoot, 'config/config.json');
  await put(config, '{}');
  const preview = await f.run(['--uninstall']);
  assert.equal(preview.code, 0);
  assert.match(preview.output, /antigravity\/plugin/);
  assert.match(preview.output, /dsh-float\/web/);
  assert.doesNotMatch(preview.output, /(?:claude|codex|dsh)\/mcp/);
  assert.match(preview.output, /commit-msg\.pre-warp/);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.run(['--uninstall', '--yes'])).code, 0);
  assert.equal(f.calls[0].env.npm_config_offline, 'true');
  assert.equal(f.calls[0].env.npm_config_ignore_scripts, 'true');
  await assert.rejects(text(join(f.homeDir, `.gemini/config/plugins/${name}`, skill)), {code:'ENOENT'});
  assert.deepEqual(JSON.parse(await text(f.dsh)).servers, [{name:'other'}]);
  assert.equal(await text(config), '{}');
});

test('卸载保留自建 Claude 命令，不阻断其他宿主或留下虚假注册',async t=>{
  const data=await fixture(t);
  assert.equal((await data.run(['--host','claude,antigravity','--yes'])).code,0);
  const commands=join(data.homeDir,'.claude/commands');
  await put(join(commands,'merid.md'),'my command');
  const result=await data.run(['--uninstall','--yes']);
  assert.equal(result.code,0,result.output);
  assert.equal(await text(join(commands,'merid.md')),'my command');
  await assert.rejects(text(join(commands,'warp.md')),{code:'ENOENT'});
  await assert.rejects(text(join(data.homeDir,`.gemini/config/plugins/${name}/plugin.json`)),{code:'ENOENT'});
  const checked=await data.run(['--check']);
  assert.equal(checked.code,0,checked.output);
});

test('仅有浮窗登记残留时提示手动处理，不误报已卸载', async t => {
  const f = await fixture(t);
  await put(f.float, {dsh:{profile:{bundles:['dsh-plugin-warp-console']}}});
  const result = await f.run(['--uninstall','--yes']);
  assert.match(result.output, /仅剩浮窗 bundle 记录/);
  assert.match(result.output, /仍有需手动处理/);
  assert.equal(result.code, 1);
  assert.deepEqual(f.calls, []);
});

test('清理须独立二次确认，非交互加 --yes 仍不删本地数据', async t => {
  const f = await fixture(t);
  const config = join(f.repoRoot, 'config/config.json'), template = join(f.repoRoot, 'config/config.example.json');
  const state = join(f.homeDir, '.local/state/agent-orchestrator');
  const owned = join(state, 'handoff-board.jsonl'), unknown = join(state, '不明.txt');
  const run = join(state, 'runs/unknown.jsonl'), knownRun = join(state, 'runs/archive/guard.jsonl');
  const worktree = join(state, 'warp/proj/.git'), prompt = join(f.repoRoot, 'config/prompts/codex.backup.md');
  for (const path of [config, template, owned, unknown, run, worktree, prompt]) await put(path, '{}');
  await put(knownRun, JSON.stringify({runId:'guard', type:'route'}) + '\n');
  const args = ['--uninstall', '--purge-state'];
  const preview = await f.run([...args, '--yes']);
  assert.match(preview.output, /handoff-board\.jsonl.*2 字节/);
  assert.match(preview.output, /非交互.*不清理/);
  assert.equal(await text(config), '{}');
  const replies = answer => ({tty:true, reply(line, input) {
    if (line.startsWith('确认执行')) input.write('是\n');
    if (line.startsWith('二次确认')) input.write(`${answer}\n`);
  }});
  await f.run(args, replies('是'));
  assert.equal(await text(config), '{}');
  assert.equal((await f.run([...args, '--yes'], replies('清理'))).code, 0);
  await assert.rejects(text(owned), {code:'ENOENT'});
  await assert.rejects(text(knownRun), {code:'ENOENT'});
  await assert.rejects(text(config), {code:'ENOENT'});
  for (const path of [template, unknown, run, worktree, prompt]) assert.equal(await text(path), '{}');
});

test('清理不跟随目录联接，也不信任自定义状态目录', async t => {
  const f = await fixture(t);
  const state = join(f.homeDir, '.local/state/agent-orchestrator');
  const foreign = join(f.root, 'foreign'), file = join(foreign, 'handoff-board.jsonl');
  const config = join(f.repoRoot, 'config/config.json');
  await put(file, '保留');
  await mkdir(dirname(state), {recursive:true});
  await symlink(foreign, state, 'junction');
  const args = ['--uninstall', '--purge-state', '--yes'];
  assert.equal((await f.run(args)).code, 1);
  assert.equal(await text(file), '保留');
  await put(config, {stateHome:foreign});
  assert.match((await f.run(args)).output, /自定义状态目录.*保留/);
  assert.equal(await text(file), '保留');
});

test('二次确认时发现预览文件变动则不删除', async t => {
  const f = await fixture(t);
  const config = join(f.repoRoot, 'config/config.json');
  const stateFile = join(f.homeDir, '.local/state/agent-orchestrator/execution-route.json');
  await put(config, '{}');
  await put(stateFile, '{}');
  const result = await f.run(['--uninstall', '--purge-state', '--yes'], {tty:true, reply(line, input) {
    if (line.startsWith('二次确认')) void put(stateFile, '刚刚改动过').then(() => input.write('清理\n'));
  }});
  assert.equal(result.code, 1);
  assert.match(result.output, /已变化/);
  assert.equal(await text(config), '{}');
  assert.equal(await text(stateFile), '刚刚改动过');
});

test('清理隔离复核拒绝删除移动前换入的不同 inode 文件', async t => {
  const f = await fixture(t);
  const original = join(f.repoRoot,'config/config.json'), saved = original + '.saved';
  await put(original, '{}');
  const old = await lstat(original,{bigint:true});
  let replaced = false;
  const plan = await planStatePurge({...f.context, move:async (source, target) => {
    assert.equal(source, original);
    await rename(original,saved);
    await put(original, '[]');
    const fresh = await lstat(original,{bigint:true});
    assert.notEqual(fresh.ino, old.ino);
    replaced = true;
    await rename(source,target);
  }});
  await assert.rejects(plan.apply(), /清理目标已变化，请重新预览/);
  assert.equal(replaced,true);
  assert.equal(await text(original),'[]');
  assert.equal(await text(saved),'{}');
  assert.deepEqual((await readdir(dirname(original))).sort(), ['config.json','config.json.saved']);
});

test('清理回滚不覆盖重新占用原路径的文件，报出隔离位置', async t => {
  const f = await fixture(t);
  const original = join(f.repoRoot,'config/config.json');
  await put(original, '{}');
  let quarantined;
  const plan = await planStatePurge({...f.context, move:async (source, target) => {
    quarantined = target;
    await rename(source,original + '.saved');
    await put(source,'待保留');
    await rename(source,target);
    await put(source,'占用原路径');
  }});
  await assert.rejects(plan.apply(), error => {
    assert.match(error.message,/清理目标已变化，请重新预览/);
    assert.ok(error.message.includes(quarantined));
    return true;
  });
  assert.equal(await text(original),'占用原路径');
  assert.equal(await text(quarantined),'待保留');
});

test('原父目录换成联接后不删除隔离目录同名的外部文件', async t => {
  const f = await fixture(t);
  const parent = join(f.repoRoot,'config'), movedParent = parent + '.saved';
  const original = join(parent,'config.json'), other = join(f.root,'other');
  await put(original,'{}');
  let retained, foreign;
  const plan = await planStatePurge({...f.context, move:async (source, target) => {
    await rename(source,target);
    const inside = target.slice(parent.length + 1);
    retained = join(movedParent,inside);
    foreign = join(other,inside);
    await rename(parent,movedParent);
    await put(foreign,'外部文件');
    await symlink(other,parent,'junction');
  }});
  await assert.rejects(plan.apply(), /清理目标已变化，请重新预览/);
  assert.equal(await text(retained),'{}');
  assert.equal(await text(foreign),'外部文件');
});

test('隔离移动失败时中止清理，不退回直接删除', async t => {
  const f = await fixture(t);
  const original = join(f.repoRoot,'config/config.json');
  await put(original, '{}');
  const plan = await planStatePurge({...f.context, move:async () => {
    throw Object.assign(Error('无法跨卷移动'),{code:'EXDEV'});
  }});
  await assert.rejects(plan.apply(), /无法跨卷移动/);
  assert.equal(await text(original),'{}');
  assert.deepEqual(await readdir(dirname(original)),['config.json']);
});

test('验收按顺序执行全部阶段并汇总失败，诊断不探测宿主进程', async () => {
  const report = await doctor({offline:true, invoke:async (...args) => {
    assert.deepEqual(args, ['git', ['--version']]); return 'git version 2.50';
  }, locate:async (bin, {probe}) => {
    assert.equal(probe, null); return {available:false};
  }, desktop:{health:() => assert.fail('不应连接桌面')}});
  assert.equal(report.git.available, true);
  const calls = [], log = [];
  const run = async args => { calls.push(args); return calls.length === 1 ? 1 : 0; };
  assert.equal(await runVerify({run, log:s => log.push(s)}), 1);
  assert.deepEqual(calls.map(args => args.at(0)), ['--test', 'scripts/doctor.mjs', 'scripts/setup.mjs']);
  assert.deepEqual(calls[1].slice(1), ['--offline']);
  assert.deepEqual(calls[2].slice(1), ['--check']);
  assert.match(log.at(-1), /通过 2\/3.*失败 1/);
  assert.equal(await runVerify({run:async () => 0, log:() => {}}), 0);
});

test('离线检查发现缺少 MCP 注册的残缺安装并返回失败', async t => {
  const f = await fixture(t);
  await put(f.installedSkill, await text(join(f.repoRoot, skill)));
  const result = await f.run(['--check'], {options:{invoke:() => assert.fail('检查不应启动命令')}});
  assert.equal(result.code, 1);
  assert.match(result.output, /claude：安装不完整（缺少 MCP 注册/);
  assert.ok(result.output.includes(f.installedSkill.replaceAll('\\','/')), '未列出残缺安装的文件路径');
});

for (const kind of ['目录','联接','原路径已占用']) {
  test(`清理遇到非普通对象时保留原物：${kind}`, async t => {
    const f = await fixture(t), original = join(f.repoRoot,'config/config.json');
    await put(original,'{}');
    const linkTarget = join(f.root,'链接目标');
    await put(join(linkTarget,'内容'),'保留');
    let isolated;
    const plan = await planStatePurge({...f.context, move:async (source,target) => {
      isolated = target;
      await rename(source,source + '.saved');
      if (kind === '联接') await symlink(linkTarget,target,'junction');
      else await put(join(target,'内容'),'保留');
      if (kind === '原路径已占用') await mkdir(source);
    }});
    // 非普通对象不尝试移回（无法保证不覆盖），原样保留在隔离位置并报出位置
    await assert.rejects(plan.apply(),error => {
      assert.match(error.message,/清理目标已变化.*隔离位置/);
      assert.ok(error.message.includes(isolated));
      return true;
    });
    if (kind === '原路径已占用') assert.deepEqual(await readdir(original),[]);
    else await assert.rejects(lstat(original),{code:'ENOENT'});
    if (kind === '联接') assert.ok((await lstat(isolated)).isSymbolicLink());
    assert.equal(await text(join(isolated,'内容')),'保留');
  });
}

test('漂移诊断只列原因，不回显注册参数或命令原文', async t => {
  const f = await fixture(t), secret = '私密令牌不可回显';
  const plugin = join(f.homeDir, `.gemini/config/plugins/${name}`);
  await put(join(plugin,'mcp_config.json'), {mcpServers:{[name]:{command:'node',args:[secret]}}});
  await put(join(plugin,'hooks.json'), {warp:{PreInvocation:[
    {type:'command',command:`"${secret}/node" "${join(f.repoRoot,'scripts/collab-hook.mjs')}"`},
    {type:'command',command:`node "旧目录/collab-hook.mjs" ${secret}`},
    {type:'command',command:secret},
  ]}});
  await rm(join(f.repoRoot,'hosts/mcp-server.mjs'));
  await rm(join(f.repoRoot,'scripts/collab-hook.mjs'));
  const reports = await inspectHostRegistrations(f.context);
  const reasons = ['MCP 指向其他路径','MCP 服务器文件缺失','Hook 命令不符','Hook 脚本缺失','Hook 启动程序缺失'];
  assert.deepEqual(reports.antigravity.driftReasons?.toSorted(), reasons.toSorted());
  assert.ok(!JSON.stringify(reports).includes(secret));
  const result = await f.run(['--check']);
  assert.equal(result.code,1);
  for (const reason of reasons) assert.ok(result.output.includes(reason),reason);
  assert.ok(!result.output.includes(secret));
});

test('用户并存的其他 Hook 不会被误报为漂移', async t => {
  const f = await fixture(t);
  await applyHostSetup(await planHostSetup({...f.context, hosts:'antigravity'}), {dryRun:false});
  const hooks = join(f.homeDir, `.gemini/config/plugins/${name}/hooks.json`);
  const data = JSON.parse(await text(hooks));
  data.warp.PreInvocation.push({type:'command',command:'python lint.py'});
  await put(hooks, data);
  const reports = await inspectHostRegistrations(f.context);
  assert.equal(reports.antigravity.drifted, false);
});

test('离线 JSON 检查区分漂移和配置错误，不输出配置原文', async t => {
  const data = await fixture(t), configDir = join(data.root,'external');
  async function check(code, status) {
    const result = await data.run(['--check','--json'],{options:{configDir,invoke:()=>assert.fail()}});
    const report = JSON.parse(result.output);
    assert.deepEqual([result.code,report.exitCode,report.status],[code,code,status]);
    assert.ok(report.reports.claude);
    assert.doesNotMatch(result.output,/private-value/);
    return report;
  }
  assert.equal((await check(0,'clean')).configValid,true);
  await put(data.installedSkill,'old');
  assert.deepEqual((await check(1,'drift')).driftHosts,['claude']);
  await put(join(configDir,'config.json'),'{private-value');
  const bad = await check(2,'error');
  assert.equal(bad.configValid,false);
  assert.ok(bad.configError);
  await put(join(configDir,'config.json'),{});
  const codex = (await check(1,'drift')).reports.codex;
  await put(codex.targetPaths.plugin,'{private-value');
  assert.ok((await check(2,'error')).reports.codex.error);
  await rm(codex.targetPaths.plugin);
  await put(join(data.homeDir,'.claude.json'),'{private-value');
  assert.ok((await check(2,'error')).errors.length);
  assert.equal((await data.run(['--check'])).code,2);
  assert.deepEqual(data.calls,[]);
});

for (const answer of ['', 'y', undefined]) test('原生界面第二步：'+(answer ?? 'EOF'),async t=>{
  const data = await fixture(t);
  await put(data.dsh,{servers:[]});
  const result = await data.run([],{tty:true,reply(line,input){
    if (line.startsWith('请选择宿主')) input.write('dsh\n');
    if (line.startsWith('是否安装')) answer === undefined ? input.end() : input.write(answer+'\n');
    if (line.startsWith('确认执行')) input.write('y\n');
  }});
  assert.equal(result.code,0,result.output);
  assert.match(result.output,/是否安装 DSH 浮窗抽屉/);
  if (answer === undefined) {
    assert.doesNotMatch(result.output,/确认执行/);
    assert.deepEqual(JSON.parse(await text(data.dsh)),{servers:[]});
    return;
  }
  assert.match(result.output,/是否安装 Antigravity 原生侧边栏/);
  assert.equal(result.output.includes('antigravity/plugin'),answer==='y');
  assert.equal(result.output.includes('dsh-float/web'),answer==='y');
  assert.equal((result.output.match(/确认执行/g)??[]).length,1);
  assert.equal(JSON.parse(await text(data.dsh)).servers.length,1);
  const explicit = await data.run(['--host','dsh','--yes'],{tty:true});
  assert.doesNotMatch(explicit.output,/是否安装|antigravity\/|dsh-float\//);
});

test('包含内置工具名的 Claude 自定义命令不算内容漂移', async t=>{
  const data = await fixture(t);
  assert.equal((await data.run(['--host','claude','--yes'])).code,0);
  for (const command of ['merid','warp']) await put(join(data.homeDir,'.claude/commands',command+'.md'),'custom codex-dual-bridge');
  assert.equal((await data.run(['--check'])).code,0);
});

test('向导跳过含空格的浮窗路径，继续写入其他已选宿主',async t=>{
  const data=await fixture(t), repoRoot=join(data.root,'repo with spaces');
  await rename(data.repoRoot,repoRoot);
  await put(data.float,{});
  await put(data.dsh,{servers:[]});
  const result=await data.run(['--host','dsh,dsh-float','--yes'],{options:{repoRoot}});
  assert.equal(result.code,0,result.output);
  assert.match(result.output,/已跳过（受限）.*npm run console/);
  assert.equal(JSON.parse(await text(data.dsh)).servers.length,1);
  assert.deepEqual(data.calls,[]);
});
