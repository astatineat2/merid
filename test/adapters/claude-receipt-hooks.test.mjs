import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {receiptHooks} from '../../adapters/claude-session.mjs';
import {classifyFailure} from '../../core/failover-policy.mjs';
import {locateBinary} from '../../adapters/codex-app-server/binary-locator.mjs';

test('Claude 回执钩子不经过 shell 直接启动，能写下收到与完成回执',async t=>{
  const dir=await mkdtemp(join(resolve(tmpdir()),'warp 回执 '));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const prompt='中文 "引号" & <材料>',cwd=resolve(dir),id='11111111-2222-3333-4444-555555555555';
  await writeFile(join(dir,'identity.json'),JSON.stringify({cwd,digest:createHash('sha256').update(prompt).digest('hex')}));
  const hooks=receiptHooks(dir);
  const fire=(name,extra)=>{
    const {command,args}=hooks[name][0].hooks[0];
    assert.ok(Array.isArray(args)&&!/["']/.test(command));
    const r=spawnSync(command,args,{input:JSON.stringify({hook_event_name:name,session_id:id,cwd,...extra}),encoding:'utf8',windowsHide:true});
    assert.equal(r.status,0,r.stderr);
  };
  fire('UserPromptSubmit',{prompt:prompt+'\r\n'});
  fire('Stop',{last_assistant_message:'原文\n第二行'});
  assert.equal(await readFile(join(dir,id+'.sent'),'utf8'),'1');
  assert.equal(JSON.parse(await readFile(join(dir,id+'.Stop'),'utf8')).answer,'原文\n第二行');
});

test('版本检查超时不误报为未安装',async()=>{
  const r=await locateBinary('dsh',{env:{PATH:''},custom:process.execPath,probe:async()=>{throw Error('Probe timed out')}});
  assert.equal(r.available,false);
  assert.match(r.nextStep,/已找到 dsh.*没有及时完成.*未发送/);
  assert.doesNotMatch(r.nextStep,/Install/);
  assert.equal(classifyFailure(Error(r.nextStep)).ambiguousStop,false);
});
