import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {readJson} from './task-store.mjs';
import {redact} from './redactor.mjs';

const directory=p=>stat(p).then(s=>s.isDirectory(),()=>false);
export async function discoverCodexProjects({home,statePath}={}){
  const path=statePath??join(home??homedir(),'.codex','.codex-global-state.json'),sourcePath=redact(path);
  const state=await readJson(path).catch(()=>null);
  if(!state||typeof state!=='object')return {available:false,sourcePath,projects:[]};
  const paths=new Set();
  for(const key of ['electron-saved-workspace-roots','active-workspace-roots','workspaceRoots','projects']){
    const entries=state[key];
    for(const item of Array.isArray(entries)?entries:[entries]){
      const p=typeof item==='string'?item:item?.path;
      if(typeof p==='string'&&p.trim())paths.add(p);
      if(paths.size===50)break;
    }
    if(paths.size===50)break;
  }
  const projects=await Promise.all([...paths].map(async p=>({path:redact(p),label:redact(basename(p)||p),exists:await directory(p)})));
  return {available:true,sourcePath,projects};
}
export async function resolveCodexProjectRoot({config,projectPath}={}){
  const p=projectPath||config?.codexChannelA?.desktopProjectRoot;
  return typeof p==='string'&&isAbsolute(p)&&await directory(p)?resolve(p):null;
}
