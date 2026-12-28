import test from 'node:test';
import assert from 'node:assert/strict';
import {maskInstallPath,buildManualCommands,buildAiUpdatePrompt,buildUpdateGuide} from '../../core/update-guide.mjs';

test('manual blocks quote paths literally and stop if changing directory fails',()=>{
  const windows=String.raw`C:\Users\张 三\d'ir[1]`;
  const prefix=String.raw`Set-Location -LiteralPath 'C:\Users\张 三\d''ir[1]' -ErrorAction Stop; npm.cmd run update`;
  const posix=`cd -- '/home/张 三/d'\\''ir[1]' && npm run update`;
  for(const [path,platform,command] of [[windows,'win32',prefix],[`/home/张 三/d'ir[1]`,'linux',posix]]) {
    assert.deepEqual(buildManualCommands(path,platform),{available:true,checkCommand:command+' -- --check',updateCommand:command});
    assert.ok(!maskInstallPath(path).includes('张 三'));
    for(const bad of ['\0','\t','\r','\n','\x7f','\x85'])
      assert.deepEqual(buildManualCommands(path+bad,platform),{available:false,reason:'invalid_path'});
  }
});

test('four-stage prompt requires an independent operator and explicit interactive confirmation',()=>{
  const installPath=String.raw`C:\经纬 工具\a'b[1]`;
  const prompt=buildAiUpdatePrompt({installPath,localVersion:'1.0.0',remoteTag:'v2.0.0',platform:'win32'});
  for(const part of [JSON.stringify(installPath),'v2.0.0','WARP_WORKER','立即停止','独立终端','未确认','npm.cmd run update -- --check --json',
    '确认更新','交互终端','严禁','--yes','preview','未更新','updated','postCheck: 0','postCheck: 1','post_check_failed','rolled_back',
    '磁盘更新完成，等待重启核验','帮助与更新','git reset --hard','git clean','凭据','备份']) assert.ok(prompt.includes(part),part);
  const fallback=buildAiUpdatePrompt({installPath,remoteTag:'v1.0.0\nmalicious',platform:'linux'});
  assert.match(fallback,/最新正式版/);
  assert.doesNotMatch(fallback,/malicious|npm\.cmd/);
});

test('guide refuses managed and invalid paths, only describes ZIP migration and excludes remote text',()=>{
  const guide=(kind,relation='newer',installPath='/opt/merid')=>buildUpdateGuide({installPath,platform:'linux',
    status:{local:{kind,version:'1.0.0'},relation,remote:{latest:{tag:'v2.0.0',notes:'untrusted'}}}});
  assert.deepEqual(guide('managed'),{available:false,reason:'managed'});
  assert.equal(guide('zip').reason,'zip');
  assert.match(guide('zip').message,/迁移/);
  assert.equal(guide('public-ready','newer','/bad\npath').reason,'invalid_path');
  assert.match(guide('public-ready').aiPrompt,/v2\.0\.0/);
  assert.doesNotMatch(guide('public-ready','current').aiPrompt,/v2\.0\.0|untrusted/);
  assert.match(guide('public-blocked','incomparable').aiPrompt,/最新正式版/);
});
