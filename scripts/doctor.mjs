import {inspectHostRegistrations} from '../core/host-installer.mjs';
import {defaultWorkspaceRoot} from '../core/workspace-layout.mjs';
import {legacyWorktrees} from '../core/legacy-worktrees.mjs';
import {pathToFileURL} from 'node:url';import {capture,localConfig} from '../adapters/adapter-contract.mjs';import {locateBinary} from '../adapters/codex-app-server/binary-locator.mjs';import {DesktopClient} from '../adapters/codex-desktop-ipc/desktop-client.mjs';import {parseDshEvent} from '../adapters/dsh-headless.mjs';
const probe=async f=>{try{return await f()}catch(e){return {available:false,error:e.message}}};
const nodeStatus=()=>({version:process.version,supported:Number(process.versions.node.split('.')[0])===24});
const gitStatus=invoke=>probe(async()=>({available:true,version:(await invoke('git',['--version'])).trim()}));
export const doctorRequirementsMet=({node,git})=>node.supported&&git.available;
export async function doctor({smoke=false,offline=false,includeHosts=false,repoRoot,homeDir,codexHome,dshHome,config={},locate=locateBinary,invoke=capture,desktop}={}){
 if(offline){
   if(smoke)throw Error('离线诊断不能与 --smoke 同时使用');
   const report={node:nodeStatus(),git:await gitStatus(invoke)};
   for(const host of ['claude','codex','dsh']) report[host]=await probe(()=>locate(host,{custom:config[`${host}Bin`],probe:null}));
   if(includeHosts)report.hosts=await inspectHostRegistrations({repoRoot,homeDir,codexHome,dshHome,locate});
   return report;
 }
 const [git,codex,dsh,claude,dual]=await Promise.all([gitStatus(invoke),probe(async()=>{const p=await locate('codex',{custom:config.codexBin});if(!p.available)return p;const help=await invoke(p.bin,['app-server','--help']);return {...p,appServerAvailable:/app-server/i.test(help)}}),probe(async()=>{const p=await locate('dsh',{custom:config.dshBin});if(!p.available)return p;const help=await invoke(p.bin,['--profile','headless','--help'],{timeout:15000});const headlessAvailable=['--json','--permission-mode','--approval-policy'].every(s=>help.includes(s));const r={...p,headlessAvailable,smoke:'not_requested'};
 if(smoke&&headlessAvailable){r.smoke=await probe(async()=>{const output=await invoke(p.bin,['--profile','headless','--json','--permission-mode',config.dshReadOnlyPreset??'read-only','--approval-policy','never','-'],{input:'Reply with only OK.',timeout:120000});const events=output.trim().split(/\r?\n/).filter(Boolean).map(x=>parseDshEvent(JSON.parse(x)));return {ok:!events.some(e=>e.error)&&events.filter(e=>e.text).at(-1)?.text.trim()==='OK',eventTypes:[...new Set(events.map(x=>x.type))]}})}return r}),probe(()=>locate('claude',{custom:config.claudeBin})),
   config.enableDesktopIpc===true?probe(()=>(desktop??new DesktopClient()).health()):{available:false,disabled:true}]);
 const legacyRoot=config.legacyRoot||config.codexChannelA?.worktreeDir;
 const workspace={workspaceRoot:defaultWorkspaceRoot(config),legacyWorktreesCount:legacyRoot?(await legacyWorktrees(legacyRoot)).length:0};
 const hosts=includeHosts ? await inspectHostRegistrations({repoRoot,homeDir,codexHome,dshHome,locate,runCli:invoke}) : undefined;
 return {workspace,node:nodeStatus(),git,codex,claude,desktop:dual,dsh,...(includeHosts?{hosts}:{})};}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
   const offline=process.argv.includes('--offline');
   const report=await doctor({includeHosts:process.argv.includes('--hosts'),smoke:process.argv.includes('--smoke'),offline,
     config:offline?{}:await localConfig()});
   if(offline){
     for(const [item,ok] of [['Node.js 24',report.node.supported],['Git',report.git.available],
       ...['claude','codex','dsh'].map(host=>[`${host}（可选）`,report[host].available])]){
       console.log(`${item}：${ok?'满足':'不满足'}`);
     }
     if(report.hosts)console.log(JSON.stringify(report.hosts,null,2));
     if(!doctorRequirementsMet(report))process.exitCode=1;
   }else console.log(JSON.stringify(report,null,2));
 }catch(e){console.log(JSON.stringify({error:e.message}));process.exitCode=1}
}
