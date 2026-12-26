import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile,symlink,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareDirectory,resolveNativeProject,verifyNativeThread} from '../../core/native-project.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {desktopProjects} from '../../adapters/codex-desktop-ipc/projects.mjs';

async function root(t) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'warp-native-')));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10}));
  return home;
}
test('prepare one child, keep existing content and reject files, links and invalid names',async t=>{
  const dir=await root(t),path=join(dir,'sample');
  assert.deepEqual(await prepareDirectory(dir,'sample'),{path,created:true});
  await writeFile(join(path,'keep'),'kept');
  assert.equal((await prepareDirectory(dir,'sample')).created,false);
  assert.equal(await readFile(join(path,'keep'),'utf8'),'kept');
  await symlink(path,join(dir,'link'),'junction');
  await writeFile(join(dir,'file'),'keep');
  for (const name of ['link','file','..','a/b','a\\b','COM1.ext','a:foo','x.','',null]) await assert.rejects(prepareDirectory(dir,name));
});
test('same label at another path never substitutes for a project',async t=>{
  const home=await root(t),path=join(home,'app');await mkdir(path);
  await writeFile(join(home,'stale'),'old');
  const projects=[{id:'other',path:home,label:'app'},{id:'stale',path:join(home,'stale')}];
  const adapter={agent:'demo',listProjects:async()=>projects,register:()=>assert.fail('must not register')};
  const result=await resolveNativeProject(adapter,{home,path,register:true});
  assert.deepEqual(result.unavailable,['stale']);
  assert.equal(result.status,'registration_required');assert.deepEqual(result.sameName,['other']);
  projects.push({id:'one',path},{id:'two',path});
  assert.equal((await resolveNativeProject(adapter,{path})).status,'ambiguous');
  assert.equal((await resolveNativeProject(adapter,{path,projectId:'one'})).status,'ambiguous');
  assert.equal((await resolveNativeProject(adapter,{path,projectId:'other'})).status,'project_mismatch');
});
test('registration uses inventory after lost reply, concurrent calls register once, no fabricated success',async t=>{
  const home=await root(t),projects=[];let calls=0;
  const adapter={agent:'demo',listProjects:async()=>projects,async register({path}){calls++;projects.push({path,id:'new'});throw Error('lost');}};
  const results=await Promise.all([1,2].map(()=>resolveNativeProject(adapter,{home,path:home,register:true})));
  assert.equal(calls,1);assert.deepEqual(results.map(x=>x.projectId),['new','new']);
  projects.length=0;adapter.register=async()=>({id:'fake'});
  assert.equal((await resolveNativeProject(adapter,{home,path:home,register:true})).status,'registration_unknown');
});
test('verify thread by paginated native history, never by cwd or remote projects',async t=>{
  const path=await root(t),target={path,threadId:'thread',projectId:'p'};
  let projectId='p',count=0;
  const adapter=desktopProjects({async call(method,args){
    if(method==='list_projects')return {projects:['local','remote'].map(hostId=>({hostId,projectId:'p',projectKind:'local',path}))};
    assert.equal(method,'list_threads');assert.equal(args.mode,'history');assert.equal(args.projectId,undefined);count++;
    return {nextCursor:'repeat',threads:args.cursor?[{id:'thread',kind:'codex',hostId:'local',cwd:path,projectId}]:[]};
  }});
  assert.equal((await verifyNativeThread(adapter,target)).status,'verified');assert.equal(count,2);
  projectId='other';assert.equal((await verifyNativeThread(adapter,target)).status,'thread_mismatch');
  projectId=null;assert.equal((await verifyNativeThread(adapter,target)).status,'thread_unverified');
  assert.equal(await adapter.locate('missing'),null);assert.equal(count,8);
});
test('MCP prepares only under a configured root, then links and verifies after manual registration',async t=>{
  const home=await root(t),path=join(home,'sample'),projects=[];
  const desktopClient={call:async method=>method==='list_projects'?{projects}:{threads:[{id:'t',projectId:'id',kind:'codex',hostId:'local'}]}};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,desktopProjectRoot:home},adapters:{desktopClient}});
  const call=(action,opts={})=>rt.callTool('codex_desktop',{action,...opts});
  assert.equal((await call('project_prepare',{folderName:'sample'})).status,'registration_required');
  projects.push({projectId:'id',projectKind:'local',hostId:'local',path});
  assert.equal((await call('projects')).canRegister,false);
  assert.equal((await call('project_link',{projectPath:path})).projectId,'id');
  assert.equal((await call('project_verify',{projectPath:path,projectId:'id',threadId:'t'})).status,'verified');
  const disabled=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{desktopClient}});
  await assert.rejects(disabled.callTool('codex_desktop',{action:'project_prepare',folderName:'b'}),/not configured/);
});
