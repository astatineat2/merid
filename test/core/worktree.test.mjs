import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {execFile} from 'node:child_process';
import {createWorktree,diff_stat,verifyOwnership,handoffToDesktop,cleanupWorktree} from '../../core/worktree.mjs';
const git=(dir,...args)=>new Promise((ok,no)=>execFile('git',['-C',dir,...args],{windowsHide:true},(e,o)=>e?no(e):ok(o.trim())));
async function fixture(t){const home=await mkdtemp(join(tmpdir(),'git worktree '));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:4}));const repo=join(home,'repo');await mkdir(repo);await git(repo,'init','-q');await writeFile(join(repo,'base.txt'),'initial\n');await git(repo,'add','base.txt');await git(repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','base');return {repo,path:join(home,'linked tree')};}
test('detached worktree: tracked/untracked diff, dirty protection and clean removal',async t=>{
  const f=await fixture(t), d=await createWorktree(f);assert.equal(await git(d.path,'branch','--show-current'),'');await writeFile(join(d.path,'base.txt'),'changed\n');await writeFile(join(d.path,'new.txt'),'new');
  const diff=await diff_stat(d.path);assert.match(diff.stat,/base\.txt/);assert.deepEqual(diff.paths.sort(),['base.txt','new.txt']);assert.deepEqual(verifyOwnership(diff.paths,{owned_paths:['base.txt']}),{ok:false,violations:['new.txt']});
  assert.equal(verifyOwnership(['src/secret/a'],{owned_paths:['src'],forbidden_paths:['src/secret']}).ok,false);await assert.rejects(cleanupWorktree(d),/Dirty/);
  await rm(join(d.path,'new.txt'));await git(d.path,'restore','base.txt');assert.equal(await cleanupWorktree(d),true);assert.equal(await readFile(join(f.repo,'base.txt'),'utf8'),'initial\n');
});
test('named worktree: explicit and persisted handoff both prevent cleanup',async t=>{
  const f=await fixture(t),d=await createWorktree({...f,branch:'feature'});assert.equal(await git(d.path,'branch','--show-current'),'feature');await assert.rejects(cleanupWorktree({...d,handedOffToDesktop:true}),/protected/);
  await handoffToDesktop(d);await assert.rejects(cleanupWorktree({...d,handedOffToDesktop:false}),/protected/);assert.match(await git(f.repo,'worktree','list','--porcelain'),/locked handedOffToDesktop/);
  await assert.rejects(cleanupWorktree({repo:f.repo,path:f.repo}));
});

test('clean detached worktree with unmerged work cannot be removed',async t=>{
  const f=await fixture(t),d=await createWorktree(f);await writeFile(join(d.path,'extra.txt'),'new work');await git(d.path,'add','extra.txt');
  await git(d.path,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','unmerged');
  await assert.rejects(cleanupWorktree(d));assert.equal(await readFile(join(d.path,'extra.txt'),'utf8'),'new work');
});
