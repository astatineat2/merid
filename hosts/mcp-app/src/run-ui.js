// Zero-dependency, DOM-safe live workflow run banner, step inspector, and 03 run history replay.
import {copyTextWithFallback, emptyState, fmtDuration, fmtTime} from './ui.js';
import {executionSummary} from './launch.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function handoff(run,api) {
  const c = (run && run.controller) || {}, active = !!run && (run.status === "running" || run.status === "blocked"), validId = !!run && typeof run.runId === "string" && UUID_RE.test(run.runId);
  const root = el("div", "insp-callout handoff");
  const state = c.state === "pending" ? (active ? "待领取" : "未领取，已结束") : c.state === "claimed" ? "已领取" : "未知";
  root.appendChild(el("div", "", "领取状态：" + state));
  if (c.state === "claimed") root.appendChild(el("div", "", "领取时间：" + fmtTime(c.claimedAt)));
  if (validId) root.appendChild(el("div", "", "运行编号：" + run.runId));
  if (!active || !validId || !["pending","claimed"].includes(c.state)) return root;
  root.dataset.handoffId = run.runId;
  const msg = `请用经纬安装目录下的 scripts/controller.mjs inspect ${run.runId} 核对当前状态、会话和项目。仅在仍待领取时领取并按确认的分工执行。已领取则查原任务，已结束则只读。禁止重复派发，未确认的派活先问我。`;
  const btn = el("button", "ghost", "复制给主控"); btn.type = "button";
  btn.addEventListener("click", async () => {
    if(await copyTextWithFallback(msg,{api,title:'复制给主控'}))btn.textContent='已复制，请粘贴到主控会话';
  });
  root.appendChild(btn); return root;
}
export function cost(s) {
  const o = s && s.observation;
  const ok = !!o && s.jobId != null && s.jobId !== "" && s.jobId === o.jobId && Number.isSafeInteger(o.estimate) && o.estimate >= 0;
  return ok ? "预估费用：$" + (o.estimate / 1e6).toFixed(6) : "预估费用：未知";
}

export const STATUS_META = {
  awaiting: { glyph: '○', text: '待领取', cls: 'st-pending' },
  pending: { glyph: '○', text: '待执行', cls: 'st-pending' },
  running: { glyph: '●', text: '进行中', cls: 'st-running' },
  succeeded: { glyph: '✓', text: '已完成', cls: 'st-ok' },
  degraded: { glyph: '✓', text: '降级完成', cls: 'st-degraded' },
  blocked: { glyph: '⏸', text: '等你确认', cls: 'st-blocked' },
  skipped: { glyph: '—', text: '已跳过', cls: 'st-skipped' },
  failed: { glyph: '✕', text: '失败', cls: 'st-fail' },
  stale: { glyph: '⚠', text: '失联/超时', cls: 'st-stale' },
  cancelled: { glyph: '⊘', text: '已取消', cls: 'st-skipped' },
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function effectiveStatus(item) {
  if (!item) return 'pending';
  if (item.controller?.state === 'pending' && item.status==='running') return 'awaiting';
  return item.derivedStatus === 'stale' || item.stale ? 'stale' : (item.status || 'pending');
}

export function controllerLabel(run) {
  if (!run.controller) return '工作台只登记本次运行，实际派活回到宿主由主控发起。';
  if (!['running','blocked'].includes(run.status))
    return run.controller.state==='claimed'?'已结束，主控曾领取。':'已结束，未领取。';
  return run.controller.state==='claimed'?'主控已领取，请在监控页查看结果。':'在监控页展开工作流历史，复制给主控领取。';
}

export function statusTag(status) {
  const m = STATUS_META[status] ?? STATUS_META.pending;
  return el('span', `run-pill ${m.cls}`, `${m.glyph} ${m.text}`);
}

export function stepDurationMs(step, now = Date.now()) {
  if (!step?.startedAt) return null;
  const end = step.finishedAt ?? now;
  return Math.max(0, end - step.startedAt);
}

function execLine(exec, run) {
  return [
    `本次模式 ${exec.mode}`,
    exec.trust ? `自主权 ${exec.trust}` : '',
    `目标项目 ${exec.project || run.repoPath || '未记录'}`,
    exec.desktopProjectId ? `桌面项目 ${exec.desktopProjectId}` : '',
    exec.where,
  ].filter(Boolean).join(' · ');
}

export function paintRunBanner(container, run, { designMode = false, onToggleDesign } = {}) {
  if (!container) return;
  if (!run) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  const st = effectiveStatus(run);
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const activeSteps = steps.filter(s => s.status !== 'skipped');
  const doneCount = activeSteps.filter(s => ['succeeded', 'degraded'].includes(s.status)).length;
  const since = run.controller ? run.controller.claimedAt : run.startedAt;
  const elapsed = since ? Math.max(0, (run.finishedAt ?? Date.now()) - since) : null;

  container.hidden = false;
  container.className = `run-banner ${STATUS_META[st]?.cls ?? 'st-pending'}${designMode ? ' compact' : ''}`;
  const info = el('div', 'run-banner-info');
  const head = el('div', 'run-banner-head');
  head.append(statusTag(st), el('strong', 'run-banner-goal', run.goal || '当前工作流运行'));
  const metaParts = [
    `进度 ${doneCount}/${activeSteps.length || steps.length}`,
    run.preset ? `阵型 ${run.preset}` : '',
    elapsed != null ? `已耗时 ${fmtDuration(elapsed)}` : '',
    run.degraded ? '含降级节点' : '',
    designMode ? '当前为蓝图设计态' : '点击任意节点查看实时详情',
  ].filter(Boolean);
  info.append(head, el('small', 'run-banner-meta', metaParts.join(' · ')));
  const exec = executionSummary(run.execution);
  if (exec) {
    info.append(el('small', 'run-banner-exec', execLine(exec, run)));
    info.append(el('small', 'run-banner-meta', controllerLabel(run)));
  }

  const actions = el('div', 'run-banner-actions');
  const toggleBtn = el('button', designMode ? 'primary' : 'ghost', designMode ? '回到运行态' : '切换设计态');
  toggleBtn.type = 'button';
  toggleBtn.onclick = () => onToggleDesign?.(!designMode);
  actions.append(toggleBtn);
  container.replaceChildren(info, actions);
}

export function paintStepInspector(panel, step, run, {
  canEditBlueprint = false,
  onEditBlueprint,
  onSendCmd,
  onCancelJob,
  onClose,
} = {}) {
  panel.replaceChildren();
  if (!step || !run) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const st = effectiveStatus(step);
  const head = el('div', 'insp-head');
  const titleWrap = el('div', 'insp-title');
  titleWrap.append(el('h3', '', step.title || step.nodeId), statusTag(st));
  if (step.dynamic) titleWrap.append(el('span', 'mp-mini-badge', '动态追加'));
  const headActions = el('div', 'insp-head-actions');
  if (canEditBlueprint) {
    const editLink = el('button', 'ghost insp-link', '✎ 编辑节点文案');
    editLink.type = 'button';
    editLink.onclick = () => onEditBlueprint?.(step.nodeId);
    headActions.append(editLink);
  }
  const closeBtn = el('button', 'ghost', '收起');
  closeBtn.type = 'button';
  closeBtn.onclick = () => onClose?.();
  headActions.append(closeBtn);
  head.append(titleWrap, headActions);

  const grid = el('div', 'insp-grid');
  const agentName = step.actualAgent || step.agent || '主控';
  const modelText = step.observedModel
    ? `${step.observedModel}（实测）`
    : (step.configuredModel ? `${step.configuredModel}（配置）` : '跟随宿主');
  const dur = stepDurationMs(step);
  const fields = [
    ['节点标识', step.nodeId],
    ['执行代理', agentName],
    ...(step.jobId?[['原任务',step.jobId]]:[]),
    ...(step.roleReceipt?[['审查岗位',step.roleReceipt.advisory?'只读意见':step.roleReceipt.fallback?'备用':'主审'],
      ['代码版本',step.roleReceipt.tree?.slice(0,12)||'待核验'],['计费来源',step.roleReceipt.billing?.source||'未知']]:[]),
    ['使用模型', modelText],
    ['阶段耗时', dur != null ? fmtDuration(dur) : '未开始'],
  ];
  if (step.desktopBinding?.threadId) fields.push(['Codex 桌面 threadId', step.desktopBinding.threadId]);
  for (const [k, v] of fields) {
    const cell = el('div', 'insp-kv');
    cell.append(el('small', '', k), el('strong', '', String(v)));
    grid.append(cell);
  }

  panel.append(head, grid);

  if (step.blockReason) {
    const note = el('div', 'insp-callout warn', `⏸ 等待原因：${step.blockReason === 'ask_question' ? '主控正在聊天框向你提问，回复后将自动继续' : step.blockReason}`);
    panel.append(note);
  }
  if (step.degradedReason) {
    panel.append(el('div', 'insp-callout warn', `⚠ 降级说明：${step.degradedReason}`));
  }
  if (step.error) {
    panel.append(el('div', 'insp-callout err', `✕ 报错详情：${step.error}`));
  }
  if (step.jobId) panel.append(el('small', 'run-hist-note', cost(step)));
  if (step.agentSummary && step.agentSummary!==step.summary) panel.append(el('div','insp-summary',step.agentSummary));
  if (step.summary) {
    panel.append(el('div', 'insp-summary', step.summary));
  }

  const events = Array.isArray(step.events) ? step.events.slice(-5) : [];
  if (events.length) {
    const evBox = el('div', 'insp-events');
    evBox.append(el('small', 'insp-sec-label', `最近执行动态（${events.length}）`));
    const ul = el('ul', 'mini-list');
    for (const ev of events) {
      const li = el('li');
      const tm = el('time', '', fmtTime(ev.at));
      li.append(tm, el('span', '', ev.text || ''));
      ul.append(li);
    }
    evBox.append(ul);
    panel.append(evBox);
  }

  // Read-only + ChatOps shortcut bar (never bypasses Master brain; never interpolates untrusted title text)
  const ops = el('div', 'insp-ops');
  const isRunLive = run.status === 'running' || run.status === 'blocked';
  const safeRunTag = String(run.runId || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 8);
  const safeNodeTag = String(step.nodeId || '').replace(/[^\p{L}\p{N}_.:-]/gu, '').slice(0, 80);
  if (run.controller && step.jobId && isRunLive && ['running','blocked','stale','failed'].includes(st)) {
    ops.append(el('small','run-hist-note','请在主控会话核对原任务 '+step.jobId+'，结果不明时不要重发。'));
  }
  if (onCancelJob && isRunLive && step.jobId && ['running', 'blocked'].includes(step.status) && ['codex', 'claude', 'dsh'].includes(step.actualAgent)) {
    const stopBtn = el('button', 'danger', '一键急停该外部任务');
    stopBtn.type = 'button';
    stopBtn.onclick = async () => {
      stopBtn.disabled = true;
      try { await onCancelJob?.({ agent: step.actualAgent, jobId: step.jobId, runId: run.runId }); }
      finally { stopBtn.disabled = false; }
    };
    ops.append(stopBtn);
  }
  if (!run.controller && isRunLive && st === 'blocked' && step.blockReason !== 'ask_question' && safeNodeTag) {
    const cmd = `确认通过工作流(${safeRunTag})节点 ${safeNodeTag}，请继续推进下一步。`;
    const confirmBtn = el('button', 'primary', '发回聊天框：确认并继续');
    confirmBtn.type = 'button';
    confirmBtn.title = cmd;
    confirmBtn.onclick = () => onSendCmd?.(cmd);
    ops.append(confirmBtn);
  }
  if (!run.controller && isRunLive && (st === 'failed' || st === 'stale') && safeNodeTag) {
    const retryCmd = `请重试工作流(${safeRunTag})节点 ${safeNodeTag}。`;
    const retryBtn = el('button', 'primary', '发回聊天框：重试此步');
    retryBtn.type = 'button';
    retryBtn.title = retryCmd;
    retryBtn.onclick = () => onSendCmd?.(retryCmd);
    const skipCmd = `请跳过工作流(${safeRunTag})节点 ${safeNodeTag} 并继续推进后续步骤。`;
    const skipBtn = el('button', 'ghost', '发回聊天框：跳过此步');
    skipBtn.type = 'button';
    skipBtn.title = skipCmd;
    skipBtn.onclick = () => onSendCmd?.(skipCmd);
    ops.append(retryBtn, skipBtn);
  }
  if (ops.childElementCount) panel.append(ops);
}

export function paintRunHistory(container, runs, { api, selectedRunId = null, onSelect, renderStepExtra } = {}) {
  if (!container) return;
  const focusedRunId = container.contains(document.activeElement) ? document.activeElement?.dataset?.runId : null;
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) {
    container.replaceChildren(emptyState('暂无工作流运行记录', '在对话中确认启动方案并开始执行后，工作流运行轨迹会自动记录在这里供复盘。'));
    return;
  }
  const wrap = el('div', 'run-hist-list');
  for (const r of list) {
    const st = effectiveStatus(r);
    const activeSteps = (r.steps ?? []).filter(s => s.status !== 'skipped');
    const done = activeSteps.filter(s => ['succeeded', 'degraded'].includes(s.status)).length;
    const isOpen = selectedRunId === r.runId;
    const card = el('article', `run-hist-card${isOpen ? ' open' : ''}`);
    const head = el('button', 'run-hist-head');
    head.type = 'button';
    head.dataset.runId = r.runId;
    head.setAttribute('aria-expanded', String(isOpen));
    const main = el('div', 'run-hist-main');
    main.append(el('strong', '', r.goal || '未命名运行'), el('small', '', `${fmtTime(r.startedAt)} · ${done}/${activeSteps.length} 步完成${r.preset ? ' · ' + r.preset : ''}${r.degraded ? ' · 含降级' : ''}`));
    head.append(statusTag(st), main, el('span', 'mp-arrow', isOpen ? '▾' : '›'));
    head.onclick = () => onSelect?.(isOpen ? null : r.runId);
    card.append(head);

    if (isOpen) {
      const detail = el('div', 'run-hist-detail');
      if (r.controller) detail.append(handoff(r,api));
      if (r.summary) detail.append(el('p', 'run-hist-sum', r.summary));
      if (r.error) detail.append(el('div', 'insp-callout err', r.error));
      const ul = el('ul', 'run-hist-steps');
      for (const s of r.steps ?? []) {
        const untouchedSkip = s.status === 'skipped' && !s.dynamic && !s.startedAt && !s.summary && !s.error && !(s.events?.length);
        if (untouchedSkip) continue;
        const sst = effectiveStatus(s);
        const li = el('li');
        const rowTop = el('div', 'run-hist-step-top');
        const mdl = s.observedModel || (s.jobId && s.configuredModel ? '配置 '+s.configuredModel+'（未回报实际型号）' : s.configuredModel || '');
        const dur = stepDurationMs(s, r.finishedAt ?? Date.now());
        rowTop.append(
          statusTag(sst),
          el('strong', '', s.title || s.nodeId),
          el('small', '', [s.actualAgent || s.agent || '主控', mdl, dur != null ? fmtDuration(dur) : ''].filter(Boolean).join(' · ')),
        );
        li.append(rowTop);
        if (s.error) li.append(el('small', 'run-hist-err', s.error));
        if (s.jobId) li.append(el('small', 'run-hist-note', cost(s)));
        if (s.agentSummary && s.agentSummary!==s.summary) li.append(el('small','run-hist-note',s.agentSummary));
        if (s.summary) li.append(el('small', 'run-hist-note', s.summary));
        renderStepExtra?.(li, s, r);
        ul.append(li);
      }
      const exec = executionSummary(r.execution);
      if (exec) detail.append(el('small', 'run-banner-exec', execLine(exec, r)));
      detail.append(ul);
      card.append(detail);
    }
    wrap.append(card);
  }
  container.replaceChildren(wrap);
  if (focusedRunId) {
    for (const btn of container.querySelectorAll('button.run-hist-head')) {
      if (btn.dataset.runId === focusedRunId) { btn.focus(); break; }
    }
  }
}
