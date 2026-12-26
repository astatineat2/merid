import {readdir,stat,mkdir,rename,realpath} from 'node:fs/promises';
import {join,resolve,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {localConfig,stateHome} from '../adapters/adapter-contract.mjs';
import {readLog} from '../core/handoff-board.mjs';
import {listSlots} from '../core/slot-pool.mjs';
import {legacyWorktrees,isLegacyHub} from '../core/legacy-worktrees.mjs';
import {cleanupWorktree,worktreeGit as git} from '../core/worktree.mjs';
import {readJson} from '../core/task-store.mjs';
export function parseCleanupArgs(argv){
  const out={apply:false,days:30,home:null,worktreeDir:null};
  for(let i=0;i<argv.length;i++){
    const a=argv[i];
    if(a==='--apply')out.apply=true;
    else if(a==='--days'&&argv[i+1])out.days=Math.max(1,Number(argv[++i])||30);
    else if(a==='--home'&&argv[i+1])out.home=resolve(argv[++i]);
    else if(a==='--legacy-root'&&argv[i+1])out.legacyRoot=resolve(argv[++i]);
    else if(a==='--worktree-dir'&&argv[i+1])out.worktreeDir=resolve(argv[++i]);
  }
  return out;
}

export async function runCleanup({apply=false,days=30,home,worktreeDir,legacyRoot,now=Date.now()}={}){
  const cfg=await localConfig();
  const root=home||stateHome(cfg);
  if(isLegacyHub(root)||isLegacyHub(await realpath(root).catch(e=>{if(e.code==='ENOENT')return root;throw e;})))throw Error('Legacy hub is protected');
  const wtRoot=legacyRoot||worktreeDir||cfg.legacyRoot||cfg.codexChannelA?.worktreeDir||null;
  const cutoff=now-days*86400000;
  const report={apply,days,stateHome:root,slots:await listSlots({home:root}),worktreeDir:wtRoot,runsToArchive:[],runsArchived:[],completedCardsOld:0,worktrees:{pruned:[],skipped:[],candidates:[]}};

  // 1. Scan run ledgers older than cutoff
  const runsDir=join(root,'runs');
  let runFiles=[];
  try{runFiles=(await readdir(runsDir)).filter(f=>f.endsWith('.jsonl'));}catch(e){if(e.code!=='ENOENT')throw e;}
  for(const name of runFiles){
    const full=join(runsDir,name);
    const s=await stat(full);
    if(s.mtimeMs<cutoff){
      report.runsToArchive.push(name);
      if(apply){
        const archiveDir=join(runsDir,'archive');
        await mkdir(archiveDir,{recursive:true});
        await rename(full,join(archiveDir,name));
        report.runsArchived.push(name);
      }
    }
  }

  // 2. Count old completed handoff cards (append-only board is never truncated destructively)

  try{
    const cards=[...new Map((await readLog(join(root,'handoff-board.jsonl'))).map(c=>[c.id,c])).values()];
    report.completedCardsOld=cards.filter(c=>c.status==='completed'&&Date.parse(c.recent_activity?.at??0)<cutoff).length;
  }catch{/* ignore missing board */}

  // 3. Scan managed worktrees under wtRoot (2 levels: <project>/<uuid>)
  for(const wtPath of wtRoot?await legacyWorktrees(wtRoot):[]){
      try{
        const gitDir=(await git(wtPath,['rev-parse','--absolute-git-dir'])).trim();
        const actualGitDir=await realpath(gitDir);
        const commonDir=await realpath((await git(wtPath,['rev-parse','--path-format=absolute','--git-common-dir'])).trim());
        if(isLegacyHub(gitDir)||isLegacyHub(actualGitDir)||isLegacyHub(commonDir)){report.worktrees.skipped.push({path:wtPath,reason:'legacy_hub_protected'});continue;}
        const desc=await readJson(join(gitDir,'batch1-worktree.json'),null);
        if(!desc||!desc.path||relative(desc.path,wtPath)!==''){report.worktrees.skipped.push({path:wtPath,reason:'unmanaged'});continue;}
        if(desc.handedOffToDesktop){report.worktrees.skipped.push({path:wtPath,reason:'handedOffToDesktop'});continue;}
        if(desc.pooled||report.slots.some(row=>relative(row.worktreePath,wtPath)==='')){report.worktrees.skipped.push({path:wtPath,reason:'pooled'});continue;}
        if(await git(wtPath,['--no-optional-locks','status','--porcelain','--untracked-files=all','--ignored'])){report.worktrees.skipped.push({path:wtPath,reason:'dirty'});continue;}
        report.worktrees.candidates.push(wtPath);
        if(apply){
          try{await cleanupWorktree(desc);report.worktrees.pruned.push(wtPath);}
          catch(err){report.worktrees.skipped.push({path:wtPath,reason:err.message});}
        }
      }catch{
        report.worktrees.skipped.push({path:wtPath,reason:'not_a_git_worktree'});
      }
  }

  return report;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const opts=parseCleanupArgs(process.argv.slice(2));
    console.log(JSON.stringify(await runCleanup(opts),null,2));
  }catch(e){
    console.error(JSON.stringify({error:e.message}));
    process.exitCode=1;
  }
}
