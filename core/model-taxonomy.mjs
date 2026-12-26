const title = key => key.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
const effort = /(?:^|-)(high|medium|low|minimal|xhigh)$/;
const gptDate = /(?:^|-)(20\d{2})-(\d{2})-(\d{2})$/;
const dshLabel = key => key === 'general' ? '通用' : title(key);

function version(key, label, major, minor, {variant = null, snapshot = null, preview = false,
  versionLabel = `${major}${minor ? '.' + minor : ''}${variant ? ' ' + variant : ''}`,
  shortLabel = `${label} ${versionLabel}`} = {}) {
  return {familyKey:key, familyLabel:label, ver:[Number(major), Number(minor ?? 0)], versionLabel,
    variant, snapshot, preview, alias:false, shortLabel};
}
function latest(key, label) {
  return {familyKey:key, familyLabel:label, ver:null, versionLabel:'最新', variant:null,
    snapshot:null, preview:false, alias:true, shortLabel:`${label} · 最新`};
}

export function classifyModel(agent, id) {
  const slug = id.toLowerCase();
  let m;
  if (agent === 'claude') {
    if (/^(opus|sonnet|haiku)$/.test(slug)) return latest(slug, title(slug));
    if ((m = /^claude-(opus|sonnet|haiku|mythos|fable)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/.exec(slug))) {
      return version(m[1], title(m[1]), m[2], m[3], {snapshot:m[4]});
    }
    if ((m = /^claude-(\d)(?:-(\d))?-(opus|sonnet|haiku)(?:-(\d{8}))?$/.exec(slug))) {
      return version(m[3], title(m[3]), m[1], m[2], {snapshot:m[4]});
    }
  } else if (agent === 'codex') {
    if ((m = /^gpt-(\d+)(?:\.(\d{1,2}))?(?:-(.+))?$/.exec(slug))) {
      const rawSuffix = m[3] ?? '', dateMatch = gptDate.exec(rawSuffix);
      const snapshot = dateMatch ? dateMatch[1] + dateMatch[2] + dateMatch[3] : null;
      const suffix = dateMatch ? rawSuffix.slice(0, dateMatch.index) : rawSuffix;
      const variant = effort.exec(suffix)?.[1];
      const key = suffix.replace(effort, '') || 'gpt';
      return version(key, key === 'gpt' ? 'GPT 标准' : title(key), m[1], m[2], {variant, snapshot});
    }
    if ((m = /^o(\d+)(?:-(.+))?$/.exec(slug))) {
      return version('o', 'o 系列', m[1], null, {variant:m[2], versionLabel:slug, shortLabel:slug});
    }
  } else if (agent === 'dsh') {
    if ((m = /^deepseek-v(\d+)(?:\.(\d{1,2}))?(?:-(pro|flash))?(?:-([a-z0-9-]+))?$/.exec(slug))) {
      const key = m[3] ?? 'general';
      return version(key, dshLabel(key), m[1], m[2], {variant:m[4], preview:/exp|preview/.test(slug)});
    }
    if ((m = /^deepseek-(chat|reasoner|flash)$/.exec(slug))) {
      const key = {chat:'general', reasoner:'pro', flash:'flash'}[m[1]];
      return latest(key, dshLabel(key));
    }
  } else if (agent === 'gemini') {
    const level={low:'Low',medium:'Medium',high:'High',xhigh:'Extra High'};
    if((m=/^gemini-(?:(\d+)-)?(neon|carbon|helium|hydrogen)-(low|medium|high|xhigh)$/.exec(slug.replace(/\s+/g,'-')))){
      return version(m[2],'Gemini '+title(m[2]),m[1]??0,null,{variant:m[3],versionLabel:level[m[3]],shortLabel:title(m[2])+' '+level[m[3]]});
    }
    if((m=/^claude-(opus|sonnet)-(\d+)-(\d+)-(low|medium|high|xhigh)$/.exec(slug))){
      const name=title(m[1])+' '+m[2]+'.'+m[3];
      return version('agy-'+m[1]+'-'+m[2]+'-'+m[3],'Claude '+name,m[2],m[3],{variant:m[4],versionLabel:level[m[4]],shortLabel:name+' '+level[m[4]]});
    }
    if(slug==='gemini-pro-orchestrator'||slug==='gemini-pro-orchestrator-neon'){
      const variant=slug.endsWith('-neon')?'Neon':'Carbon';
      return version('orchestrator','Orchestrator',0,null,{variant,versionLabel:variant});
    }
    const normalized = slug.replace(/\s+/g, '-');
    if ((m = /^gemini-(\d+)(?:\.(\d{1,2}))?-(neon|hydrogen|argon|pro|flash-lite|flash)(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?$/.exec(normalized))) {
      return version(m[3], title(m[3]), m[1], m[2], {variant:m[4], preview:/exp|preview/.test(slug)});
    }
  }
  return {familyKey:'other', familyLabel:'其他', ver:null, versionLabel:id, variant:null,
    snapshot:null, preview:false, alias:false, shortLabel:id};
}

export function trustForSource(source) {
  if (source === 'observed') return 'verified';
  if (['live','config','custom'].includes(source)) return 'available';
  return 'reference';
}
const rank = {reference:0, available:1, verified:2};
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const byVersion = (a,b) => (b?.[0] ?? -1) - (a?.[0] ?? -1) || (b?.[1] ?? -1) - (a?.[1] ?? -1);
const byRelease = (a,b) => byVersion(a.ver,b.ver) || Number(!!a.snapshot) - Number(!!b.snapshot)
  || cmp(b.snapshot,a.snapshot) || cmp(a.id,b.id);
const releaseKey = v => JSON.stringify([v.ver,v.variant]);
const claudeOrder = ['opus','sonnet','haiku','mythos','fable'];

function summarize(group, aliasTargets, trustById) {
  const {key,label,rows} = group;
  const aliases = rows.filter(r=>r.alias).sort((a,b)=>cmp(a.id,b.id)).map(({id,source,trust}) => {
    const target = aliasTargets[id.toLowerCase()] ?? null;
    const effectiveTrust = target ? (trustById.get(target) === 'verified' ? 'verified' : 'available') : trust;
    return {id,label:`跟随最新 · ${id}`,target,source,trust:effectiveTrust};
  });
  const releases = rows.filter(r=>!r.alias).sort(byRelease);
  const undated = new Set(releases.filter(r=>!r.snapshot).map(releaseKey));
  const seenVersions = new Set();
  const versions = releases.map(r => {
    if (r.ver) seenVersions.add(r.ver.join('.'));
    const legacy = r.trust === 'reference' && (seenVersions.size > 3 || (!!r.snapshot && undated.has(releaseKey(r))));
    return {id:r.id, label:r.versionLabel, shortLabel:r.shortLabel, source:r.source, trust:r.trust,
      efforts:r.efforts, defaultEffort:r.defaultEffort, snapshot:r.snapshot, preview:r.preview, legacy};
  });
  return {key,label,latestLabel:releases[0]?.versionLabel ?? '最新', hasVerified:releases.some(r=>r.trust==='verified')||aliases.some(a=>a.trust==='verified'),
    alias:aliases[0] ?? null, aliases, versions};
}

export function buildModelFamilies(agent, entries, {aliasTargets = {}} = {}) {
  const unique = new Map();
  for (const {id,source,efforts=null,defaultEffort=null} of entries) {
    const trust = trustForSource(source), prev = unique.get(id);
    if (!prev || rank[trust] > rank[prev.trust]) unique.set(id,{id,source,trust,efforts,defaultEffort});
  }
  const trustById = new Map([...unique.values()].map(r => [r.id, r.trust]));
  const groups = new Map();
  for (const row of unique.values()) {
    const model = classifyModel(agent,row.id), key = model.familyKey;
    if (!groups.has(key)) groups.set(key,{key,label:model.familyLabel,highest:null,rows:[]});
    const group = groups.get(key);
    group.rows.push({...row,...model});
    if (byVersion(model.ver,group.highest) < 0) group.highest = model.ver;
  }
  const families = [...groups.values()].map(group=>({family:summarize(group,aliasTargets,trustById),highest:group.highest}));
  families.sort(({family:a,highest:av},{family:b,highest:bv}) =>
    Number(a.key==='other') - Number(b.key==='other') || Number(b.hasVerified) - Number(a.hasVerified)
    || byVersion(av,bv) || (agent==='claude' ? claudeOrder.indexOf(a.key) - claudeOrder.indexOf(b.key) : 0) || cmp(a.key,b.key));
  if(agent==='gemini'){
    const order=['neon','carbon','helium','hydrogen','orchestrator','agy-opus-5-5','agy-sonnet-5-5'];
    const priority=k=>order.includes(k)?order.indexOf(k):order.length;
    families.sort((a,b)=>priority(a.family.key)-priority(b.family.key));
    const levels=['Low','Medium','High','Extra High','Neon','Carbon'];
    for(const {family:f} of families){
      if(f.key==='other')continue;
      const variants=f.versions.filter(v=>levels.includes(v.label));
      if(!variants.length)continue;
      const rank=v=>levels.includes(v.label)?levels.indexOf(v.label):levels.length;
      f.versions.sort((a,b)=>rank(a)-rank(b));
      f.latestLabel=f.versions.length+' 项';
    }
  }
  return families.map(({family})=>family);
}
