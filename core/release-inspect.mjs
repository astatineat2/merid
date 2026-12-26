import {readFile,realpath,stat} from 'node:fs/promises';
import {join,resolve,dirname,basename,isAbsolute} from 'node:path';
import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
import {inspectHostRegistrations} from './host-installer.mjs';
import {entries,validBuild} from './release-status.mjs';

const read=async p=>JSON.parse((await readFile(p,'utf8')).replace(/^\uFEFF/,''));
const same=async(a,b)=>{
  try{return await realpath(a)===await realpath(b)}
  catch(e){if(e.code==='ENOENT')return false;throw e}
};
const yes='已登记',no='未发现登记',unknown='暂未确认',bad='登记异常';
// A DSH desktop check runs in Electron. The Codex command must match the
// installed WARP launcher, not the executable of the inspecting host.
async function nodeLauncher(command, root){
  if (command === 'node') return true;
  if (typeof command !== 'string' || !isAbsolute(command) || !/^node(?:[.]exe)?$/i.test(basename(command))) return false;
  if (await same(command, process.execPath)) return true;
  try {
    const expected = (await read(join(root,'..','codex-plugin','.mcp.json'))).mcpServers?.warp?.command;
    return typeof expected === 'string' && isAbsolute(expected) &&
      (await stat(command)).isFile() && await same(command, expected);
  } catch { return false; }
}
async function plugin(root,version,codex){
  const folder=join(codex,'plugins/cache/warp-local/warp',version);
  try{
    const manifest=await read(join(folder,'.codex-plugin/plugin.json'));
    const entry=(await read(join(folder,'.mcp.json'))).mcpServers?.warp;
    if(manifest.name!=='warp'||manifest.version!==version||entry?.env?.WARP_ENTRY!=='codex'||
      !await nodeLauncher(entry.command,root)||!Array.isArray(entry.args)||entry.args.length!==1||
      !await same(resolve(entry.cwd||root,entry.args[0]),join(root,'hosts/mcp-server.mjs')))return bad;
    const config=await readFile(join(codex,'config.toml'),'utf8');
    const section=config.split(/^[ \t]*\[/m).find(s=>/^plugins\s*\.\s*["']warp@warp-local["']\s*\]/.test(s));
    if(!section)return '已安装';
    return /^[ \t]*enabled\s*=\s*true\s*(?:#.*)?$/m.test(section)?yes:
      /^[ \t]*enabled\s*=\s*false\s*(?:#.*)?$/m.test(section)?'未启用':'已安装';
  }catch{return unknown}
}
async function float(root,packagePath){
  try{
    const name='dsh-plugin-warp-console',pkg=await read(packagePath);
    const dep=pkg.dependencies?.[name];
    if(!dep&&!pkg.dsh?.profile?.bundles?.includes(name))return no;
    if(!dep?.startsWith('link:')||!pkg.dsh?.profile?.bundles?.includes(name))return bad;
    const parent=dirname(packagePath),target=join(root,'hosts/dsh-plugin');
    return await same(resolve(parent,dep.slice(5)),target)&&await same(join(parent,'node_modules',name),target)&&
      (await stat(join(target,'server.mjs'))).isFile()?yes:bad;
  }catch{return unknown}
}
async function installed(root,disk){
  if(!validBuild(disk))return disk?.conflict?'安装冲突':unknown;
  try{
    const list=['hosts/mcp-server.mjs','hosts/mcp-app/dist/console.html','hosts/web-console/dist/index.html','scripts/console.mjs'];
    // No file paths supplied by panels or external evidence records.
    const manifest=await read(join(root,'..','版本.json'));
    const files=await Promise.all(list.map(f=>readFile(join(root,f))));
    if(!files.slice(1,3).every(f=>f.includes(disk.build)))return '安装冲突';
    if(manifest.assets){
      if(!files.every((buf,i)=>createHash('sha256').update(buf).digest('hex')===manifest.assets[list[i]]))return '安装冲突';
    }
    return '已安装';
  }catch{return unknown}
}
export async function inspectRelease(root,disk,options={}){
  const at=Date.now(),dir=options.codexHome||process.env.CODEX_HOME||join(options.homeDir||homedir(),'.codex');
  const rows=Object.fromEntries(Object.keys(entries).map(k=>[k,unknown]));
  const jobs=[
    installed(root,disk).then(s=>{rows.web=s}),
    validBuild(disk)&&plugin(root,disk.version,dir).then(s=>{rows.codex=s}),
    inspectHostRegistrations({...options,repoRoot:root}).then(async reports=>{
      for(const [k,name] of Object.entries({legacy:'codex',claude:'claude',antigravity:'antigravity',dsh:'dsh'})){
        const info=reports[name];
        rows[k]=info?.error?unknown:info?.drifted?bad:!info?.mcpRegistered?no:info.disabled?'未启用':
          k==='antigravity'&&!info.pluginInstalled?bad:yes;
      }
      const paths=reports['dsh-float']?.targetPaths;
      [rows.desktop,rows.drawer]=await Promise.all([float(root,paths?.desktop),float(root,paths?.web)]);
    })
  ];
  let timer;
  try{
    const timedOut=await Promise.race([Promise.allSettled(jobs).then(()=>false),new Promise(ok=>{timer=setTimeout(()=>ok(true),1800)})]);
    return {at,timedOut,rows:{...rows}};
  }finally{clearTimeout(timer)}
}
