import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { applyHostSetup, expandHosts, inspectHostRegistrations, planHostSetup } from '../../core/host-installer.mjs';
import { setupHosts } from '../../scripts/setup-hosts.mjs';
import { doctor } from '../../scripts/doctor.mjs';

const name = 'codex-dual-bridge';
const text = p => readFile(p, 'utf8');
const json = async p => JSON.parse(await text(p));
async function put(p, data) {
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, typeof data === 'string' ? data : JSON.stringify(data));
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'warp hosts '));
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const homeDir = join(root, 'home'), repoRoot = join(root, 'repo'), codexHome = join(homeDir, 'cx'), dshHome = join(homeDir, 'ds');
  const skill = `skills/${name}/SKILL.md`, mcp = join(repoRoot, 'hosts/mcp-server.mjs').replaceAll('\\','/');
  for (const f of [skill, 'plugin.json', 'hooks.json', 'mcp_config.json', 'scripts/collab-hook.mjs', 'hosts/mcp-server.mjs']) {
    await put(join(repoRoot, f), await text(resolve(import.meta.dirname, '../..', f)));
  }
  const claude = join(homeDir, '.claude.json'), settings = join(homeDir, '.claude/settings.json'), codex = join(codexHome, 'config.toml');
  const manager = join(dshHome, '@wingsky-1/dsh-mcp-manager'), dsh = join(manager, 'mcp.json');
  const calls = [], locate = async bin => ({ available:true, bin });
  const runCli = async (bin, args) => {
    calls.push([bin, args]);
    if (bin === 'claude') {
      const data = await json(claude).catch(() => ({ mcpServers:{} }));
      if (args[1] === 'add') data.mcpServers[name] = { type:'stdio', command:'node', args:[args.at(-1)] };
      else delete data.mcpServers[name];
      await put(claude, data);
    } else if (bin === 'codex') {
      const other = 'model = "test"\n';
      await put(codex, args[1] === 'add' ? `${other}[mcp_servers.${name}]\ncommand = "node"\nargs = [\n '${args.at(-1)}', # generated config\n]\n` : other);
    } else assert.fail('unexpected CLI');
  };
  const opts = { repoRoot, homeDir, dshHome, codexHome, locate, runCli };
  const plan = (flags = {}) => planHostSetup({ ...opts, ...flags });
  const apply = p => applyHostSetup(p, { dryRun:false, runCli });
  return { root, homeDir, repoRoot, codexHome, dshHome, settings, claude, codex, manager, dsh, mcp, skill, calls, opts, plan, apply };
}

test('default plan and dry-run do not create any home or invoke a CLI; missing tools give precise manual steps', async t => {
  const f = await fixture(t);
  const p = await f.plan({ locate: async () => ({ available:false }) });
  await applyHostSetup(p, {runCli:f.opts.runCli});
  assert.deepEqual(await readdir(f.root), ['repo']); assert.deepEqual(f.calls, []);
  assert.deepEqual([...new Set(p.map(x => x.host))].sort(), ['claude','codex','dsh']);
  for (const [host, command] of [['claude','claude mcp add -s user'],['codex','codex mcp add'],['dsh','dsh plugin --profile desktop add']]) {
    assert.ok(p.find(x => x.host === host && x.status === 'manual').detail.includes(command));
  }
});

test('three hosts install, report healthy, skip a second apply and uninstall only Merid entries', async t => {
  const f = await fixture(t), other = {hooks:[{type:'command',command:'my-tool'}]};
  const original = {env:{X:'Y'},hooks:{Stop:[other],UserPromptSubmit:[other]}};
  await put(f.settings, original); await put(f.dsh,{version:7, servers:[{name:'other'}], x:42});
  const headless = join(f.dshHome,'profiles/headless/mcp.json'); await put(headless,'never touch');
  await f.apply(await f.plan());
  assert.deepEqual(f.calls, [['claude',['mcp','add','-s','user',name,'--','node',f.mcp]], ['codex',['mcp','add',name,'--','node',f.mcp]]]);
  assert.deepEqual((await json(f.settings)).hooks.UserPromptSubmit,[other,{hooks:[{type:'command',command:`node "${f.mcp.replace('hosts/mcp-server','scripts/collab-hook')}" --host claude`, timeout:5}]}]);
  assert.deepEqual((await json(f.dsh)).servers[1], {name,transport:'stdio',enabled:true,command:'node',args:[f.mcp],description:'经纬 · Merid 多模协同编排器'});
  for (const target of [join(f.codexHome,f.skill),join(f.homeDir,'.claude',f.skill)]) assert.equal(await text(target),await text(join(f.repoRoot,f.skill)));
  const second = await f.plan(); assert.ok(second.every(x => x.status === 'skip')); await f.apply(second); assert.equal(f.calls.length,2);
  const inspection = await inspectHostRegistrations(f.opts);
  for (const host of ['claude','codex','dsh']) {assert.equal(inspection[host].mcpRegistered,true);assert.equal(inspection[host].drifted,false);}
  assert.equal(inspection.claude.hookRegistered,true);assert.equal(inspection.codex.skillInstalled,true);
  await f.apply(await f.plan({uninstall:true}));
  assert.deepEqual(f.calls.slice(2), [['claude',['mcp','remove','-s','user',name]], ['codex',['mcp','remove',name]]]);
  assert.deepEqual(await json(f.settings),original); assert.deepEqual(await json(f.dsh),{version:7,servers:[{name:'other'}],x:42});
  assert.equal(await text(headless),'never touch'); assert.equal(await text(f.codex),'model = "test"\n');
  for (const target of [join(f.codexHome,f.skill),join(f.homeDir,'.claude',f.skill)]) await assert.rejects(text(target),{code:'ENOENT'});
});

test('foreign hook path conflicts before any actions; force backs up and preserves sibling hooks', async t => {
  const f = await fixture(t), sibling = {type:'command',command:'echo scripts/collab-hook.mjs'}, original = {hooks:{UserPromptSubmit:[{hooks:[sibling,{type:'command',command:'node "/old/scripts/collab-hook.mjs" --host claude'}]}]}};
  await put(f.settings,original);
  const p = await f.plan({hosts:'claude'}); assert.ok(p.some(x => x.component === 'hook' && x.status === 'conflict'));
  await assert.rejects(f.apply(p)); assert.deepEqual(f.calls,[]);
  await f.apply(await f.plan({hosts:'claude',force:true}));
  const backup = (await readdir(dirname(f.settings))).find(x => x.startsWith('settings.json.warp-bak-'));
  assert.deepEqual(await json(join(dirname(f.settings),backup)),original);
  await f.apply(await f.plan({hosts:'claude',uninstall:true})); assert.deepEqual((await json(f.settings)).hooks.UserPromptSubmit,[{hooks:[sibling]}]);
});

test('invalid JSON aborts even with force; stale creates and updates abort before CLI', async t => {
  const f = await fixture(t);
  for (const [host,target] of [['claude',f.settings],['dsh',f.dsh]]) {
    await put(target,'{invalid'); await assert.rejects(f.plan({hosts:host,force:true}),/JSON/); assert.equal(await text(target),'{invalid'); await rm(target);
  }
  for (const data of ['{}','{"env":{}}']) {
    const p = await f.plan({hosts:'claude'}); await put(f.settings,data); await assert.rejects(f.apply(p),/changed|变更|已变化/i);
    assert.equal(await text(f.settings),data); assert.deepEqual(f.calls,[]);
  }
});

test('Antigravity detection is independent of plugin installation', async t=>{
  const data=await fixture(t);
  const inspect=async locate=>(await inspectHostRegistrations({...data.opts,locate})).antigravity;
  const absent=async()=>false;
  assert.equal((await inspect(absent)).available,false);
  assert.equal((await inspect(async bin=>bin==='agy')).available,true);
  await mkdir(join(data.homeDir,'.gemini/antigravity'),{recursive:true});
  const report=await inspect(absent);
  assert.equal(report.available,true);
  assert.equal(report.pluginInstalled,false);
});

test('blocked float does not stop other host writes',async t=>{
  const data=await fixture(t);
  await put(join(data.dshHome,'profiles/web/package.json'),{});
  const result=await setupHosts(['--apply','--host','dsh-float,antigravity'],data.opts);
  assert.match(result,/blocked.*npm run console/);
  assert.equal((await inspectHostRegistrations(data.opts)).antigravity.pluginInstalled,true);
  assert.deepEqual(data.calls,[]);
});

test('explicit Antigravity sync and opt-in doctor detect drift including missing scripts', async t => {
  const f = await fixture(t);
  await f.apply(await f.plan({hosts:['antigravity']}));
  const ag = (await inspectHostRegistrations(f.opts)).antigravity;
  for (const k of ['available','mcpRegistered','skillInstalled','hookRegistered']) assert.equal(ag[k],true);
  assert.equal(ag.drifted,false);
  assert.deepEqual((await json(ag.targetPaths.mcp)).mcpServers[name].args,[f.mcp]);
  await rm(f.mcp); await put(f.codex,`[mcp_servers.${name}]\ncommand='node'\nargs=['/old/hosts/mcp-server.mjs']`);
  const opts = {...f.opts,config:{legacyRoot:join(f.root,'missing'),workspaceRoot:f.root},invoke:async()=>'test',desktop:{health:async()=>({})}};
  assert.ok(!Object.hasOwn(await doctor(opts),'hosts'));
  const {hosts} = await doctor({...opts,includeHosts:true});assert.equal(hosts.codex.drifted,true); assert.equal(hosts.antigravity.drifted,true);
});

test('CLI repeat/comma lists, json and status precedence; previews never expose settings secrets', async t => {
  const f = await fixture(t); await put(f.settings,{env:{private:'do-not-print'}});
  assert.match(await setupHosts([],f.opts),/当前为预览模式/);
  const summary = await setupHosts(['--host','dsh,claude','--host','claude','--json'],f.opts);
  assert.ok(!summary.includes('do-not-print')); assert.equal(JSON.parse(summary).dryRun,true);
  assert.deepEqual([...new Set(JSON.parse(summary).plan.map(s=>s.host))],['dsh','claude']);
  const reports = await setupHosts(['--status','--apply','--host','claude','--json'],f.opts);
  assert.deepEqual(Object.keys(JSON.parse(reports)).sort(),['antigravity','claude','codex','dsh','dsh-float']); assert.deepEqual(f.calls,[]);
  await assert.rejects(setupHosts(['--host','bad','--apply'],f.opts),/host/);
  const applied = await setupHosts(['--host','codex','--apply','--json'],f.opts);
  assert.equal(JSON.parse(applied).dryRun,false); assert.equal(f.calls.length,1);
});

test('force replaces conflicting CLI registrations via remove/add and backs up the exact config bytes', async t => {
  const f = await fixture(t);
  const oldToml = `model = "test"\n[mcp_servers."${name}"] # comment\ncommand = 'node'\nargs = ['old path']\n`;
  const oldClaude = {mcpServers:{other:{url:'http://localhost'},[name]:{command:'other'}}};
  await put(f.codex,oldToml);await put(f.claude,oldClaude);
  assert.deepEqual((await f.plan()).filter(x=>x.status==='conflict').map(x=>x.host),['claude','codex']);
  await f.apply(await f.plan({hosts:'claude,codex',force:true}));
  assert.deepEqual(f.calls.map(([bin,args])=>[bin,args[1]]),[['claude','remove'],['claude','add'],['codex','remove'],['codex','add']]);
  for (const [file,old] of [[f.codex,oldToml],[f.claude,JSON.stringify(oldClaude)]]) {
    const dir = dirname(file), backup = (await readdir(dir)).find(n=>join(dir,n).startsWith(file+'.warp-bak-'));
    assert.equal(await text(join(dir,backup)),old);
  }
  assert.deepEqual((await json(f.claude)).mcpServers.other,oldClaude.mcpServers.other);
});

test('DSH will not create a vanished manager or follow a junction into a headless profile', async t => {
  const f = await fixture(t); await mkdir(f.manager,{recursive:true});
  const p = await f.plan({hosts:'dsh'});await rm(f.manager,{recursive:true});
  await assert.rejects(f.apply(p));
  const protectedDir = join(f.dshHome,'profiles/headless'); await mkdir(protectedDir,{recursive:true});
  await symlink(protectedDir,f.manager,process.platform==='win32'?'junction':'dir');
  await assert.rejects(f.plan({hosts:'dsh'}));assert.deepEqual(await readdir(protectedDir),[]);
});

test('DSH initializes a missing mcp.json, conflicts on a drifted server and preserves the rest on force', async t => {
  const f = await fixture(t); await mkdir(f.manager,{recursive:true});
  await f.apply(await f.plan({hosts:'dsh'})); const fresh = await json(f.dsh);
  assert.equal(fresh.version,1); assert.equal(fresh.servers.length,1);
  const old = {...fresh.servers[0],args:['/old/server']}, other = {name:'mine',extra:true};
  await put(f.dsh,{version:3,servers:[other,old],metadata:[1,2]});
  assert.equal((await f.plan({hosts:'dsh'}))[0].status,'conflict');
  assert.equal((await inspectHostRegistrations(f.opts)).dsh.drifted,true);
  await f.apply(await f.plan({hosts:'dsh',force:true}));
  assert.deepEqual(await json(f.dsh),{version:3,servers:[other,fresh.servers[0]],metadata:[1,2]});
});

test('explicit Antigravity uninstall affects only the four plugin artifacts', async t => {
  const f = await fixture(t), flags = {hosts:'antigravity'};
  const install = await f.plan(flags); assert.equal(install.length,4);await f.apply(install);
  assert.ok((await f.plan(flags)).every(s=>s.status==='skip'));
  const note = join(dirname(install.find(s=>s.component==='plugin').target),'user-note'); await put(note,'keep');
  await f.apply(await f.plan({...flags,uninstall:true}));
  for (const {target} of install) await assert.rejects(text(target),{code:'ENOENT'});
  assert.equal(await text(note),'keep');assert.deepEqual(f.calls,[]);
});

test('Sol review regressions: uninstall requires ownership match, Codex dotted/inline TOML detected, failed force CLI rolls back', async t => {
  const f = await fixture(t); await mkdir(f.manager,{recursive:true});
  await put(f.claude,{mcpServers:{'codex-dual-bridge':{type:'stdio',command:'node',args:['/other/mcp.mjs']}}});
  await put(f.settings,{hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'node "/other/collab-hook.mjs" --host claude',timeout:5}]}]}});
  await put(join(f.homeDir,'.claude/skills/codex-dual-bridge/SKILL.md'),'# user custom skill\n');
  const unPlan = await f.plan({hosts:'claude',uninstall:true});
  assert.deepEqual(unPlan.map(s=>s.status),['conflict','conflict','conflict','skip','skip']);
  await assert.rejects(f.apply(unPlan),/配置冲突/);
  // Codex dotted key, inline table, and top-level inline table all register as occupied (conflict)
  await put(f.codex,'mcp_servers.codex-dual-bridge.command = "node"\n');
  assert.equal((await f.plan({hosts:'codex'}))[0].status,'conflict');
  await put(f.codex,'[mcp_servers]\ncodex-dual-bridge = { command = "node" }\n');
  assert.equal((await f.plan({hosts:'codex'}))[0].status,'conflict');
  await put(f.codex,'mcp_servers = { codex-dual-bridge = { command = "other-server" } }\n');
  assert.equal((await f.plan({hosts:'codex'}))[0].status,'conflict');
  // Failed force CLI update restores original config bytes after remove
  const originalToml = '[mcp_servers.codex-dual-bridge]\ncommand = "node"\nargs = ["/old/server.mjs"]\n';
  await put(f.codex, originalToml);
  const forcePlan = await f.plan({hosts:'codex',force:true});
  let removed = false;
  await assert.rejects(applyHostSetup(forcePlan,{dryRun:false,runCli:async(_bin,args)=>{
    if (args[1]==='remove') { removed = true; await put(f.codex,'# removed\n'); return ''; }
    throw Error('simulated add failure');
  }}),/simulated add failure/);
  assert.equal(removed,true);
  assert.equal(await text(f.codex), originalToml);
});

test('dsh-float is opt-in, links the plugin through dsh plugin per profile, and refuses unsafe repo paths',async t=>{
  const root=await mkdtemp(join(tmpdir(),'warp-float-'));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoRoot=join(root,'repo'),homeDir=join(root,'home'),dshHome=join(homeDir,'ds'),floatDir=join(repoRoot,'hosts/dsh-plugin').replaceAll('\\','/');
  const launcher=join(root,'DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd').replaceAll('\\','/');await put(launcher,'@echo off\n');
  await put(join(repoRoot,'hosts/dsh-plugin/package.json'),{name:'dsh-plugin-warp-console'});
  const pkg='dsh-plugin-warp-console',desktop=join(dshHome,'profiles/desktop/package.json');
  await put(desktop,{name:'dsh-profile-desktop',dependencies:{other:'1.0.0'},dsh:{profile:{bundles:['other']}}});
  // Mirrors DSH: add registers a new bundle dependency and links node_modules, remove drops all three.
  const nm=join(dirname(desktop),'node_modules',pkg);
  await mkdir(dirname(nm),{recursive:true});
  const calls=[],runCli=async(bin,args,o)=>{calls.push([bin,args,o.timeout]);assert.equal(o.env.DSH_HOME,dshHome.replaceAll('\\','/'));const d=await json(desktop),b=d.dsh.profile.bundles;
    if(args[3]==='add'){const fresh=!(pkg in d.dependencies);d.dependencies[pkg]=args[4];if(fresh&&!b.includes(pkg))b.push(pkg);await symlink(floatDir,nm,'junction');}
    else {delete d.dependencies[pkg];d.dsh.profile.bundles=b.filter(x=>x!==pkg);await rm(nm,{force:true});}await put(desktop,d);};
  const opts={repoRoot,homeDir,dshHome,dshDesktopLaunchers:[launcher],locate:async bin=>({available:true,bin:'/x/'+bin})};
  assert.ok(!expandHosts('all').includes('dsh-float'));
  let plan=await planHostSetup({...opts,hosts:'dsh-float'});
  assert.deepEqual(plan.map(s=>[s.component,s.kind,s.status]),[['desktop','cli','create'],['web','manual','skip']]);
  assert.deepEqual(plan[0].args,['plugin','--profile','desktop','add','link:'+floatDir]);
  await applyHostSetup(plan,{dryRun:false,runCli});
  // The desktop profile is only ever driven by the Desktop launcher, never a standalone dsh on PATH.
  assert.deepEqual(calls,[[launcher,['plugin','--profile','desktop','add','link:'+floatDir],180000]]);
  let report=(await inspectHostRegistrations(opts))['dsh-float'];assert.equal(report.pluginInstalled,true);assert.equal(report.drifted,false);
  assert.equal((await planHostSetup({...opts,hosts:'dsh-float'}))[0].status,'skip');
  // Manifest restored without its node_modules link: not installed, and `add` relinks it.
  await rm(nm);assert.equal((await inspectHostRegistrations(opts))['dsh-float'].pluginInstalled,false);
  const outside=join(root,'outside');
  await put(join(outside,'package.json'),{name:pkg});
  await symlink(outside,nm,'junction');
  assert.equal((await inspectHostRegistrations(opts))['dsh-float'].pluginInstalled,false);
  await rm(nm);
  plan=await planHostSetup({...opts,hosts:'dsh-float'});assert.equal(plan[0].status,'update');assert.equal(plan[0].args[3],'add');
  await applyHostSetup(plan,{dryRun:false,runCli});assert.equal((await inspectHostRegistrations(opts))['dsh-float'].pluginInstalled,true);
  await rename(floatDir,floatDir+'.saved');
  await symlink(outside,floatDir,'junction');
  const escaped=(await inspectHostRegistrations(opts))['dsh-float'];
  assert.equal(escaped.pluginInstalled,false);
  assert.equal(escaped.drifted,true);
  await rm(floatDir);
  await rename(floatDir+'.saved',floatDir);
  // Linked as a plain dependency but never registered as a bundle: not installed, and left to a manual remove.
  const plain=await json(desktop);plain.dsh.profile.bundles=['other'];await put(desktop,plain);
  assert.equal((await inspectHostRegistrations(opts))['dsh-float'].pluginInstalled,false);
  plan=await planHostSetup({...opts,hosts:'dsh-float'});assert.equal(plan[0].status,'conflict');assert.match(plan[0].detail,/未登记为 DSH bundle.*remove/);
  // Same for a plain dependency pointing at another checkout, even when forced.
  plain.dependencies[pkg]='link:D:/old/hosts/dsh-plugin';await put(desktop,plain);
  assert.equal((await planHostSetup({...opts,hosts:'dsh-float',force:true}))[0].status,'conflict');
  // A registered relative link that resolves to this checkout is installed, not drift.
  plain.dsh.profile.bundles=['other',pkg];plain.dependencies[pkg]='link:'+relative(dirname(desktop),floatDir).replaceAll('\\','/');await put(desktop,plain);
  assert.equal((await inspectHostRegistrations(opts))['dsh-float'].drifted,false);assert.equal((await planHostSetup({...opts,hosts:'dsh-float'}))[0].status,'skip');
  plain.dependencies[pkg]='link:'+floatDir;await put(desktop,plain);
  // A link to another checkout is drift and a conflict unless forced.
  const moved=await json(desktop);moved.dependencies[pkg]='link:D:/old/hosts/dsh-plugin';await put(desktop,moved);
  assert.equal((await inspectHostRegistrations(opts))['dsh-float'].drifted,true);
  assert.equal((await planHostSetup({...opts,hosts:'dsh-float'}))[0].status,'conflict');
  const forced=(await planHostSetup({...opts,hosts:'dsh-float',force:true}))[0];
  // Still registered: replaced in place, never uninstalled first.
  assert.equal(forced.status,'update');assert.equal(forced.removeArgs,undefined);
  plan=await planHostSetup({...opts,hosts:'dsh-float',uninstall:true,force:true});
  assert.deepEqual(plan[0].args,['plugin','--profile','desktop','remove',pkg]);
  await applyHostSetup(plan,{dryRun:false,runCli});assert.equal((await json(desktop)).dependencies[pkg],undefined);
  // No Desktop launcher -> desktop is manual even with a dsh on PATH; a repo path with spaces is never handed to dsh.cmd.
  const noLauncher=await planHostSetup({...opts,dshDesktopLaunchers:[],hosts:'dsh-float'});
  assert.equal(noLauncher[0].kind,'manual');assert.match(noLauncher[0].detail,/Desktop 自带/);
  // Only the Desktop launcher, reported with Windows separators and no dsh on PATH: still usable.
  const winOpts={...opts,dshDesktopLaunchers:[],locate:async()=>({available:true,bin:launcher.replaceAll('/','\\')})};
  assert.equal((await planHostSetup({...winOpts,hosts:'dsh-float'}))[0].kind,'cli');
  assert.equal((await inspectHostRegistrations({...opts,locate:async()=>({available:false})}))['dsh-float'].available,true);
  const spaced=await planHostSetup({...opts,repoRoot:join(root,'my repo'),hosts:'dsh-float'});
  assert.equal(spaced[0].status,'blocked');assert.match(spaced[0].detail,/特殊字符/);
});

test('DSH_HOME with a leading ~ resolves under the home directory',async t=>{
  const root=await mkdtemp(join(tmpdir(),'warp-dshhome-'));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const old=process.env.DSH_HOME;process.env.DSH_HOME='~/.dsh-custom';t.after(()=>{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;});
  const report=(await inspectHostRegistrations({homeDir:root,locate:async()=>({available:false})}))['dsh-float'];
  assert.equal(report.targetPaths.desktop,join(root,'.dsh-custom/profiles/desktop/package.json').replaceAll(String.fromCharCode(92),'/'));
});
