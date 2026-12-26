export function hasUserTrailer(messageText,trailerPattern){
  const cleaned=String(messageText).replace(/\r\n/g,'\n').split('\n').filter(l=>!/^[ \t]*#/.test(l)).join('\n').trimEnd();
  const paragraphs=cleaned.split(/\n[ \t]*\n/).map(p=>p.trimEnd()).filter(Boolean);
  if(paragraphs.length<2)return false;
  const last=paragraphs.at(-1).split('\n').map(l=>l.trimEnd());
  if(!last.every(s=>/^[\w-]+:[ \t]*\S/.test(s)))return false;
  const waivers=last.map(s=>trailerPattern.exec(s)?.[1]?.trim()).filter(v=>v!==undefined);
  return waivers.length>0&&waivers.every(v=>v.toLowerCase()==='user');
}
