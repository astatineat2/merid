import {lstat,readdir,realpath} from 'node:fs/promises';
import {join,resolve,relative} from 'node:path';

// Never traverse the old read-only hub, including through a directory junction.
export const isLegacyHub=path=>resolve(path).split(/[\\/]/).some(part=>part.toLowerCase().endsWith('codex-agy-hub'));
async function children(dir){try{return await readdir(dir,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}}
export async function legacyWorktrees(root){
  if(isLegacyHub(root))return [];
  let actualRoot;try{actualRoot=await realpath(root);if(isLegacyHub(actualRoot))return [];}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const trees=[];
  for(const project of await children(root)){
    const group=join(root,project.name);if(!project.isDirectory()||isLegacyHub(group))continue;
    for(const entry of await children(group)){
      const path=join(group,entry.name);if(!entry.isDirectory()||isLegacyHub(path))continue;
      const actual=await realpath(path).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
      if(!actual||isLegacyHub(actual)||relative(join(actualRoot,project.name,entry.name),actual)!=='')continue;
      if((await lstat(join(path,'.git')).catch(e=>{if(e.code!=='ENOENT')throw e;}))?.isFile())trees.push(actual);
    }
  }
  return trees;
}
