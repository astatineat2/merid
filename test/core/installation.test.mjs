import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import stamp from '../../core/build.json' with {type:'json'};
import {runtimeIdentity,readInstallation,writeInstallation} from '../../core/installation.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'warp-install-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
  return home;
}
test('installation records only paths, mode, hosts and timestamp under one lock',async t=>{
  const home=await fixture(t),paths={appRoot:join(home,'app'),configDir:join(home,'config'),stateHome:home};
  assert.equal(await readInstallation(home),null);
  assert.deepEqual(await runtimeIdentity(paths),{...paths,channel:'stable',version:null,buildId:null,installMode:'single-dir'});
  await writeFile(join(home,'版本.json'),'{}');
  const runtime=await runtimeIdentity({...paths,build:stamp});
  assert.equal(runtime.installMode,'managed');
  await Promise.all(['codex','claude'].map(host=>writeInstallation(home,{...runtime,installedHosts:[host],mergeHosts:true})));
  const record=await readInstallation(home);
  assert.ok(Number.isFinite(Date.parse(record.updatedAt)));
  assert.deepEqual(record.installedHosts,['claude','codex']);
  assert.deepEqual(record,{schemaVersion:1,...paths,installMode:'managed',installedHosts:['claude','codex'],updatedAt:record.updatedAt});
});
test('health and console state identify the loaded package and effective directories',async t=>{
  const home=await fixture(t),configDir=join(home,'config');
  const rt=await createMcpRuntime({configDir,config:{stateHome:home,telemetryHome:home,codexBin:'missing',dshBin:'missing'},
    adapters:{desktopClient:{health:async()=>({available:false})},agy:{health:async()=>({available:false})}},standby:true});
  t.after(()=>rt.closeConsole());
  const health=await rt.callTool('agent_orchestrate',{action:'health'});
  const appRoot=resolve(import.meta.dirname,'../..');
  assert.deepEqual(health.runtime,await runtimeIdentity({appRoot,configDir,stateHome:home,build:stamp}));
  assert.equal(health.runtime.version,stamp.version);
  assert.equal(health.runtime.buildId,stamp.build);
  assert.equal(health.runtime.channel,stamp.channel??'stable');
  const state=await consoleOperations(rt).get('state')();
  assert.deepEqual(state.runtime,health.runtime);
});
