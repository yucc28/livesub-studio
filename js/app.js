/* ==========================================================================
   LiveSub Studio v3.0 - Main UI State, Theater/PiP & Export Controller
   ========================================================================== */
const state = {
  mode: 'live',
  source: 'tab',
  lang: 'KO',
  speakerOpt: true,
  isCapturing: false,
  isSimulating: false,
  breakerTripped: false,
  breakerReason: '',
  sessionRequestCap: null,
  currentSession: null,
  lines: [],
  glossary: [],
  vodLines: [],
  vodDuration: 32,
  isVodDemo: true,
  prefs: {
    model: 'gemini-2.5-flash',
    vadThreshold: 18,
    silenceLimitMin: 10,
    requestLimit: 200
  }
};

let docPipWin = null;
let appInitialized = false;

async function bootstrapApp() {
  if (appInitialized) return;
  appInitialized = true;

  loadPrefsAndKey();
  initAudioLifecycleListeners();
  bindGlobalKeyboardShortcuts();

  try {
    await openDB();
    await seedGlossaryIfNeeded();
    await loadGlossary();
    await initOrLoadLatestSession();
    await refreshSessionListUI();
  } catch (err) {
    console.error('IndexedDB 初始化失敗:', err);
    const badge = document.getElementById('db-status-badge');
    if (badge) badge.textContent = '無法存取';
    showToast('IndexedDB 初始化失敗，將以暫存模式運作', 'amber');
  }

  setupVodDragDrop();
  syncSpeakerOptUI();
  setLang(state.lang);
  updateVadThreshold(state.prefs.vadThreshold, false);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapApp);
} else {
  bootstrapApp();
}

function bindGlobalKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const gOpen = document.getElementById('drawer-glossary').classList.contains('open');
    const sOpen = document.getElementById('drawer-settings').classList.contains('open');
    if (gOpen || sOpen) {
      closeDrawers();
      return;
    }
    const theater = document.getElementById('theater-overlay');
    if (theater && !theater.classList.contains('hidden')) {
      closeTheaterMode();
    }
  });
}

function loadPrefsAndKey() {
  const savedKey = getStoredApiKey();
  document.getElementById('api-key-input').value = savedKey;

  const loaded = loadStoredPrefs({ ...state.prefs, speakerOpt: true, lang: 'KO' });
  state.prefs = {
    model: loaded.model || 'gemini-2.5-flash',
    vadThreshold: Number(loaded.vadThreshold) || 18,
    silenceLimitMin: Number(loaded.silenceLimitMin) || 10,
    requestLimit: Number(loaded.requestLimit) || 200
  };
  if (typeof loaded.speakerOpt === 'boolean') state.speakerOpt = loaded.speakerOpt;
  if (loaded.lang && ['KO', 'JA', 'EN'].includes(loaded.lang)) state.lang = loaded.lang;

  document.getElementById('model-select').value = state.prefs.model;
  document.getElementById('vad-range').value = state.prefs.vadThreshold;
  document.getElementById('silence-limit-input').value = state.prefs.silenceLimitMin;
  document.getElementById('req-limit-input').value = state.prefs.requestLimit;
}

function savePrefs() {
  state.prefs.model = document.getElementById('model-select').value;
  state.prefs.silenceLimitMin = Math.max(1, parseInt(document.getElementById('silence-limit-input').value, 10) || 10);
  state.prefs.requestLimit = Math.max(10, parseInt(document.getElementById('req-limit-input').value, 10) || 200);
  saveStoredPrefs({
    ...state.prefs,
    speakerOpt: state.speakerOpt,
    lang: state.lang
  });
}

function saveApiKey(val) {
  setStoredApiKey(val);
}

function clearApiKey() {
  clearStoredApiKey();
  const input = document.getElementById('api-key-input');
  input.value = '';
  input.type = 'password';
  const btn = document.getElementById('toggle-key-mask-btn');
  if (btn) btn.textContent = '顯示';
  showToast('已清除本機 Gemini API Key');
}

function toggleKeyMask() {
  const el = document.getElementById('api-key-input');
  const btn = document.getElementById('toggle-key-mask-btn');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  if (btn) btn.textContent = show ? '隱藏' : '顯示';
}

async function seedGlossaryIfNeeded() {
  const existing = await dbGetAll('glossary');
  if (existing.length === 0) {
    const defaults = (window.LIVESUB_DATA && window.LIVESUB_DATA.DEFAULT_GLOSSARY) || [];
    for (const item of defaults) {
      await dbPut('glossary', normalizeGlossaryItem(item));
    }
  }
}

async function loadGlossary() {
  const rows = await dbGetAll('glossary');
  state.glossary = rows.map(normalizeGlossaryItem);
  renderGlossaryUI();
}

async function initOrLoadLatestSession() {
  const sessions = await dbGetAll('sessions');
  if (sessions.length > 0) {
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    await loadSession(sessions[0].id, false);
  } else {
    await createNewSession(false);
  }
}

async function createNewSession(notify = false, options = {}) {
  const now = Date.now();
  const d = new Date(now);
  const mode = options.mode || state.mode || 'live';
  const defaultLabel = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} fromm 場次`;
  const session = {
    id: 'sess_' + now + '_' + Math.random().toString(36).slice(2, 5),
    title: options.title || defaultLabel,
    mode,
    sourceLang: state.lang,
    lang: state.lang,
    createdAt: now,
    updatedAt: now,
    lineCount: 0,
    requestCount: 0,
    savedCount: 0,
    vodDuration: options.vodDuration || null
  };
  if (db) await dbPut('sessions', session);
  state.currentSession = session;
  state.sessionRequestCap = null;
  if (mode === 'live') {
    state.lines = [];
    renderLiveStage();
  }
  updateStatsUI();
  await refreshSessionListUI();
  if (notify) showToast('已建立新翻譯場次');
  return session;
}

async function loadSession(sessionId, autoSwitchStage = true) {
  const sessions = await dbGetAll('sessions');
  const found = sessions.find(s => s.id === sessionId);
  if (!found) return;

  state.currentSession = found;
  state.sessionRequestCap = null;
  const rows = await dbGetLinesBySession(sessionId);

  if (found.mode === 'vod') {
    state.isVodDemo = false;
    state.vodLines = rows;
    state.vodDuration = found.vodDuration || state.vodDuration;
    if (autoSwitchStage) switchMode('vod');
    document.getElementById('vod-upload-wrap').classList.add('hidden');
    document.getElementById('vod-workspace').classList.remove('hidden');
    if (typeof updateVodTranscribeBar === 'function') {
      updateVodTranscribeBar({
        pct: 100,
        status: `已載入歷史回放轉錄場次：共 ${rows.length} 句字幕（點擊時間戳檢視）`,
        showCancel: false,
        showRerun: Boolean(typeof currentVodAudioBuffer !== 'undefined' && currentVodAudioBuffer)
      });
    }
    renderVodList();
  } else {
    state.lines = rows;
    if (autoSwitchStage) switchMode('live');
    renderLiveStage();
  }

  updateStatsUI();
  await refreshSessionListUI();
}

function switchMode(mode) {
  state.mode = mode;
  const liveBtn = document.getElementById('mode-live-btn');
  const vodBtn = document.getElementById('mode-vod-btn');
  liveBtn.classList.toggle('active', mode === 'live');
  vodBtn.classList.toggle('active', mode === 'vod');
  liveBtn.setAttribute('aria-selected', String(mode === 'live'));
  vodBtn.setAttribute('aria-selected', String(mode === 'vod'));

  document.getElementById('live-stage').classList.toggle('hidden', mode !== 'live');
  document.getElementById('vod-stage').classList.toggle('hidden', mode !== 'vod');
  document.getElementById('bottom-dock-wrap').classList.toggle('hidden', mode !== 'live');
}

function setSource(src) {
  if (state.isCapturing) stopCapture();
  state.source = src;
  document.getElementById('src-tab-btn').classList.toggle('active', src === 'tab');
  document.getElementById('src-mic-btn').classList.toggle('active', src === 'mic');
  document.getElementById('dock-speaker-btn').classList.toggle('hidden', src !== 'mic');
}

function setLang(lang) {
  state.lang = lang;
  ['KO', 'JA', 'EN'].forEach(l => {
    const dockBtn = document.getElementById('lang-' + l);
    if (dockBtn) dockBtn.classList.toggle('active', l === lang);
    const vodBtn = document.getElementById('vod-lang-' + l);
    if (vodBtn) vodBtn.classList.toggle('active', l === lang);
  });
  savePrefs();
}

function toggleSpeakerOpt(explicitVal) {
  state.speakerOpt = typeof explicitVal === 'boolean' ? explicitVal : !state.speakerOpt;
  syncSpeakerOptUI();
  savePrefs();
  applyLiveSpeakerConstraints();
  if (state.speakerOpt) {
    showToast('已開啟外放優化：關閉瀏覽器降噪與回音消除，完整保留喇叭人聲');
  } else {
    showToast('已關閉外放優化：恢復瀏覽器預設麥克風降噪');
  }
}

function syncSpeakerOptUI() {
  const pill = document.getElementById('dock-speaker-btn');
  const sw = document.getElementById('settings-speaker-toggle');
  pill.textContent = `外放優化: ${state.speakerOpt ? '開' : '關'}`;
  pill.classList.toggle('on', state.speakerOpt);
  sw.checked = state.speakerOpt;
}

function openDrawer(name) {
  closeDrawers();
  document.getElementById('drawer-backdrop').classList.add('open');
  document.getElementById('drawer-' + name).classList.add('open');
  if (name === 'settings') refreshSessionListUI();
}

function closeDrawers() {
  document.getElementById('drawer-backdrop').classList.remove('open');
  document.getElementById('drawer-glossary').classList.remove('open');
  document.getElementById('drawer-settings').classList.remove('open');
}

function switchSettingsTab(tab) {
  ['engine', 'breaker', 'db'].forEach(t => {
    document.getElementById('stab-' + t).classList.toggle('active', t === tab);
    document.getElementById('panel-' + t).classList.toggle('hidden', t !== tab);
  });
  if (tab === 'db') refreshSessionListUI();
}

function setStatusPill(type, text) {
  const pill = document.getElementById('top-status-pill');
  pill.className = 'status-pill' + (type ? ' ' + type : '');
  document.getElementById('top-status-text').textContent = text;
  document.getElementById('theater-status').textContent = '劇院條 · ' + text;
}

function showToast(msg, variant = '') {
  const stack = document.getElementById('toast-stack');
  const el = document.createElement('div');
  el.className = 'toast' + (variant ? ' ' + variant : '');
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

/* ==========================================================================
   Subtitle Stage Rendering & IndexedDB Persistence
   ========================================================================== */
async function addSubtitleLine(original, translated, sourceSec = null) {
  if (!state.currentSession || state.currentSession.mode === 'vod') {
    await createNewSession(false, { mode: 'live' });
  }
  const now = Date.now();
  const d = new Date(now);
  const ts = d.toTimeString().slice(0, 8);
  const line = {
    id: 'line_' + now + '_' + Math.random().toString(36).slice(2, 6),
    sessionId: state.currentSession.id,
    timestamp: ts,
    original,
    translated,
    starred: false,
    sourceSec,
    endSec: sourceSec != null ? sourceSec + 5 : null,
    mode: 'live',
    createdAt: now
  };

  state.lines.push(line);
  state.currentSession.lineCount = state.lines.length;
  state.currentSession.updatedAt = now;

  if (db) {
    await dbPut('lines', line);
    await dbPut('sessions', state.currentSession);
  }

  renderLiveStage(true);
  updateStatsUI();
  syncTheaterUI();
}

async function persistSessionMeta() {
  if (!state.currentSession || !db) return;
  state.currentSession.updatedAt = Date.now();
  await dbPut('sessions', state.currentSession);
}

function highlightGlossary(text) {
  let safe = escapeHtml(text);
  const terms = state.glossary
    .filter(g => g.enabled !== false && (g.tgt || g.target))
    .sort((a, b) => (b.tgt || b.target).length - (a.tgt || a.target).length);

  terms.forEach(t => {
    const tgtText = t.tgt || t.target;
    const re = new RegExp(`(${escapeRegExp(escapeHtml(tgtText))})`, 'gi');
    safe = safe.replace(re, '<span class="glossary-hl">$1</span>');
  });
  return safe;
}

function renderSubtitleRowHtml(line, isVod = false) {
  const timeHtml = isVod
    ? `<button type="button" class="sub-time clickable" onclick="seekVodTo(${Number(line.sourceSec) || 0})" title="跳轉至 ${escapeHtml(line.timestamp)}">${escapeHtml(line.timestamp)}</button>`
    : `<div class="sub-time">${escapeHtml(line.timestamp)}</div>`;

  const rowPrefix = isVod ? 'vod-tgt-' : 'tgt-';
  return `
    <div class="sub-row ${line.starred ? 'starred' : ''}" id="row-${escapeHtml(line.id)}">
      ${timeHtml}
      <div class="sub-body">
        <div class="sub-translated" id="${rowPrefix}${escapeHtml(line.id)}">${highlightGlossary(line.translated)}</div>
        <div class="sub-original">${escapeHtml(line.original)}</div>
      </div>
      <div class="sub-actions">
        <button type="button" class="icon-btn ${line.starred ? 'active-star' : ''}" onclick="toggleStar('${escapeHtml(line.id)}', ${isVod})" title="收藏金句" aria-label="收藏此句字幕">
          <svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
        </button>
        <button type="button" class="icon-btn" onclick="startEditLine('${escapeHtml(line.id)}', ${isVod})" title="編輯譯文" aria-label="編輯譯文">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        </button>
      </div>
    </div>
  `;
}

function renderLiveStage(scrollToBottom = false) {
  const empty = document.getElementById('live-empty');
  const list = document.getElementById('live-list');

  if (state.lines.length === 0) {
    empty.classList.remove('hidden');
    list.classList.add('hidden');
    return;
  }

  empty.classList.add('hidden');
  list.classList.remove('hidden');
  list.innerHTML = state.lines.map(line => renderSubtitleRowHtml(line, false)).join('');

  if (scrollToBottom) {
    const wrap = document.getElementById('stage-wrapper');
    wrap.scrollTop = wrap.scrollHeight;
  }
}

function renderVodList() {
  const el = document.getElementById('vod-list');
  if (!el) return;
  if (state.vodLines.length === 0) {
    el.innerHTML = '<div class="field-hint" style="text-align:center; padding:24px 0;">尚無轉錄字幕段落，請稍候或檢查音訊內容</div>';
    return;
  }
  el.innerHTML = state.vodLines.map(item => renderSubtitleRowHtml(item, true)).join('');
}

async function toggleStar(id, isVod = false) {
  const list = isVod ? state.vodLines : state.lines;
  const line = list.find(l => l.id === id);
  if (!line) return;
  line.starred = !line.starred;
  if (db && (!isVod || !state.isVodDemo)) {
    await dbPut('lines', line);
  }
  if (isVod) {
    renderVodList();
  } else {
    renderLiveStage();
  }
  showToast(line.starred ? '已收藏金句' : '已取消收藏');
}

function startEditLine(id, isVod = false) {
  const list = isVod ? state.vodLines : state.lines;
  const line = list.find(l => l.id === id);
  const prefix = isVod ? 'vod-tgt-' : 'tgt-';
  const el = document.getElementById(prefix + id);
  if (!line || !el) return;
  el.innerHTML = `
    <div class="edit-inline">
      <input id="edit-in-${escapeHtml(id)}" type="text" value="${escapeHtml(line.translated)}" aria-label="行內編輯譯文" />
      <button type="button" onclick="saveEditLine('${escapeHtml(id)}', ${isVod})">儲存</button>
    </div>
  `;
  const input = document.getElementById('edit-in-' + id);
  input.focus();
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveEditLine(id, isVod);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (isVod) renderVodList();
      else renderLiveStage();
    }
  });
}

async function saveEditLine(id, isVod = false) {
  const list = isVod ? state.vodLines : state.lines;
  const line = list.find(l => l.id === id);
  const input = document.getElementById('edit-in-' + id);
  if (!line || !input) return;
  line.translated = input.value.trim() || line.translated;
  if (db && (!isVod || !state.isVodDemo)) {
    await dbPut('lines', line);
  }
  if (isVod) {
    renderVodList();
  } else {
    renderLiveStage();
    syncTheaterUI();
  }
}

/* ==========================================================================
   Glossary & IndexedDB Session Management UI
   ========================================================================== */
function renderGlossaryUI() {
  const el = document.getElementById('glossary-items');
  el.innerHTML = state.glossary.map(g => {
    const srcText = g.src || g.source;
    const tgtText = g.tgt || g.target;
    return `
      <div class="list-item">
        <div style="display:flex; align-items:center; gap:10px; min-width:0;">
          <label class="switch">
            <input type="checkbox" ${g.enabled !== false ? 'checked' : ''} aria-label="啟用詞條 ${escapeHtml(srcText)}" onchange="toggleGlossary('${escapeHtml(g.id)}')" />
            <span class="slider"></span>
          </label>
          <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
            <span style="color:var(--text-secondary);">${escapeHtml(srcText)}</span>
            <span style="color:var(--accent); margin:0 6px;">→</span>
            <strong>${escapeHtml(tgtText)}</strong>
          </div>
        </div>
        <button type="button" class="icon-btn" onclick="deleteGlossary('${escapeHtml(g.id)}')" title="刪除" aria-label="刪除詞條 ${escapeHtml(srcText)}">✕</button>
      </div>
    `;
  }).join('');
}

async function addGlossaryTerm(e) {
  e.preventDefault();
  const s = document.getElementById('g-src-input').value.trim();
  const t = document.getElementById('g-tgt-input').value.trim();
  if (!s || !t) return;
  const item = normalizeGlossaryItem({
    id: 'g_' + Date.now(),
    src: s,
    tgt: t,
    enabled: true,
    updatedAt: Date.now()
  });
  state.glossary.unshift(item);
  if (db) await dbPut('glossary', item);
  document.getElementById('g-src-input').value = '';
  document.getElementById('g-tgt-input').value = '';
  renderGlossaryUI();
  renderLiveStage();
  if (state.mode === 'vod') renderVodList();
  showToast(`已新增詞條：${s} → ${t}`);
}

async function toggleGlossary(id) {
  const item = state.glossary.find(g => g.id === id);
  if (!item) return;
  item.enabled = !item.enabled;
  item.updatedAt = Date.now();
  if (db) await dbPut('glossary', item);
  renderLiveStage();
  if (state.mode === 'vod') renderVodList();
}

async function deleteGlossary(id) {
  state.glossary = state.glossary.filter(g => g.id !== id);
  if (db) await dbDelete('glossary', id);
  renderGlossaryUI();
  renderLiveStage();
  if (state.mode === 'vod') renderVodList();
}

function updateStatsUI() {
  if (!state.currentSession) return;
  document.getElementById('stat-req-count').textContent = state.currentSession.requestCount || 0;
  document.getElementById('stat-saved-count').textContent = state.currentSession.savedCount || 0;
}

async function refreshSessionListUI() {
  if (!db) return;
  const sessions = await dbGetAll('sessions');
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  document.getElementById('db-size-val').textContent = await estimateStorageText(sessions.length);

  const listEl = document.getElementById('session-list');
  listEl.innerHTML = sessions.map(s => {
    const isCurrent = state.currentSession && s.id === state.currentSession.id;
    const modeTag = s.mode === 'vod' ? 'VOD · ' : '';
    return `
      <div class="list-item ${isCurrent ? 'active-session' : ''}" style="cursor:pointer;" onclick="selectSession('${escapeHtml(s.id)}')">
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(s.title)}</div>
          <div class="session-meta">${modeTag}${s.lineCount || 0} 句 · 已省 ${s.savedCount || 0} 次</div>
        </div>
        <div style="display:flex; gap:4px;" onclick="event.stopPropagation();">
          <button type="button" class="icon-btn" onclick="exportSessionById('${escapeHtml(s.id)}')" title="匯出 Markdown" aria-label="匯出場次筆記">↓</button>
          <button type="button" class="icon-btn" onclick="deleteSessionById('${escapeHtml(s.id)}')" title="刪除場次" aria-label="刪除場次">✕</button>
        </div>
      </div>
    `;
  }).join('');
}

async function selectSession(id) {
  await loadSession(id, true);
  closeDrawers();
  showToast('已載入歷史場次字幕');
}

async function deleteSessionById(id) {
  await dbDeleteSessionAndLines(id);
  if (state.currentSession && state.currentSession.id === id) {
    await initOrLoadLatestSession();
  } else {
    await refreshSessionListUI();
  }
  showToast('已刪除該場次紀錄');
}

function requestClearAllDB() {
  document.getElementById('db-confirm-box').classList.remove('hidden');
}

function cancelClearAllDB() {
  document.getElementById('db-confirm-box').classList.add('hidden');
}

async function confirmClearAllDB() {
  cancelClearAllDB();
  await dbClearSessionsAndLines();
  await createNewSession(false, { mode: 'live' });
  showToast('已清空全部 IndexedDB 字幕紀錄');
}

/* ==========================================================================
   Theater Mode & Document PiP
   ========================================================================== */
function openTheaterMode() {
  document.getElementById('theater-overlay').classList.remove('hidden');
  syncTheaterUI();
}

function closeTheaterMode() {
  document.getElementById('theater-overlay').classList.add('hidden');
}

function syncTheaterUI() {
  const activeList = state.mode === 'vod' ? state.vodLines : state.lines;
  const len = activeList.length;
  if (len >= 1) {
    const curr = activeList[len - 1];
    document.getElementById('th-curr-tgt').innerHTML = highlightGlossary(curr.translated);
    document.getElementById('th-curr-src').textContent = curr.original;
    if (docPipWin && !docPipWin.closed) {
      const pt = docPipWin.document.getElementById('pip-tgt');
      const ps = docPipWin.document.getElementById('pip-src');
      if (pt) pt.textContent = curr.translated;
      if (ps) ps.textContent = curr.original;
    }
  }
  if (len >= 2) {
    const prev = activeList[len - 2];
    document.getElementById('th-prev-tgt').innerHTML = highlightGlossary(prev.translated);
    document.getElementById('th-prev-src').textContent = prev.original;
  }
}

function starLatestLine() {
  const activeList = state.mode === 'vod' ? state.vodLines : state.lines;
  if (activeList.length === 0) return;
  toggleStar(activeList[activeList.length - 1].id, state.mode === 'vod');
}

async function openDocumentPiP() {
  if (!('documentPictureInPicture' in window)) {
    showToast('此瀏覽器不支援置頂小窗，請直接使用劇院條模式', 'amber');
    return;
  }
  try {
    docPipWin = await window.documentPictureInPicture.requestWindow({ width: 440, height: 150 });
    docPipWin.document.body.style.cssText = 'margin:0;background:#0c0d10;color:#f3f4f6;font-family:-apple-system,sans-serif;padding:16px;display:flex;flex-direction:column;justify-content:center;height:100vh;box-sizing:border-box;border:1px solid #8b5cf6;';
    docPipWin.document.body.innerHTML = `
      <div id="pip-tgt" style="font-size:19px;font-weight:700;line-height:1.4;">等待直播字幕…</div>
      <div id="pip-src" style="font-size:12px;color:#9ca3af;margin-top:6px;">LiveSub 置頂字幕小窗</div>
    `;
    syncTheaterUI();
  } catch (e) {
    showToast('無法開啟置頂小窗，已維持劇院條模式', 'amber');
  }
}

/* ==========================================================================
   Export Helpers (.md & .srt)
   ========================================================================== */
function exportCurrentSession(format) {
  const list = state.mode === 'vod' ? state.vodLines : state.lines;
  if (!list || list.length === 0) {
    showToast('目前尚無字幕可匯出', 'amber');
    return;
  }
  if (format === 'srt') {
    const defaultDur = state.mode === 'vod' ? 10 : 5;
    const srt = list.map((l, i) => {
      const s = l.sourceSec != null ? Number(l.sourceSec) : i * defaultDur;
      const rawEnd = l.endSec != null ? Number(l.endSec) : s + defaultDur;
      const nextStart = list[i + 1] && list[i + 1].sourceSec != null ? Number(list[i + 1].sourceSec) : null;
      const end = nextStart != null && nextStart > s ? Math.min(rawEnd, nextStart) : rawEnd;
      return `${i + 1}\n${fmtSrt(s)} --> ${fmtSrt(end)}\n${l.translated}\n${l.original}\n`;
    }).join('\n');
    downloadFile(srt, `LiveSub-${todayStr()}.srt`, 'text/plain;charset=utf-8');
    showToast('已匯出雙語 .srt 字幕檔');
  } else {
    let md = `# LiveSub 翻譯紀錄 (${todayStr()})\n\n`;
    list.forEach(l => {
      md += `- **[${l.timestamp}]** ${l.starred ? '⭐ ' : ''}${l.translated}\n  > ${l.original}\n\n`;
    });
    downloadFile(md, `LiveSub-${todayStr()}.md`, 'text/markdown;charset=utf-8');
    showToast('已匯出 Markdown 雙語筆記');
  }
}

async function exportSessionById(sessionId) {
  const lines = await dbGetLinesBySession(sessionId);
  if (lines.length === 0) {
    showToast('該場次尚無字幕', 'amber');
    return;
  }
  let md = `# LiveSub 歷史場次紀錄\n\n`;
  lines.forEach(l => {
    md += `- **[${l.timestamp}]** ${l.starred ? '⭐ ' : ''}${l.translated}\n  > ${l.original}\n\n`;
  });
  downloadFile(md, `LiveSub-${sessionId}.md`, 'text/markdown;charset=utf-8');
  showToast('已匯出該場次筆記');
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* ==========================================================================
   Utilities
   ========================================================================== */
function fmtSec(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(Math.floor(safe % 60)).padStart(2, '0');
  return `${m}:${s}`;
}

function fmtSrt(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(safe * 1000);
  const h = String(Math.floor(totalMs / 3600000)).padStart(2, '0');
  const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, '0');
  const ms = String(totalMs % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${ms}`;
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
