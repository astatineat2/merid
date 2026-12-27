import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { consoleTools, resource } from '../../hosts/app-console.mjs';
import { CODEX_PLUGIN_ID, buildCodexPluginManifest, buildCodexPluginMcpConfig, codexPluginPaths, renderCodexPluginManifest, renderCodexPluginMcpConfig, validateCodexPluginManifest, validateCodexPluginMcpConfig } from '../../core/codex-plugin.mjs';
import { applyHostSetup, inspectHostRegistrations, planHostSetup } from '../../core/host-installer.mjs';

const id = 'codex-dual-bridge', uri = 'ui://codex-dual-bridge/console.html';
const slash = path => path.replaceAll('\\', '/');

test('open_console advertises the same resource without changing either existing UI contract', () => {
  const meta = consoleTools.find(tool => tool.name === 'open_console')._meta;
  assert.equal(resource.uri, uri);
  assert.deepEqual(meta.ui, {resourceUri:uri});
  assert.deepEqual(meta['com.google.antigravity/ui'], {entrypoints:[{type:'aux_pane',title:'经纬'}, {type:'global',title:'经纬'}]});
  assert.deepEqual(meta['openai/ui'], {resourceUri:uri, title:'经纬 · Merid', prefersBorder:false});
});

test('official .codex-plugin manifest uses ./.mcp.json and ./skills/ paths', () => {
  assert.equal(CODEX_PLUGIN_ID, id);
  const pluginDir = slash(resolve('relative home', 'plugins', id)), manifestDir = `${pluginDir}/.codex-plugin`, skillsDir = `${pluginDir}/skills`;
  assert.deepEqual(codexPluginPaths('./relative home'), {
    pluginDir, manifestDir, manifest:`${manifestDir}/plugin.json`,
    mcpConfig:`${pluginDir}/.mcp.json`, skillsDir, skillFile:`${skillsDir}/${id}/SKILL.md`
  });
  const manifest = buildCodexPluginManifest();
  assert.equal(manifest.interface.displayName, '经纬 · Merid');
  assert.equal(manifest.name, id);
  assert.equal(manifest.mcpServers, './.mcp.json');
  assert.equal(manifest.skills, './skills/');
  assert.equal(renderCodexPluginManifest(), JSON.stringify(manifest, null, 2) + '\n');
  assert.equal(buildCodexPluginManifest({version:'2.0.0'}).version, '2.0.0');
  assert.equal(validateCodexPluginManifest(manifest), manifest);
  const mcpCfg = buildCodexPluginMcpConfig({serverPath:'C:\\path with spaces\\server.mjs'});
  assert.deepEqual(mcpCfg, {mcpServers:{[id]:{command:'node', args:['C:/path with spaces/server.mjs']}}});
  assert.equal(renderCodexPluginMcpConfig({serverPath:'C:\\path with spaces\\server.mjs'}), JSON.stringify(mcpCfg, null, 2) + '\n');
  assert.equal(validateCodexPluginMcpConfig(mcpCfg), mcpCfg);
  for (const serverPath of [undefined, null, '', '  ', 42]) assert.throws(() => buildCodexPluginMcpConfig({serverPath}));
});

test('validation rejects malformed manifests and invalid .mcp.json servers', () => {
  const good = buildCodexPluginManifest();
  for (const bad of [null, [], 'bad', {}, {...good, name:'other'}, {...good, version:''}, {...good, mcpServers:{}}, {...good, skills:[`skills/${id}/SKILL.md`]}]) {
    assert.throws(() => validateCodexPluginManifest(bad), Error);
  }
  const goodMcp = buildCodexPluginMcpConfig({serverPath:'server.mjs'}), srv = goodMcp.mcpServers[id];
  for (const bad of [null, [], {}, {mcpServers:{}}, {mcpServers:{[id]:{...srv, command:'python'}}}, {mcpServers:{[id]:{...srv, args:[]}}}, {mcpServers:{[id]:{...srv, args:['a','b']}}}]) {
    assert.throws(() => validateCodexPluginMcpConfig(bad), Error);
  }
});

async function fixture(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'codex plugin '));
  t.after(() => rm(homeDir, {recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoRoot = resolve(import.meta.dirname, '../..'), codexHome = join(homeDir,'.codex');
  const opts = {homeDir, repoRoot, codexHome, dshHome:join(homeDir,'dsh'), hosts:'codex', locate:async () => true};
  const server = slash(join(repoRoot,'hosts/mcp-server.mjs'));
  await mkdir(codexHome);
  await writeFile(join(codexHome,'config.toml'), `[mcp_servers.${id}]\ncommand = "node"\nargs = [${JSON.stringify(server)}]\n`);
  const plan = flags => planHostSetup({...opts,...flags});
  const report = async () => (await inspectHostRegistrations(opts)).codex;
  return {plan, report, homeDir, codexHome, server, ...codexPluginPaths(codexHome)};
}
const stepOf = (plan, comp) => plan.find(step => step.host === 'codex' && step.component === comp);
const apply = p => applyHostSetup(p, {dryRun:false, runCli:async () => assert.fail('unexpected CLI call')});

test('Codex plugin bundle preview, install, honest status, drift, force repair and uninstall', async t => {
  const f = await fixture(t), p = await f.plan();
  const expectedManifest = renderCodexPluginManifest(), expectedMcp = renderCodexPluginMcpConfig({serverPath:f.server});
  assert.equal(stepOf(p,'plugin').status, 'create'); assert.equal(stepOf(p,'pluginMcp').status, 'create'); assert.equal(stepOf(p,'pluginSkill').status, 'create');
  await applyHostSetup(p); assert.deepEqual(await readdir(f.codexHome), ['config.toml']);
  assert.equal((await f.report()).pluginBundlePrepared, false); assert.equal((await f.report()).pluginInstalled, null);
  await apply(p);
  assert.equal(await readFile(f.manifest,'utf8'), expectedManifest);
  assert.equal(await readFile(f.mcpConfig,'utf8'), expectedMcp);
  assert.ok((await readFile(f.skillFile,'utf8')).length > 0);
  assert.ok((await f.plan()).every(step => step.status === 'skip'));
  const rep = await f.report();
  assert.equal(rep.pluginBundlePrepared, true); assert.equal(rep.pluginInstalled, null); assert.equal(rep.drifted, false);
  await writeFile(f.mcpConfig, renderCodexPluginMcpConfig({serverPath:'私密插件注册参数'}));
  const drift = await f.report();
  assert.equal(drift.drifted,true); assert.deepEqual(drift.driftReasons,['插件 MCP 指向其他路径']);
  assert.ok(!JSON.stringify(drift).includes('私密插件注册参数'));
  assert.equal(stepOf(await f.plan(),'pluginMcp').status, 'conflict');
  const repair = await f.plan({force:true}); assert.equal(stepOf(repair,'pluginMcp').status, 'update'); await apply(repair);
  assert.equal(await readFile(f.mcpConfig,'utf8'), expectedMcp); assert.equal((await f.report()).drifted, false);
  await rm(join(f.codexHome,'config.toml'));
  const uninstall = await f.plan({uninstall:true});
  for (const c of ['plugin','pluginMcp','pluginSkill']) assert.equal(stepOf(uninstall,c).status, 'remove');
  await apply(uninstall);
  await assert.rejects(readFile(f.manifest), {code:'ENOENT'});
  await assert.rejects(readFile(f.mcpConfig), {code:'ENOENT'});
  assert.equal((await f.report()).pluginBundlePrepared, false);
});

for (const level of ['plugins','pluginDir','manifestDir','manifest','mcpConfig','skillsDir']) {
  test(`rejects a ${level} link introduced after preview and isolates pre-existing link to plugin`, async t => {
    const f = await fixture(t), p = await f.plan(), outside = join(f.homeDir, 'protected');
    const target = level === 'plugins' ? join(f.codexHome,'plugins') : f[level];
    await mkdir(dirname(target), {recursive:true}); await mkdir(outside);
    await symlink(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(apply(p), /真实目录|symlink/i);
    const rep = await f.report();
    assert.equal(rep.mcpRegistered, true); assert.equal(rep.pluginBundlePrepared, false); assert.match(rep.pluginError, /真实目录/);
    const next = await f.plan({force:true});
    assert.equal(stepOf(next,'mcp').status, 'skip'); assert.equal(stepOf(next,'skill').status, 'create');
    assert.equal(stepOf(next,'plugin').status, 'conflict');
    await assert.rejects(apply(next), /配置冲突/);
    assert.deepEqual(await readdir(outside), []);
  });
}

test('uninstall rechecks an installed manifest directory before backing up or unlinking', async t => {
  const f = await fixture(t); await apply(await f.plan()); await rm(join(f.codexHome,'config.toml'));
  const removal = await f.plan({uninstall:true}), outside = join(f.homeDir,'protected');
  await rename(f.manifestDir, outside);
  await symlink(outside, f.manifestDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(apply(removal), /真实目录|symlink/i);
  assert.deepEqual(await readdir(outside), ['plugin.json']);
});
