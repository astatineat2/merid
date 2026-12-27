import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {Writable} from 'node:stream';
import * as contract from '../../adapters/adapter-contract.mjs';
import {renderCodexPluginManifest,renderCodexPluginMcpConfig} from '../../core/codex-plugin.mjs';
import {applyHostSetup,inspectHostRegistrations,planHostSetup} from '../../core/host-installer.mjs';
import {runSetup} from '../../scripts/setup.mjs';

const root=resolve(import.meta.dirname,'../..');
const template='立即调用 mcp__codex-dual-bridge__open_console 打开经纬工作台。\n';

test('explicit configuration, Merid, legacy and default directories in priority order',()=>{
  const dir=(merid,warp,configDir)=>contract.resolveConfigDir({root,configDir,env:{MERID_CONFIG_DIR:merid,WARP_CONFIG_DIR:warp}});
  assert.equal(dir('new','old','explicit'),resolve('explicit'));
  assert.equal(dir('new',undefined),resolve('new'));
  assert.equal(dir(undefined,'old'),resolve('old'));
  assert.equal(dir('','old',''),resolve('old'));
  assert.equal(dir('new',''),resolve('new'));
  assert.equal(dir('',''),join(root,'config'));
});

test('only different resolved directories warn once on stderr, never stdout',()=>{
  for(const [legacy,count] of [['./new',0],['old',1]]){
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
      import {resolveConfigDir} from './adapters/adapter-contract.mjs';
      import {resolve} from 'node:path';
      for(let index=0;index<3;index++)if(resolveConfigDir()!==resolve('new'))process.exit(2);
    `],{cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,MERID_CONFIG_DIR:'new',WARP_CONFIG_DIR:legacy}});
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,'');
    assert.equal(result.stderr.split(/\r?\n/).filter(Boolean).length,count);
    if(count){assert.match(result.stderr,/MERID_CONFIG_DIR/);assert.match(result.stderr,/WARP_CONFIG_DIR/);}
  }
});

test('configDirEnv pins both names for child processes without mutating the base',()=>{
  const base={...process.env,MERID_CONFIG_DIR:'new',WARP_CONFIG_DIR:'old',SENTINEL:'kept'};
  const env=contract.configDirEnv(root,base);
  assert.deepEqual(env,{...base,MERID_CONFIG_DIR:root,WARP_CONFIG_DIR:root});
  assert.deepEqual([base.MERID_CONFIG_DIR,base.WARP_CONFIG_DIR],['new','old']);
  const result=spawnSync(process.execPath,['-e',`const {MERID_CONFIG_DIR,WARP_CONFIG_DIR,SENTINEL}=process.env;
    console.log(JSON.stringify([MERID_CONFIG_DIR,WARP_CONFIG_DIR,SENTINEL]))`],{env,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),[root,root,'kept']);
});

async function fixture(t){
  const homeDir=await mkdtemp(join(tmpdir(),'merid-commands-'));
  t.after(()=>rm(homeDir,{recursive:true,force:true,maxRetries:5}));
  const options={homeDir,hosts:'claude',dshHome:join(homeDir,'dsh'),codexHome:join(homeDir,'codex'),dshDesktopLaunchers:[],locate:async()=>({available:false})};
  const plan=extra=>planHostSetup({...options,...extra});
  const apply=steps=>applyHostSetup(steps,{dryRun:false});
  const inspect=async()=>(await inspectHostRegistrations({...options,compareContent:true})).claude;
  const initial=await plan();
  await apply(initial);
  const server=join(root,'hosts/mcp-server.mjs').replaceAll('\\','/');
  await writeFile(join(homeDir,'.claude.json'),JSON.stringify({mcpServers:{'codex-dual-bridge':{command:'node',args:[server]}}}));
  const command=name=>join(homeDir,'.claude','commands',`${name}.md`);
  return {options,plan,apply,inspect,command};
}

test('Claude installs identical commands and --check treats the old alias alone as an optional upgrade',async t=>{
  const {options,plan,inspect,command}=await fixture(t);
  for(const name of ['merid','warp'])assert.deepEqual(await readFile(command(name)),Buffer.from(template));
  const current=await inspect();
  assert.deepEqual(current.content.changed,[]);
  assert.deepEqual(current.content.checked.map(key=>resolve(current.targetPaths[key])).sort(),
    [command('merid'),command('warp'),resolve(current.targetPaths.skill)].sort());
  await unlink(command('merid'));
  const legacy=await inspect();
  assert.equal(legacy.drifted,false);
  assert.deepEqual(legacy.content.changed,[]);
  assert.deepEqual((await plan()).filter(step=>step.component==='command').map(step=>step.status).sort(),['create','skip']);
  let text='';
  const output=new Writable({write(chunk,encoding,done){text+=chunk;done();}});
  assert.equal(await runSetup(['--check'],{...options,output}),0,text);
  assert.match(text,/可选升级.*\/merid/);
  assert.doesNotMatch(text,/安装不完整/);
});

for(const name of ['merid','warp'])test(`custom /${name} is preserved on install, check and uninstall without blocking other components`,async t=>{
  const {options,plan,apply,inspect,command}=await fixture(t);
  const target=command(name),other=command(name==='warp'?'merid':'warp');
  await writeFile(target,'user command');
  const report=await inspect();
  assert.deepEqual(report.content.changed,[]);
  let checkText='';
  const output=new Writable({write(chunk,encoding,done){checkText+=chunk;done();}});
  assert.equal(await runSetup(['--check'],{...options,output}),0,checkText);
  const install=await plan({force:false});
  assert.equal(install.find(step=>resolve(step.target)===target).status,'skip');
  await apply(install);
  assert.equal(await readFile(target,'utf8'),'user command');
  const remove=await plan({uninstall:true,force:true});
  assert.equal(remove.find(step=>resolve(step.target)===target).status,'skip');
  await apply(remove);
  assert.equal(await readFile(target,'utf8'),'user command');
  await assert.rejects(readFile(other),{code:'ENOENT'});
  await assert.rejects(readFile(report.targetPaths.skill),{code:'ENOENT'});
});

test('legacy WARP DSH, Codex and Antigravity registrations migrate cleanly to Merid without conflicts',async t=>{
  const homeDir=await mkdtemp(join(tmpdir(),'merid-migrate-'));
  t.after(()=>rm(homeDir,{recursive:true,force:true,maxRetries:5}));
  const dshHome=join(homeDir,'dsh'),codexHome=join(homeDir,'codex'),oldRoot=join(homeDir,'vanished-warp');
  const oldServer=join(oldRoot,'hosts/mcp-server.mjs').replaceAll('\\','/');
  const put=async(p,content)=>{await mkdir(dirname(p),{recursive:true});await writeFile(p,typeof content==='string'?content:JSON.stringify(content,null,2)+'\n');};
  await put(join(dshHome,'@wingsky-1/dsh-mcp-manager/mcp.json'),{version:1,servers:[{name:'codex-dual-bridge',transport:'stdio',enabled:true,command:'node',args:[oldServer],description:'经纬 · WARP 多模协同编排器'}]});
  const codexPlugin=join(codexHome,'plugins/codex-dual-bridge');
  await put(join(codexHome,'config.toml'),`[mcp_servers.codex-dual-bridge]\ncommand = "node"\nargs = [${JSON.stringify(oldServer)}]\n`);
  await put(join(codexPlugin,'.codex-plugin/plugin.json'),renderCodexPluginManifest().replace('经纬 · Merid','经纬 · WARP'));
  await put(join(codexPlugin,'.mcp.json'),renderCodexPluginMcpConfig({serverPath:oldServer}));
  const agyPlugin=join(homeDir,'.gemini/config/plugins/codex-dual-bridge');
  const rawPlugin=await readFile(join(root,'plugin.json'),'utf8');
  await put(join(agyPlugin,'plugin.json'),rawPlugin.replace('经纬 · Merid','经纬 · WARP'));
  await put(join(agyPlugin,'mcp_config.json'),{mcpServers:{'codex-dual-bridge':{command:'node',args:[oldServer]}}});
  const rawHooks=JSON.parse(await readFile(join(root,'hooks.json'),'utf8'));
  for(const h of rawHooks.warp.PreInvocation)h.command=`node "${join(oldRoot,'scripts/collab-hook.mjs').replaceAll('\\','/')}"`;
  await put(join(agyPlugin,'hooks.json'),rawHooks);
  const options={homeDir,dshHome,codexHome,dshDesktopLaunchers:[],locate:async()=>({available:false})};
  const plan=await planHostSetup({...options,hosts:['dsh','codex','antigravity'],
    migrations:[{host:'dsh',root:oldRoot},{host:'codex',root:oldRoot},{host:'antigravity',root:oldRoot}]});
  const conflicts=plan.filter(s=>s.status==='conflict');
  assert.deepEqual(conflicts,[],JSON.stringify(conflicts));
  const dshStep=plan.find(s=>s.host==='dsh'&&s.component==='mcp');
  assert.equal(dshStep.status,'update');
  assert.match(dshStep.nextContent,/经纬 · Merid 多模协同编排器/);
  assert.equal(plan.find(s=>s.host==='codex'&&s.component==='plugin').status,'update');
  assert.equal(plan.find(s=>s.host==='antigravity'&&s.component==='plugin').status,'update');
});

test('visible Merid surfaces retain only file-specific legacy identifiers',async()=>{
  const echo={'WARP-OK':'固定连通测试回显'};
  const surfaces={
    'plugin.json':{},
    'hosts/app-console.mjs':{},
    'hosts/mcp-app/src/entry-mcp.js':{},
    'hosts/mcp-app/src/template.html':echo,
    'hosts/mcp-app/src/app.js':echo,
    'hosts/web-console/index.html':{},
    'hosts/dsh-plugin/package.json':{'dsh-plugin-warp-console':'DSH 包名'},
    'hosts/dsh-plugin/client.js':{
      'WARP_VERSION':'宿主注入版本','warpVersion':'客户端版本变量','mountWarpFloat':'挂载 API',
      'warp-console':'插件名和启动路由','dsh-plugin-warp-console':'模块 ID','X-Warp-Dsh-Client':'请求头',
      'warp-dsh-float':'浮窗 DOM ID','warp.dsh.active':'跨版本单例',
      'data-warp-version':'版本属性','data-warp-composer':'输入栏属性','data-warp-sidebar':'侧栏属性','data-warp-state':'状态属性',
    },
    'hosts/dsh-plugin/server.mjs':{'warp-console':'插件名和启动路由','x-warp-dsh-client':'请求头','createWarpConsole':'服务端 API'},
    'core/codex-plugin.mjs':{},
  };
  for(const [path,allowed] of Object.entries(surfaces)){
    const source=await readFile(join(root,path),'utf8');
    assert.match(source,/Merid/,path);
    const tokens=source.replace(/^\s*\/\/.*$/gm,'').match(/warp\.dsh\.active|[\w-]+/g);
    const legacy=new Set(tokens.filter(token=>/warp/i.test(token)));
    assert.deepEqual([...legacy].sort(),Object.keys(allowed).sort(),path);
  }
});
