(function initLiveSubOverlay() {
  if (window.__livesubOverlayLoaded) return;
  window.__livesubOverlayLoaded = true;

  const HOST_ID = 'livesub-ext-shadow-host';
  const POS_KEY = 'pos:' + (location.hostname || 'default');

  let prefs = {
    enabled: true,
    fontSize: 22,
    bgAlpha: 0,
    locked: true,
    showDraft: true,
    safeBottomPx: 92
  };

  // Remove any stale host left over by hot reload
  document.querySelectorAll('#' + HOST_ID).forEach((el) => el.remove());

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; position: fixed !important; inset: 0 !important; pointer-events: none !important; z-index: 2147483647 !important; }
    .livesub-ext-overlay {
      --livesub-font-size: 22px;
      --livesub-bg-alpha: 0;
      --livesub-safe-bottom: 92px;
      position: fixed;
      left: 50%;
      bottom: var(--livesub-safe-bottom);
      transform: translateX(-50%);
      max-width: min(86vw, 960px);
      padding: 10px 18px;
      border-radius: 12px;
      background: rgba(11, 13, 17, var(--livesub-bg-alpha));
      text-align: center;
      font-family: -apple-system, BlinkMacSystemFont, "Microsoft JhengHei UI", "Noto Sans TC", sans-serif;
      transition: opacity 160ms ease-out;
      user-select: none;
      touch-action: none;
      pointer-events: auto;
      cursor: move;
      box-sizing: border-box;
    }
    .livesub-ext-overlay.locked {
      pointer-events: none;
      cursor: default;
    }
    .livesub-ext-overlay.hidden {
      opacity: 0;
      pointer-events: none;
    }
    .livesub-ext-prev .livesub-ext-tgt {
      font-size: calc(var(--livesub-font-size) * 0.72);
      color: rgba(226, 232, 240, 0.74);
      margin-bottom: 4px;
      text-shadow: 0 1px 4px rgba(0, 0, 0, 0.96), 0 0 2px rgba(0, 0, 0, 0.96);
    }
    .livesub-ext-curr .livesub-ext-tgt {
      font-size: var(--livesub-font-size);
      font-weight: 700;
      line-height: 1.35;
      color: #ffffff;
      text-shadow: 0 2px 6px rgba(0, 0, 0, 0.98), 0 0 3px rgba(0, 0, 0, 0.98);
    }
    .livesub-ext-curr .livesub-ext-src {
      margin-top: 4px;
      font-size: calc(var(--livesub-font-size) * 0.62);
      color: #cbd5e1;
      text-shadow: 0 1px 4px rgba(0, 0, 0, 0.96);
    }
    .livesub-ext-hl {
      color: #99f6e4;
      border-bottom: 2px solid #14b8a6;
      padding: 0 2px;
    }
  `;

  const root = document.createElement('div');
  root.id = 'livesub-ext-overlay';
  root.className = 'livesub-ext-overlay locked hidden';
  root.innerHTML = [
    '<div class="livesub-ext-line livesub-ext-prev">',
    '  <div class="livesub-ext-tgt" id="livesub-ext-prev-tgt"></div>',
    '</div>',
    '<div class="livesub-ext-line livesub-ext-curr">',
    '  <div class="livesub-ext-tgt" id="livesub-ext-curr-tgt"></div>',
    '  <div class="livesub-ext-src" id="livesub-ext-curr-src"></div>',
    '</div>'
  ].join('');

  shadow.appendChild(style);
  shadow.appendChild(root);

  let lastCommittedTgt = '';
  let hideTimer = null;

  function mountToActiveContainer() {
    const target = document.fullscreenElement || document.body || document.documentElement;
    if (!target) return;
    // Deduplicate if DOM was rebuilt
    document.querySelectorAll('#' + HOST_ID).forEach((el) => {
      if (el !== host) el.remove();
    });
    if (host.parentNode !== target) {
      target.appendChild(host);
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatWithGlossary(text, terms) {
    let html = escapeHtml(text);
    const list = (terms || []).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const term of list) {
      const safe = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      html = html.replace(new RegExp(`(${safe})`, 'gi'), '<span class="livesub-ext-hl">$1</span>');
    }
    return html;
  }

  function applyPosition(pos) {
    if (!pos || typeof pos.left !== 'number' || typeof pos.top !== 'number') return;
    const maxL = Math.max(8, window.innerWidth - 120);
    const maxT = Math.max(8, window.innerHeight - 60);
    const clampedL = Math.max(8, Math.min(maxL, Math.round(pos.left)));
    const clampedT = Math.max(8, Math.min(maxT, Math.round(pos.top)));
    root.style.bottom = 'auto';
    root.style.transform = 'none';
    root.style.left = `${clampedL}px`;
    root.style.top = `${clampedT}px`;
  }

  function applyPrefs(nextPrefs) {
    prefs = { ...prefs, ...(nextPrefs || {}) };
    root.style.setProperty('--livesub-font-size', `${Number(prefs.fontSize) || 22}px`);
    root.style.setProperty('--livesub-bg-alpha', String(Math.max(0, Math.min(0.8, Number(prefs.bgAlpha) || 0))));
    root.style.setProperty('--livesub-safe-bottom', `${Number(prefs.safeBottomPx) || 92}px`);
    root.classList.toggle('locked', prefs.locked !== false);
    if (!prefs.enabled) {
      root.classList.add('hidden');
    }
  }

  // Pointer Capture dragging with viewport clamping & chrome.storage persistence
  let activePointerId = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let boxLeft = 0;
  let boxTop = 0;

  root.addEventListener('pointerdown', (e) => {
    if (prefs.locked !== false || e.button !== 0) return;
    activePointerId = e.pointerId;
    const rect = root.getBoundingClientRect();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    boxLeft = rect.left;
    boxTop = rect.top;
    root.style.bottom = 'auto';
    root.style.transform = 'none';
    root.style.left = `${Math.round(boxLeft)}px`;
    root.style.top = `${Math.round(boxTop)}px`;
    try { root.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
    e.stopPropagation();
  });

  root.addEventListener('pointermove', (e) => {
    if (activePointerId !== e.pointerId) return;
    const nextLeft = boxLeft + (e.clientX - dragStartX);
    const nextTop = boxTop + (e.clientY - dragStartY);
    applyPosition({ left: nextLeft, top: nextTop });
  });

  function endDrag(e) {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    try { root.releasePointerCapture(e.pointerId); } catch (err) {}
    const rect = root.getBoundingClientRect();
    const saved = { left: Math.round(rect.left), top: Math.round(rect.top) };
    chrome.storage.local.set({ [POS_KEY]: saved });
  }

  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);

  document.addEventListener('fullscreenchange', mountToActiveContainer);
  mountToActiveContainer();

  chrome.storage.local.get({ ...prefs, [POS_KEY]: null }, (stored) => {
    applyPrefs(stored);
    if (stored && stored[POS_KEY]) {
      applyPosition(stored[POS_KEY]);
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'LIVESUB_APPLY_PREFS') {
      applyPrefs(msg.prefs);
      return;
    }
    if (msg.type === 'LIVESUB_RENDER_SUBTITLE' && msg.payload) {
      if (!prefs.enabled) return;
      const p = msg.payload;
      if (p.kind === 'draft' && prefs.showDraft === false) return;
      const isStatusPlaceholder = /^(正在聆聽|正在完成|正在即時|排隊合併|頻率冷卻)/.test(String(p.translated || '').trim());

      mountToActiveContainer();
      const prevEl = shadow.getElementById('livesub-ext-prev-tgt');
      const currTgt = shadow.getElementById('livesub-ext-curr-tgt');
      const currSrc = shadow.getElementById('livesub-ext-curr-src');

      if (p.kind === 'final' && p.translated) {
        if (lastCommittedTgt && lastCommittedTgt !== p.translated && prevEl) {
          prevEl.innerHTML = formatWithGlossary(lastCommittedTgt, p.glossaryTerms);
        }
        lastCommittedTgt = p.translated;
      }

      if (currTgt && (!isStatusPlaceholder || !lastCommittedTgt)) {
        currTgt.innerHTML = formatWithGlossary(p.translated || '', p.glossaryTerms);
      }
      if (currSrc) currSrc.textContent = p.original || '';

      root.classList.remove('hidden');
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        root.classList.add('hidden');
      }, 15000);
    }
  });
})();
