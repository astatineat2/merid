import {access,stat} from 'node:fs/promises';import {join,delimiter,isAbsolute} from 'node:path';
import {capture} from '../adapter-contract.mjs';
export async function locateBinary(name,{env=process.env,platform=process.platform,custom,probe=capture}={}){
 const names=platform==='win32'?[name+'.exe',name+'.cmd',name+'.bat']:[name];const dirs=(env.PATH??env.Path??'').split(delimiter).map(s=>s.replace(/^"|"$/g,'')).filter(isAbsolute);
 const standard=name==='dsh'?[env.LOCALAPPDATA,env.USERPROFILE&&join(env.USERPROFILE,'AppData/Local')].filter(Boolean).map(p=>join(p,'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd')):[];
 if(name==='agy'&&platform==='win32'&&env.LOCALAPPDATA)standard.push(join(env.LOCALAPPDATA,'agy/bin/agy.exe'));
 let slow=false;const diagnostics=[];for(const bin of new Set([env[name.toUpperCase()+'_BIN'],...dirs.flatMap(d=>names.map(n=>join(d,n))),custom,...standard].filter(Boolean))){
  if(!isAbsolute(bin))continue;
  if(name==='agy'&&platform==='win32'&&/\.(cmd|bat)$/i.test(bin)){
    diagnostics.push('Use native agy.exe for JSON session settings');continue;
  }
  if(name==='agy'&&/[\\/](?:agy-desktop-(?:helper|rtc)|antigravity|language_server)(?:\.exe)?$/i.test(bin)){
    diagnostics.push('Desktop helper is not an agy CLI');continue;
  }
  if(name==='codex'&&/[\\/]WindowsApps[\\/]/i.test(bin)){diagnostics.push('Skipped packaged WindowsApps binary');continue}
  try{await access(bin);if(!(await stat(bin)).isFile())continue;if(probe===null)return {available:true,bin};const version=(await probe(bin,['--version'],{timeout:15000})).trim();if(!version)throw Error('empty version');return {available:true,bin,version:version.split(/\r?\n/)[0]};}catch(e){if(/timed out/i.test(e.message))slow=true;if(e.code!=='ENOENT')diagnostics.push(e.message.slice(0,180))}
 }return {available:false,bin:null,diagnostics:[...new Set(diagnostics)],nextStep:slow?`已找到 ${name}，但版本检查没有及时完成，电脑可能繁忙。任务未发送，请稍后重试`:name==='codex'?'Install the standalone CLI: npm i -g @openai/codex':`Install ${name} or set ${name.toUpperCase()}_BIN`};
}
