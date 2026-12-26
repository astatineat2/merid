import {verifyDesktopIdentity} from '../core/native-project.mjs';
import {receiptDigest} from '../adapters/codex-desktop-ipc/desktop-client.mjs';
import {confirmedInput} from '../adapters/codex-desktop-ipc/delegation.mjs';
import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {canonicalRepoKey,resolveGitTop,resolveRepoIdentity} from '../core/execution-route.mjs';
import {localPath} from '../core/project-settings.mjs';
import {withLock,safeId} from '../core/task-store.mjs';
import {getWorkflowRun,recordHostReceipt} from '../core/workflow-run.mjs';
import {TurnEvidence} from '../core/turn-evidence.mjs';
import {assessAnswer} from '../core/verifier.mjs';
import {desktopControl} from './desktop-control.mjs';

const digest=s=>createHash('sha256').update(s).digest('hex');
const requireProof=value=>{if(!value)throw Error('无法核实桌面回执、工作树或已确认的目标')};
const same=(a,b)=>canonicalRepoKey(a)===canonicalRepoKey(b);
async function checkedPath(path){
  requireProof(localPath(path));
  const target=await realpath(path);
  requireProof(same(path,target));
  return target;
}

export async function verifyReuse(client,run,reuse,prompt,model){
  const projectId=run.execution.desktopProjectId;
  const repo=await checkedPath(run.repoPath),desktop=await checkedPath(reuse.projectPath);
  requireProof((!client.controllerThreadId||client.controllerThreadId===run.conversationId)&&
    same(await resolveGitTop(repo),repo)&&reuse.threadId!==run.conversationId&&
    reuse.threadId!==client.controllerThreadId&&model===run.steps.find(s=>s.nodeId==='backend')?.configuredModel&&
    model&&model!=='auto'&&typeof prompt==='string'&&digest(prompt)===reuse.promptHash);
  // Require an explicit worktree in the unmodified instruction, not a parent or sibling prefix.
  const normalize=s=>process.platform==='win32'?s.replaceAll('\\','/').toLowerCase():s;
  const target=normalize(run.repoPath),address=normalize(prompt);
  requireProof(address.split(target).some((part,i,parts)=>i>0&&
    /(?:^|[\s"'（(])$/.test(parts[i-1])&&/^(?:$|[\s"'）),，。])/.test(part)));
  // A failed run without a reuse selection only anchored the repository.
  // Historical recovery checks the native project separately and never sends.
  await verifyDesktopIdentity(run.execution.desktopIdentity,repo,run.execution.desktopReuse?desktop:repo);
  const project=await client.workflowProject(projectId,desktop);
  requireProof(project?.projectId===projectId&&same(await checkedPath(project.repoPath),desktop));
  await client.verifyWorkflowThread(reuse.threadId,projectId);
  return {project,projectKey:await resolveRepoIdentity(repo,{strictGit:true})};
}

// Accept no caller-supplied verdict, observed model or text of an answer.
// Historical recovery is a separate local API, never an MCP permission.
export async function reconcileDesktop({home,client,evidence=new TurnEvidence()},args){
  const {runId,nodeId,conversationId,repoPath,threadId,turnId,projectPath,prompt,historical=false}=args;
  requireProof(nodeId==='backend'&&client&&(!client.controllerThreadId||client.controllerThreadId===conversationId)&&typeof prompt==='string'&&typeof conversationId==='string'&&
    [turnId,threadId].every(s=>typeof s==='string'&&/^[\w-]{1,128}$/.test(s)));
  return withLock(join(home,'workflow-runs',safeId(runId)+'.desktop.lock'),async()=>{
    const projectKey=await resolveRepoIdentity(await checkedPath(repoPath),{strictGit:true});
    const run=await getWorkflowRun(home,runId,{conversationId,projectKey});
    const step=run?.steps.find(s=>s.nodeId===nodeId);
    const choice=run?.execution?.desktopReuse;
    requireProof(run?.execution?.previewId&&run.conversationId===conversationId&&same(run.repoPath,repoPath)&&
      run.execution.placements.some(p=>p.nodeId===nodeId&&p.location==='desktop'&&p.agent==='codex')&&
      Number.isSafeInteger(step?.startedAt)&&step.agent==='codex'&&!run.steps.some(s=>s!==step&&s.desktopBinding?.threadId===threadId));
    const projectId=run.execution.desktopProjectId;
    if(historical){
      requireProof(!choice&&run.status==='failed'&&step.status==='failed'&&step.finishedAt);
    }else{
      requireProof(choice?.transport==='host'&&choice.threadId===threadId&&choice.projectPath===projectPath&&
        (run.execution.trustLevel!=='L1'||args.dispatchConfirmed===true));
      if(!step.desktopBinding){
        requireProof(run.status==='running'&&step.status==='running');
      }
    }
    const reuse=choice??{threadId,projectPath,promptHash:digest(prompt)};
    const checked=await verifyReuse(client,run,reuse,prompt,step.configuredModel);
    requireProof(checked.projectKey===projectKey);
    const raw=await client.readTask({workflow:{projectId},threadId,turnId});
    const thread=raw?.thread;
    requireProof(thread?.kind==='codex'&&thread.hostId==='local'&&thread.id===threadId&&
      (thread.projectId==null||thread.projectId===projectId)&&same(await checkedPath(thread.cwd),projectPath));
    const matches=raw.turns.filter(t=>t.id===turnId);
    const turn=matches[0];
    requireProof(matches.length===1&&turn.status==='completed'&&confirmedInput(turn,conversationId)===prompt);
    const finals=turn.items.filter(i=>i.type==='agentMessage'&&i.phase==='final_answer');
    requireProof(finals.length===1&&!finals[0].truncated&&!finals[0].textTruncated&&
      typeof finals[0].text==='string'&&assessAnswer(finals[0].text,{prompt}).status==='answered');
    const seen=await evidence.read(threadId,turnId),at=Date.parse(seen?.timestamp);
    const end=step.finishedAt??Date.now();
    requireProof(seen?.turnId===turnId&&seen.model===step.configuredModel&&
      Number.isSafeInteger(turn.startedAt)&&Number.isSafeInteger(turn.completedAt)&&
      turn.startedAt*1000<=at&&at<(turn.completedAt+1)*1000&&turn.completedAt>=turn.startedAt&&turn.completedAt*1000<=end&&
      at>=step.startedAt&&at<=end&&turn.startedAt>=Math.floor(step.startedAt/1000)&&(!step.configuredEffort||step.configuredEffort===seen.effort));
    const receipt={origin:historical?'historical':'host',projectId,projectPath,threadId,turnId,role:'development',
      ...(!step.desktopBinding||Object.hasOwn(step.desktopBinding,'headDigest')?{headDigest:receiptDigest(turn)}:{}),
      status:'answered',promptVerified:true,promptHash:reuse.promptHash,answerHash:digest(finals[0].text),
      observedModel:seen.model,observedAt:at,jobId:'host-'+digest(JSON.stringify([threadId,turnId]))};
    if(!historical&&!step.desktopBinding){
      const control=await desktopControl(home,client).inspect(run,nodeId,'beforeSend');
      requireProof(control.mode==='auto');
    }
    return recordHostReceipt(home,{runId,conversationId,projectKey,version:run.version,receipt,observedEffort:seen.effort});
  });
}
