/* Classic-script DSH client module entry. */
(function () {
  var warpVersion = globalThis.WARP_VERSION || '0.1.0';
  function isSafeLocalConsoleUrl(url) {
    if (typeof url !== 'string') return false;
    try { var u = new URL(url); return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && !u.username && !u.password; } catch (_) { return false; }
  }
  function mountWarpFloat(opts) {
    var doc = (opts && opts.doc) || document, root = (opts && opts.root) || doc.body;
    var launchUrl = (opts && opts.launchUrl) || '/warp-console/launch', fetchImpl = (opts && opts.fetchImpl) || fetch, openExternal = opts && opts.openExternal;
    var el = function (tag, text) { var n = doc.createElement(tag); if (text) n.textContent = text; if (tag === 'button') n.type = 'button'; return n; };
    var title = '经纬 · Merid', container = el('div'), capsule = el('button', title), panel = el('section');
    var header = el('header'), separate = el('button', '独立窗口'), hide = el('button', '收起'), status = el('p'), frame = el('iframe');
    container.id = 'warp-dsh-float';
    Object.assign(container.style, { position: 'fixed', top: '56px', right: '16px', zIndex: '2147483646', textAlign: 'right', WebkitAppRegion:'no-drag' });
    Object.assign(capsule.style, { borderRadius: '999px', padding: '6px 14px', color:'CanvasText', background:'Canvas', border:'1px solid GrayText', cursor:'pointer' });
    Object.assign(panel.style, { background: 'Canvas', color: 'CanvasText', padding: '8px', textAlign: 'left', border: '1px solid' });
    Object.assign(frame.style, { width: 'min(86vw, 900px)', height: '72vh', border: '0' });
    var retry = el('button','重新检测'), dot = el('span'), label = el('span',title);
    container.setAttribute('data-warp-version',warpVersion);
    capsule.textContent = '';
    capsule.append(dot,label);
    Object.assign(capsule.style,{borderRadius:'999px',display:'inline-flex',boxSizing:'border-box',height:'30px',alignItems:'center',
      justifyContent:'center',gap:'7px',whiteSpace:'nowrap',font:'500 13px system-ui, sans-serif',
      padding:'0 8px',borderColor:'color-mix(in srgb, CanvasText 16%, Canvas)',background:'color-mix(in srgb, #3579ee 3%, Canvas)'});
    Object.assign(dot.style,{borderRadius:'50%',width:'7px',height:'7px',background:'#3579ee',flex:'none'});
    Object.assign(panel.style,{position:'fixed',right:'16px',top:'90px',maxWidth:'calc(100vw - 24px)',maxHeight:'calc(100vh - 104px)',
      overflow:'auto',borderRadius:'12px',padding:'14px',borderColor:'color-mix(in srgb, CanvasText 16%, Canvas)',boxShadow:'0 6px 22px #0001'});
    Object.assign(header.style,{display:'flex',alignItems:'center',gap:'12px'});
    Object.assign(status.style,{margin:'10px 0',fontSize:'13px'});
    [separate,hide,retry].forEach(function (b) { Object.assign(b.style,{cursor:'pointer',padding:'5px 9px',borderRadius:'7px',border:'1px solid #8895a655'}); });
    retry.hidden = true;
    capsule.setAttribute('aria-expanded', 'false'); status.setAttribute('role', 'status');
    frame.title = title; frame.referrerPolicy = 'no-referrer'; frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    header.append(el('strong', title), separate, hide); panel.append(header, status, frame, retry); container.append(capsule, panel); root.append(container);
    panel.hidden = frame.hidden = true;
    var desktop = Boolean(doc.defaultView && doc.defaultView.location && doc.defaultView.location.protocol === 'dsh-app:');
    var busy = false;
    var generation = 0, mounted = true, failed = '无法启动本机控制台。请重试“独立窗口”，或从 Merid 打开工作台。';
    async function freshLaunch() {
      var options = {method:'POST', headers:{'X-Warp-Dsh-Client':desktop ? 'desktop' : '1'}};
      if (opts && opts.canOpen && typeof AbortSignal.timeout === 'function') options.signal = AbortSignal.timeout(15000);
      var res = await fetchImpl(launchUrl, options);
      if (res.ok === false) throw Error('launch failed');
      var data = await res.json();
      if (desktop && data && data.opened === true) return {opened:true};
      if (desktop && opts && opts.canOpen) throw Error('missing desktop acknowledgement');
      if (!isSafeLocalConsoleUrl(data && data.url)) throw Error('unsafe URL');
      return { url: data.url, preferExternal: Boolean(data.preferExternal) };
    }
    async function open() {
      if (!mounted || busy) return;
      if (opts && opts.canOpen && !opts.canOpen()) {
        panel.hidden = false;
        capsule.setAttribute('aria-expanded','true');
        status.textContent = capsule.title; return;
      }
      if (opts && opts.keepMounted && frame.hasAttribute('src')) {
        panel.hidden = frame.hidden = false;
        capsule.setAttribute('aria-expanded', 'true');
        return;
      }
      busy = capsule.disabled = separate.disabled = true;
      var cur = ++generation; panel.hidden = false; capsule.setAttribute('aria-expanded', 'true'); status.textContent = '正在启动…';
      try {
        var r = await freshLaunch(); if (cur !== generation) return;
        if (r.opened) { status.textContent = '已在独立窗口打开经纬工作台。'; return; }
        if (r.preferExternal) {
          frame.hidden = true; frame.removeAttribute('src');
          if (openExternal) { await openExternal(r.url); status.textContent = '已在独立窗口打开经纬工作台。'; }
          else status.textContent = 'DSH 桌面端请点击“独立窗口”打开经纬工作台。';
          return;
        }
        frame.src = r.url; frame.hidden = false; status.textContent = '若浮窗未显示，请选择“独立窗口”。';
      } catch (_) {
        if (cur === generation) status.textContent = failed;
        if (mounted && opts && opts.failed) opts.failed();
      } finally { busy = capsule.disabled = separate.disabled = false; }
    }
    function close() {
      generation++; panel.hidden = frame.hidden = true;
      if (!opts || !opts.keepMounted) frame.removeAttribute('src');
      capsule.setAttribute('aria-expanded', 'false');
    }
    async function separateWindow() {
      if (!mounted || busy || (opts && opts.canOpen && !opts.canOpen())) return;
      busy = capsule.disabled = separate.disabled = true;
      var popup;
      try {
        if (!openExternal && !desktop && doc.defaultView) { popup = doc.defaultView.open('about:blank', '_blank'); if (popup) popup.opener = null; }
        var r = await freshLaunch(); if (!mounted) { if (popup) popup.close(); return; }
        if (r.opened) { status.textContent = '已在独立窗口打开经纬工作台。'; return; }
        if (openExternal) await openExternal(r.url);
        else if (popup) popup.location.replace(r.url);
        else if (doc.defaultView) { doc.defaultView.open(r.url, '_blank', 'noopener,noreferrer'); }
      } catch (_) { if (popup) popup.close(); status.textContent = failed; }
      finally { busy = capsule.disabled = separate.disabled = false; }
    }
    capsule.addEventListener('click', function () { if (panel.hidden) open(); else close(); });
    container.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) { close(); capsule.focus(); }
    });
    hide.addEventListener('click', close); separate.addEventListener('click', separateWindow);
    return { container: container, panel:panel, frame:frame, desktop:desktop, button:capsule, label:label, dot:dot, retry:retry, status:status, separate:separate, open: open, close: close, unmount: function () { mounted = false; close(); frame.removeAttribute('src'); container.remove(); } };
  }
  function desktopEntry(ctx, React) {
    // The host owns the composer and tab lifecycle. No absolute-position layer
    // and no launch URL in tab history or navigation parameters.
    var legacy = window[Symbol.for('warp.dsh.active')];
    if (typeof legacy === 'function') legacy();
    var h = React.createElement, name = 'dsh-plugin-warp-console', kind = 'warp-console';
    var live = true, timer, checking, sidebar, listeners = new Set();
    var state = {phase:'checking',hint:'正在检测经纬'};
    function publish(phase, hint) {
      if (!live) return;
      state = {phase:phase,hint:hint};
      listeners.forEach(function (notify) { notify(); });
    }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
    function snapshot() { return state; }
    async function request(method, signal) {
      var res = await fetch('/warp-console/launch', {method:method, signal:signal, cache:'no-store',
        redirect:'error', headers:{'X-Warp-Dsh-Client':'sidebar'}});
      if (!res.ok) throw Object.assign(Error('经纬连接失败（' + res.status + '）'),{status:res.status});
      return res.json();
    }
    async function check(left) {
      if (!live || checking) return;
      clearTimeout(timer);
      var abort = checking = new AbortController();
      var timeout = setTimeout(function () { abort.abort(); },6000);
      publish('checking','正在检测经纬');
      try {
        var result = await request('GET',abort.signal);
        if (result.enabled === false) return publish('disabled','已禁用');
        if (result.enabled !== true) throw Error();
        if (result.sidebar !== true) return publish('error','请在空闲时重载经纬以启用侧栏，点击重新检测');
        publish('ready','在右侧栏打开经纬工作台');
      } catch (e) {
        publish('error',(e.status ? e.message : '经纬暂时无法连接') + '，点击重新检测');
        if (live && left && (!e.status || e.status >= 500)) timer = setTimeout(function () { check(left-1); },left===2?2000:5000);
      } finally { clearTimeout(timeout); checking = null; }
    }
    function Capsule() {
      var ref = React.useRef(null);
      var compact = React.useState(false);
      React.useLayoutEffect(function () {
        var card = ref.current?.closest('[data-composer-card]');
        if (!card) return;
        var resize = new ResizeObserver(function (items) { compact[1](items[0].contentRect.width < 480); });
        resize.observe(card);
        return function () { resize.disconnect(); };
      },[]);
      var s = React.useSyncExternalStore(subscribe,snapshot);
      if (s.phase === 'disabled') return null;
      function show() {
        if (!live || s.phase === 'checking') return;
        if (s.phase === 'error') return check(2);
        try {
          if (!sidebar) throw Error();
          sidebar.openContent(kind,{}, {key:'workbench',destination:'sidebar'});
        } catch (_) { publish('error','右侧栏尚未就绪，点击重新检测'); }
      }
      return h('button', {type:'button',ref:ref,'data-warp-composer':warpVersion,'aria-label':'经纬 · Merid，'+s.hint,
        title:s.hint,onClick:show, onMouseDown:function (e) { e.preventDefault(); },
        style:{display:'inline-flex',alignItems:'center',gap:6,padding:'0 9px',height:26,flex:'none',
          borderRadius:16,border:'1px solid color-mix(in srgb, currentColor 16%, transparent)',
          color:'inherit',background:'color-mix(in srgb, #3579ee 4%, transparent)',fontSize:12,whiteSpace:'nowrap',cursor:'pointer'}},
        h('span',{'aria-hidden':true,style:{height:6,width:6,borderRadius:'50%',background:s.phase==='ready'?'#3579ee':s.phase==='error'?'#d48516':'#929baa'}}),
        compact[0] ? '经纬' : '经纬 · Merid');
    }
    function Workbench() {
      var pair = React.useState(null), result = pair[0], update = pair[1];
      var attempt = React.useState(0);
      React.useEffect(function () {
        var abort = new AbortController(), closed = false;
        var timeout = setTimeout(function () { abort.abort(); },15000);
        Promise.resolve().then(async function () {
          if (closed || !live) return;
          var data = await request('POST',abort.signal);
          if (!isSafeLocalConsoleUrl(data.url) || data.preferExternal) throw Error();
          var url = new URL(data.url);
          if (url.hostname !== '127.0.0.1' || url.pathname !== '/' || !url.searchParams.get('code') ||
              url.hash || Array.from(url.searchParams).length !== 1) throw Error();
          if (!closed && live) update({url:data.url});
        }).catch(function (e) {
          if (!closed && live) update({error:e.status ? e.message : '工作台加载失败'});
        }).finally(function () { clearTimeout(timeout); });
        return function () { closed=true;clearTimeout(timeout);abort.abort(); };
      },[attempt[0]]);
      return h('div',{'data-warp-sidebar':'',style:{height:'100%',width:'100%',minHeight:0,display:'flex',flexDirection:'column'}},
        !result ? h('p',{role:'status'},'正在加载经纬…') :
        result.error ? h('div',{role:'alert'},result.error,h('button',{type:'button',onClick:function () { update(null);attempt[1](attempt[0]+1); }},'重新加载')) :
        h('iframe',{title:'经纬工作台',referrerPolicy:'no-referrer',sandbox:'allow-scripts allow-same-origin allow-forms',
          src:result.url,style:{width:'100%',height:'100%',border:0,flex:1,minHeight:0}}));
    }
    ctx.effect(function () { return function () {
      live=false;clearTimeout(timer);if(checking)checking.abort();listeners.clear();
    }; });
    ctx.inject(['slots','sidebarRightTabs','sidebarRight'],function (sub) {
      sub.effect(function () { return sub.sidebarRightTabs.register({id:name,kind:kind,keepMounted:true,title:function () { return '经纬'; }}); });
      sub.effect(function () { return sub.slots.inject('sidebar.right.pane.tab',function () {
        return sub.slots.register({name:'sidebar.right.pane.tab',key:name},Workbench);
      }); });
      sub.effect(function () { return sub.slots.inject('conversation.input.right',function () {
        return sub.slots.register({name:'conversation.input.right',id:name,order:90},Capsule);
      }); });
      sidebar=sub.sidebarRight;
      sub.effect(function () { return function () { sidebar=null; }; });
    });
    check(2);
  }


  // Keep the drawer in the document body so moving the header cannot reload its iframe.
  function activate(ctx) {
    var key = Symbol.for('warp.dsh.active');
    if (typeof window[key] === 'function') window[key]();
    var ui, observer, resize, slot, row, handle, retryTimer, request, stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (window[key] === stop) delete window[key];
      clearTimeout(retryTimer);
      if (request) request.abort();
      if (observer) observer.disconnect();
      if (resize) resize.disconnect();
      if (handle) cancelAnimationFrame(handle);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('DOMContentLoaded', start);
      if (slot) slot.remove();
      if (ui) ui.unmount();
    }
    window[key] = stop;
    if (ctx && typeof ctx.effect === 'function') ctx.effect(function () { return stop; });
    else if (ctx && typeof ctx.on === 'function') ctx.on('dispose', stop);
    var state = 'checking', lastCheck = 0;
    function schedule() {
      if (!stopped && !handle) handle = requestAnimationFrame(place);
    }
    function place() {
      handle = null;
      if (stopped || !document.body) return;
      var box = ui.container;
      if (!box.isConnected) document.body.append(box);
      var corner = document.querySelector('[data-conversation-header-corner]');
      if (corner && corner.querySelector('button') && corner.parentElement.getClientRects().length) {
        if (slot.parentNode !== corner) corner.prepend(slot);
      } else if (slot.parentNode) slot.remove();
      var nextRow = slot.parentNode && corner.parentElement;
      if (nextRow !== row) {
        if (row) resize.unobserve(row);
        if (nextRow) resize.observe(nextRow);
        row = nextRow;
      }
      var compact = window.innerWidth < 760 || (row && row.clientWidth < 480);
      slot.style.width = compact ? '69px' : '124px';
      var caption = compact ? '经纬' : '经纬 · Merid';
      if (ui.label.textContent !== caption) ui.label.textContent = caption;
      var r = slot.getBoundingClientRect();
      var header = document.querySelector('[data-conversation-header-leading]')?.parentElement;
      var top = header ? header.getBoundingClientRect().top + 10 : (ui.desktop ? 50 : 10);
      var right = 46;
      if (r.width && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0) {
        top = r.top;
        right = window.innerWidth - r.right + 6;
      }
      box.style.top = Math.max(0,top) + 'px';
      box.style.right = Math.max(8,right) + 'px';
      ui.button.style.width = compact ? '63px' : '118px';
      var panelWidth = Math.min(900,Math.ceil(window.innerWidth * 0.86)) + 32;
      ui.panel.style.boxSizing = 'border-box';
      ui.panel.style.right = Math.max(8,Math.min(right,window.innerWidth-panelWidth-10)) + 'px';
      ui.panel.style.top = Math.max(34,top+36) + 'px';
    }
    function paint(next, message) {
      state = next;
      ui.container.setAttribute('data-warp-state', next);
      ui.dot.style.background = next === 'ready' ? '#3579ee' : next === 'checking' ? '#8d9bb3' : '#d48516';
      ui.button.title = message || (next === 'ready' ? '打开经纬工作台' : '正在检测经纬连接');
      ui.button.setAttribute('aria-label', '经纬 · Merid，' + ui.button.title);
      ui.retry.hidden = next !== 'error';
      ui.separate.hidden = ui.desktop || next !== 'ready';
      if (!ui.panel.hidden && ui.frame.hidden) ui.status.textContent = ui.button.title;
    }
    function onFocus() {
      if (state === 'error' && Date.now() - lastCheck > 15000 && !retryTimer && transient) probe(1);
    }
    var transient = false;
    async function probe(left) {
      if (stopped || request) return;
      clearTimeout(retryTimer); retryTimer = null;
      var controller = request = new AbortController();
      var timer = setTimeout(function () { controller.abort(); }, 6000);
      lastCheck = Date.now();
      paint('checking');
      var code = 0;
      try {
        var res = await fetch('/warp-console/launch', {method:'GET', cache:'no-store', signal:controller.signal,
          headers:{'X-Warp-Dsh-Client': ui.desktop ? 'desktop' : '1'}});
        code = res.status;
        if (!res.ok) throw Error();
        var data = await res.json();
        if (stopped) return;
        if (data && data.enabled === false) { stop(); return; }
        if (!data || data.enabled !== true) throw Error();
        paint('ready');
        if (!ui.panel.hidden && ui.frame.hidden) ui.close();
      } catch (_) {
        if (stopped) return;
        if (controller.signal.aborted) code = 0;
        transient = !code || code >= 500;
        var reason = code === 403 || code === 401 ? '请检查 DSH 会话权限' :
          code === 404 ? '未找到经纬服务，请检查插件版本' :
          code === 200 ? '服务响应格式不兼容' : '暂时无法连接经纬';
        paint('error',reason + (code ? '（' + code + '）' : '，请稍后重试'));
        if (transient && left > 0) retryTimer = setTimeout(function () { probe(left-1); }, left === 2 ? 2000 : 5000);
      } finally {
        clearTimeout(timer); request = null;
      }
    }
    function start() {
      if (stopped || ui) return;
      // Only remove the previous release's own orphan after a hot reload.
      var previous = document.getElementById('warp-dsh-float');
      if (previous && previous.parentNode === document.body) previous.remove();
      ui = mountWarpFloat({keepMounted:true, canOpen:function () { return state === 'ready'; },
        failed:function () { transient = false; paint('error', '未确认打开，请先查看已有窗口，再重新检测'); }});
      slot = document.createElement('span');
      slot.setAttribute('aria-hidden','true');
      Object.assign(slot.style,{display:'block',flex:'none',height:'30px',pointerEvents:'none'});
      ui.retry.addEventListener('click',function () { probe(2); });
      observer = new MutationObserver(schedule);
      observer.observe(document.documentElement,{subtree:true,childList:true});
      resize = new ResizeObserver(schedule);
      resize.observe(slot);
      window.addEventListener('resize',schedule);
      window.addEventListener('focus',onFocus);
      place(); probe(2);
    }
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded',start,{once:true});
  }
  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({ id: 'dsh-plugin-warp-console', factory: function (require) {
      function apply(ctx) {
        if (window.location?.protocol === 'dsh-app:') return desktopEntry(ctx,require('react'));
        return activate(ctx);
      }
      var m = { default: apply, apply: apply, activate: apply, mountWarpFloat: mountWarpFloat, isSafeLocalConsoleUrl: isSafeLocalConsoleUrl }; Object.defineProperty(m, '__esModule', { value: true }); return m; } });
  }
})();
