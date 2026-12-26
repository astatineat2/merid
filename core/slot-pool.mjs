import {createHash,randomUUID} from 'node:crypto';
import {readdir,realpath,lstat} from 'node:fs/promises';
import {join,dirname,isAbsolute,relative,resolve} from 'node:path';
import {stateHome} from '../adapters/adapter-contract.mjs';
import {resolveRepoIdentity} from './execution-route.mjs';
import {createWorktree,registered,worktreeGit} from './worktree.mjs';
import {resolveWorkspaceLayout,safeComponent,ensureSafeDir} from './workspace-layout.mjs';
import {atomicJson,readJson,withLock} from './task-store.mjs';

const git=async(cwd,...args)=>(await worktreeGit(cwd,args)).trimEnd();
const entries=dir=>readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
const slotDir=async(home,repo)=>join(home,'slots',createHash('sha256').update(await resolveRepoIdentity(repo,{strictGit:true})).digest('hex'));
function checkAgent(agent){if(!['codex','claude'].includes(agent))throw Error('Unknown slot agent');}
const filename=(dir,agent,i)=>join(dir,`${agent}-w${i}.json`);

export async function listSlots({home=stateHome(),repo,agent}={}) {
  if(agent)checkAgent(agent);
  const root=join(home,'slots');
  const dirs=repo?[await slotDir(home,repo)]:(await entries(root)).filter(d=>d.isDirectory()).map(d=>join(root,d.name));
  const rows=[];
  for(const dir of dirs)for(const f of await entries(dir))if(f.isFile()&&/^(codex|claude)-w\d+\.json$/.test(f.name)&&(!agent||f.name.startsWith(agent+'-'))){
    const row=await readJson(join(dir,f.name));if(row)rows.push(row);
  }
  return rows.sort((a,b)=>a.slotIndex-b.slotIndex);
}
export async function acquireSlot({repo,agent='codex',project,branch=null,ref='HEAD',jobId=randomUUID(),home,workspaceRoot,config={},maxSlots=3}) {
  checkAgent(agent);if(!Number.isSafeInteger(maxSlots)||maxSlots<1||!ref||ref.startsWith('-'))throw Error('Invalid slot request');
  repo=await realpath(repo);if(home&&!config.stateHome)config={...config,stateHome:home};home??=stateHome(config);
  const dir=await slotDir(home,repo),layout=resolveWorkspaceLayout({repoPath:repo,config,workspaceRoot});
  project=safeComponent(project??layout.slug);
  const base=await git(repo,'rev-parse','--verify',ref+'^{commit}');
  if(branch){
    await git(repo,'check-ref-format','--branch',branch);
    const exists=await git(repo,'show-ref','--verify','refs/heads/'+branch).catch(()=>null);
    if(exists)throw Error(`Branch already exists: ${branch}`);
  }
  const reasons=[];
  for(let slotIndex=1;slotIndex<=maxSlots;slotIndex++){
    const file=filename(dir,agent,slotIndex);
    const slot=await withLock(file+'.lock',async()=>{
      const old=await readJson(file);
      const skip=reason=>{reasons.push(`w${slotIndex}: ${reason}`);return null;};
      if(old&&(old.status!=='idle'||old.retired||old.handedOff))return skip(old.retired||old.handedOff?'retired':old.status);
      let worktree,preservedRef=null,reused=false;
      const reuseWorktree=async(targetRepo,targetPath,prevProject,prevJobId)=>{
        const wsRoot=await realpath(layout.workspaceRoot).catch(()=>resolve(layout.workspaceRoot));
        const relWs=relative(wsRoot,targetPath);
        if(relWs.startsWith('..')||isAbsolute(relWs))return skip('outside workspaceRoot');
        let managed;try{managed=await registered({repo:targetRepo,path:targetPath});}catch{return skip('missing or not a managed worktree');}
        const {admin}=managed;
        return withLock(admin+'.lock',async()=>{
          let fresh;try{fresh=await registered({repo:targetRepo,path:targetPath});}catch{return skip('missing or not a managed worktree');}
          const {record}=fresh;
          const locked=await lstat(join(dirname(admin),'locked')).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
          if(!record.pooled||record.handedOffToDesktop||locked)return skip('protected');
          if(await git(record.path,'status','--porcelain','--untracked-files=all','--ignored'))return skip('dirty');
          const head=await git(record.path,'rev-parse','HEAD');
          try{await git(repo,'merge-base','--is-ancestor',head,base);}catch(e){
            if(e.code!==1)throw e;
            preservedRef=`refs/agy/${prevProject}/${safeComponent(prevJobId??Date.now())}`;
            // A previous checkout may have failed after preserving this exact HEAD.
            // Never overwrite another commit if a short job ID happens to collide.
            try{await git(repo,'update-ref',preservedRef,head,'0'.repeat(head.length));}catch(err){
              const existing=await git(repo,'rev-parse','--verify',preservedRef).catch(()=>null);
              if(!existing)throw err;
              if(existing!==head){preservedRef+='-'+randomUUID();await git(repo,'update-ref',preservedRef,head,'0'.repeat(head.length));}
            }
          }
          await git(record.path,'checkout',...(branch?['-b',branch]:['--detach']),base);
          const updated={...record,branch,base,leaseId:jobId};await atomicJson(admin,updated);
          return updated;
        });
      };
      if(old){
        const recovered=await reuseWorktree(old.repo,old.worktreePath,old.project,old.jobId);
        if(!recovered)return null;
        worktree=recovered;reused=true;
      }else{
        const path=layout.slotPath(agent,project,slotIndex);
        await ensureSafeDir(layout.workspaceRoot,dirname(path));
        if(await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;})){
          const recovered=await reuseWorktree(repo,path,project,null);
          if(!recovered)return null;
          worktree=recovered;reused=true;
        }else{
          worktree=await createWorktree({repo,path,ref:base,branch,pooled:true,leaseId:jobId});
        }
      }
      await atomicJson(file,{repo:worktree.repo,agent,project,slotIndex,jobId,worktreePath:worktree.path,status:'busy',retired:false,handedOff:false});
      return {slotIndex,worktree,reused,preservedRef};
    });if(slot)return slot;
  }
  throw Error(`No available ${agent} slots (${reasons.join('; ')})`);
}
async function transition({repo,agent='codex',slotIndex,worktreePath,jobId,home=stateHome()},patch){
  checkAgent(agent);
  if(typeof jobId!=='string'||!jobId.trim())throw Error('Lease jobId required');
  if(slotIndex==null)slotIndex=(await listSlots({repo,agent,home})).find(r=>worktreePath&&relative(r.worktreePath,worktreePath)==='')?.slotIndex;
  if(!Number.isSafeInteger(slotIndex)||slotIndex<1)throw Error('Unknown slot');
  const file=filename(await slotDir(home,repo),agent,slotIndex);
  return withLock(file+'.lock',async()=>{
    const old=await readJson(file);
    if(!old||old.retired||old.handedOff||old.status!=='busy'||(worktreePath&&relative(old.worktreePath,worktreePath)!=='')||old.jobId!==jobId)throw Error('Slot is not held by this lease');
    if(patch.status==='idle'){
      const managed=await registered({repo:old.repo,path:old.worktreePath}).catch(()=>null);
      if(managed){
        await withLock(managed.admin+'.lock',async()=>{
          const fresh=await registered({repo:old.repo,path:old.worktreePath}).catch(()=>null);
          if(fresh&&fresh.record.leaseId===jobId)await atomicJson(managed.admin,{...fresh.record,leaseId:null});
        });
      }
    }
    const row={...old,...patch};await atomicJson(file,row);return row;
  });
}
export const releaseSlot=opts=>transition(opts,{status:'idle'});
export const retireSlot=opts=>transition(opts,{status:'retired',retired:true,handedOff:true,reason:opts.reason??'handedOffToDesktop'});
