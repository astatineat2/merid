import { fileURLToPath } from 'node:url';

export const name = 'warp-console', experimental = true, LAUNCH_PATH = '/warp-console/launch';
export const inject = [];
const getSvc = (ctx, key) => { try { return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]; } catch { return undefined; } };

async function checkCaller(req, connection, peer) {
  // DSH 0.3 passes the admitted PeerScope to authenticated routes. Only
  // older carriers need a separate admission through the connection.
  if (peer !== undefined) {
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted)
      throw Object.assign(Error('需要有效的 DSH 所有者会话'), {status: 403});
  } else if (typeof connection?.admit === 'function') {
    let admission;
    // DSH upgrades may change the admission internals; degrade with a clear status instead of a bare 500.
    try { admission = await connection.admit(req); }
    catch { throw Object.assign(Error('当前 DSH 版本的会话认证接口不兼容，Merid 浮窗已停用；请从经纬打开独立窗口'), {status: 503, incompatible: true}); }
    if (!admission || 'rejection' in admission) throw Object.assign(Error('未通过 DSH 会话认证'), {status: admission?.rejection ?? 401});
    if (admission.peer?.principal?.kind !== 'owner') throw Object.assign(Error('仅允许 DSH 所有者会话启动经纬工作台'), {status: 403});
  } else throw Object.assign(Error('缺少 DSH 会话认证服务，已拒绝签发启动码'), {status: 503});
  const {headers = {}, socket = {}} = req, host = headers.host, origin = headers.origin;
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(socket?.remoteAddress)) throw Object.assign(Error('仅允许本机回环请求'), {status: 403});
  if (typeof host !== 'string' || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(host)) throw Object.assign(Error('仅允许本机 Host 请求'), {status: 403});
  if (headers['x-warp-dsh-client'] === 'sidebar') {
    if (origin && origin !== 'dsh-app://app') throw Object.assign(Error('需要 DSH 桌面来源'),{status:403});
    return {frameOrigin:'dsh-app://app', preferExternal:false, entry:'desktop'};
  }
  const desktop = headers['x-warp-dsh-client'] === 'desktop';
  if (!origin || origin === 'dsh-app://app') return {frameOrigin: undefined, preferExternal: true,entry:origin||desktop?'desktop':'unknown'};
  if (desktop && origin === 'http://' + host) return {preferExternal:true,entry:'desktop'};
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin) && new URL(origin).host === host) return {frameOrigin: origin, preferExternal: false,entry:'drawer'};
  if (/^http:\/\/localhost(?::\d+)?$/.test(origin) && new URL(origin).host === host) return {frameOrigin: undefined, preferExternal: true,entry:'drawer'};
  throw Object.assign(Error('仅允许本机 HTTP 或 DSH Desktop 同源请求'), {status: 403});
}

// Cordis runs apply() as an effect: anything returned other than a disposer/promise/iterator throws "Invalid effect".
// Cleanup is registered through ctx.effect / ctx.on('dispose') below, so apply returns nothing.
export function apply(ctx, config = {}) {
  createWarpConsole(ctx, config);
  if (config.enabled === false || config.mcp === false || typeof ctx.inject !== 'function') return;
  ctx.inject(['mcpManager'], sub => {
    const manager = sub.mcpManager;
    const id = 'codex-dual-bridge';
    // Registrations share the user's server namespace. Do not replace
    // existing entries, including a deliberately disabled one.
    if (manager.list().some(row => row.name === id)) return;
    const server = fileURLToPath(new URL('../mcp-server.mjs', import.meta.url));
    manager.register(id, {transport:'stdio', command:'node', args:[server]});
  });
}

// Control handle for embedders and tests.
export function createWarpConsole(ctx, config = {}) {
  const enabled = config.enabled !== false, webServer = getSvc(ctx, 'webServer'), connection = getSvc(ctx, 'connection');
  const consoleSvc = getSvc(ctx, 'console'), legacyServer = getSvc(ctx, 'server');
  let canInject = false; try { canInject = typeof ctx?.inject === 'function'; } catch {}
  const hasAuth = typeof connection?.admit === 'function';
  // DSH 0.2.2 WebServer hands exact routes straight to handler(req,res) without pre-authentication, so the
  // handler admits the caller itself through connection.admit.
  const hasLegacyRoutes = typeof legacyServer?.post === 'function' && typeof legacyServer?.get === 'function';
  const hasWebServer = typeof webServer?.register === 'function' && hasAuth, hasLegacy = hasLegacyRoutes && hasAuth;
  const hasConsole = typeof consoleSvc?.addEntry === 'function', drawer = hasWebServer || (hasConsole && hasLegacy);
  // Self-check of the host API surface this plugin relies on; reported once instead of failing silently.
  const missing = [...(typeof webServer?.register === 'function' || typeof legacyServer?.post === 'function' || canInject ? [] : ['webServer.register']),
    ...(hasAuth || canInject ? [] : ['connection.admit']),
    ...(typeof webServer?.register !== 'function' && typeof legacyServer?.post === 'function' && typeof legacyServer?.get !== 'function' ? ['server.get'] : [])];
  let warned = false;
  const warn = message => { if (warned) return; warned = true; try { (typeof ctx?.logger === 'function' ? ctx.logger('warp-console') : console).warn(message); } catch {} };
  if (enabled && missing.length) warn(`Merid 浮窗未挂载：当前 DSH 缺少 ${missing.join('、')}，请从经纬打开独立窗口`);
  // Desktop and drawer have independent lifetimes and separate view guards.
  const servers=new Map();
  let disposed = false, stopping;
  async function start() {
    let factory = config.createServer;
    // The plugin is linked from the WARP checkout; it cannot run as a standalone npm package.
    if (!factory) try { factory = (await import('../web-console/server.mjs')).createConsoleServer; }
    catch { throw Error('找不到经纬控制台模块：Merid 浮窗需从经纬仓库目录链接安装，不能单独发布'); }
    const server = await factory({ hostName:'dsh' });
    try {
      const url = new URL((await server.start()) ?? server.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || server.supportsCodeExchange === false) throw Error('需要支持一次性启动码的本机控制台');
      return { server, origin:url.origin };
    } catch (error) { await server.stop(); throw error; }
  }
  async function issue(frameOrigin, preferExternal = false,entry='unknown') {
    if (!enabled || disposed) throw Error('Merid 浮窗已停用');
    const slot=entry==='desktop'?'desktop':'drawer';
    if(!servers.has(slot))servers.set(slot,start().catch(error=>{servers.delete(slot);throw error}));
    const {server, origin} = await servers.get(slot);
    if (disposed) throw Error('Merid 浮窗已停用');
    const url = new URL('/', origin), code = server.issueLaunchCode(frameOrigin,entry);
    if (typeof code !== 'string' || !code || code === server.token) throw Error('无效的一次性启动码');
    url.searchParams.set('code', code);
    return preferExternal ? {url:url.href, preferExternal:true} : {url:url.href};
  }
  function dispose() { disposed = true; return stopping ??= Promise.all([...servers.values()].map(p=>p.then(s=>s.server.stop(),()=>{}))); }
  let opening;
  async function desktopLaunch() {
    // Only open a locally issued address. Never take a URL from the client.
    const {launchConsoleWindow} = await import('../web-console/launcher.mjs');
    const {url} = await issue(undefined,true,'desktop');
    const launch = config.openWindow ?? launchConsoleWindow;
    if (!(await launch(url))?.launched) throw Error('无法打开独立窗口');
    return {opened:true};
  }
  const mountWebRoute = (sub, ws, conn) => {
    const reg = () => ws.register({
      kind: 'exact', path: LAUNCH_PATH, auth: 'required',
      handler: async (req, res, peer) => {
        const send = (s, b) => { res.writeHead(s, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(b)); };
        if (req.method !== 'POST' && req.method !== 'GET') { send(405, {error:'仅支持 GET/POST'}); return; }
        try {
          const {frameOrigin, preferExternal,entry} = await checkCaller(req, conn, peer);
          if (req.method === 'GET') { send(200, {enabled: enabled && !disposed, ...(req.headers?.['x-warp-dsh-client']==='sidebar'?{sidebar:true}:{})}); return; }
          if (entry === 'desktop' && req.headers?.['x-warp-dsh-client'] === 'desktop') {
            opening ??= desktopLaunch().finally(()=>{opening=undefined});
            send(200,await opening);return;
          }
          send(200, await issue(frameOrigin, preferExternal,entry));
        } catch (err) { if (err.incompatible) warn(err.message); send(err.status ?? 500, {error: err.message}); }
      },
    });
    if (typeof sub?.effect === 'function') sub.effect(reg); else reg();
  };
  const clientEntry = fileURLToPath(new URL('./client.js', import.meta.url));
  let entryAdded = false;
  const addClient = svc => { if (enabled && !entryAdded && typeof svc?.addEntry === 'function') { entryAdded = true; svc.addEntry(clientEntry); } };
  // Prefer ctx.inject even when both services are already up: the route then re-mounts whenever DSH
  // reloads webServer or connection, instead of holding a disposed connection forever.
  if (canInject && !hasLegacy) {
    ctx.inject(['webServer', 'connection'], sub => {
      const ws = getSvc(sub, 'webServer'), conn = getSvc(sub, 'connection');
      if (typeof ws?.register === 'function' && typeof conn?.admit === 'function') {
        addClient(getSvc(sub, 'console') ?? consoleSvc);
        mountWebRoute(sub, ws, conn);
      }
    });
  } else if (hasWebServer) {
    addClient(consoleSvc);
    mountWebRoute(ctx, webServer, connection);
  } else if (hasLegacy) {
    addClient(consoleSvc);
    legacyServer.get(LAUNCH_PATH, async http => {
      await checkCaller(http.req ?? {}, connection);
      http.set?.('Cache-Control','no-store');
      return http.body = {enabled: enabled && !disposed};
    });
    if (enabled) legacyServer.post(LAUNCH_PATH, async http => {
      const {frameOrigin, preferExternal,entry} = await checkCaller(http.req ?? {}, connection);
      http.set?.('Cache-Control','no-store');
      return http.body = await issue(frameOrigin, preferExternal,entry);
    });
  }
  if (typeof ctx?.effect === 'function') ctx.effect(() => () => { void dispose(); });
  else ctx?.on?.('dispose', dispose);
  return { enabled, experimental, mode:drawer ? 'float_drawer' : 'fallback_window', missing, launch:() => issue(), dispose };
}
