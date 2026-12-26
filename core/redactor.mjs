const mask='[REDACTED]';
export function redact(text){
  return String(text)
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g,mask)
    .replace(/("(?:[\w.-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|private[_-]?key)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,'$1"'+mask+'"')
    .replace(/\bBearer[ \t]+[^\s"'`,;<>]+/gi,'Bearer '+mask)
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_\w+|github_pat_\w+|AIza[\w-]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]+)/g,mask)
    .replace(/^(\s*(?:export\s+)?[\w.-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL)[\w.-]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\r\n]*)/gim,`$1${mask}`)
    .replace(/^(\s*[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|private[_-]?key)\s*:\s*)(?:"[^"]*"|'[^']*'|[^\r\n#]+)/gim,`$1${mask}`);
}
export function redactData(value){
  if(typeof value==='string') return redact(value);
  if(Array.isArray(value)) return value.map(redactData);
  if(value&&typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[redact(k),/(?:password|api[_-]?key|secret|access[_-]?token|private[_-]?key)$/i.test(k)?mask:redactData(v)]));
  return value;
}
