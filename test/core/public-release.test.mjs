import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {resolveConfigDir,stateHome} from '../../adapters/adapter-contract.mjs';
import {defaultWorkspaceRoot} from '../../core/workspace-layout.mjs';
import {diskBuild} from '../../core/release-watch.mjs';
import {startChecks} from '../../core/start-check.mjs';
import {readSecondary} from '../../hosts/quota-assistant.mjs';
import {deliverLinks} from '../../hosts/codex-handoff.mjs';
import {pull} from '../../hosts/quota-sources.mjs';
import stamp from '../../core/build.json' with {type:'json'};

const root=resolve(import.meta.dirname,'../..');
test('standalone markers are validated, managed conflicts and legacy trees remain authoritative',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-single-')),app=join(home,'app');
  t.after(()=>rm(home,{recursive:true,force:true}));
  await mkdir(join(app,'core'),{recursive:true});
  const marker=join(app,'core/build.json'),build={version:'0.1.0',build:'a'.repeat(64)};
  const unavailable={unavailable:true,reason:'public_single_dir'};
  await writeFile(marker,JSON.stringify({...build,channel:'public'}));
  assert.deepEqual(await diskBuild(app),{...build,channel:'public'});
  assert.deepEqual(await startChecks({root:app,home,disk:build}),unavailable);
  await writeFile(marker,JSON.stringify({...build,build:'bad',channel:'public'}));
  assert.equal(await diskBuild(app),null);
  await writeFile(marker,JSON.stringify(build));
  assert.deepEqual(await diskBuild(app),{...build,channel:'single-dir'});
  await writeFile(join(home,'版本.json'),JSON.stringify({...build,channel:'stable',build:'b'.repeat(64)}));
  assert.deepEqual(await diskBuild(app),{conflict:true});
  await writeFile(marker,JSON.stringify({...build,channel:'public'}));
  assert.deepEqual(await diskBuild(app),{...build,channel:'public'});
  assert.deepEqual(await startChecks({root:app,home,disk:await diskBuild(app)}),unavailable);
});
test('configuration precedence and workspace defaults are portable',()=>{
  const env={MERID_CONFIG_DIR:'',WARP_CONFIG_DIR:join(root,'custom')},configDir=join(root,'explicit');
  assert.equal(resolveConfigDir({root,env,configDir}),configDir);
  assert.equal(resolveConfigDir({root,env}),env.WARP_CONFIG_DIR);
  assert.equal(resolveConfigDir({root,env:{}}),join(root,'config'));
  assert.equal(defaultWorkspaceRoot({},root),join(stateHome({},root),'warp'));
});
test('unconfigured or partially mocked secondary account is unavailable before any local task runs',async()=>{
  await assert.rejects(readSecondary(null),{reason:'unconfigured'});
  await assert.rejects(readSecondary(null,{enabled:true,taskName:'t',resultPath:'r',read:async()=>null}),{reason:'unconfigured'});
  await assert.rejects(pull({}, {provider:'agy',secondary:true}),{reason:'unconfigured'});
});
test('missing optional session bridge is distinguished from an unconfirmed delivery',async()=>{
  const now=Date.now();
  const result=await deliverLinks({links:{session:{projectId:'project'}},targets:['session'],done:{},
    packet:{issuedAt:now,expiresAt:now+10000}});
  assert.deepEqual(result.session,{status:'unavailable',reason:'session_manager_not_installed'});
});
test('private manifest is exhaustive; public tree has reproducible stamp and no private exporter',async()=>{
  if(stamp.channel==='public'){
    const {publicStamp}=await import('../../scripts/stamp-public.mjs');
    assert.deepEqual(await publicStamp(root,stamp.version),stamp);
    await assert.rejects(import('../../scripts/export-public.mjs'),{code:'ERR_MODULE_NOT_FOUND'});
  }else{
    const {validateManifest}=await import('../../scripts/export-public.mjs');
    const manifest=await validateManifest(root);
    assert.equal(manifest.files['test/core/merid-brand-compat.test.mjs'].visibility,'public');
    assert.equal(Object.keys(manifest.files).length,manifest.counts.total);
  }
});
