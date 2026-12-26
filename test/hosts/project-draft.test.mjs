import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rename,rm,stat,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function fixture(t){
 const home=await realpath(await mkdtemp(join(tmpdir(),'warp-draft-')));
 t.after(()=>rm(home,{recursive:true,force:true,maxRetries:8}));
 const repoPath=join(home,'source'),root=join(home,'target');
 await mkdir(repoPath);await mkdir(root);
 const projects=[],calls=[];
 const client=new DesktopClient({controllerThreadId:'controller',controllerTurnId:'turn',
   discoverPipes:async()=>['mock'],version:async()=>'fixture',config:async()=>({verifiedDesktopBuilds:['fixture']}),
   rpc:async(_pipe,method,{tool,arguments:args})=>{
     if(method==='tools/list')return {tools:['list_projects','list_threads','create_thread','read_thread'].map(name=>({namespace:'codex_app',name}))};
     const reply=data=>({success:true,contentItems:[{type:'inputText',text:JSON.stringify(data)}]});
     if(tool==='list_projects')return reply({projects});
     if(tool==='create_thread'){calls.push(args);return reply({threadId:'fixture-only',turnId:'echo'})}
     throw Error(tool);
   }});
 const rt=()=>createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,desktopProjectRoot:root},
   adapters:{desktopClient:client}});
 const scope={conversationId:'controller',repoPath},runtime=await rt();
 const draft=(action,fields={},host=runtime)=>host.callTool('app_console_action',{action:'desktop_draft',...scope,draftAction:action,...fields});
 const options={visibility:'desktop',trustLevel:'L3',goal:'精确保留任务',folderName:'sample'};
 const add=(path,projectId='project')=>projects.push({path,projectId,hostId:'local',projectKind:'local'});
 return {runtime,rt,add,scope,options,draft,projects,calls,root};
}
test('prepare, restart, manual registration, stale settings, confirmed host continuation exactly once',async t=>{
 const f=await fixture(t);
 const {draft:d}=await f.draft('prepare',f.options);
 const id=d.id;
 assert.equal(d.created,true);assert.equal(d.path,join(f.root,'sample'));
 assert.equal((await f.draft('refresh',{id})).reason,'registration_required');
 const next=await f.rt();
 assert.equal((await f.draft('get',{},next)).draft.goal,f.options.goal);
 assert.equal((await f.draft('get',{conversationId:'different'})).draft,null);
 await assert.rejects(f.draft('cancel',{id:'other'}));
 f.add(d.path);const {preview}=await f.draft('refresh',{id},next);
 assert.equal(preview.desktopProjectId,'project');
 f.projects[0].projectId='changed';
 const stale=await f.draft('confirm',{id,previewId:preview.id},next);
 assert.equal(stale.reason,'preview_changed');
 const fields={id,previewId:stale.preview.id};
 assert.deepEqual(f.calls,[]);
 const [one,two]=await Promise.all([f.draft('confirm',fields),f.draft('confirm',fields,next)]);
 assert.ok(one.draft.runId);assert.equal(two.draft.runId,one.draft.runId);
 assert.deepEqual(f.calls,[]);
 const command={mode:'coding',conversationId:'controller',repoPath:d.path,runId:one.draft.runId,nodeId:'backend',prompt:d.goal,model:'auto'};
 const sent=await next.callTool('codex_worker_run',command);
 assert.equal(sent.status,'submitted',JSON.stringify(sent));
 assert.equal(f.calls[0].target.projectId,'changed');assert.equal(f.calls[0].prompt,d.goal);
 assert.equal(f.calls.length,1);
});
test('ambiguous, replaced and cancelled paths do not dispatch or remove folders',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.draft('prepare',{...f.options,folderName:'../outside'}));
 const {draft:d}=await f.draft('prepare',f.options),id=d.id;
 f.add(d.path);f.add(d.path,'alias');
 assert.equal((await f.draft('refresh',{id})).reason,'ambiguous');
 await rename(d.path,d.path+'-old');await mkdir(d.path);
 await assert.rejects(f.draft('refresh',{id}),/变更/);
 assert.equal((await f.draft('cancel',{id})).draft,null);
 assert.ok((await stat(d.path)).isDirectory());
 const {draft:again}=await f.draft('prepare',f.options);
 assert.equal(again.created,false);
 await assert.rejects(f.draft('cancel',{id}));
 assert.deepEqual(f.calls,[]);
});
test('reconcile a lost workflow start response without a second registration',async t=>{
 const f=await fixture(t),{draft:d}=await f.draft('prepare',{...f.options,folderName:undefined});
 assert.equal(d.path,f.scope.repoPath);f.add(d.path);
 const id=d.id,{preview}=await f.draft('refresh',{id});
 const proxy={...f.runtime,callTool:async(name,args)=>{
   const res=await f.runtime.callTool(name,args);
   if(args.runAction==='start')throw Error('lost');
   return res;
 }};
 await assert.rejects(consoleOperations(proxy).get('desktop_draft')({...f.scope,id,draftAction:'confirm',previewId:preview.id}),/lost/);
 const fresh=await f.rt(),{draft:result}=await f.draft('refresh',{id},fresh);
 assert.equal(result.status,'started');
 const {runs}=await fresh.callTool('agent_orchestrate',{action:'workflow_run',runAction:'list',...f.scope});
 assert.equal(runs.length,1);assert.equal(result.runId,runs[0].runId);assert.deepEqual(f.calls,[]);
});

test('a finished run of the same task does not prevent a new explicit confirmation',async t=>{
 const f=await fixture(t);
 const {draft:d}=await f.draft('prepare',f.options);
 f.add(d.path);
 const confirm=async id=>{
   const {preview}=await f.draft('refresh',{id});
   return (await f.draft('confirm',{id,previewId:preview.id})).draft;
 };
 const first=await confirm(d.id);
 await f.draft('cancel',{id:d.id});
 const {draft:next}=await f.draft('prepare',f.options);
 await assert.rejects(confirm(next.id),/活动运行/);
 await f.runtime.callTool('agent_orchestrate',{action:'workflow_run',runAction:'finish',conversationId:'controller',
   repoPath:d.path,runId:first.runId,status:'cancelled'});
 const second=await confirm(next.id);
 assert.notEqual(second.runId,first.runId);assert.deepEqual(f.calls,[]);
});

test('malformed input and a Git parent cannot create a child',async t=>{
 const f=await fixture(t);
 for(const extra of [{folderName:[]},{folderName:'x'.repeat(256)},{recommendation:{enabled:true,difficulty:'??'}},{previewId:42}]){
   await assert.rejects(f.draft('prepare',{...f.options,...extra}));
 }
 await mkdir(join(f.root,'.git'));
 await assert.rejects(f.draft('prepare',f.options),/Git/);
 await assert.rejects(stat(join(f.root,f.options.folderName)),{code:'ENOENT'});
 assert.equal((await f.draft('get')).draft,null);
});

async function interrupted(t){
 const f=await fixture(t),{draft:d}=await f.draft('prepare',f.options);
 f.add(d.path);
 const id=d.id,{preview}=await f.draft('refresh',{id});
 const intent={id,previewId:preview.id};
 let delayed,starts=0;
 const proxy={...f.runtime,callTool:async(name,args)=>{
   if(args.runAction!=='start')return f.runtime.callTool(name,args);
   starts++;
   delayed=()=>f.runtime.callTool(name,args);
   throw Error('interrupted');
 }};
 await assert.rejects(consoleOperations(proxy).get('desktop_draft')({...f.scope,...intent,draftAction:'confirm'}),/interrupted/);
 return {...f,d,intent,late:()=>delayed(),starts:()=>starts};
}

test('release an interrupted draft only after reconciling and explicitly acknowledging the exact intent',async t=>{
 const f=await interrupted(t),fresh=await f.rt();
 const release={...f.intent,acknowledged:true};
 await assert.rejects(f.draft('cancel',f.intent));
 await assert.rejects(f.draft('release',release));
 const probe=await f.draft('refresh',f.intent,fresh);
 assert.equal(probe.reason,'no_receipt');
 assert.equal(probe.draft.status,'registering');
 await assert.rejects(f.draft('release',f.intent));
 await assert.rejects(f.draft('release',{...release,conversationId:'another'}));
 await assert.rejects(f.draft('release',{...release,previewId:'a'.repeat(64)}));
 const result=await f.draft('release',release,fresh);
 assert.equal(result.reason,'released');assert.equal(result.draft,null);
 assert.ok((await stat(f.d.path)).isDirectory());
 const next=await f.draft('prepare',f.options);
 assert.notEqual(next.draft.id,f.d.id);
 await assert.rejects(f.draft('release',release));
 await assert.rejects(f.draft('confirm',f.intent));
 const record=JSON.parse(await readFile(join(f.runtime.home,'desktop-drafts','unresolved',f.d.id+'.json'),'utf8'));
 assert.equal(record.previewId,f.intent.previewId);assert.equal(record.projectId,'project');
 assert.equal(record.status,'unresolved');assert.ok(record.releasedAt);
 assert.equal(f.starts(),1);assert.deepEqual(f.calls,[]);
});
test('an actual receipt arriving between refresh and release takes priority over dismissal',async t=>{
 const f=await interrupted(t);
 assert.equal((await f.draft('refresh',f.intent)).reason,'no_receipt');
 const actual=await f.late();
 const recovered=await f.draft('release',{...f.intent,acknowledged:true});
 assert.equal(recovered.draft.status,'started');
 assert.equal(recovered.draft.runId,actual.run.runId);
 const repeat=await f.draft('confirm',f.intent);
 assert.equal(repeat.draft.runId,actual.run.runId);
 assert.equal(f.starts(),1);assert.deepEqual(f.calls,[]);
});
test('a late start after release never starts a second run or adopts the new draft',async t=>{
 const f=await interrupted(t);
 await f.draft('refresh',f.intent);
 await f.draft('release',{...f.intent,acknowledged:true});
 const next=await f.draft('prepare',f.options),id=next.draft.id;
 const {preview}=await f.draft('refresh',{id});
 await f.late();
 await assert.rejects(f.draft('confirm',{id,previewId:preview.id}),/活动运行/);
 assert.equal((await f.draft('get')).draft.status,'waiting');
 assert.equal(f.starts(),1);assert.deepEqual(f.calls,[]);
});
