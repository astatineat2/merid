import {parseHostFlag,resolveHostCodec} from './hooks/codecs.mjs';

async function hook() {
  const {host,invalid}=parseHostFlag(process.argv.slice(2));
  if (invalid) return '';
  let codec=resolveHostCodec(host);
  const silent={silent:true};
  // Do not wait for stdin or load the advisor (which imports workflow defaults).
  if (process.env.WARP_WORKER==='1') return codec.encode(silent);
  try {
    const parts=[];
    let size=0;
    for await (const chunk of process.stdin) {
      size+=chunk.length;
      if (size>128*1024) return codec.encode(silent);
      parts.push(chunk);
    }
    const input=JSON.parse(Buffer.concat(parts).toString('utf8'));
    codec=resolveHostCodec(host,input);
    const {computeHookAdvice}=await import('../core/collab-hook-core.mjs');
    return codec.encode(await computeHookAdvice({...codec.decode(input),hostProfile:codec.profile}));
  } catch { return codec.encode(silent); }
}

const output=await hook();
if (output) {
  process.stdout.on('error',()=>{}); // A host can close its output pipe early.
  process.stdout.write(output+'\n');
}
