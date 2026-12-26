import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
const root=import.meta.dirname;
const template=(await readFile(join(root,'src/template.html'),'utf8')).replace(/\r\n?/g,'\n');
const marker='<!-- APP_BUNDLE -->';
if(template.split(marker).length!==2)throw Error('Expected a single inline bundle marker');
async function render(target){
  const {outputFiles,metafile}=await build({absWorkingDir:root,entryPoints:[`src/entry-${target}.js`],bundle:true,
    platform:'browser',format:'iife',minify:true,charset:'utf8',target:'es2022',write:false,legalComments:'inline',metafile:true});
  if(outputFiles.length!==1)throw Error('Expected one bundle');
  const script=outputFiles[0].text.replace(/<\/script/gi,'<\\/script');
  const digest=createHash('sha256').update(script.replace(/\r\n?/g,'\n')).digest('base64');
  const web=target==='web';
  const shell=web?template.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i,''):template.replace('SCRIPT_CSP_HASH',digest);
  const html=shell.replace(marker,()=>script);
  const size=Buffer.byteLength(html);
  for(const tag of ['script','style'])if([...html.matchAll(new RegExp(`<${tag}\\b`,'gi'))].length!==1||!html.includes(`<${tag}>`))throw Error(`Expected exactly one inline ${tag}`);
  if(/\binner\x48TML\b|<[^>]+\s(?:src|href)\s*=/i.test(html))throw Error('Unsafe DOM sink or external resource in bundle');
  if(web && (/unsafe-inline|unsafe-eval|<meta[^>]+content-security-policy|@modelcontextprotocol\/ext-apps|ui\/initialize/i.test(html)||Object.keys(metafile.inputs).some(p=>p.includes('node_modules/'))))throw Error('Unsafe CSP or SDK in web bundle');
  if(size>=2**20)throw Error(`Bundle too large: ${size}`);
  return html;
}
const outputs = {web:'web-console/dist/index.html',mcp:'mcp-app/dist/console.html'};
const targets = process.argv.includes('--web-only') ? ['web'] : ['mcp','web'];
const built = [];
for (const target of targets) built.push([outputs[target], await render(target)]);
for (const [path, html] of built) {
  const dest=join(root,'..',path), tmp=`${dest}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(dest),{recursive:true});
  await writeFile(tmp,html);
  await rename(tmp,dest);
  console.log(`hosts/${path}: ${Buffer.byteLength(html)} bytes`);
}
