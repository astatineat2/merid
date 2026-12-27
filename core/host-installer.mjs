import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { readInstallation, runtimeIdentity, writeInstallation } from './installation.mjs';
import { capture, localConfig, resolveConfigDir, stateHome } from '../adapters/adapter-contract.mjs';
import { locateBinary } from '../adapters/codex-app-server/binary-locator.mjs';
import { CODEX_PLUGIN_ID as NAME, codexPluginPaths, renderCodexPluginManifest, renderCodexPluginMcpConfig, validateCodexPluginManifest, validateCodexPluginMcpConfig } from './codex-plugin.mjs';

const DEFAULT_HOSTS = ['claude', 'codex', 'dsh'];
// Opt-in like antigravity: the DSH float drawer, installed through DSH's own `dsh plugin` (pnpm) command.
const OPT_IN_HOSTS = ['antigravity', 'dsh-float'];
const FLOAT_PKG = 'dsh-plugin-warp-console', FLOAT_PROFILES = ['desktop', 'web'];
const SKILL = `skills/${NAME}/SKILL.md`;
const CLAUDE_COMMAND = '立即调用 mcp__codex-dual-bridge__open_console 打开经纬工作台。\n';
const isCustomCommand = file => file?.text != null && file.text !== CLAUDE_COMMAND;
const abs = (...parts) => resolve(...parts).replaceAll('\\', '/');
const hash = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const encode = data => JSON.stringify(data, null, 2) + '\n';
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
async function optional(op) {
  try { return await op(); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
const bytesAt = path => optional(() => readFile(path));
const isFile = async path => (await optional(() => stat(path)))?.isFile() === true;
// The manager is a plugin-owned directory, never a profile or a link into one.
// Check ancestors below DSH_HOME before reading a snapshot and again before writing.
async function managerPresent(target) {
  const manager = dirname(target);
  for (const path of [dirname(manager),manager,target]) {
    const st = await optional(() => lstat(path));
    if (!st) return path === target;
    if (st.isSymbolicLink() || (path === target ? !st.isFile() : !st.isDirectory())) {
      throw Error(`DSH 注册目标不是普通文件或真实目录：${path}`);
    }
  }
  return true;
}
function requireShape(ok, target) { if (!ok) throw Error(`配置结构无效：${target}`); }
async function snapshot(target) {
  const bytes = await bytesAt(target);
  return { target, beforeHash: hash(bytes), text: bytes?.toString('utf8') ?? null };
}
function parse(snap, fallback = {}) {
  if (snap.text === null) return fallback;
  let data;
  try { data = JSON.parse(snap.text); } catch { throw Error(`JSON 无效，未写入：${snap.target}`); }
  requireShape(object(data), snap.target);
  return data;
}
function layout({repoRoot = resolve(import.meta.dirname, '..'), homeDir = homedir(),
  claudeDir, codexHome = process.env.CODEX_HOME || abs(homeDir,'.codex'), dshHome = process.env.DSH_HOME ? process.env.DSH_HOME.replace(/^~(?=$|[\\/])/, homeDir) : abs(homeDir,'.dsh'),
  // Only the launcher shipped with DSH Desktop manages `--profile desktop`; a standalone CLI may refuse it.
  dshDesktopLaunchers = [process.env.LOCALAPPDATA, abs(homeDir,'AppData/Local')]
    .filter(Boolean).map(d => abs(d,'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'))} = {}) {
  const effectiveClaudeDir = abs(claudeDir ?? ((!arguments[0]?.homeDir && process.env.CLAUDE_CONFIG_DIR) || abs(homeDir,'.claude')));
  const customClaudeDir = Boolean(claudeDir || (!arguments[0]?.homeDir && process.env.CLAUDE_CONFIG_DIR));
  const manager = abs(dshHome,'@wingsky-1/dsh-mcp-manager'), plugin = abs(homeDir,`.gemini/config/plugins/${NAME}`);
  return { repoRoot, homeDir:abs(homeDir), claudeDir:effectiveClaudeDir, customClaudeDir, codexHome:abs(codexHome),
    server:abs(repoRoot,'hosts/mcp-server.mjs'), floatDir:abs(repoRoot,'hosts/dsh-plugin'), dshHome:abs(dshHome), dshDesktopLaunchers, script:abs(repoRoot,'scripts/collab-hook.mjs'), paths:{
      claude:{mcp:abs(customClaudeDir ? effectiveClaudeDir : homeDir, '.claude.json'), skill:abs(effectiveClaudeDir,SKILL), hook:abs(effectiveClaudeDir,'settings.json'),
        meridCommand:abs(effectiveClaudeDir,'commands/merid.md'), command:abs(effectiveClaudeDir,'commands/warp.md')},
      codex:{mcp:abs(codexHome,'config.toml'), skill:abs(codexHome,SKILL),
        plugin:codexPluginPaths(codexHome).manifest, pluginMcp:codexPluginPaths(codexHome).mcpConfig, pluginSkill:codexPluginPaths(codexHome).skillFile}, dsh:{mcp:abs(manager,'mcp.json')},
      antigravity:{plugin:abs(plugin,'plugin.json'), mcp:abs(plugin,'mcp_config.json'), hook:abs(plugin,'hooks.json'), skill:abs(plugin,SKILL)},
      'dsh-float':Object.fromEntries(FLOAT_PROFILES.map(p => [p, abs(dshHome,'profiles',p,'package.json')]))
    }};
}
export function expandHosts(hosts = 'all') {
  const list = (Array.isArray(hosts) ? hosts : [hosts]).flatMap(h => h.split(',')).flatMap(h => h === 'all' ? DEFAULT_HOSTS : [h]);
  if (!list.length || list.some(h => ![...DEFAULT_HOSTS,...OPT_IN_HOSTS].includes(h))) throw Error('未知 --host；可选 all,claude,codex,dsh,antigravity,dsh-float');
  return [...new Set(list)];
}
async function cliPath(host, locate) {
  const r = await locate(host, {probe:null}); // PATH lookup only: even --version may initialize state.
  return typeof r === 'string' ? r : r === true ? host : r?.available ? r.bin || host : null;
}

// Read only the official CLI's named TOML table. Never serialize TOML. Mask multiline
// strings and strip comments outside quoted values before looking for a table header.
function codexServer(text) {
  const clean = (text ?? '').replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*/g,
    match => match.startsWith('#') ? '' : /^("""|''')/.test(match) ? '"<multiline>"' : match);
  const table = /^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:codex-dual-bridge|"codex-dual-bridge"|'codex-dual-bridge')\s*\][ \t]*\r?$/m.exec(clean);
  if (!table) {
    // Also detect dotted keys, [mcp_servers] inline entry, or top-level inline table as occupied.
    const dotted = /^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:codex-dual-bridge|"codex-dual-bridge"|'codex-dual-bridge')\b/m.test(clean);
    const parent = /^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\][ \t]*\r?$/m.exec(clean);
    const inline = parent && /^\s*(?:codex-dual-bridge|"codex-dual-bridge"|'codex-dual-bridge')\s*=/m.test(clean.slice(parent.index + parent[0].length).split(/^\s*\[{1,2}\s*[\w"']/m)[0]);
    const topInline = /^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*=\s*\{[^}\n]*(?:codex-dual-bridge|"codex-dual-bridge"|'codex-dual-bridge')\s*=/m.test(clean);
    return dotted || inline || topInline ? {} : undefined;
  }
  const body = clean.slice(table.index + table[0].length).split(/^\s*\[{1,2}\s*[\w"']/m)[0];
  const literal = s => s?.startsWith("'") ? s.slice(1,-1) : s && JSON.parse(s);
  const command = /^\s*command\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*$/m.exec(body);
  const arg = /^\s*args\s*=\s*\[\s*("(?:\\.|[^"\\])*"|'[^']*')\s*,?\s*\]\s*$/m.exec(body);
  // Unrecognized values still count as an occupied name (conflict, never create).
  try { return { command:literal(command?.[1]), args:arg ? [literal(arg[1])] : [] }; } catch { return {}; }
}
function atServer(entry, c) { return entry?.command === 'node' && equal(entry.args, [c.server]); }
function hookCommand(c, host) {
  // The host interprets this string as a shell command (unlike MCP argv).
  if (/["`$%!\r\n\0]/.test(c.script)) throw Error('Hook 路径含不安全的命令字符');
  return `node "${c.script}"${host === 'claude' ? ' --host claude' : ''}`;
}
function parseHookCommand(command) {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:\s+([\s\S]*)|$)$/.exec(command);
  if (!m) return null;
  const bin = m[1] ?? m[2] ?? m[3], script = m[4] ?? m[5] ?? m[6], rest = (m[7] ?? '').trim();
  if (!/(?:^|[\\/])node(?:\.exe)?$/i.test(bin)) return null;
  return { bin, script, rest };
}
const hookScript = /(?:^|[\\/])collab-hook\.mjs$/;
function ownHook(h) {
  if (h?.type !== 'command' || typeof h.command !== 'string') return false;
  // Match the script being executed, not a user command that merely mentions it.
  const parsed = parseHookCommand(h.command);
  return Boolean(parsed && hookScript.test(parsed.script));
}
function claudeHooks(data, target) {
  requireShape(data.hooks === undefined || object(data.hooks), target);
  const groups = data.hooks?.UserPromptSubmit;
  requireShape(groups === undefined || (Array.isArray(groups) && groups.every(g => Array.isArray(g?.hooks))), target);
  return groups ?? [];
}
const LEGACY_DSH_DESC = '经纬 · WARP 多模协同编排器';
function dshEntry(c) { return {name:NAME, transport:'stdio', enabled:true, command:'node', args:[c.server], description:'经纬 · Merid 多模协同编排器'}; }
function isOwnedDshEntry(row, c) {
  return equal(row, dshEntry(c)) || equal(row, {...dshEntry(c), description:LEGACY_DSH_DESC});
}
function isLegacyBrandText(text, expected) {
  return typeof text === 'string' && typeof expected === 'string' && text !== expected &&
    text.replace(/经纬 · WARP/g, '经纬 · Merid') === expected;
}
function mcpFrom(data, target) {
  requireShape(data.mcpServers === undefined || object(data.mcpServers), target);
  return data.mcpServers?.[NAME];
}

// All observations are file reads; inspect does not need to spawn even a read-only CLI.
async function observe(host, c, locate) {
  const paths = c.paths[host], files = {}, codexBundle = ['plugin','pluginMcp','pluginSkill'];
  const hasManager = host === 'dsh' && await managerPresent(paths.mcp);
  let pluginError = null;
  for (const [key,path] of Object.entries(paths)) {
    if (host === 'codex' && codexBundle.includes(key)) {
      if (pluginError) { files[key] = { target:path, beforeHash:null, text:null }; continue; }
      try { await assertRealPluginDir(host,path); files[key] = await snapshot(path); }
      catch (e) { pluginError = e.message; files[key] = { target:path, beforeHash:null, text:null }; }
      continue;
    }
    files[key] = await snapshot(path);
  }
  const {mcp,hook} = files;
  let entry, data, groups = [], commands = [], bin, available;
  let pluginInstalled = null, pluginBundlePrepared = null, specs, desktopBin = null;
  const reasons = new Set(), roots = new Set();
  function track(path) {
    if (typeof path === 'string' && isAbsolute(path) && /[\\/](?:hosts[\\/](?:mcp-server\.mjs|dsh-plugin)|scripts[\\/]collab-hook\.mjs)$/i.test(path)) {
      roots.add(resolve(path,'../..'));
    }
  }
  if (host === 'dsh-float') {
    bin = await cliPath('dsh', locate);
    for (const x of [bin, ...c.dshDesktopLaunchers]) {
      if (x && /\/resources\/runtime\/cli\/bin\/dsh\.cmd$/i.test(x.replaceAll('\\','/')) && await isFile(x)) { desktopBin = x; break; }
    }
    available = Boolean(bin || desktopBin);
    // spec undefined: profile not initialized; null: initialized without the float plugin.
    // A dependency only loads once DSH lists it as a profile bundle and its node_modules link resolves.
    specs = {};
    const expected = resolve(await optional(()=>realpath(c.repoRoot)) ?? c.repoRoot,'hosts/dsh-plugin');
    async function resolvesTo(path, target) {
      const actual = await optional(() => realpath(path));
      return actual !== null && relative(target,actual) === '';
    }
    for (const p of FLOAT_PROFILES) {
      const data = parse(files[p]), deps = data.dependencies, bundles = data.dsh?.profile?.bundles;
      requireShape((deps === undefined || object(deps)) && (bundles === undefined || Array.isArray(bundles)), files[p].target);
      const spec = deps?.[FLOAT_PKG] ?? null;
      if (typeof spec === 'string' && spec.startsWith('link:')) track(resolve(dirname(files[p].target),spec.slice(5)));
      // `ours`: the link resolves (relative to the profile directory) to this checkout's plugin.
      const ours = typeof spec === 'string' && spec.startsWith('link:') &&
        await resolvesTo(resolve(dirname(files[p].target),spec.slice(5)),expected);
      const moduleDir = resolve(dirname(files[p].target),'node_modules',FLOAT_PKG);
      const linked = ours && await resolvesTo(moduleDir,expected) &&
        await resolvesTo(resolve(moduleDir,'package.json'),resolve(expected,'package.json')) && await isFile(resolve(moduleDir,'package.json'));
      specs[p] = files[p].text === null ? {spec:undefined} : {spec, ours, linked, registered:bundles?.includes(FLOAT_PKG) === true};
    }
    const present = Object.values(specs).filter(v => v.spec !== undefined);
    pluginInstalled = present.length ? present.every(v => v.spec !== null && v.registered && v.linked) : null;
    if (present.some(v => typeof v.spec === 'string' && !v.ours)) reasons.add('浮窗插件指向其他路径');
    if (present.some(v => typeof v.spec === 'string') && !await isFile(abs(c.floatDir,'package.json'))) reasons.add('浮窗插件清单缺失');
  } else if (host === 'claude' || host === 'codex') {
    bin = await cliPath(host, locate); available = Boolean(bin);
    if (host === 'claude') {
      entry = mcpFrom(parse(mcp), mcp.target); data = parse(hook); groups = claudeHooks(data,hook.target);
      commands = groups.flatMap(g => g.hooks.filter(ownHook));
    } else {
      entry = codexServer(mcp.text);
      if (files.pluginMcp.text) {
        try { track(JSON.parse(files.pluginMcp.text).mcpServers?.[NAME]?.args?.[0]); } catch {}
      }
      const hasAny = !pluginError && [files.plugin,files.pluginMcp,files.pluginSkill].some(f => f.text !== null);
      pluginBundlePrepared = !pluginError && files.plugin.text !== null && files.pluginMcp.text !== null && files.pluginSkill.text !== null;
      if (hasAny) {
        if (!pluginBundlePrepared) reasons.add('插件文件不完整');
        else try {
          validateCodexPluginManifest(JSON.parse(files.plugin.text));
          const mcpCfg = validateCodexPluginMcpConfig(JSON.parse(files.pluginMcp.text));
          if (mcpCfg.mcpServers[NAME].args[0] !== c.server) reasons.add('插件 MCP 指向其他路径');
        } catch { reasons.add('插件配置无效'); }
      }
    }
  } else if (host === 'dsh') {
    available = hasManager;
    data = parse(mcp,{version:1,servers:[]}); requireShape(Array.isArray(data.servers),mcp.target);
    entry = data.servers.find(x => x?.name === NAME);
    for (const server of data.servers) if (server?.name === NAME) track(server.args?.[0]);
  } else {
    pluginInstalled = parse(files.plugin).name === NAME;
    available = pluginInstalled || Boolean(await cliPath('agy',locate)) ||
      (await optional(()=>stat(abs(c.homeDir,'.gemini/config'))))?.isDirectory() === true ||
      (await optional(()=>stat(abs(c.homeDir,'.gemini/antigravity'))))?.isDirectory() === true;
    entry = mcpFrom(parse(mcp),mcp.target); commands = (parse(hook).warp?.PreInvocation ?? []).filter(h => h?.type === 'command');
  }
  const hookRegistered = hook ? commands.some(ownHook) : null;
  track(entry?.args?.[0]);
  for (const command of commands.filter(ownHook)) track(parseHookCommand(command.command).script);
  if (entry !== undefined) {
    if (!atServer(entry,c)) reasons.add(entry?.command === 'node' ? 'MCP 指向其他路径' : 'MCP 命令不符');
    if (!await isFile(c.server)) reasons.add('MCP 服务器文件缺失');
  }
  if (hookRegistered && !await isFile(c.script)) reasons.add('Hook 脚本缺失');
  for (const h of commands) {
    if (host !== 'antigravity') {
      if (h.command !== hookCommand(c,host)) reasons.add('Hook 命令不符');
      continue;
    }
    // 只检查本项目管理的 Hook，用户并存的其他 Hook（如 python lint.py）不算漂移
    if (!ownHook(h)) continue;
    const parsed = parseHookCommand(h.command);
    if (!parsed) { reasons.add('Hook 命令无法解析'); continue; }
    if (!hookScript.test(parsed.script)) continue;
    if (abs(parsed.script) !== c.script || parsed.rest !== '') reasons.add('Hook 命令不符');
    else if (/[\\/]/.test(parsed.bin)) {
      try { if (!await isFile(parsed.bin)) reasons.add('Hook 启动程序缺失'); }
      catch { reasons.add('Hook 启动程序无法检查'); }
    }
  }
  const drift = reasons.size ? {drifted:true, driftReasons:[...reasons]} : {drifted:false};
  if (c.inspectRoots) drift.installRoots = [...roots];
  if (host === 'dsh-float') return {files, bin, desktopBin, specs, report:{available, pluginInstalled, present:Object.values(specs).some(v => v.spec != null || v.registered), mcpRegistered:null, skillInstalled:null, hookRegistered:null, ...drift, targetPaths:paths}};
  const ownedCommand = host === 'claude' && (files.command.text === CLAUDE_COMMAND || files.meridCommand.text === CLAUDE_COMMAND);
  const commandInstalled = ownedCommand || (host === 'claude' && isCustomCommand(files.command) && isCustomCommand(files.meridCommand));
  return {files, entry, data, groups, commands, bin, pluginError, report:{available, pluginInstalled, ...(pluginBundlePrepared !== null ? {pluginBundlePrepared} : {}), ...(pluginError ? {pluginError} : {}), mcpRegistered:entry !== undefined, ...(host==='dsh'&&entry?.enabled===false?{disabled:true}:{}),
    ...(host === 'claude' ? {commandInstalled, optionalMeridUpgrade:ownedCommand && files.meridCommand.text === null} : {}),
    present:entry !== undefined || hookRegistered === true || ownedCommand || ['skill','plugin','pluginMcp','pluginSkill'].some(key => files[key]?.text != null),
    skillInstalled:files.skill ? files.skill.text !== null : null, hookRegistered, ...drift, targetPaths:paths}};
}
export async function inspectHostRegistrations(options = {}) {
  const c = layout(options), reports = {};
  c.inspectRoots = options.inspectRoots === true;
  for (const host of [...OPT_IN_HOSTS,...DEFAULT_HOSTS]) {
    try {
      const obs = await observe(host,c,options.locate ?? locateBinary);
      if (options.compareContent) obs.report.content = await compareInstalledFiles(host,c,obs);
      reports[host] = obs.report;
    }
    catch (e) { reports[host] = {available:null, pluginInstalled:null, mcpRegistered:null, skillInstalled:null, hookRegistered:null, drifted:null, targetPaths:c.paths[host], error:e.message}; }
  }
  return reports;
}

async function installationContext(options) {
  const appRoot = resolve(options.repoRoot ?? resolve(import.meta.dirname,'..'));
  const configDir = resolveConfigDir({root:appRoot,configDir:options.configDir});
  const home = stateHome(await localConfig(resolve(configDir,'config.json')),options.homeDir);
  return {appRoot,configDir,home};
}

export async function inspectInstallation(options, reports) {
  const {appRoot,home} = await installationContext(options);
  const existing = await readInstallation(home);
  const differences = [];
  async function compare(host,root,managed=false) {
    if (typeof root !== 'string' || !isAbsolute(root) || !relative(root,appRoot)) return;
    const exists = (await optional(()=>stat(root)))?.isDirectory();
    const protectedRoot = managed || (exists && (await isFile(resolve(root,'../版本.json')) || await isFile(resolve(root,'hosts/mcp-server.mjs'))));
    differences.push({host,root,protectedRoot,missing:!exists});
  }
  await compare('installation.json',existing?.appRoot,existing?.installMode === 'managed');
  for (const [host,report] of Object.entries(reports)) {
    for (const root of report.installRoots ?? []) await compare(host,root);
  }
  return {appRoot,differences};
}

export async function registerInstallation(options = {}, {uninstall = false} = {}) {
  const {appRoot,configDir,home} = await installationContext(options);
  if (uninstall && (await readInstallation(home))?.appRoot !== appRoot) return;
  const reports = await inspectHostRegistrations(options);
  const installedHosts = Object.keys(reports).filter(host => {
    const report = reports[host];
    return !report.drifted && (report.mcpRegistered || report.pluginInstalled || report.pluginBundlePrepared);
  });
  if (!uninstall && !installedHosts.length) return;
  const identity = await runtimeIdentity({appRoot,configDir,stateHome:home});
  return writeInstallation(home,{...identity,installedHosts,mergeHosts:!uninstall});
}

const details = {create:'新增注册',update:'同步配置',skip:'无需变更',conflict:'已有不同内容；检查后可用 --force 替换',remove:'仅移除 Merid 项'};
function action(host, component, kind, snap, status, extra = {}) {
  return {host,component,kind,target:snap.target,beforeHash:snap.beforeHash,status,detail:details[status],...extra};
}
function intent(present, same, {uninstall,force}) {
  if (uninstall) return !present ? 'skip' : same || force ? 'remove' : 'conflict';
  return !present ? 'create' : same ? 'skip' : force ? 'update' : 'conflict';
}
function fileAction(host, component, snap, content, opts) {
  const legacyMatch = isLegacyBrandText(snap.text, content);
  const effectiveOpts = legacyMatch ? {...opts, force:true} : opts;
  const status = intent(snap.text !== null, snap.text === content, effectiveOpts);
  return action(host,component,'file',snap,status,['create','update'].includes(status) ? {nextContent:content} : {});
}
function claudeCommandAction(snap, options) {
  if (isCustomCommand(snap)) {
    return action('claude','command','file',snap,'skip',{detail:'保留用户自定义命令，跳过覆盖或删除'});
  }
  return fileAction('claude','command',snap,CLAUDE_COMMAND,options);
}
function display(command, args) { return [command,...args].map(v => /\s/.test(v) ? JSON.stringify(v) : v).join(' '); }
function cliAction(host, c, obs, opts) {
  const {entry,bin,files} = obs, scope = host === 'claude' ? ['-s','user'] : [];
  const removeArgs = ['mcp','remove',...scope,NAME], addArgs = ['mcp','add',...scope,NAME,'--','node',c.server];
  const status = intent(entry !== undefined,atServer(entry,c) && (entry?.type ?? 'stdio') === 'stdio',opts);
  const args = opts.uninstall ? removeArgs : addArgs;
  const detail = (status === 'update' ? display(host,removeArgs) + ' → ' : '') + display(host,args);
  const manual = !bin && !['skip','conflict'].includes(status);
  return action(host,'mcp',manual ? 'manual' : 'cli',files.mcp,manual ? 'manual' : status,{
    command:bin ?? host,args,...(status === 'update' ? {removeArgs} : {}),detail:details[status]+'：'+detail,
    // The CLI must mutate the same home whose snapshot was planned.
    env:host === 'codex' ? {CODEX_HOME:c.codexHome} : {HOME:c.homeDir,USERPROFILE:c.homeDir,...(c.customClaudeDir?{CLAUDE_CONFIG_DIR:c.claudeDir}:{})}
  });
}
function hookAction(c, obs, opts) {
  const {groups, commands, data, files} = obs;
  const wanted = {hooks:[{type:'command',command:hookCommand(c,'claude'),timeout:5}]};
  const status = intent(commands.length > 0, commands.length === 1 && groups.some(g => equal(g,wanted)),opts);
  let nextContent;
  if (['create','update','remove'].includes(status)) {
    const kept = groups.flatMap(g => {
      if (!g.hooks.some(ownHook)) return [g];
      const hooks = g.hooks.filter(h => !ownHook(h)); return hooks.length ? [{...g,hooks}] : [];
    });
    if (!opts.uninstall) kept.push(wanted);
    nextContent = encode({...data,hooks:{...data.hooks,UserPromptSubmit:kept}});
  }
  return action('claude','hook','json',files.hook,status,nextContent ? {nextContent} : {});
}
function dshAction(c, obs, opts) {
  const {data,files} = obs;
  if (!obs.report.available) return action('dsh','mcp','manual',files.mcp,'manual',{
    detail:'未安装 MCP Manager：dsh plugin --profile desktop add @wingsky-1/dsh-mcp-manager（或 --profile web）'});
  const rows = data.servers.filter(x => x?.name === NAME), wanted = dshEntry(c);
  const legacyOwned = rows.length === 1 && isOwnedDshEntry(rows[0],c) && !equal(rows[0],wanted);
  const effectiveOpts = legacyOwned ? {...opts, force:true} : opts;
  const status = intent(rows.length > 0,rows.length === 1 && equal(rows[0],wanted),effectiveOpts);
  const servers = data.servers.filter(x => x?.name !== NAME);
  if (!opts.uninstall) servers.splice(rows.length ? data.servers.indexOf(rows[0]) : servers.length,0,wanted);
  return action('dsh','mcp','json',files.mcp,status,['create','update','remove'].includes(status) ? {nextContent:encode({...data,servers})} : {});
}
function floatAction(c, obs, profile, opts) {
  const snap = obs.files[profile], {spec, ours, linked, registered} = obs.specs[profile], wanted = `link:${c.floatDir}`;
  if (spec === undefined) return action('dsh-float',profile,'manual',snap,'skip',{detail:`DSH ${profile} 配置尚未初始化，跳过`});
  const args = ['plugin','--profile',profile,...(opts.uninstall ? ['remove',FLOAT_PKG] : ['add',wanted])];
  if (opts.uninstall && spec === null && registered) return action('dsh-float',profile,'manual',snap,'manual',{
    detail:`DSH ${profile} 仅剩浮窗 bundle 记录，无依赖可自动移除，请核对该配置。`});
  // Present but not a registered bundle (a plain dependency, wherever it points): DSH only registers
  // newly added names, so `add` would not activate it and remove-then-add cannot roll back as one step.
  if (spec !== null && !registered && !opts.uninstall) return action('dsh-float',profile,'manual',snap,'conflict',{detail:
    `已存在同名依赖但未登记为 DSH bundle，请先执行 dsh plugin --profile ${profile} remove ${FLOAT_PKG} 再重新安装`});
  // A registered plugin pointing elsewhere is replaced by `add` in place, never uninstalled first.
  // A registered link whose node_modules entry is missing (e.g. a restored profile) is relinked by `add`.
  const status = ours && !linked && !opts.uninstall ? 'update' : intent(spec !== null, ours, opts);
  const bin = profile === 'desktop' ? obs.desktopBin : obs.bin ?? obs.desktopBin;
  const detail = details[status] + '：' + display('dsh',args) + (['create','update','remove'].includes(status) ? '（执行前请关闭 DSH，完成后重启 DSH 生效）' : '');
  // The spec reaches pnpm through dsh.cmd; refuse anything a shell could reinterpret.
  if (!opts.uninstall && /[\s"'`$%!&|<>^();*?{}\[\]]/.test(c.floatDir)) return action('dsh-float',profile,'manual',snap,'blocked',{detail:'仓库路径含空格或特殊字符，无法安全链接。可用 npm run console 打开独立 Web 工作台，或移至无空格及特殊字符的目录。'});
  if (!bin && ['create','update','remove'].includes(status)) return action('dsh-float',profile,'manual',snap,'manual',{detail:
    (profile === 'desktop' ? '未找到 DSH Desktop 自带的 dsh 启动器，请用 <DSH 安装目录>\\resources\\runtime\\cli\\bin\\dsh.cmd（不要用独立 npm CLI）完全退出 DSH 后执行：' : '未找到 dsh 命令行，请手动执行：') + display('dsh',args)});
  // The CLI must act on the same DSH home whose profile was snapshotted.
  return action('dsh-float',profile,'cli',snap,status,{command:bin,args,env:{DSH_HOME:c.dshHome},detail,timeout:180000});
}
async function pluginContent(component,c) {
  const filename = {plugin:'plugin.json',mcp:'mcp_config.json',hook:'hooks.json',skill:SKILL}[component];
  const source = await readFile(abs(c.repoRoot,filename),'utf8');
  if (component === 'plugin' || component === 'skill') return source;
  const manifest = JSON.parse(source);
  if (component === 'mcp') manifest.mcpServers[NAME].args = [c.server];
  else for (const hook of manifest.warp.PreInvocation.filter(ownHook)) hook.command = hookCommand(c,'antigravity');
  return encode(manifest);
}
// 只比较现有副本；注册路径由宿主观察单独报告。
async function compareInstalledFiles(host, c, {files,report}) {
  if (host === 'codex') {
    parse(files.plugin);
    parse(files.pluginMcp);
  }
  const expected = {
    skill:() => readFile(abs(c.repoRoot,SKILL)),
    pluginSkill:() => readFile(abs(c.repoRoot,SKILL)),
    plugin:() => host === 'codex' ? renderCodexPluginManifest() : pluginContent('plugin',c),
    pluginMcp:() => renderCodexPluginMcpConfig({serverPath:c.server}),
  };
  if (host === 'claude' && report.present) {
    expected.meridCommand = expected.command = () => CLAUDE_COMMAND;
  } else if (host === 'antigravity') {
    expected.mcp = () => pluginContent('mcp',c);
    expected.hook = () => pluginContent('hook',c);
  }
  const checked = Object.keys(expected).filter(key => {
    if (files[key]?.beforeHash == null) return false;
    if (host === 'claude' && (key === 'meridCommand' || key === 'command') &&
      isCustomCommand(files[key])) return false;
    return true;
  });
  const changed = [];
  for (const key of checked) {
    if (files[key].beforeHash !== hash(await expected[key]())) changed.push(key);
  }
  return {checked,changed};
}
export async function planHostSetup(options = {}) {
  const c = layout(options), plan = [];
  for (const host of expandHosts(options.hosts)) {
    const obs = await observe(host,c,options.locate ?? locateBinary);
    const previous = (options.migrations??[]).filter(item=>item.host===host).map(({root})=>({
      ...c,server:abs(root,'hosts/mcp-server.mjs'),script:abs(root,'scripts/collab-hook.mjs'),floatDir:abs(root,'hosts/dsh-plugin')
    }));
    const migrate = matches => previous.some(matches) ? {...options,force:true} : options;
    if (host === 'antigravity') {
      for (const [key,snap] of Object.entries(obs.files)) {
        let opts = options;
        if (key === 'hook' || key === 'mcp') for (const old of previous) {
          if (snap.text === await pluginContent(key,old)) opts = {...options,force:true};
        }
        plan.push(fileAction(host,key,snap,await pluginContent(key,c),opts));
      }
    } else if (host === 'dsh') plan.push(dshAction(c,obs,migrate(old=>{
      const rows = obs.data.servers.filter(row=>row?.name===NAME);
      return rows.length === 1 && isOwnedDshEntry(rows[0],old);
    })));
    else if (host === 'dsh-float') for (const profile of FLOAT_PROFILES) {
      const spec = obs.specs[profile].spec;
      const opts = migrate(old=>typeof spec==='string' && spec.startsWith('link:') &&
        !relative(resolve(dirname(obs.files[profile].target),spec.slice(5)),old.floatDir));
      plan.push(floatAction(c,obs,profile,opts));
    }
    else {
      plan.push(cliAction(host,c,obs,migrate(old=>atServer(obs.entry,old) && (obs.entry.type??'stdio')==='stdio')));
      const content = await readFile(abs(c.repoRoot,SKILL),'utf8');
      plan.push(fileAction(host,'skill',obs.files.skill,content,options));
      if (host === 'claude') {
        plan.push(hookAction(c,obs,migrate(old=>obs.commands.length===1 && obs.commands[0].command===hookCommand(old,'claude'))));
        plan.push(claudeCommandAction(obs.files.meridCommand,options),claudeCommandAction(obs.files.command,options));
      } else {
        if (obs.pluginError) {
          plan.push({host,component:'plugin',kind:'manual',target:c.paths.codex.plugin,beforeHash:null,status:'conflict',detail:obs.pluginError});
        } else {
          plan.push(fileAction(host,'plugin',obs.files.plugin,renderCodexPluginManifest(),options));
          plan.push(fileAction(host,'pluginMcp',obs.files.pluginMcp,renderCodexPluginMcpConfig({serverPath:c.server}),migrate(old=>obs.files.pluginMcp.text===renderCodexPluginMcpConfig({serverPath:old.server}))));
          plan.push(fileAction(host,'pluginSkill',obs.files.pluginSkill,content,options));
        }
        plan.push({host,component:'hook',kind:'manual',target:c.paths.codex.mcp,status:'skip',detail:'Codex 通过 MCP + Skill 协作（.codex-plugin 本地源码包已生成，可加入本地 marketplace 安装），不修改实验性 hooks'});
      }
    }
  }
  return plan;
}

async function assertRealPluginDir(host, target) {
  const dirs = [];
  if (host === 'codex') {
    const marker = `/plugins/${NAME}`, idx = target.indexOf(marker);
    if (idx !== -1) {
      const root = target.slice(0, idx + '/plugins'.length);
      for (let cur = dirname(target); cur.length >= root.length; ) {
        dirs.unshift(cur);
        if (cur === root) break;
        const next = dirname(cur); if (next === cur) break; cur = next;
      }
    }
  } else {
    const parent = dirname(target);
    dirs.push(target.endsWith('/SKILL.md') ? dirname(dirname(parent)) : parent);
  }
  for (const path of [...dirs, target]) {
    const st = await optional(() => lstat(path));
    if (!st) continue;
    if (st.isSymbolicLink() || (path === target ? !st.isFile() : !st.isDirectory())) {
      throw Error(`${host} 插件目标不是普通文件或真实目录：${path}`);
    }
  }
}
async function checkedBytes(step) {
  if (step.host === 'dsh' && !await managerPresent(step.target)) throw Error('DSH 管理器目录已变化，请重新预览');
  if (step.host === 'antigravity' || (step.host === 'codex' && ['plugin','pluginMcp','pluginSkill'].includes(step.component))) {
    await assertRealPluginDir(step.host,step.target);
  }
  const bytes = await bytesAt(step.target);
  if (hash(bytes) !== step.beforeHash) throw Error(`文件已变化，请重新预览：${step.target}`);
  return bytes;
}
async function applyStep(step, runCli, now) {
  const {target, kind} = step, bytes = await checkedBytes(step);
  if (bytes !== null) {
    const stamp = new Date(now()).getTime();
    await writeFile(`${target}.warp-bak-${stamp}`,bytes,{flag:'wx',mode:0o600});
  }
  if (kind === 'cli') {
    const env = {...process.env,...step.env};
    if (step.host === 'claude' && !step.env?.CLAUDE_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
    await checkedBytes(step);
    if (step.removeArgs) {
      await runCli(step.command,step.removeArgs,{env,timeout:30000});
      const afterRemoveHash = hash(await bytesAt(target));
      try {
        await runCli(step.command,step.args,{env,timeout:30000});
      } catch (err) {
        if (bytes !== null && hash(await bytesAt(target)) === afterRemoveHash) {
          const rollbackTmp = `${target}.${randomUUID()}.rollback`;
          try { await writeFile(rollbackTmp,bytes,{flag:'wx',mode:0o600}); await rename(rollbackTmp,target); }
          catch { await optional(() => unlink(rollbackTmp)); }
        }
        throw err;
      }
    } else {
      await runCli(step.command,step.args,{env,timeout:step.timeout ?? 30000});
    }
  } else if (step.nextContent === undefined) {
    await checkedBytes(step); await unlink(target);
  } else {
    if (step.host !== 'dsh') await mkdir(dirname(target),{recursive:true});
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp,step.nextContent,{flag:'wx',mode:0o600});
      for (let n = 0; ; n++) {
        await checkedBytes(step);
        try { await rename(tmp,target); break; } catch (e) {
          if (n >= 5 || !['EPERM','EBUSY'].includes(e.code)) throw e;
          await delay(20 * 2 ** n);
        }
      }
    } finally { await optional(() => unlink(tmp)); }
  }
}
export async function applyHostSetup(plan, {dryRun = true, runCli = capture, now = Date.now} = {}) {
  if (dryRun !== false) return plan;
  const conflict = plan.find(s => s.status === 'conflict');
  if (conflict) throw Error(`配置冲突：${conflict.target}；未执行计划`);
  const steps = plan.filter(s => ['create','update','remove'].includes(s.status));
  // A stale step at the end of the plan must not cause partial installation.
  for (const step of plan) {
    if (step.status !== 'blocked' && step.kind !== 'manual') await checkedBytes(step);
  }
  for (const step of steps) await applyStep(step,runCli,now);
  return plan;
}
