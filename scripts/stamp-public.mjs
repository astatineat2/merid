import {createHash} from 'node:crypto';
import {readdir,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {atomicJson} from '../core/task-store.mjs';

const excluded=new Set(['dist','node_modules','.git','.warp-export']);
async function defaultVersion(root){
  try{
    const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
    if(typeof pkg.version==='string'&&/^\d+\.\d+\.\d+$/.test(pkg.version))return pkg.version;
  }catch{}
  return '0.1.0';
}
export async function publicStamp(root,version){
  const resolvedVersion=version??await defaultVersion(root);
  if(!/^\d+\.\d+\.\d+$/.test(resolvedVersion))throw Error('Expected a numeric release version');
  const files=[];
  async function visit(dir){
    for(const entry of await readdir(join(root,dir),{withFileTypes:true})){
      const path=dir?dir+'/'+entry.name:entry.name;
      if(entry.isSymbolicLink())throw Error('Unsupported source entry: '+path);
      if(excluded.has(entry.name)||path==='core/build.json')continue;
      if(entry.isDirectory())await visit(path);
      else if(entry.isFile())files.push(path);
      else throw Error('Unsupported source entry: '+path);
    }
  }
  await visit('');
  const hash=createHash('sha256');
  for(const path of files.sort()){
    const bytes=await readFile(join(root,path));
    const data=bytes.includes(0)?bytes:bytes.toString('utf8').replace(/\r\n/g,'\n');
    hash.update(path+'\0').update(createHash('sha256').update(data).digest());
  }
  return {version:resolvedVersion,channel:'public',build:hash.digest('hex')};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const root=resolve(import.meta.dirname,'..');
  const stamp=await publicStamp(root,process.argv[2]);
  await atomicJson(join(root,'core/build.json'),stamp);
  console.log('Public build:',stamp.version,stamp.build);
}
