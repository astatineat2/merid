import {lstat,unlink,writeFile,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {redact,redactData} from './redactor.mjs';
import {withLock} from './task-store.mjs';
import {resolveWorkspaceLayout,ensureSafeDir,safeComponent} from './workspace-layout.mjs';

export async function writeTaskArchive({agent,repoPath,workspaceRoot,config,jobId,title,slot,role,model,observedModel,status,sessionId,threadId,cwd,durationMs,costUsd,tokens,prompt,answer,error,now=Date.now()}) {
  const layout=resolveWorkspaceLayout({repoPath,workspaceRoot,config});
  const dir=layout.archiveDir(agent);
  const at=new Date(typeof now==='function'?now():now).toISOString(),month=at.slice(0,7);
  const id=agent==='codex'?threadId:sessionId;
  const command={codex:'codex resume',claude:'claude --resume',dsh:'dsh tui --resume'}[agent];
  const resume=command&&typeof id==='string'&&/^[a-zA-Z0-9_][\w-]*$/.test(id)?`${command} ${id}`:null;
  const meta=redactData({at,agent,jobId,title,slot,role,model,observedModel,status,sessionId,threadId,cwd,durationMs,costUsd,tokens,resume,
    promptChars:prompt?.length??0,answerChars:answer?.length??0});
  const body=config?.archiveIncludeBody===true?`## Prompt\n\n${redact(prompt??'').slice(0,2000)}\n\n## Answer\n\n${redact(answer??'')}\n${error?'\n## Error\n\n'+redact(error)+'\n':''}`:'';
  const text=`# ${meta.title??'Task'}\n\n${Object.entries(meta).filter(([k,v])=>k!=='title'&&v!=null).map(([k,v])=>`- ${k}: ${v}`).join('\n')}\n\n${body}`;
  const safeDir=await ensureSafeDir(layout.workspaceRoot,dir);
  await ensureSafeDir(layout.workspaceRoot,join(safeDir,month));
  const stamp=at.slice(0,10)+'_'+at.slice(11,19).replaceAll(':','');
  let shortId=safeComponent(redact(jobId??randomUUID())).slice(0,12);
  for(;;){
    const file=`${month}/${stamp}_${shortId}.md`,path=join(safeDir,file);
    try{await writeFile(path,text,{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;shortId=randomUUID().slice(0,12);continue;}
    const index=join(safeDir,'index.jsonl');
    try{
      await withLock(index+'.lock',async()=>{
        const idxSt=await lstat(index).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        if(idxSt?.isSymbolicLink())throw Error('Archive index must not be a symbolic link');
        await appendFile(index,JSON.stringify({...meta,file})+'\n',{mode:0o600});
      });
    }catch(e){await unlink(path).catch(()=>{});throw e;}
    return path;
  }
}
export async function safeWriteTaskArchive(opts){if(opts.config?.archiveEnabled===false)return null;try{return await writeTaskArchive(opts);}catch{return null;}}
