// 经纬 5.5.11 工作台：Codex 桌面节点按需核验回执（只读，不接管、不写入、不发送）
const REASONS = {
  request: '请求参数无效',
  binding: '节点绑定与记录不一致',
  project: '项目不匹配',
  history: '未找到对应的桌面会话历史',
  content: '任务或回复内容对不上',
  model: '模型信息缺失或不符',
  changed: '记录已发生变化，请稍后重试',
  unavailable: '无法读取桌面端，请按会话定位信息核对原对话',
  unsupported: '当前环境不支持核验',
  host_required: '当前工作台没有读取权限，请在桌面主控中核对原对话',
  tool_receipt: '没有读到唯一且完成的原生工具调用',
  tool_target: '原生工具调用与本次核验目标不符',
  target_mismatch: '当前节点与本次核验目标不符',
};
// 重试无意义的原因，不再提示“可稍后手动重试”
const NO_RETRY = new Set(['unsupported', 'host_required']);
const METHODS = { create_thread: '新建线程', send_message_to_thread: '续发消息' };
const FAIL = { kind: 'pending', text: '核验未完成或结果无效', retry: true };
const str = (v) => typeof v === 'string' && v.trim() !== '';
const obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};
const note = (text, warn) => {
  const d = el('div');
  d.append(el('small', warn ? 'desk-ctl-note warn' : 'desk-ctl-note', text));
  return d;
};

function parse(r, want) {
  if (!obj(r) || r.dispatch !== 'blocked') return FAIL;
  if (r.receipt === 'matched') {
    const native = r.verification === 'verified' && r.nativeToolCallVerified === true;
    if (!native && (Object.hasOwn(r, 'verification') || Object.hasOwn(r, 'nativeToolCallVerified'))) return FAIL;
    const ok = r.jobId === want.jobId && r.turnId === want.turnId
      && typeof r.method === 'string' && Object.hasOwn(METHODS, r.method)
      && [r.model, r.effort, r.prompt, r.answer].every(str)
      && Number.isSafeInteger(r.checkedAt) && r.checkedAt > 0 && r.checkedAt <= 8.64e15;
    return ok ? { kind: 'ok', method: r.method, model: r.model, effort: r.effort,
      prompt: r.prompt, answer: r.answer, checkedAt: r.checkedAt, native } : FAIL;
  }
  if (r.receipt === 'unverified' && typeof r.reason === 'string'
    && Object.prototype.hasOwnProperty.call(REASONS, r.reason)) {
    const label = r.verification === 'target_mismatch' ? '目标不匹配' :
      r.verification === 'insufficient_evidence' ? '证据不足' : '待核';
    return { kind: 'pending', text: REASONS[r.reason], label,
      retry: label !== '目标不匹配' && !NO_RETRY.has(r.reason) };
  }
  return FAIL;
}

// 计算节点的核验身份；不符合核验条件时返回 null。
// 键包含版本与完整绑定标识，任何变化都会产生新键。
function describe(run, step) {
  if (!obj(run) || !obj(step)) return null;
  const b = step.desktopBinding;
  if (!obj(b) || b.status !== 'answered' || b.role !== 'development') return null;
  const ids = [run.repoPath, run.conversationId, run.runId, step.nodeId, b.jobId, b.turnId];
  if (!ids.every(str) || !str(b.threadId)) return null;
  const key = JSON.stringify([...ids, b.threadId, b.headDigest ?? null, run.version ?? null]);
  return {
    key,
    binding: b,
    payload: { conversationId: run.conversationId, repoPath: run.repoPath, runId: run.runId,
      nodeId: step.nodeId, jobId: b.jobId, turnId: b.turnId },
    want: { jobId: b.jobId, turnId: b.turnId },
  };
}

export function createReceiptView({ api, can }) {
  // 状态：{ token, busy, open, result, repaint }
  let states = new Map();
  // 最近一次 sync 得到的有效键集合；null 表示尚未同步（reset 后）
  let live = null;
  let epoch = 0;

  function verify(key, payload, want, repaint) {
    if (live && !live.has(key)) return;
    const cur = states.get(key);
    if (cur && cur.busy) {
      // 合并进行中的请求：仅重新展开，不发起新请求
      if (!cur.open) {
        states.set(key, { ...cur, open: true, repaint });
        repaint();
      }
      return;
    }
    const token = {};
    const mine = epoch;
    states.set(key, { token, busy: true, open: true, result: null, repaint });
    repaint();
    Promise.resolve()
      .then(() => {
        if (mine !== epoch || states.get(key)?.token !== token) return;
        return api('desktop_receipt', payload);
      })
      .then((r) => parse(r, want))
      .catch(() => FAIL)
      .then((result) => {
        const s = states.get(key);
        // 已重置、已被 sync 清理或已被新请求取代：忽略旧回调
        if (mine !== epoch || !s || s.token !== token) return;
        if (live && !live.has(key)) { states.delete(key); return; }
        if (!s.open) {
          // 进行中被收起：丢弃结果，不自行弹出
          states.delete(key);
          return;
        }
        states.set(key, { token, busy: false, open: true, result, repaint: s.repaint });
        s.repaint();
      });
  }

  function collapse(key, repaint) {
    const s = states.get(key);
    if (s && s.busy) states.set(key, { ...s, open: false });
    else states.delete(key);
    repaint();
  }

  function render(box, run, step, repaint) {
    let allowed = false;
    try { allowed = !!can('desktop_receipt'); } catch { allowed = false; }
    if (!allowed) return;
    const d = describe(run, step);
    if (!d) return;
    const { key, payload, want, binding: b } = d;
    // 已同步但该节点不在最新列表中（版本/绑定变更或节点消失）：不渲染
    if (live && !live.has(key)) return;
    const s = states.get(key);
    const open = !!s?.open;
    const busy = open && s.busy;
    const r = open ? s.result : null;

    const sec = el('div', 'desk-receipt');
    sec.setAttribute('aria-live', 'polite');
    const ops = el('div', 'desk-ctl-ops');
    const btn = el('button', 'ghost', busy ? '核验中…' : r ? '重新核验' : '核验回执');
    btn.type = 'button';
    // 历史面板刷新时保持按钮可聚焦；重复触发由 verify() 防护。
    btn.setAttribute('aria-disabled', String(busy));
    btn.setAttribute('data-receipt-id', b.jobId);
    const rendered = epoch;
    btn.addEventListener('click', () => {
      if (rendered === epoch) verify(key, payload, want, repaint);
    });
    ops.append(btn);
    if (busy || r) {
      const close = el('button', 'ghost', '收起');
      close.type = 'button';
      close.setAttribute('data-receipt-id', b.jobId);
      close.setAttribute('data-receipt-close', 'true');
      close.addEventListener('click', () => {
        if (rendered === epoch && states.get(key)?.token === s.token) collapse(key, repaint);
      });
      ops.append(close);
    }
    sec.append(ops);

    if (!r) {
      if (!busy && str(step.observedModel)) {
        sec.append(note(`存档模型 · ${step.observedModel} · 尚未核验`));
      }
    } else if (r.kind === 'ok') {
      sec.append(
        el('strong', '', r.native ? '已核验 · 原生轮次与工具回执' : `回执匹配 · ${METHODS[r.method]}`),
        note(`实际模型 ${r.model} · ${r.effort} · ${new Date(r.checkedAt).toLocaleString('zh-CN')} 核验`),
        note('仅核对本轮内容，业务结果仍需验收。', true),
        note('派发任务（已脱敏）'), el('pre', 'desk-ctl-loc', r.prompt),
        note('完整回复（已脱敏）'), el('pre', 'desk-ctl-loc', r.answer),
      );
    } else {
      const prefix = r.label ?? '待核';
      sec.append(note(r.retry ? `${prefix}：${r.text}。可稍后手动重试。` : `${prefix}：${r.text}。`, true));
    }
    box.append(sec);
  }

  // 主控每次成功读取工作流列表时调用；清理不再有效的结果并使其旧回调失效。
  function sync(runRows) {
    if (!Array.isArray(runRows)) { reset(); return; }
    const next = new Set();
    for (const run of runRows) {
      if (!obj(run) || !Array.isArray(run.steps)) continue;
      for (const step of run.steps) {
        const d = describe(run, step);
        if (d) next.add(d.key);
      }
    }
    for (const key of [...states.keys()]) {
      if (!next.has(key)) states.delete(key);
    }
    live = next;
  }

  // 切换项目/视图/流程或读取失败时调用。
  function reset() {
    epoch += 1;
    states = new Map();
    live = null;
  }

  return { render, sync, reset };
}
