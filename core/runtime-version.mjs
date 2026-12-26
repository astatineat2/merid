import {execFile} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const git=promisify(execFile);
const packageRoot=fileURLToPath(new URL('..',import.meta.url));
const watched=['hosts/mcp-server.mjs','hosts/app-console.mjs','hosts/console-operations.mjs','hosts/console-routes.mjs',
  'core/release-status.mjs','core/release-watch.mjs','hosts/web-console/server.mjs','hosts/dsh-plugin/server.mjs',
  'core/failover-policy.mjs','core/activity-board.mjs','core/workflow-engine.mjs','core/runtime-version.mjs',
  'hosts/mcp-app/dist/console.html','hosts/web-console/dist/index.html'];

export async function captureRuntimeSnapshot({repoRoot=packageRoot,files=watched}={}){
  const [head,entries]=await Promise.all([
    git('git',['-C',repoRoot,'rev-parse','HEAD'],{timeout:2000,windowsHide:true}).then(r=>r.stdout.trim(),()=>null),
    Promise.all(files.map(async f=>{
      try{return [f,(await stat(join(repoRoot,f))).mtimeMs]}
      catch(e){if(e.code!=='ENOENT')throw e;return null}
    })),
  ]);
  const mtimes=Object.fromEntries(entries.filter(Boolean));
  return {repoRoot,head,mtimes,maxMtimeMs:Math.max(0,...Object.values(mtimes)),startedAt:Date.now(),pid:process.pid};
}

export async function checkRuntimeDrift(snapshot,{repoRoot=snapshot?.repoRoot,files=watched}={}){
  const {head:currentHead,mtimes}=await captureRuntimeSnapshot({repoRoot,files});
  const changedFiles=files.filter(f=>mtimes[f]!==snapshot?.mtimes?.[f]);
  const startedHead=snapshot?.head??null,headChanged=Boolean(startedHead&&currentHead&&startedHead!==currentHead);
  const drifted=headChanged||changedFiles.length>0;
  return {drifted,headChanged,startedHead,currentHead,changedFiles,startedAt:snapshot?.startedAt??null,checkedAt:Date.now(),
    message:drifted?'检测到磁盘文件或提交变化，请展开版本检查。保存草稿并核对运行任务后再刷新面板或重载 codex-dual-bridge 服务。':null};
}
