import test from 'node:test';
import assert from 'node:assert/strict';
import {AgyAdapter} from '../../adapters/agy-cli.mjs';

test('agy CLI version and availability do not establish a desktop helper or model connection',async()=>{
  const probed=[];
  const adapter=new AgyAdapter({locate:async name=>{
    probed.push(name);
    return {available:true,bin:'fake-agy',version:'fixture'};
  },invoke:()=>assert.fail('health started a task')});
  const health=await adapter.health();
  assert.deepEqual(probed,['agy']);
  assert.equal(health.available,true);
  assert.deepEqual(health.cli,{available:true,bin:'fake-agy',version:'fixture',connection:'unverified'});
  assert.deepEqual(health.desktopHelper,{available:null,connection:'unverified'});
  assert.equal(health.readOnlySupported,false);
});

test('agy rejects every read-only intent before locating a CLI or recording a job',async()=>{
  const unexpected=()=>assert.fail('read-only dispatch produced a side effect');
  const adapter=new AgyAdapter({locate:unexpected,invoke:unexpected,ledger:{append:unexpected}});
  for(const options of [{readOnly:true},{role:'review',readOnly:false},{slot:'review'},
    {slot:'propose'},{slot:'propose',readOnly:true,review:true},{mode:'ask'},{mode:'review'},{permissionMode:'read-only'},{review:true}]){
    await assert.rejects(adapter.run('scope',{prompt:'fixture',...options}),/无法强制只读隔离/);
  }
});

test('agy still sends ordinary development jobs to the installed CLI',async()=>{
  const adapter=new AgyAdapter({config:{archiveEnabled:false},locate:async()=>({available:true,bin:'fake-agy'}),
    invoke:async(bin,args)=>{
      assert.equal(bin,'fake-agy');
      assert.deepEqual(args,['-p','implement fixture','--output-format','json','--model','demo']);
      return JSON.stringify({result:'Fixture implemented and unit tests passed.'});
    }});
  const result=await adapter.run('scope',{prompt:'implement fixture',model:'demo',role:'development',readOnly:false});
  assert.equal(result.status,'answered');
  assert.equal(result.answer,'Fixture implemented and unit tests passed.');
});

test('a desktop helper configured as AGY_BIN is never probed or promoted',async()=>{
 const {locateBinary}=await import('../../adapters/codex-app-server/binary-locator.mjs');
 const {resolve}=await import('node:path');
 const result=await locateBinary('agy',{env:{AGY_BIN:resolve('agy-desktop-helper.exe')},probe:()=>assert.fail()});
 assert.equal(result.available,false);
 assert.match(result.diagnostics[0],/not an agy CLI/);
});
