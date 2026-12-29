(function initLiveSubOverlay() {
  if (window.__livesubOverlayLoaded) return;
  window.__livesubOverlayLoaded = true;

  let prefs = {
    enabled: true,
    fontSize: 22,
    bgAlpha: 0,
    locked: true,
    showDraft: true
  };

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

  let lastCommittedTgt = '';
  let hideTimer = null;

  function mountToActiveContainer() {
    const target = document.fullscreenElement || document.body || document.documentElement;
    if (target && root.parentNode !== target) {
      target.appendChild(root);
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

  function applyPrefs(nextPrefs) {
    prefs = { ...prefs, ...(nextPrefs || {}) };
    root.style.setProperty('--livesub-font-size', `${Number(prefs.fontSize) || 22}px`);
    root.style.setProperty('--livesub-bg-alpha', String(Math.max(0, Math.min(0.8, Number(prefs.bgAlpha) || 0))));
    root.classList.toggle('locked', prefs.locked !== false);
    if (!prefs.enabled) {
      root.classList.add('hidden');
    }
  }

  // Drag support when unlocked
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let boxLeft = 0;
  let boxTop = 0;

  root.addEventListener('mousedown', (e) => {
    if (prefs.locked !== false) return;
    dragging = true;
    const rect = root.getBoundingClientRect();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    boxLeft = rect.left;
    boxTop = rect.top;
    root.style.bottom = 'auto';
    root.style.transform = 'none';
    root.style.left = `${boxLeft}px`;
    root.style.top = `${boxTop}px`;
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    root.style.left = `${boxLeft + (e.clientX - dragStartX)}px`;
    root.style.top = `${boxTop + (e.clientY - dragStartY)}px`;
  });

  window.addEventListener('mouseup', () => {
    dragging = false;
  });

  document.addEventListener('fullscreenchange', mountToActiveContainer);
  mountToActiveContainer();

  chrome.storage.local.get(prefs, (stored) => applyPrefs(stored));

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

      mountToActiveContainer();
      const prevEl = root.querySelector('#livesub-ext-prev-tgt');
      const currTgt = root.querySelector('#livesub-ext-curr-tgt');
      const currSrc = root.querySelector('#livesub-ext-curr-src');

      if (p.kind === 'final' && p.translated) {
        if (lastCommittedTgt && lastCommittedTgt !== p.translated && prevEl) {
          prevEl.innerHTML = formatWithGlossary(lastCommittedTgt, p.glossaryTerms);
        }
        lastCommittedTgt = p.translated;
      }

      if (currTgt) currTgt.innerHTML = formatWithGlossary(p.translated || '', p.glossaryTerms);
      if (currSrc) currSrc.textContent = p.original || '';

      root.classList.remove('hidden');
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        root.classList.add('hidden');
      }, 15000);
    }
  });
})();
