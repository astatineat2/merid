import {access} from 'node:fs/promises';
import {join} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';

export async function runtimeIdentity({appRoot,configDir,stateHome,build}){
  let installMode='managed';
  try{await access(join(appRoot,'..','版本.json'))}catch(error){
    if(error.code!=='ENOENT')throw error;
    installMode='single-dir';
  }
  return {appRoot,configDir,stateHome,version:build?.version??null,buildId:build?.build??null,
    channel:build?.channel??'stable',installMode};
}
export function readInstallation(home){
  return readJson(join(home,'installation.json'));
}
export async function writeInstallation(home,{appRoot,configDir,stateHome=home,installMode,installedHosts=[],mergeHosts=false}){
  const path=join(home,'installation.json');
  return withLock(path+'.lock',async()=>{
    let hosts=[...new Set(installedHosts)];
    if(mergeHosts){
      const prev=await readJson(path);
      if(prev?.appRoot===appRoot&&Array.isArray(prev.installedHosts)){
        hosts=[...new Set([...prev.installedHosts,...hosts])].sort();
      }
    }
    const record={schemaVersion:1,appRoot,configDir,stateHome,installMode,installedHosts:hosts,updatedAt:new Date().toISOString()};
    await atomicJson(path,record);
    return record;
  });
}
