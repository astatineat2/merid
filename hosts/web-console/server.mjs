import { createServer } from 'node:http';
import { execFile as execFileCb } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {operationToApiPath,operationHttpMethod,MUTATING_OPERATIONS} from '../console-routes.mjs';
import {describeHostClient} from '../../core/workflow-engine.mjs';
import {consoleOperations} from '../console-operations.mjs';
import { createMcpRuntime } from '../mcp-server.mjs';
import { redactData } from '../../core/redactor.mjs';
import stamp from '../../core/build.json' with {type:'json'};
import {nextRelease,prepareService,idle,retryWindow} from '../../core/installed-service.mjs';
import {isDeepStrictEqual} from 'node:util';
const execFile = promisify(execFileCb);
function pagePolicy(html){
  const hash = tag => "'sha256-"+createHash('sha256').update(html.match(new RegExp('<'+tag+'>([\\s\\S]*?)</'+tag+'>'))[1]).digest('base64')+"'";
  return "default-src 'none'; script-src "+hash('script')+"; style-src "+hash('style')+"; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
}
const LOOPBACK = '127.0.0.1', BODY_LIMIT = 256 * 1024, CODE_TTL_MS = 60_000, MAX_SESSIONS = 32;
const monitorReads=new Set(['state','active_jobs_poll','project_list','runtime_version_status',
  'workflow_run_list','workflow_run_poll','workflow_run_get','workflow_notices','recent_worktrees',
  'history_query','desktop_receipt']);
// Fetch 标准的禁用端口（https://fetch.spec.whatwg.org/#port-blocking）。
const BAD_PORTS=new Set([
  0,1,7,9,11,13,15,17,19,20,21,22,23,25,37,42,43,53,69,77,79,87,95,101,102,103,104,
  109,110,111,113,115,117,119,123,135,137,139,143,161,179,389,427,465,512,513,514,515,
  526,530,531,532,540,548,554,556,563,587,601,636,989,990,993,995,1719,1720,1723,2049,
  3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080,
]);
const fault = (status, message) => Object.assign(new Error(message), {status});
async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw fault(415,'需要 application/json');
  const chunks = []; let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    if ((size += chunk.length) > BODY_LIMIT) throw fault(413,'请求体超过 256 KiB');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fault(400,'JSON 格式错误'); }
}
export function createConsoleServer({ runtime, previewOnly=false, hostName, receiptHost, onReceiptReady, onReceiptClose, host=LOOPBACK, port=0, token=randomBytes(24).toString('hex') } = {}) {
  if (host !== LOOPBACK) throw Error('仅支持 127.0.0.1');
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw Error('无效启动令牌');
  const pageTicket = randomBytes(24).toString('hex');
  const launchCodes = new Map();
  const sessionGrants = new Map(),surfaces=new Map();
  const SESSION_TTL_MS = 30 * 60 * 1000;
  const equal = (s,expected) => { const a = Buffer.from(s ?? ''), b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a,b); };
  const pruneMap = map => { const now = Date.now(); for (const [k, exp] of map) if ((exp.expires ?? exp) <= now) map.delete(k); };
  function issueLaunchCode(frameOrigin,entry) {
    const sidebar = hostName === 'dsh' && entry === 'desktop' && frameOrigin === 'dsh-app://app';
    if (!sidebar && frameOrigin !== undefined && (typeof frameOrigin !== 'string' || !/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(frameOrigin) || new URL(frameOrigin).origin !== frameOrigin)) {
      throw Error('无效的本机浮窗来源');
    }
    pruneMap(launchCodes);
    while (launchCodes.size >= MAX_SESSIONS) launchCodes.delete(launchCodes.keys().next().value);
    const code = randomBytes(24).toString('hex');
    launchCodes.set(code, {expires: Date.now() + CODE_TTL_MS, frameOrigin, entry});
    return code;
  }
  function issueSessionGrant({ expireBeforeUse = true } = {}) {
    pruneMap(sessionGrants);
    while (sessionGrants.size >= MAX_SESSIONS) sessionGrants.delete(sessionGrants.keys().next().value);
    for(const key of surfaces.keys())if(!sessionGrants.has(key))surfaces.delete(key);
    const grant = randomBytes(24).toString('hex');
    sessionGrants.set(grant, expireBeforeUse ? Date.now() + SESSION_TTL_MS : Infinity);
    return grant;
  }
  function findInMap(map, candidate) {
    pruneMap(map);
    let matched = null;
    for (const k of map.keys()) if (equal(candidate, k)) matched = k;
    return matched;
  }
  function authorizeBearer(candidate) {
    if (equal(candidate, token)) return { ok: true, kind: 'root', key: null };
    const key = findInMap(sessionGrants, candidate);
    if (key) {
      sessionGrants.set(key, Date.now() + SESSION_TTL_MS);
      onReceiptReady?.(SESSION_TTL_MS);
      return { ok: true, kind: 'session', key };
    }
    return { ok: false, kind: null, key: null };
  }
  const standalone=!runtime&&!previewOnly&&!receiptHost&&!onReceiptClose&&process.env.WARP_VERSION_PROBE!=='1';
  let lastViewAt=0,current=stamp,trial,preparing=false,active=0,stopped=false,revision=0;
  const views=new Map(),retry=retryWindow();
  const entryFor=key=>hostName==='dsh'?surfaces.get(key)?.entry:'web';
  // Retain the existing allowlisted parent only for the chosen drawer's
  // same-origin reload. Other navigations keep the default frame policy.
  const framePolicy=(policy,key)=>{
    const origin=surfaces.get(key)?.frameOrigin;
    return origin?policy.replace("frame-ancestors 'none'",'frame-ancestors '+origin):policy;
  };
  let rollbackView,rollbackKey,restore,lastTicket=0;
  const sole=(view,key)=>!stopped&&views.size===1&&views.get(view)===key&&sessionGrants.size<=1&&active===1;
  function discard(item){
    if(!item||trial!==item)return;
    trial=null;clearTimeout(item.timer);
    if(item.loaded){
      retry.fail(item.target.build);rollbackView=item.newView;rollbackKey=item.key;
    }
    void item.candidate.closeConsole().catch(()=>{});
  }
  async function prepare(view,key){
    if(preparing||trial||!sole(view,key)||restore?.until>Date.now())return false;
    preparing=true;
    let prepared;
    const rev=revision,entry=entryFor(key);
    let target;
    try{
      if(!entry)return false;
      target=await nextRelease(current,entry);
      if(!target||!retry.ready(target.build)||!await idle(rt))return false;
      prepared=await prepareService(current,target,entry,rt);
      const {candidate,load,verify}=prepared;
      candidate.hostClient=rt.hostClient;
      candidate.floatingConsole=rt.floatingConsole;
      const ops=(await load('hosts/console-operations.mjs')).consoleOperations(candidate,{webEntry:entry});
      const rules=await load('hosts/console-routes.mjs');
      if(!isDeepStrictEqual(MUTATING_OPERATIONS,rules.MUTATING_OPERATIONS)||ops.size!==routes.size)throw Error('接口不匹配');
      const next=new Map();
      for(const [name,run] of ops){
        const path='/api/'+rules.operationToApiPath(name),method=rules.operationHttpMethod(name);
        if(routes.get(path)?.name!==name||routes.get(path).method!==method)throw Error('路由不匹配');
        next.set(path,{name,run,method});
      }
      const page=(await prepared.html()).replace(/\r\n?/g,'\n');
      if(!page.includes(target.build)||!page.includes('/api/auth/exchange'))throw Error('页面不匹配');
      const csp=pagePolicy(page);
      await verify();
      if(!await idle(rt)||!sole(view,key)||revision!==rev)return false;
      const item={candidate,target,verify,key,view,next,page,csp};
      trial=item;prepared=null;
      item.timer=setTimeout(()=>discard(item),25000);item.timer.unref();
      return true;
    }catch{
      if(target)retry.fail(target.build);
      return false;
    }finally{preparing=false;if(prepared)await prepared.candidate.closeConsole().catch(()=>{})}
  }
  async function confirm(item,body,key){
    if(!item.loaded||key!==item.key||body.panelView===item.view||body.panelBuild!==item.target.build||
      body.panelVersion!==item.target.version||body.panelDirty!==false||body.panelRequest)return;
    const ok=()=>trial===item&&!stopped&&views.size===1&&views.get(body.panelView)===key&&sessionGrants.size<=1;
    const rev=revision;
    try{
      if(!ok()||!await idle(rt))throw Error('工作台正在使用');
      const result=await item.next.get('/api/release/check').run(redactData(body));
      const row=result.rows.find(r=>r.instance===result.instance&&r.view===body.panelView);
      if(result.partial||!row?.checked||row.entry!==entryFor(key)||row.state!=='已生效'||row.jobs!==0||row.draft)throw Error('未取得交接回执');
      await item.verify();
      if(!await idle(rt)||!ok()||rev!==revision||active!==1)throw Error('交接条件已变化');
      const previous=rt;
      releaseRoutes.clear();retry.reset();
      rt=item.candidate;rt.standby=false;routes=item.next;current=item.target;html=item.page;policy=item.csp;
      trial=null;clearTimeout(item.timer);
      void previous.retireView(item.view);
      void previous.closeConsole().catch(()=>{});
      previous.adapters?.codex?.connection?.then(client=>client?.close()).catch(()=>{});
      return result;
    }catch{
      await item.candidate.retireView(body.panelView);discard(item);
    }
  }
  const releaseRoutes=new Map();
  let routes, html, policy, rt, supportsCodeExchange = false, legacyBundle = false, writes = Promise.resolve(), modelProbePending = false;
  const server = createServer(async (req,res) => {
    active++;
    res.setHeader('Cache-Control','no-store'); res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Content-Security-Policy',policy);
    const json = (status,data) => { res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(redactData(data))); };
    try {
      const portNum = req.socket.localPort;
      const authority = portNum === 80 ? host : `${host}:${portNum}`, origin = `http://${authority}`;
      if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== origin)) throw fault(403,'仅允许本机同源请求');
      const url = new URL(req.url,origin);
      const cookieName = `warp_page_${portNum}`;
      const ticket = new RegExp(`(?:^|;\\s*)${cookieName}=([^;]*)`).exec(req.headers.cookie ?? '')?.[1];
      if (url.pathname === '/' && req.method === 'GET') {
        if (url.searchParams.has('code')) {
          const key = findInMap(launchCodes, url.searchParams.get('code'));
          if (!supportsCodeExchange || !key) throw fault(401,'启动链接已失效或已使用');
          const {frameOrigin} = launchCodes.get(key);
          if (frameOrigin) res.setHeader('Content-Security-Policy',policy.replace("frame-ancestors 'none'",`frame-ancestors ${frameOrigin}`));
          res.setHeader('Set-Cookie',`${cookieName}=${pageTicket}; HttpOnly; SameSite=Strict; Path=/`);
        } else if (url.searchParams.has('token')) {
          if (!authorizeBearer(url.searchParams.get('token')).ok) throw fault(401,'请使用完整启动链接');
          res.setHeader('Set-Cookie',`${cookieName}=${pageTicket}; HttpOnly; SameSite=Strict; Path=/`);
        } else if (!equal(ticket,pageTicket)) throw fault(401,'请使用完整启动链接');
        const reload=!url.searchParams.has('code')&&!url.searchParams.has('token')&&views.size<=1;
        if(reload&&restore&&restore.until>Date.now()&&sessionGrants.has(restore.key)&&
           req.headers['sec-fetch-site']==='same-origin'){
          res.setHeader('Content-Security-Policy',framePolicy(policy,restore.key));
          restore=null;
        }else if(reload&&trial&&!trial.loaded){
          trial.loaded=true;
          res.setHeader('Content-Security-Policy',req.headers['sec-fetch-site']==='same-origin'?framePolicy(trial.csp,trial.key):trial.csp);
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(trial.page);return;
        }
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}); res.end(html); return;
      }
      if (url.pathname === '/api/auth/exchange') {
        if (req.method !== 'POST') { res.setHeader('Allow','POST'); throw fault(405,'请求方法错误'); }
        if (req.headers.origin !== origin || req.headers['x-warp-exchange'] !== '1') throw fault(403,'仅允许同源页面交换会话');
        if (Number(req.headers['content-length']) > BODY_LIMIT) throw fault(413,'请求体超过 256 KiB');
        const body = await jsonBody(req);
        const key = typeof body?.code === 'string' ? findInMap(launchCodes, body.code) : null;
        if (!key) throw fault(401,'会话交换已失效，请重新打开工作台');
        const {entry:surface,frameOrigin}=launchCodes.get(key);
        launchCodes.delete(key);
        const grant = issueSessionGrant();
        if(hostName==='dsh' && ['drawer','desktop'].includes(surface)) {
          const framed = surface==='drawer' || frameOrigin==='dsh-app://app';
          surfaces.set(grant,{entry:surface,frameOrigin:framed ? frameOrigin : undefined});
        }
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
        onReceiptReady?.(SESSION_TTL_MS);
        res.end(JSON.stringify({grant,...(onReceiptClose?{scopedReceipt:true}:{})}));
        return;
      }
      if (!url.pathname.startsWith('/api/')) throw fault(404,'未找到');
      const auth = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '');
      const verified = authorizeBearer(auth?.[1]);
      if (!verified.ok) {
        throw fault(401,'需要有效的 Bearer Token');
      }
      if (url.pathname === '/api/auth/revoke') {
        if (req.method !== 'POST') { res.setHeader('Allow','POST'); throw fault(405,'请求方法错误'); }
        if (verified.kind === 'session' && verified.key) sessionGrants.delete(verified.key);
        json(200,{revoked:verified.kind === 'session'});
        if(verified.kind==='session')onReceiptClose?.();
        return;
      }
      const managed=standalone&&!!entryFor(verified.key);
      if(managed){
        if(surfaces.get(verified.key)?.frameOrigin)res.setHeader('X-Warp-Drawer','1');
        res.setHeader('X-Warp-Standalone','1');
        if(['/api/console/upgrade','/api/console/leave'].includes(url.pathname)){
          if(req.method!=='POST'||req.headers.origin!==origin)throw fault(403,'仅支持同源工作台');
          const {view}=await jsonBody(req);
          if(!views.has(view)||views.get(view)!==verified.key)throw fault(409,'窗口已变化');
          if(url.pathname.endsWith('/leave')){
            views.delete(view);if(!views.size&&!trial)lastViewAt=-1;
            if(!trial||trial.view!==view)await rt.retireView(view);
            if(rollbackView===view)rollbackView=null;
            return json(200,{closed:true});
          }
          if(rollbackView===view&&verified.key===rollbackKey&&sole(view,verified.key)){
            restore={key:verified.key,until:Date.now()+10000};
            rollbackView=null;
            return json(200,{reload:true});
          }
          return json(200,{reload:await prepare(view,verified.key)});
        }
      }
      const route = routes.get(url.pathname);
      if (!route) throw fault(404,'未知 API');
      if (route.method !== req.method) { res.setHeader('Allow',route.method); throw fault(405,'请求方法错误'); }
      if (Number(req.headers['content-length']) > BODY_LIMIT) throw fault(413,'请求体超过 256 KiB');
      if (req.method === 'GET' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) throw fault(400,'GET 不接受请求体');
      const body = req.method === 'POST' ? await jsonBody(req) : Object.fromEntries(url.searchParams.entries());
      if(previewOnly&&body?.panelRequest==='start')throw fault(403,'预览不启动服务');
      const serialized = JSON.stringify(body);
      if (serialized.includes(token) || (verified.key && serialized.includes(verified.key))) throw fault(400,'请求数据不能包含启动令牌');
      const raw = route.name.startsWith('workflow_run_') || route.name === 'connectivity_probe' || route.name === 'desktop_draft' || route.name === 'copy_clipboard';
      const run = () => {
        if(route.name==='release_check'&&hostName==='dsh'){
          const webEntry=entryFor(verified.key)??'unknown';
          if(!releaseRoutes.has(webEntry))releaseRoutes.set(webEntry,consoleOperations(rt,{receiptHost,previewOnly,webEntry}).get(route.name));
          return releaseRoutes.get(webEntry)(redactData(body));
        }
        return route.run(raw ? body : redactData(body));
      };
      // The directory cache has its own merge lock. Let manual refresh join a pending probe.
      const mutates = MUTATING_OPERATIONS.has(route.name)&&route.name!=='model_catalog';
      // Reject a duplicate before joining the serial write queue. Otherwise it could
      // run after the first test releases its lock and consume another request.
      if(managed&&route.name==='release_check'&&typeof body.panelView==='string'){
        if(body.panelRequest==='all'&&views.get(body.panelView)===verified.key)retry.reset();
        if(trial?.loaded&&trial.key===verified.key&&body.panelBuild===trial.target.build){
          trial.newView=body.panelView;
          views.delete(trial.view);
        }
        if(views.size<32)views.set(body.panelView,verified.key);
        if(trial){
          const result=await confirm(trial,body,verified.key);
          if(result){lastViewAt=Date.now();return json(200,result)}
        }
      }
      if(MUTATING_OPERATIONS.has(route.name)||route.name.startsWith('workflow_run_')&&!monitorReads.has(route.name)){
        revision++;
        if(trial)discard(trial);
      }
      const probing = route.name === 'model_probe';
      if (probing && modelProbePending) throw fault(409,'正在测试型号，请等待结果');
      if (probing) modelProbePending = true;
      try {
        const task = mutates ? writes.then(run) : run();
        if (mutates) writes = task.catch(()=>{});
        const result=await task;
        if(onReceiptClose&&receiptHost.signal.aborted)throw fault(401,'工作台只读授权已结束');
        if(route.name==='release_check'||route.name==='release_poll')lastViewAt=Date.now();
        if(managed&&route.name==='release_poll'&&Array.isArray(result)&&result.some(t=>t.kind==='check'&&t.until>lastTicket)){
          lastTicket=Math.max(...result.filter(t=>t.kind==='check').map(t=>t.until));retry.reset();
        }
        if(managed&&route.name==='release_poll'&&!trial&&!preparing&&sole(body.panelView,verified.key)&&!result.length){
          const target=await nextRelease(current,entryFor(verified.key)).catch(()=>null);
          if(rollbackView===body.panelView&&rollbackKey===verified.key)result.push({kind:'restore'});
          else if(target&&retry.ready(target.build))result.push({kind:'upgrade'});
        }
        json(200,result);
      } finally { if (probing) modelProbePending = false; }
    } catch (e) {
      const status = e.status || (e.code || req.method === 'GET' ? 500 : 400);
      if (status === 413) { res.setHeader('Connection','close'); req.resume(); }
      json(status,{error:status >= 500 ? '读取或写入本地运行时失败' : e.message});
    }finally{active--}
  });
  return { server, token, issueLaunchCode, issueSessionGrant, get lastViewAt(){return lastViewAt},get activeBuild(){return current.build},
    get supportsCodeExchange() { return supportsCodeExchange; },
    get legacyBundle() { return legacyBundle; },
    get url() { const addr=server.address(); return addr ? `http://${host}:${addr.port}/` : null; },
    async start() {
      rt = runtime ?? await createMcpRuntime();
      if(!runtime&&hostName==='dsh')rt.floatingConsole=true;
      if (hostName && !onReceiptClose && runtime?.hostClient?.kind !== hostName) rt.hostClient = describeHostClient({name:hostName});
      routes = new Map();
      const operations=consoleOperations(rt,{receiptHost,previewOnly});
      if(previewOnly){
        if(typeof rt.rehearse==='function')operations.set('release_rehearse',a=>{
          if(Object.keys(a).length!==1||a.confirm!==true)throw Error('请先确认演练');
          return rt.rehearse();
        });
        const allowed=new Set(['state','release_check','release_poll','release_snapshot','release_rehearse','runtime_version_status','active_jobs_poll','project_list','recent_worktrees','history_query','workflow_notices','failover_status','workflow_run_list','dry_run','prompt_preview','workflow_dry_run']);
        for(const name of operations.keys())if(!allowed.has(name))operations.delete(name);
      }
      if(onReceiptClose)for(const name of operations.keys())if(!monitorReads.has(name))operations.delete(name);
      for (const [name,run] of operations) {
        routes.set('/api/'+operationToApiPath(name),{name,method:operationHttpMethod(name),run});
      }
      // dist/index.html is prebuilt and tracked in git (excluded from review diffs by **/dist/**).
      const distUrl = new URL('./dist/index.html',import.meta.url);
      const legacyUrl = new URL('./index.html',import.meta.url);
      let rawHtml; legacyBundle = false;
      try { rawHtml = await readFile(distUrl,'utf8'); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        try {
          await execFile(process.execPath,[fileURLToPath(new URL('../mcp-app/build.mjs',import.meta.url)),'--web-only'],{timeout:15000,windowsHide:true});
          rawHtml = await readFile(distUrl,'utf8');
        } catch {
          try { rawHtml = await readFile(legacyUrl,'utf8'); legacyBundle = true; } catch {
            throw Error('缺少控制台构建产物 hosts/web-console/dist/index.html，请先运行 npm run build:app');
          }
        }
      }
      if(previewOnly)rawHtml=rawHtml.replace('多模协同，经纬成章。','隔离体验 · 本地窗口实测，其他平台及目录为示例 · 禁用保存与派发');
      html = rawHtml.replace(/\r\n?/g,'\n');
      supportsCodeExchange = html.includes('/api/auth/exchange');
      policy = pagePolicy(html);
      const dynamic=Number(port)===0;
      if(!dynamic&&BAD_PORTS.has(Number(port)))throw Error('指定端口被 Fetch 禁用');
      for(let attempt=0;attempt<8;attempt++){
        await new Promise((ok,no) => { server.once('error',no); server.listen(port,host,()=>{server.off('error',no);ok();}); });
        if(!BAD_PORTS.has(server.address().port))return this.url;
        await new Promise((ok,no)=>server.close(e=>e?no(e):ok()));
      }
      throw Error('未能为 Web 控制台分配 Fetch 可用端口');
    },
    async stop() {
      stopped=true;discard(trial);
      launchCodes.clear(); sessionGrants.clear(); surfaces.clear(); releaseRoutes.clear();
      if (server.listening) {
        server.closeIdleConnections?.();
        await new Promise((ok,no)=>{
          const killer = setTimeout(()=>server.closeAllConnections?.(),1500);
          killer.unref?.();
          server.close(e=>{clearTimeout(killer); e ? no(e) : ok();});
        });
      }
      if (!runtime && rt?.adapters.codex.connection) (await rt.adapters.codex.connection.catch(()=>null))?.close();
    }
  };
}
