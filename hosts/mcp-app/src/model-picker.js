// Zero-dependency, DOM-safe two-level ("Family -> Version") popover model picker.
const TRUST_META = {
  verified: { glyph: '✓', text: '曾实测', cls: 'ok' },
  available: { glyph: '●', text: '已收录', cls: 'avail' },
  reference: { glyph: '○', text: '参考', cls: 'ref' },
};

export const isAgyVariant=v=>['Low','Medium','High','Extra High','Neon','Carbon'].includes(v.label);
let activeClose = null;
export const isPickerOpen=()=>!!activeClose;
let activeTrigger = null;
let activeSavingCount = 0;
export function isModelPickerSaving() {
  return activeSavingCount > 0;
}
export function closeActiveModelPicker(scopeEl = null, restoreFocus = false) {
  if (!activeClose) return;
  if (scopeEl && (!activeTrigger || !scopeEl.contains(activeTrigger))) return;
  const fn = activeClose;
  activeClose = null;
  activeTrigger = null;
  fn(restoreFocus, true);
  return true;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function fallbackFamilies(agentInfo) {
  const entries = Array.isArray(agentInfo?.entries) && agentInfo.entries.length
    ? agentInfo.entries
    : (agentInfo?.models ?? []).map(id => ({ id, label: id, source: 'builtin' }));
  // 兜底列表没有“实际成功的型号”证据（observed 仅表示出现过调用），一律不标“曾实测”。
  const trustOf = e => ['live', 'config', 'custom', 'observed'].includes(e.source) ? 'available' : 'reference';
  return [{
    key: 'all',
    label: '可用模型',
    latestLabel: entries[0]?.id ?? '',
    hasVerified: false,
    alias: null,
    aliases: [],
    versions: entries.map(e => ({
      id: e.id,
      label: e.label || e.id,
      shortLabel: e.label || e.id,
      efforts: e.efforts,
      defaultEffort: e.defaultEffort,
      source: e.source || 'builtin',
      trust: trustOf(e),
      snapshot: null,
      preview: false,
      legacy: false,
    })),
  }];
}

function familiesFor(agentInfo) {
  return Array.isArray(agentInfo?.families) && agentInfo.families.length ? agentInfo.families : fallbackFamilies(agentInfo);
}

function locateValue(families, value) {
  if (!value) return null;
  for (const fam of families) {
    const aliases = Array.isArray(fam.aliases) ? fam.aliases : (fam.alias ? [fam.alias] : []);
    const a = aliases.find(x => x.id === value);
    if (a) return { fam, item: a, isAlias: true };
    const v = (fam.versions ?? []).find(x => x.id === value);
    if (v) return { fam, item: v, isAlias: false };
  }
  return null;
}

function trustSpan(trust, showWord = false) {
  const m = TRUST_META[trust] ?? TRUST_META.reference;
  const s = el('span', `mp-trust ${m.cls}`, showWord ? `${m.glyph} ${m.text}` : m.glyph);
  s.title = m.text;
  return s;
}

export function createModelPicker({
  agent,
  agentInfo,
  value = '',
  onChange,
  onSaveCustom = null,
  onSaveSettled = null,
  message = null,
  allowBlank = false,
  blankLabel = '跟随实现岗位（默认）',
  size = 'md',
  separateVariant = false,
}) {
  const wrap = el('div', `mp-wrap${size === 'xs' ? ' mp-xs' : ''}`);
  let currentVal = String(value ?? '');
  let currentInfo = agentInfo ?? { label: agent, models: [], entries: [], families: [] };
  let selectionSeq = 0;

  const trigger = el('button', 'mp-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  function paintTrigger() {
    const fams = familiesFor(currentInfo);
    const hit = locateValue(fams, currentVal);
    trigger.replaceChildren();
    if (allowBlank && !currentVal) {
      trigger.append(el('span', 'mp-name', blankLabel), el('span', 'mp-caret', '▾'));
      trigger.title = blankLabel;
      trigger.setAttribute('aria-label', blankLabel);
      return;
    }
    if (!hit) {
      const text = currentVal || '选择模型';
      trigger.append(
        el('span', 'mp-name', currentVal ? `⚠ ${text}` : text),
        el('span', 'mp-caret', '▾'),
      );
      trigger.title = currentVal ? `${currentVal}（未在目录中）` : '选择模型';
      trigger.setAttribute('aria-label', trigger.title);
      return;
    }
    const { fam, item, isAlias } = hit;
    const verText = isAlias ? '最新' : (item.label || item.id);
    const sameText = fam.label === verText || fam.key === 'other' || fam.key === 'all';
    if (separateVariant && isAgyVariant(item) && fam.key!=='other') {
      const compact=fam.label.replace(/^(Gemini|Claude) /,'');
      trigger.append(el('span','mp-name',compact),trustSpan(item.trust),el('span','mp-caret','▾'));
    } else if (size === 'xs') {
      const xsText = isAlias ? `${fam.label}·最新` : (item.shortLabel || (sameText ? verText : `${fam.label} ${verText}`));
      trigger.append(el('span', 'mp-ver', xsText), trustSpan(item.trust, false), el('span', 'mp-caret', '▾'));
    } else {
      if (!sameText) trigger.append(el('span', 'mp-name', fam.label));
      trigger.append(el('span', sameText ? 'mp-name' : 'mp-ver', isAlias ? '· 最新' : verText), trustSpan(item.trust, false), el('span', 'mp-caret', '▾'));
    }
    trigger.title = `${currentInfo.label || agent} · ${item.id}`;
    trigger.setAttribute('aria-label', `${currentInfo.label || agent} ${fam.label} ${verText}`);
  }

  function openPopover() {
    closeActiveModelPicker();
    const fams = familiesFor(currentInfo);
    const hit = locateValue(fams, currentVal);
    const wide = window.innerWidth >= 560 && size !== 'xs';
    let activeFamily = hit?.fam?.key ?? fams[0]?.key ?? null;
    let level = wide ? 'both' : (hit && agent!=='gemini' ? 'versions' : 'families');
    let query = '';
    const expandedLegacy = new Set();
    if (hit && !hit.isAlias && hit.item.legacy) expandedLegacy.add(hit.fam.key);
    let customOpen = false;
    let customSaving = false;
    let focusIndex = 0;

    const pop = el('div', `mp-pop${wide ? ' wide' : ''}`);
    if(agent==='gemini')pop.classList.add('mp-agy');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `${currentInfo.label || agent} 模型选择`);

    const searchWrap = el('div', 'mp-search-wrap');
    const searchInput = el('input', 'mp-search');
    searchInput.type = 'search';
    searchInput.placeholder = '搜索型号…（如 opus 5.5 / sol）';
    searchWrap.append(searchInput);

    const body = el('div', 'mp-body');
    const foot = el('div', 'mp-foot');

    const customToggle = el('button', 'mp-custom-btn', '✎ 自定义输入新型号…');
    customToggle.type = 'button';
    const customRow = el('div', 'mp-custom-row');
    customRow.hidden = true;
    const customInput = el('input');
    customInput.placeholder = onSaveCustom ? '输入型号名称（永久保存）' : '输入临时型号名称';
    const saveBtn = el('button', 'primary', onSaveCustom ? '保存' : '应用');
    saveBtn.type = 'button';
    const cancelBtn = el('button', 'ghost', '取消');
    cancelBtn.type = 'button';
    customRow.append(customInput, saveBtn, cancelBtn);

    const legend = el('div', 'mp-legend');
    legend.append(
      el('span', 'mp-trust ok', `${TRUST_META.verified.glyph} ${TRUST_META.verified.text}`),
      el('span', 'mp-trust avail', `${TRUST_META.available.glyph} ${TRUST_META.available.text}`),
      el('span', 'mp-trust ref', `${TRUST_META.reference.glyph} ${TRUST_META.reference.text}`),
    );
    foot.append(customToggle, customRow, legend);
    if(agent==='gemini'&&currentInfo.directory){
      const note=currentInfo.directory==='live'?'Antigravity · CLI 目录 · '+currentInfo.cliIds.length+' 个型号':
        currentInfo.directory==='cached'?'目录读取失败，显示上次结果':'目录暂不可用，显示本地参考型号';
      searchWrap.append(el('small','mp-origin',note));
    }
    pop.append(searchWrap, body, foot);
    document.body.append(pop);
    trigger.setAttribute('aria-expanded', 'true');

    function position() {
      if (!trigger.isConnected) { close(false, true); return; }
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight;
      const maxW = Math.min(wide ? (agent==='gemini'?520:440) : 320, vw - 16);
      const maxH = Math.min(agent==='gemini'?480:390, vh - 16);
      pop.style.width = `${maxW}px`;
      pop.style.maxHeight = `${maxH}px`;
      const popH = Math.min(pop.offsetHeight || maxH, maxH);
      const spaceBelow = vh - rect.bottom - 8;
      const spaceAbove = rect.top - 8;
      const top = spaceBelow >= Math.min(220, popH) || spaceBelow >= spaceAbove
        ? Math.min(rect.bottom + 4, vh - popH - 8)
        : Math.max(8, rect.top - popH - 4);
      const left = Math.max(8, Math.min(rect.left, vw - maxW - 8));
      pop.style.top = `${Math.max(8, top)}px`;
      pop.style.left = `${left}px`;
    }

    function pickModel(id, trust) {
      if (customSaving) return;
      selectionSeq++;
      currentVal = id;
      paintTrigger();
      close(true);
      if (size !== 'xs' && trust === 'reference' && id) {
        message?.('已选择参考型号（未在本机实测），建议运行前先点「连通测试」');
      }
      onChange?.(id);
    }

    function selectBlank() {
      if (customSaving) return;
      selectionSeq++;
      currentVal = '';
      paintTrigger();
      close(true);
      onChange?.('');
    }

    let outside=false;
    const close = (restoreFocus = true, force = false) => {
      if (customSaving && !force) return;
      if (activeClose === close) { activeClose = null; activeTrigger = null; }
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', onScroll, true);
      pop.remove();
      if(onSaveSettled&&!outside)queueMicrotask(onSaveSettled);
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && trigger.isConnected) trigger.focus();
    };
    activeClose = close;
    activeTrigger = trigger;

    const onOutside = e => {
      if (!pop.contains(e.target) && !trigger.contains(e.target)){
        outside=true;
        close(false);
        const done=()=>{
          window.removeEventListener('pointerup',done,true);
          window.removeEventListener('pointercancel',done,true);
          if(onSaveSettled)setTimeout(onSaveSettled,0);
        };
        window.addEventListener('pointerup',done,true);
        window.addEventListener('pointercancel',done,true);
      }
    };
    const onScroll = e => {
      if (pop.contains(e.target)) return;
      position();
    };

    let navigable = [];

    function makeOption({ text, sub = '', trust = null, badgeText = '', efforts, selected = false, onSelect, cls = '' }) {
      const btn = el('button', `mp-item${selected ? ' selected' : ''}${cls ? ' ' + cls : ''}`);
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(selected));
      const main = el('span', 'mp-item-main');
      main.append(el('span', 'mp-item-text', text));
      if (badgeText) main.append(el('span', 'mp-mini-badge', badgeText));
      if (efforts?.length) main.append(el('span', 'mp-effort-hint', efforts.length === 1 ? efforts[0] : `${efforts[0]}–${efforts.at(-1)}`));
      if (sub) main.append(el('small', 'mp-item-sub', sub));
      btn.append(main);
      if (trust) btn.append(trustSpan(trust, true));
      btn.onclick = onSelect;
      btn.onfocus = () => {
        const idx = navigable.indexOf(btn);
        if (idx >= 0 && idx !== focusIndex) { focusIndex = idx; syncActiveHighlight(false); }
      };
      navigable.push(btn);
      return btn;
    }

    function renderVersionsPane(fam, container) {
      if (!wide) {
        const back = el('button', 'mp-back', `‹ ${currentInfo.label || agent} / ${fam.label}`);
        back.type = 'button';
        back.onclick = () => { level = 'families'; focusIndex = 0; paintBody(); };
        container.append(back);
      }
      if (allowBlank) {
        container.append(makeOption({ text: blankLabel, selected: !currentVal, onSelect: selectBlank }));
      }
      const aliases = Array.isArray(fam.aliases) ? fam.aliases : (fam.alias ? [fam.alias] : []);
      for (const a of aliases) {
        const sub = a.target ? `→ ${a.target}` : '由 CLI 解析为当前默认版本';
        container.append(makeOption({
          text: a.label || `跟随最新 · ${a.id}`,
          sub,
          trust: a.trust,
          selected: currentVal === a.id,
          onSelect: () => pickModel(a.id, a.trust),
        }));
      }
      const versions = fam.versions ?? [];
      const primary = versions.filter(v => !v.legacy || v.id === currentVal);
      const legacy = versions.filter(v => v.legacy && v.id !== currentVal);
      for (const v of primary) {
        const tags = [v.preview ? '预览' : '', v.snapshot ? v.snapshot : ''].filter(Boolean).join(' · ');
        container.append(makeOption({
          text: v.label || v.id,
          sub: v.id !== v.label ? v.id : '',
          badgeText: tags,
          efforts: v.efforts, trust: v.trust,
          selected: currentVal === v.id,
          onSelect: () => pickModel(v.id, v.trust),
        }));
      }
      if (legacy.length) {
        const isOpen = expandedLegacy.has(fam.key);
        const legBtn = el('button', 'mp-legacy-toggle', `${isOpen ? '▾' : '▸'} 历史版本 (${legacy.length})`);
        legBtn.type = 'button';
        legBtn.onclick = () => {
          if (isOpen) expandedLegacy.delete(fam.key); else expandedLegacy.add(fam.key);
          paintBody();
        };
        container.append(legBtn);
        if (isOpen) {
          for (const v of legacy) {
            const tags = [v.preview ? '预览' : '', v.snapshot ? v.snapshot : ''].filter(Boolean).join(' · ');
            container.append(makeOption({
              text: v.label || v.id,
              sub: v.id !== v.label ? v.id : '',
              badgeText: tags,
              efforts: v.efforts, trust: v.trust,
              selected: currentVal === v.id,
              cls: 'legacy',
              onSelect: () => pickModel(v.id, v.trust),
            }));
          }
        }
      }
    }

    function paintBody() {
      const hadFocusInsidePop = pop.contains(document.activeElement);
      body.replaceChildren();
      navigable = [];
      const q = query.trim().toLowerCase();
      if (q) {
        const list = el('div', 'mp-list');
        list.setAttribute('role', 'listbox');
        const tokens = q.split(/\s+/).filter(Boolean);
        let matches = 0;
        for (const fam of fams) {
          const aliases = Array.isArray(fam.aliases) ? fam.aliases : (fam.alias ? [fam.alias] : []);
          for (const a of aliases) {
            const hay = `${fam.label} ${a.id} ${a.label} ${a.target ?? ''}`.toLowerCase();
            if (tokens.every(t => hay.includes(t))) {
              matches++;
              list.append(makeOption({
                text: `${fam.label} · 最新 (${a.id})`,
                sub: a.target ? `→ ${a.target}` : '',
                trust: a.trust,
                selected: currentVal === a.id,
                onSelect: () => pickModel(a.id, a.trust),
              }));
            }
          }
          for (const v of fam.versions ?? []) {
            const hay = `${fam.label} ${v.label} ${v.shortLabel} ${v.id} ${v.snapshot ?? ''}`.toLowerCase();
            if (tokens.every(t => hay.includes(t))) {
              matches++;
              list.append(makeOption({
                text: v.shortLabel || `${fam.label} ${v.label}`,
                sub: v.id,
                badgeText: v.legacy ? '历史' : (v.preview ? '预览' : ''),
                efforts: v.efforts, trust: v.trust,
                selected: currentVal === v.id,
                onSelect: () => pickModel(v.id, v.trust),
              }));
            }
          }
        }
        if (!matches) list.append(el('div', 'mp-empty', '未找到匹配型号，可在下方自定义输入'));
        body.append(list);
      } else if (wide) {
        const famCol = el('div', 'mp-fam-col');
        famCol.setAttribute('role', 'listbox');
        const verCol = el('div', 'mp-ver-col');
        verCol.setAttribute('role', 'listbox');
        const famButtons = new Map();
        const selectWideFam = famId => {
          if (activeFamily === famId) return;
          activeFamily = famId;
          focusIndex = 0;
          for (const [fid, b] of famButtons) b.classList.toggle('active', fid === activeFamily);
          verCol.replaceChildren();
          navigable = [];
          const active = fams.find(f => f.key === activeFamily) ?? fams[0];
          if (active) renderVersionsPane(active, verCol);
          syncActiveHighlight();
        };
        for (const fam of fams) {
          const isSel = fam.key === activeFamily;
          const btn = el('button', `mp-fam-item${isSel ? ' active' : ''}`);
          btn.type = 'button';
          btn.append(el('span', 'mp-fam-name', fam.label));
          const meta = el('span', 'mp-fam-meta');
          meta.append(el('small', '', fam.latestLabel || ''));
          if (fam.hasVerified) meta.append(trustSpan('verified', false));
          btn.append(meta);
          btn.onmouseenter = () => selectWideFam(fam.key);
          btn.onclick = () => selectWideFam(fam.key);
          famButtons.set(fam.key, btn);
          famCol.append(btn);
        }
        const activeFam = fams.find(f => f.key === activeFamily) ?? fams[0];
        if (activeFam) renderVersionsPane(activeFam, verCol);
        body.append(famCol, verCol);
      } else if (level === 'families') {
        const list = el('div', 'mp-list');
        list.setAttribute('role', 'listbox');
        if (allowBlank) {
          list.append(makeOption({ text: blankLabel, selected: !currentVal, onSelect: selectBlank }));
        }
        for (const fam of fams) {
          const btn = el('button', `mp-item mp-fam-row${fam.key === activeFamily ? ' selected' : ''}`);
          btn.type = 'button';
          btn.setAttribute('role', 'option');
          const main = el('span', 'mp-item-main');
          main.append(el('span', 'mp-item-text', fam.label));
          const right = el('span', 'mp-fam-meta');
          right.append(el('small', '', fam.latestLabel || ''));
          if (fam.hasVerified) right.append(trustSpan('verified', false));
          right.append(el('span', 'mp-arrow', '›'));
          btn.append(main, right);
          btn.onclick = () => { activeFamily = fam.key; level = 'versions'; focusIndex = 0; paintBody(); };
          btn.onfocus = () => {
            const idx = navigable.indexOf(btn);
            if (idx >= 0 && idx !== focusIndex) { focusIndex = idx; syncActiveHighlight(false); }
          };
          navigable.push(btn);
          list.append(btn);
        }
        body.append(list);
      } else {
        const list = el('div', 'mp-list');
        list.setAttribute('role', 'listbox');
        const activeFam = fams.find(f => f.key === activeFamily) ?? fams[0];
        if (activeFam) renderVersionsPane(activeFam, list);
        body.append(list);
      }
      if (focusIndex >= navigable.length) focusIndex = Math.max(0, navigable.length - 1);
      syncActiveHighlight(false);
      if (hadFocusInsidePop && !pop.contains(document.activeElement)) searchInput.focus();
      position();
    }

    function syncActiveHighlight(moveFocus = false) {
      navigable.forEach((btn, i) => btn.classList.toggle('focused', i === focusIndex));
      const target = navigable[focusIndex];
      target?.scrollIntoView?.({ block: 'nearest' });
      if (moveFocus && target && document.activeElement !== searchInput) target.focus();
    }

    const submitCustom = async () => {
      if (customSaving) return;
      const next = customInput.value.trim();
      if (!next) { message?.('请输入有效模型名', true); return; }
      if (!onSaveCustom) {
        pickModel(next, 'available');
        return;
      }
      const startSeq = selectionSeq;
      customSaving = true;
      activeSavingCount++;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const updatedInfo = await onSaveCustom(next);
        if (updatedInfo) currentInfo = updatedInfo;
        customSaving = false;
        activeSavingCount = Math.max(0, activeSavingCount - 1);
        if (pop.isConnected && selectionSeq === startSeq) pickModel(next, 'available');
        onSaveSettled?.();
      } catch (e) {
        customSaving = false;
        activeSavingCount = Math.max(0, activeSavingCount - 1);
        if (pop.isConnected) {
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
        }
        message?.(e.message, true);
        onSaveSettled?.();
      }
    };

    customToggle.onclick = () => {
      customOpen = !customOpen;
      customRow.hidden = !customOpen;
      if (customOpen) { customInput.value = ''; customInput.focus(); position(); }
    };
    saveBtn.onclick = submitCustom;
    cancelBtn.onclick = () => {
      if (customSaving) return;
      customOpen = false;
      customRow.hidden = true;
      searchInput.focus();
      position();
    };
    customInput.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitCustom(); }
      else if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); cancelBtn.click(); }
    });

    searchInput.oninput = () => { query = searchInput.value; focusIndex = 0; paintBody(); };
    pop.addEventListener('keydown', e => {
      if (e.target === customInput) return;
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); close(true); return; }
      if (e.key === 'ArrowDown' && navigable.length) {
        e.preventDefault(); focusIndex = (focusIndex + 1) % navigable.length; syncActiveHighlight(true); return;
      }
      if (e.key === 'ArrowUp' && navigable.length) {
        e.preventDefault(); focusIndex = (focusIndex - 1 + navigable.length) % navigable.length; syncActiveHighlight(true); return;
      }
      if (e.key === 'Home' && navigable.length) { e.preventDefault(); focusIndex = 0; syncActiveHighlight(true); return; }
      if (e.key === 'End' && navigable.length) { e.preventDefault(); focusIndex = navigable.length - 1; syncActiveHighlight(true); return; }
      if (e.key === 'Enter' && e.target === searchInput && !e.isComposing && e.keyCode !== 229 && navigable[focusIndex]) {
        e.preventDefault(); navigable[focusIndex].click(); return;
      }
      if (wide && !query && fams.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && (e.target !== searchInput || !searchInput.value)) {
        e.preventDefault();
        const cur = Math.max(0, fams.findIndex(f => f.key === activeFamily));
        const nextIdx = (cur + (e.key === 'ArrowRight' ? 1 : -1) + fams.length) % fams.length;
        activeFamily = fams[nextIdx].key;
        focusIndex = 0;
        paintBody();
        return;
      }
      if (!wide && !query && level === 'versions' && (e.key === 'ArrowLeft' || (e.key === 'Backspace' && e.target === searchInput && !searchInput.value))) {
        e.preventDefault(); level = 'families'; focusIndex = 0; paintBody(); return;
      }
      if (!wide && !query && level === 'families' && e.key === 'ArrowRight' && navigable[focusIndex]) {
        e.preventDefault(); navigable[focusIndex].click();
      }
    });

    paintBody();
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', onScroll, true);
    searchInput.focus();
  }

  trigger.onclick = () => {
    if (trigger.getAttribute('aria-expanded') === 'true') closeActiveModelPicker();
    else openPopover();
  };

  paintTrigger();
  wrap.append(trigger);
  return {
    el: wrap,
    getValue: () => currentVal,
    setValue(next, info) {
      selectionSeq++;
      if (info) currentInfo = info;
      currentVal = String(next ?? '');
      paintTrigger();
    },
  };
}
