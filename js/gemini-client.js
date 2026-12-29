/* ==========================================================================
   LiveSub Studio v4.0 - Cloud Zero-Key Client, Streaming WebSocket & SSE
   ========================================================================== */

const GEMINI_REST_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const LANG_TO_BCP47_CLIENT = {
  KO: ['ko-KR'],
  JA: ['ja-JP'],
  EN: ['en-US'],
  AUTO: []
};

function resolveBackendBaseUrl() {
  const norm = typeof normalizeBackendUrl === 'function'
    ? normalizeBackendUrl
    : (v) => String(v || '').trim().replace(/\/+$/, '');

  const stored = typeof getStoredBackendUrl === 'function' ? norm(getStoredBackendUrl()) : '';
  if (stored) return stored;

  const configured = (window.LIVESUB_DATA && window.LIVESUB_DATA.DEFAULT_BACKEND_URL)
    ? norm(window.LIVESUB_DATA.DEFAULT_BACKEND_URL)
    : '';
  if (configured) return configured;

  if (window.location && /^https?:$/i.test(window.location.protocol)) {
    if (/\.github\.io$/i.test(window.location.hostname || '')) {
      return '';
    }
    return window.location.origin.replace(/\/+$/, '');
  }
  return '';
}

async function probeCloudBackend() {
  const base = resolveBackendBaseUrl();
  if (!base) {
    return { cloudReady: false, offline: true, baseUrl: '' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2200);
  try {
    const res = await fetch(`${base}/api/health`, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store'
    });
    if (!res.ok) {
      return { cloudReady: false, offline: true, baseUrl: base };
    }
    const data = await res.json();
    return {
      cloudReady: Boolean(data && data.cloudReady),
      offline: false,
      baseUrl: base,
      liveModel: data.liveModel || 'gemini-transcribe-live-1',
      translateModel: data.translateModel || 'gemini-3.5-flash-lite'
    };
  } catch (e) {
    return { cloudReady: false, offline: true, baseUrl: base };
  } finally {
    clearTimeout(timer);
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function decodeWsDataToText(data) {
  if (typeof data === 'string') return data;
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return await data.text();
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  return '';
}

function extractCustomVocabulary(glossary) {
  const set = new Set();
  for (const g of glossary || []) {
    if (!g || g.enabled === false) continue;
    const src = String(g.src != null ? g.src : (g.source || '')).trim();
    const tgt = String(g.tgt != null ? g.tgt : (g.target || '')).trim();
    if (src) set.add(src);
    if (tgt && tgt.length <= 32) set.add(tgt);
    if (set.size >= 200) break;
  }
  return Array.from(set);
}

function buildLocalLiveSetup({ lang, glossary, liveModel }) {
  const key = String(lang || 'KO').toUpperCase();
  const languageCodes = Object.prototype.hasOwnProperty.call(LANG_TO_BCP47_CLIENT, key)
    ? LANG_TO_BCP47_CLIENT[key]
    : ['ko-KR'];
  const vocab = extractCustomVocabulary(glossary);

  const inputAudioTranscription = { languageCodes };
  if (vocab.length > 0) {
    inputAudioTranscription.customVocabulary = vocab;
  }

  return {
    model: `models/${String(liveModel || 'gemini-transcribe-live-1').replace(/^models\//, '')}`,
    generationConfig: {
      responseModalities: ['TEXT']
    },
    inputAudioTranscription
  };
}

class GeminiLiveSession {
  constructor(options = {}) {
    this.lang = options.lang || 'KO';
    this.glossary = options.glossary || [];
    this.onInterim = options.onInterim || (() => {});
    this.onFinal = options.onFinal || (() => {});
    this.onStatus = options.onStatus || (() => {});
    this.onError = options.onError || (() => {});

    this.activeWs = null;
    this.pendingSwapWs = null;
    this.closedByUser = false;
    this.softRotateAt = 0;
    this.hardRotateTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 5;
    this.rotationInProgress = false;
    this.isSpeechActive = false;
    this.activeTurnStartedAt = 0;
    this.lastInterimText = '';
    this.committedPrefix = '';
    this.lastCommittedFinalText = '';
    this.lastCommittedAt = 0;
    this.lastServerTranscriptAt = 0;
    this.lastActiveSpeechSentAt = 0;
    this.activityEndCommitTimer = null;
    this.idleCommitTimer = null;
    this.connectionMode = 'cloud';
  }

  updateConfig({ lang, glossary } = {}) {
    let langChanged = false;
    if (lang && lang !== this.lang) {
      this.lang = lang;
      langChanged = true;
    }
    if (Array.isArray(glossary)) {
      this.glossary = glossary;
    }
    if (langChanged && this.activeWs && !this.closedByUser) {
      this.rotateSession();
    }
  }

  async fetchConnectionTicket() {
    const base = resolveBackendBaseUrl();
    const vocab = extractCustomVocabulary(this.glossary);
    const personalKey = typeof getStoredApiKey === 'function' ? getStoredApiKey() : '';

    if (base && state && state.cloudStatus === 'ready') {
      const res = await fetch(`${base}/api/live-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lang: this.lang,
          customVocabulary: vocab
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok && data.wsUrl) {
          this.connectionMode = data.mode || 'ephemeral';
          return data;
        }
      }
    }

    if (personalKey && personalKey.length > 10) {
      this.connectionMode = 'byok';
      return {
        ok: true,
        mode: 'byok',
        wsUrl: `${GEMINI_WS_BASE}?key=${encodeURIComponent(personalKey)}`,
        relayWsUrl: '',
        setup: buildLocalLiveSetup({
          lang: this.lang,
          glossary: this.glossary,
          liveModel: 'gemini-transcribe-live-1'
        })
      };
    }

    throw new Error('雲端服務尚未連線，請確認後端 Worker 或於設定填入備援金鑰');
  }

  openSocketWithTicket(ticket, tryRelayFallback = true) {
    return new Promise((resolve, reject) => {
      const targetUrl = ticket.wsUrl;
      const ws = new WebSocket(targetUrl);
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch (e) {}
          reject(new Error('串流連線逾時'));
        }
      }, 7000);

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ setup: ticket.setup }));
        } catch (e) {}
      });

      ws.addEventListener('message', async (event) => {
        try {
          const text = await decodeWsDataToText(event.data);
          if (!text) return;
          const msg = JSON.parse(text);
          if (!settled && msg.setupComplete) {
            settled = true;
            clearTimeout(timeout);
            resolve(ws);
            return;
          }
          if (ws === this.activeWs) {
            this.handleServerMessage(msg);
          }
        } catch (e) {}
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          if (tryRelayFallback && ticket.relayWsUrl && ticket.wsUrl !== ticket.relayWsUrl) {
            this.connectionMode = 'relay';
            this.openSocketWithTicket({ ...ticket, wsUrl: ticket.relayWsUrl }, false)
              .then(resolve)
              .catch(reject);
            return;
          }
          reject(new Error('串流 WebSocket 連線失敗'));
        }
      });

      ws.addEventListener('close', (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          if (tryRelayFallback && ticket.relayWsUrl && ticket.wsUrl !== ticket.relayWsUrl) {
            this.connectionMode = 'relay';
            this.openSocketWithTicket({ ...ticket, wsUrl: ticket.relayWsUrl }, false)
              .then(resolve)
              .catch(reject);
            return;
          }
          reject(new Error(`串流連線中斷 (${e.code || 1006})`));
          return;
        }
        if (ws === this.activeWs && !this.closedByUser && !this.rotationInProgress) {
          this.reconnectInBackground();
        }
      });
    });
  }

  async connect() {
    this.closedByUser = false;
    const ticket = await this.fetchConnectionTicket();
    this.activeWs = await this.openSocketWithTicket(ticket, true);
    this.scheduleRotationTimers();
    this.onStatus(this.connectionMode);
  }

  scheduleRotationTimers() {
    if (this.hardRotateTimer) {
      clearTimeout(this.hardRotateTimer);
      this.hardRotateTimer = null;
    }
    this.softRotateAt = Date.now() + 8.5 * 60 * 1000;
    this.hardRotateTimer = setTimeout(() => {
      if (!this.closedByUser) {
        this.rotateSession();
      }
    }, 9.5 * 60 * 1000);
  }

  async rotateSession() {
    if (this.closedByUser || this.rotationInProgress) return;
    this.rotationInProgress = true;
    let candidateWs = null;
    try {
      const ticket = await this.fetchConnectionTicket();
      candidateWs = await this.openSocketWithTicket(ticket, true);
      this.pendingSwapWs = candidateWs;
      if (this.closedByUser) {
        try { candidateWs.close(1000, 'closed'); } catch (e) {}
        this.pendingSwapWs = null;
        return;
      }
      const oldWs = this.activeWs;
      this.activeWs = candidateWs;
      this.pendingSwapWs = null;
      this.reconnectAttempts = 0;
      this.scheduleRotationTimers();
      this.onStatus(this.connectionMode);
      if (oldWs) {
        try { oldWs.close(1000, 'session rotated'); } catch (e) {}
      }
    } catch (e) {
      if (candidateWs) {
        try { candidateWs.close(1000, 'failed swap'); } catch (err) {}
      }
      this.pendingSwapWs = null;
      this.onError(e);
      throw e;
    } finally {
      this.rotationInProgress = false;
    }
  }

  reconnectInBackground() {
    if (this.closedByUser || this.rotationInProgress || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.onError(new Error('串流重連已達上限，請點擊停止後重新開始'));
      return;
    }
    const delayMs = Math.min(12000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.onStatus('reconnecting');
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      try {
        await this.rotateSession();
      } catch (e) {
        this.reconnectInBackground();
      }
    }, delayMs);
  }

  clearCommitTimers() {
    if (this.activityEndCommitTimer) {
      clearTimeout(this.activityEndCommitTimer);
      this.activityEndCommitTimer = null;
    }
    if (this.idleCommitTimer) {
      clearTimeout(this.idleCommitTimer);
      this.idleCommitTimer = null;
    }
  }

  stripCommittedPrefix(text) {
    const clean = String(text || '').trim();
    if (!this.committedPrefix) return clean;
    if (clean.startsWith(this.committedPrefix)) {
      return clean.slice(this.committedPrefix.length).trim();
    }
    this.committedPrefix = '';
    return clean;
  }

  commitFinalOnce(rawText, resetTurnPrefix = true) {
    const clean = String(rawText || '').trim();
    if (!clean) return;
    const now = Date.now();
    this.clearCommitTimers();
    if (clean === this.lastCommittedFinalText && now - this.lastCommittedAt < 2500) {
      if (resetTurnPrefix) {
        this.lastInterimText = '';
        this.committedPrefix = '';
      }
      return;
    }
    const startedAt = this.activeTurnStartedAt || now;
    this.lastCommittedFinalText = clean;
    this.lastCommittedAt = now;
    if (resetTurnPrefix) {
      this.lastInterimText = '';
      this.committedPrefix = '';
      this.activeTurnStartedAt = 0;
    } else {
      this.activeTurnStartedAt = now;
    }
    this.onFinal(clean, startedAt);
  }

  scheduleIdleCommit(cleanTail) {
    if (this.idleCommitTimer) {
      clearTimeout(this.idleCommitTimer);
      this.idleCommitTimer = null;
    }
    const hasSentenceEnd = /[.!?。！？]$/.test(cleanTail);
    const delayMs = hasSentenceEnd ? 650 : 1100;
    this.idleCommitTimer = setTimeout(() => {
      this.idleCommitTimer = null;
      const tail = this.stripCommittedPrefix(this.lastInterimText);
      if (!this.closedByUser && tail) {
        this.committedPrefix = this.lastInterimText;
        this.commitFinalOnce(tail, false);
      }
    }, delayMs);
  }

  maybeCommitCompletedClause(fullInterim) {
    const tail = this.stripCommittedPrefix(fullInterim);
    if (tail.length < 18) return tail;
    // If a complete sentence ended AND new words have started after it, commit the completed sentence immediately
    const match = tail.match(/^(.+?[.!?。！？])\s+(.+)$/);
    if (match && match[1].trim().length >= 8) {
      const doneSentence = match[1].trim();
      const idx = fullInterim.indexOf(doneSentence, this.committedPrefix.length);
      if (idx !== -1) {
        this.committedPrefix = fullInterim.slice(0, idx + doneSentence.length).trim();
        this.commitFinalOnce(doneSentence, false);
        return this.stripCommittedPrefix(fullInterim);
      }
    }
    // Soft length boundary for continuous speech with no punctuation (>= 48 chars at word boundary)
    if (tail.length >= 48) {
      const splitAt = tail.lastIndexOf(' ', 44);
      if (splitAt >= 20) {
        const chunk = tail.slice(0, splitAt).trim();
        const idx = fullInterim.indexOf(chunk, this.committedPrefix.length);
        if (idx !== -1) {
          this.committedPrefix = fullInterim.slice(0, idx + chunk.length).trim();
          this.commitFinalOnce(chunk, false);
          return this.stripCommittedPrefix(fullInterim);
        }
      }
    }
    return tail;
  }

  handleServerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.goAway) {
      this.rotateSession();
      return;
    }

    const sc = msg.serverContent || {};
    const va = msg.voiceActivity || {};

    if (va.type === 'ACTIVITY_START' || sc.speechState === 'SPEECH') {
      if (!this.activeTurnStartedAt) {
        this.activeTurnStartedAt = Date.now();
      }
      if (this.activityEndCommitTimer) {
        clearTimeout(this.activityEndCommitTimer);
        this.activityEndCommitTimer = null;
      }
    }

    const interim = sc.interimInputTranscription || sc.interim_input_transcription;
    if (interim && typeof interim.text === 'string' && interim.text.trim()) {
      this.lastServerTranscriptAt = Date.now();
      const clean = interim.text.trim();
      // Only update & reset idle timer when text ACTUALLY changes; ignore identical 250ms server repeats
      if (clean !== this.lastInterimText) {
        this.lastInterimText = clean;
        if (!this.activeTurnStartedAt) {
          this.activeTurnStartedAt = Date.now();
        }
        const remainingTail = this.maybeCommitCompletedClause(clean);
        if (remainingTail) {
          this.onInterim(remainingTail, this.activeTurnStartedAt);
          this.scheduleIdleCommit(remainingTail);
        }
      }
    }

    const finalInput = sc.inputTranscription || sc.input_transcription;
    if (finalInput && typeof finalInput.text === 'string' && finalInput.text.trim()) {
      this.lastServerTranscriptAt = Date.now();
      const cleanFinal = finalInput.text.trim();
      if (finalInput.finished === false) {
        if (cleanFinal !== this.lastInterimText) {
          this.lastInterimText = cleanFinal;
          if (!this.activeTurnStartedAt) {
            this.activeTurnStartedAt = Date.now();
          }
          const remainingTail = this.maybeCommitCompletedClause(cleanFinal);
          if (remainingTail) {
            this.onInterim(remainingTail, this.activeTurnStartedAt);
            this.scheduleIdleCommit(remainingTail);
          }
        }
        return;
      }
      const remaining = this.stripCommittedPrefix(cleanFinal);
      if (remaining) {
        this.commitFinalOnce(remaining, true);
      } else {
        this.clearCommitTimers();
        this.lastInterimText = '';
        this.committedPrefix = '';
        this.activeTurnStartedAt = 0;
      }
      return;
    }

    // Fallback commit: gemini-transcribe-live-1 may emit ACTIVITY_END/NON_SPEECH without inputTranscription
    const utteranceEnded =
      va.type === 'ACTIVITY_END' ||
      sc.speechState === 'NON_SPEECH' ||
      sc.generationComplete === true;
    if (utteranceEnded && this.lastInterimText && !this.activityEndCommitTimer) {
      this.activityEndCommitTimer = setTimeout(() => {
        this.activityEndCommitTimer = null;
        const remaining = this.stripCommittedPrefix(this.lastInterimText);
        if (!this.closedByUser && remaining) {
          this.commitFinalOnce(remaining, true);
        } else {
          this.lastInterimText = '';
          this.committedPrefix = '';
        }
      }, 150);
    }
  }

  sendPcm16Chunk(arrayBuffer, hasActiveSpeech = false) {
    if (!this.activeWs || this.activeWs.readyState !== 1) return;
    const now = Date.now();
    if (hasActiveSpeech) {
      if (!this.lastActiveSpeechSentAt) this.lastActiveSpeechSentAt = now;
      // Watchdog: if active speech is sent continuously for 18s with zero upstream transcripts, rotate socket
      const lastActivity = Math.max(this.lastServerTranscriptAt || 0, this.lastCommittedAt || 0);
      if (lastActivity > 0 && now - lastActivity > 18000 && now - this.lastActiveSpeechSentAt > 18000) {
        this.lastActiveSpeechSentAt = now;
        this.lastServerTranscriptAt = now;
        this.rotateSession().catch(() => {});
        return;
      }
    }
    const base64 = arrayBufferToBase64(arrayBuffer);
    this.activeWs.send(JSON.stringify({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: base64
        }
      }
    }));
  }

  sendAudioStreamEnd() {
    if (!this.activeWs || this.activeWs.readyState !== 1) return;
    this.activeWs.send(JSON.stringify({
      realtimeInput: {
        audioStreamEnd: true
      }
    }));
    if (!this.closedByUser && Date.now() >= this.softRotateAt) {
      this.rotateSession();
    }
  }

  close() {
    this.closedByUser = true;
    this.clearCommitTimers();
    if (this.hardRotateTimer) {
      clearTimeout(this.hardRotateTimer);
      this.hardRotateTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pendingSwapWs) {
      try { this.pendingSwapWs.close(1000, 'user stopped'); } catch (e) {}
      this.pendingSwapWs = null;
    }
    if (this.activeWs) {
      try { this.activeWs.close(1000, 'user stopped'); } catch (e) {}
      this.activeWs = null;
    }
  }
}

async function fetchDirectGeminiWithThinkingFallback(url, payload, signal) {
  const sendReq = (bodyObj) => fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj)
  });

  let res = await sendReq(payload);
  if (
    res.status === 400 &&
    payload &&
    payload.generationConfig &&
    payload.generationConfig.thinkingConfig
  ) {
    const cleanConfig = { ...payload.generationConfig };
    delete cleanConfig.thinkingConfig;
    res = await sendReq({ ...payload, generationConfig: cleanConfig });
  }
  return res;
}

const CLIENT_TRANSLATE_MODEL_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-4-hydrogen'
];
const CLIENT_VOD_MODEL_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-4-hydrogen'
];
const CLIENT_FALLBACK_STATUSES = new Set([400, 403, 404, 429, 500, 502, 503, 504]);

function buildDirectThinkingConfig(modelName) {
  const name = String(modelName || '');
  if (/^gemma-/i.test(name)) return null;
  return /^gemini-4-/i.test(name)
    ? { thinkingLevel: 'LOW' }
    : { thinkingBudget: 0 };
}

async function fetchDirectGeminiWithModelFallback({ primaryModel, fallbackList = CLIENT_TRANSLATE_MODEL_FALLBACKS, endpointSuffix, payload, signal }) {
  const candidates = Array.from(new Set(
    [primaryModel, ...fallbackList].map(m => String(m || '').trim()).filter(Boolean)
  ));
  let lastRes = null;
  let rateLimitedRes = null;
  for (const modelName of candidates) {
    if (signal && signal.aborted) break;
    const url = `${GEMINI_REST_BASE}${encodeURIComponent(modelName)}:${endpointSuffix}`;
    const baseGenConfig = { ...(payload && payload.generationConfig ? payload.generationConfig : {}) };
    const thinkingCfg = buildDirectThinkingConfig(modelName);
    if (thinkingCfg) {
      baseGenConfig.thinkingConfig = thinkingCfg;
    } else {
      delete baseGenConfig.thinkingConfig;
    }
    const res = await fetchDirectGeminiWithThinkingFallback(
      url,
      { ...payload, generationConfig: baseGenConfig },
      signal
    );
    if (res.ok) {
      return res;
    }
    if (res.status === 429 && !rateLimitedRes) {
      rateLimitedRes = res;
    }
    lastRes = res;
    if (!CLIENT_FALLBACK_STATUSES.has(res.status)) {
      return res;
    }
  }
  return rateLimitedRes || lastRes;
}

function buildDirectTranslatePrompt(text, lang, glossary, prevLines) {
  const glossaryList = (glossary || [])
    .filter(g => g.enabled !== false && (g.src || g.source) && (g.tgt || g.target))
    .map(g => `${g.src || g.source} -> ${g.tgt || g.target}`)
    .join(', ');
  const prevCtx = (prevLines || [])
    .slice(-3)
    .map(l => l.translated)
    .filter(Boolean)
    .join(' / ');
  return `你是追星直播即時口譯員。請將以下逐字稿精準翻成台灣繁體中文，保留親切自然的說話語氣。\n來源語言：${lang || 'KO'}\n專有名詞對照：${glossaryList || '無'}\n前文脈絡：${prevCtx || '無'}\n規則：只輸出繁體中文譯文，不加解釋或原文。\n原文：${text}`;
}

async function readSseTextStream(res, onDelta, isUpstreamGemini = false) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const obj = JSON.parse(raw);
      if (isUpstreamGemini) {
        const parts = obj?.candidates?.[0]?.content?.parts || [];
        let delta = '';
        for (const p of parts) {
          if (p && !p.thought && typeof p.text === 'string') delta += p.text;
        }
        if (delta) {
          accumulated += delta;
          if (onDelta) onDelta(delta, accumulated);
        }
      } else {
        if (typeof obj.delta === 'string' && obj.delta) {
          accumulated += obj.delta;
          if (onDelta) onDelta(obj.delta, accumulated);
        } else if (obj.done && typeof obj.translated === 'string' && !accumulated) {
          accumulated = obj.translated;
          if (onDelta) onDelta(accumulated, accumulated);
        }
      }
    } catch (e) {}
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) processLine(line);
  }
  if (buffer) processLine(buffer);
  return accumulated.trim();
}

async function streamTranslateViaOllama({ ollamaUrl, ollamaModel, text, lang, glossary, prevLines, signal, onDelta }) {
  const cleanUrl = String(ollamaUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');
  const modelName = String(ollamaModel || 'translategemma:4b').trim() || 'translategemma:4b';
  const prompt = buildDirectTranslatePrompt(text, lang, glossary, prevLines);
  const res = await fetch(`${cleanUrl}/api/chat`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: modelName,
      keep_alive: '15m',
      stream: true,
      options: { temperature: 0.2, num_predict: 160 },
      messages: [
        { role: 'user', content: prompt }
      ]
    })
  });
  if (!res.ok || !res.body) {
    throw new Error(`Ollama 錯誤 (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const delta = (obj.message && typeof obj.message.content === 'string')
          ? obj.message.content
          : (typeof obj.response === 'string' ? obj.response : '');
        if (delta) {
          accumulated += delta;
          if (onDelta) onDelta(delta, accumulated);
        }
      } catch (e) {}
    }
  }
  return { ok: true, translated: accumulated.trim(), engine: 'ollama' };
}

async function streamTranslateText({
  text,
  lang,
  glossary,
  prevLines,
  model,
  signal,
  onDelta
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return { ok: true, translated: '' };

  if (typeof state !== 'undefined' && state && state.prefs && state.prefs.ollamaEnabled) {
    try {
      return await streamTranslateViaOllama({
        ollamaUrl: state.prefs.ollamaUrl,
        ollamaModel: state.prefs.ollamaModel,
        text: cleanText,
        lang,
        glossary,
        prevLines,
        signal,
        onDelta
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      console.warn('Ollama 本機翻譯不可用，自動切回雲端翻譯:', err);
    }
  }

  const base = resolveBackendBaseUrl();
  const personalKey = typeof getStoredApiKey === 'function' ? getStoredApiKey() : '';

  if (base && state && state.cloudStatus === 'ready') {
    const res = await fetch(`${base}/api/translate-stream`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: cleanText,
        lang: lang || 'KO',
        glossary: glossary || [],
        prevLines: (prevLines || []).slice(-3)
      })
    });

    if (res.status === 429) {
      return { ok: false, rateLimited: true, backoffMs: 8000 };
    }
    if (!res.ok) {
      throw new Error(`翻譯服務錯誤 (${res.status})`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) {
      const translated = await readSseTextStream(res, onDelta, false);
      return { ok: true, translated };
    }
    const json = await res.json();
    return { ok: true, translated: String(json.translated || '').trim() };
  }

  if (personalKey && personalKey.length > 10) {
    const modelName = model || 'gemini-3.5-flash-lite';
    const prompt = buildDirectTranslatePrompt(cleanText, lang, glossary, prevLines);
    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2
      }
    };
    const res = await fetchDirectGeminiWithModelFallback({
      primaryModel: modelName,
      endpointSuffix: `streamGenerateContent?alt=sse&key=${encodeURIComponent(personalKey)}`,
      payload: body,
      signal
    });
    if (res.status === 429) {
      return { ok: false, rateLimited: true, backoffMs: 12000 };
    }
    if (!res.ok) {
      throw new Error(`API 錯誤 (${res.status})`);
    }
    const translated = await readSseTextStream(res, onDelta, true);
    return { ok: true, translated };
  }

  throw new Error('缺少可用的雲端連線或備援金鑰');
}

function parseVodSegmentsClient(rawText, durationSec = 10) {
  const dur = Math.max(0.5, Number(durationSec) || 10);
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const extract = (s) => {
    const parsed = JSON.parse(s);
    let arr = [];
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && Array.isArray(parsed.segments)) arr = parsed.segments;
    else if (parsed && typeof parsed === 'object' && (parsed.original || parsed.translated)) arr = [parsed];
    return arr
      .map((item) => {
        const original = String(item.original || '').trim();
        const translated = String(item.translated || '').trim();
        if (!original && !translated) return null;
        const offsetSec = Number.isFinite(Number(item.offsetSec))
          ? Math.max(0, Math.min(dur - 0.1, Number(item.offsetSec)))
          : 0;
        const endOffsetSec = Number.isFinite(Number(item.endOffsetSec))
          ? Math.max(offsetSec + 0.3, Math.min(dur, Number(item.endOffsetSec)))
          : dur;
        return {
          offsetSec: Number(offsetSec.toFixed(2)),
          endOffsetSec: Number(endOffsetSec.toFixed(2)),
          original: original || translated,
          translated: translated || original
        };
      })
      .filter(Boolean);
  };
  try {
    return extract(cleaned);
  } catch (e) {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try { return extract(cleaned.slice(first, last + 1)); } catch (err) {}
    }
    return [];
  }
}

async function requestVodSegmentSubtitle({
  base64Audio,
  mimeType,
  durationSec,
  lang,
  glossary,
  prevLines,
  model,
  signal
}) {
  const base = resolveBackendBaseUrl();
  const personalKey = typeof getStoredApiKey === 'function' ? getStoredApiKey() : '';

  if (base && state && state.cloudStatus === 'ready') {
    const res = await fetch(`${base}/api/vod-chunk`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base64Audio,
        mimeType: mimeType || 'audio/wav',
        durationSec: durationSec || 10,
        lang: lang || 'KO',
        glossary: glossary || [],
        prevLines: (prevLines || []).slice(-3)
      })
    });
    if (res.status === 429) {
      return { ok: false, rateLimited: true, backoffMs: 12000 };
    }
    if (!res.ok) {
      throw new Error(`VOD 轉錄服務錯誤 (${res.status})`);
    }
    const data = await res.json();
    return { ok: true, segments: Array.isArray(data.segments) ? data.segments : [] };
  }

  if (personalKey && personalKey.length > 10) {
    const activeGlossary = (glossary || [])
      .filter(g => g.enabled !== false && (g.src || g.source) && (g.tgt || g.target))
      .map(g => `${g.src || g.source} -> ${g.tgt || g.target}`)
      .join(', ');
    const prevCtx = (prevLines || []).slice(-2).map(l => l.translated).filter(Boolean).join(' / ');
    const dur = Math.max(1, Number(durationSec) || 10);
    const prompt = `你是追星直播回放字幕師。音訊約 ${dur.toFixed(1)} 秒，語言：${lang || 'KO'}。\n專有名詞對照：${activeGlossary || '無'}\n前文脈絡：${prevCtx || '無'}\n若無清晰人聲請回傳 {"segments":[]}。否則依句子分段回傳嚴格 JSON：{"segments":[{"offsetSec":0,"endOffsetSec":4.5,"original":"原文","translated":"台灣繁體中文"}]}`;

    const modelName = model || 'gemini-3.5-flash-lite';
    const payload = {
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: { mimeType: 'audio/wav', data: base64Audio } }
        ]
      }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json'
      }
    };
    const res = await fetchDirectGeminiWithModelFallback({
      primaryModel: modelName,
      fallbackList: CLIENT_VOD_MODEL_FALLBACKS,
      endpointSuffix: `generateContent?key=${encodeURIComponent(personalKey)}`,
      payload,
      signal
    });

    if (res.status === 429) {
      return { ok: false, rateLimited: true, backoffMs: 15000 };
    }
    if (!res.ok) {
      throw new Error(`API 錯誤 (${res.status})`);
    }
    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const raw = parts.filter(p => p && !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    return { ok: true, segments: parseVodSegmentsClient(raw, dur) };
  }

  throw new Error('缺少可用的雲端連線或備援金鑰');
}
