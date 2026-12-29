/* ==========================================================================
   LiveSub Studio v4.0 - Cloudflare Worker (Zero-BYOK Proxy & Token Issuer)
   Zero npm dependencies: pure standard Fetch, SSE ReadableStream & WebSocketPair
   ========================================================================== */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/';
const DEFAULT_LIVE_MODEL = 'gemini-transcribe-live-1';
const DEFAULT_TRANSLATE_MODEL = 'gemini-3.5-flash-lite';
const TRANSLATE_MODEL_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-4-hydrogen'
];
const VOD_MODEL_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-4-hydrogen'
];
const FALLBACK_UPSTREAM_STATUSES = new Set([400, 403, 404, 429, 500, 502, 503, 504]);
const modelCooldownMap = new Map();
let translateRoundRobinIdx = 0;

export function resetModelCooldowns() {
  modelCooldownMap.clear();
  translateRoundRobinIdx = 0;
}
const DEFAULT_ALLOWED_ORIGINS = 'https://yucc28.github.io,http://localhost:8080,http://127.0.0.1:8080,http://localhost:8787,http://127.0.0.1:8787';

const LANG_TO_BCP47 = {
  KO: ['ko-KR'],
  JA: ['ja-JP'],
  EN: ['en-US'],
  AUTO: []
};

const LANG_LABEL = {
  KO: '韓文',
  JA: '日文',
  EN: '英文',
  AUTO: '自動偵測（韓/日/英混合）'
};

function parseAllowedOrigins(env) {
  const raw = (env && env.ALLOWED_ORIGINS != null && String(env.ALLOWED_ORIGINS).trim() !== '')
    ? String(env.ALLOWED_ORIGINS).trim()
    : DEFAULT_ALLOWED_ORIGINS;
  if (raw === '*') return { wildcard: true, list: [] };
  const list = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return { wildcard: false, list };
}

export function isOriginPermitted(request, env) {
  const { wildcard, list } = parseAllowedOrigins(env);
  if (wildcard) return true;

  const url = new URL(request.url);
  const path = url.pathname;
  const originHeader = request.headers.get('Origin');
  const origin = originHeader ? originHeader.trim().replace(/\/+$/, '') : '';

  if (origin) {
    return origin === url.origin || list.includes(origin);
  }

  if (request.method === 'GET' && (path === '/' || path === '/api/health')) {
    return true;
  }

  return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

export function buildCorsHeaders(request, env) {
  const { wildcard, list } = parseAllowedOrigins(env);
  const originHeader = request.headers.get('Origin');
  const origin = originHeader ? originHeader.trim().replace(/\/+$/, '') : '';
  const url = new URL(request.url);
  let allowOrigin = '';

  if (wildcard) {
    allowOrigin = origin || '*';
  } else if (origin && (origin === url.origin || list.includes(origin))) {
    allowOrigin = origin;
  } else if (!origin && list.length > 0) {
    allowOrigin = list[0];
  }

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin'
  };
  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
  }
  return headers;
}

export function jsonResponse(payload, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

export function sanitizeCustomVocabulary(inputList) {
  if (!Array.isArray(inputList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of inputList) {
    const clean = String(item == null ? '' : item).trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 200) break;
  }
  return out;
}

export function normalizeModelResource(modelName, fallbackModel = DEFAULT_LIVE_MODEL) {
  const clean = String(modelName || fallbackModel).replace(/^models\//, '').trim();
  if (!clean.startsWith('gemini-')) {
    return `models/${fallbackModel}`;
  }
  return `models/${clean}`;
}

export function buildLiveSetupConfig({ lang = 'KO', customVocabulary = [], liveModel = DEFAULT_LIVE_MODEL }) {
  const key = String(lang || 'KO').toUpperCase();
  const languageCodes = Object.prototype.hasOwnProperty.call(LANG_TO_BCP47, key)
    ? LANG_TO_BCP47[key]
    : ['ko-KR'];
  const vocab = sanitizeCustomVocabulary(customVocabulary);

  const inputAudioTranscription = {
    languageCodes
  };
  if (vocab.length > 0) {
    inputAudioTranscription.customVocabulary = vocab;
  }

  return {
    model: normalizeModelResource(liveModel, DEFAULT_LIVE_MODEL),
    generationConfig: {
      responseModalities: ['TEXT']
    },
    inputAudioTranscription
  };
}

export function sanitizeSetupPayload(rawText, fallbackLiveModel = DEFAULT_LIVE_MODEL) {
  if (typeof rawText !== 'string') return rawText;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    return rawText;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.setup || typeof parsed.setup !== 'object') {
    return rawText;
  }

  const setup = { ...parsed.setup };
  if ('tools' in setup) {
    delete setup.tools;
  }
  if ('toolConfig' in setup) {
    delete setup.toolConfig;
  }
  setup.model = normalizeModelResource(setup.model, fallbackLiveModel);
  if (!setup.generationConfig || typeof setup.generationConfig !== 'object') {
    setup.generationConfig = { responseModalities: ['TEXT'] };
  }
  return JSON.stringify({ ...parsed, setup });
}

function formatGlossaryLines(glossary) {
  if (!Array.isArray(glossary) || glossary.length === 0) return '無';
  const rows = [];
  for (const g of glossary) {
    if (!g || g.enabled === false) continue;
    const src = String(g.src != null ? g.src : (g.source || '')).trim();
    const tgt = String(g.tgt != null ? g.tgt : (g.target || '')).trim();
    if (src && tgt) rows.push(`${src} -> ${tgt}`);
    if (rows.length >= 100) break;
  }
  return rows.length > 0 ? rows.join(', ') : '無';
}

function formatPrevContext(prevLines) {
  if (!Array.isArray(prevLines) || prevLines.length === 0) return '無';
  const rows = prevLines
    .slice(-3)
    .map((l) => String((l && (l.translated || l)) || '').trim())
    .filter(Boolean);
  return rows.length > 0 ? rows.join(' / ') : '無';
}

export function buildTranslatePrompt({ text, lang, glossary, prevLines }) {
  const srcLabel = LANG_LABEL[String(lang || 'KO').toUpperCase()] || '韓文/日文/英文';
  const glossaryText = formatGlossaryLines(glossary);
  const prevCtx = formatPrevContext(prevLines);

  return [
    '你是韓國/日本偶像直播即時口譯員。請將以下逐字稿精準翻成台灣繁體中文，保留偶像親切寵粉的自然口語、語氣詞與說話節奏。',
    `來源語言參考：${srcLabel}`,
    `專有名詞對照（必須優先採用）：${glossaryText}`,
    `前文脈絡：${prevCtx}`,
    '規則：只輸出繁體中文翻譯結果，不要加任何解釋、括號備註、引號或原文。',
    `原文：${text}`
  ].join('\n');
}

export function buildVodPrompt({ durationSec, lang, glossary, prevLines }) {
  const srcLabel = LANG_LABEL[String(lang || 'KO').toUpperCase()] || '韓文/日文/英文';
  const glossaryText = formatGlossaryLines(glossary);
  const prevCtx = formatPrevContext(prevLines);
  const dur = Math.max(1, Number(durationSec) || 10);

  return [
    `你是專業追星直播回放字幕師。這段音訊長度約 ${dur.toFixed(1)} 秒，來源語言參考：${srcLabel}。`,
    `專有名詞對照（必須優先採用）：${glossaryText}`,
    `前文脈絡：${prevCtx}`,
    '請辨識音訊中的人聲說話段落並翻譯成自然流暢的台灣繁體中文。',
    '若片段僅有背景音樂、空白或環境雜音而無清晰人聲，請回傳 {"segments":[]}。',
    `否則依句子斷句回傳嚴格 JSON：{"segments":[{"offsetSec":0.0,"endOffsetSec":4.5,"original":"原文","translated":"繁體中文翻譯"}]}（offsetSec 需介於 0 到 ${dur.toFixed(1)} 之間）。`
  ].join('\n');
}

export function parseVodSegmentsJson(rawText, durationSec = 10) {
  const dur = Math.max(0.5, Number(durationSec) || 10);
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return [];
  }

  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryExtract = (str) => {
    const parsed = JSON.parse(str);
    let rawList = [];
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && Array.isArray(parsed.segments)) {
      rawList = parsed.segments;
    } else if (parsed && typeof parsed === 'object' && (parsed.original || parsed.translated)) {
      rawList = [parsed];
    }

    const out = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const original = String(item.original != null ? item.original : '').trim();
      const translated = String(item.translated != null ? item.translated : '').trim();
      if (!original && !translated) continue;
      const rawStart = Number(item.offsetSec);
      const start = Number.isFinite(rawStart) ? Math.max(0, Math.min(dur - 0.1, rawStart)) : 0;
      const rawEnd = Number(item.endOffsetSec);
      const end = Number.isFinite(rawEnd) ? Math.max(start + 0.3, Math.min(dur, rawEnd)) : dur;
      out.push({
        offsetSec: Number(start.toFixed(2)),
        endOffsetSec: Number(end.toFixed(2)),
        original: original || translated,
        translated: translated || original
      });
    }
    return out;
  };

  try {
    return tryExtract(cleaned);
  } catch (e) {
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return tryExtract(cleaned.slice(firstObj, lastObj + 1));
      } catch (inner) {}
    }
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return tryExtract(cleaned.slice(firstArr, lastArr + 1));
      } catch (inner) {}
    }
    return [];
  }
}

function buildThinkingConfigForModel(modelName) {
  const name = String(modelName || '');
  if (/^gemma-/i.test(name)) return null;
  return /^gemini-4-/i.test(name)
    ? { thinkingLevel: 'LOW' }
    : { thinkingBudget: 0 };
}

async function callGeminiWithThinkingFallback(url, apiKey, payload, signal) {
  const doFetch = (bodyObj) => fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(bodyObj)
  });

  let res = await doFetch(payload);
  if (
    res.status === 400 &&
    payload &&
    payload.generationConfig &&
    payload.generationConfig.thinkingConfig
  ) {
    const cloneConfig = { ...payload.generationConfig };
    delete cloneConfig.thinkingConfig;
    res = await doFetch({ ...payload, generationConfig: cloneConfig });
  }
  return res;
}

async function callGeminiWithModelFallback({ primaryModel, fallbackList = TRANSLATE_MODEL_FALLBACKS, endpointSuffix, apiKey, payload, signal }) {
  const allCandidates = Array.from(new Set(
    [primaryModel, ...fallbackList].map(m => String(m || '').trim()).filter(Boolean)
  ));
  const now = Date.now();
  const activeCandidates = allCandidates.filter(m => (modelCooldownMap.get(m) || 0) <= now);
  const candidates = activeCandidates.length > 0 ? activeCandidates : allCandidates;

  let lastRes = null;
  let lastModel = candidates[0] || primaryModel;
  let rateLimitedRes = null;
  let rateLimitedModel = lastModel;
  const attempts = [];

  for (const modelName of candidates) {
    if (signal && signal.aborted) break;
    const url = `${GEMINI_API_BASE}v1beta/models/${encodeURIComponent(modelName)}:${endpointSuffix}`;
    const baseGenConfig = { ...(payload && payload.generationConfig ? payload.generationConfig : {}) };
    const thinkingCfg = buildThinkingConfigForModel(modelName);
    if (thinkingCfg) {
      baseGenConfig.thinkingConfig = thinkingCfg;
    } else {
      delete baseGenConfig.thinkingConfig;
    }
    const modelPayload = { ...payload, generationConfig: baseGenConfig };
    const res = await callGeminiWithThinkingFallback(url, apiKey, modelPayload, signal);
    attempts.push(`${modelName}:${res.status}`);
    if (res.ok) {
      modelCooldownMap.delete(modelName);
      return { res, model: modelName, attempts };
    }
    if (res.status === 404) {
      modelCooldownMap.set(modelName, Date.now() + 10 * 60 * 1000);
    } else if (res.status === 429) {
      modelCooldownMap.set(modelName, Date.now() + 60 * 1000);
      if (!rateLimitedRes) {
        rateLimitedRes = res;
        rateLimitedModel = modelName;
      }
    } else if (res.status === 400 || res.status === 403) {
      modelCooldownMap.set(modelName, Date.now() + 5 * 60 * 1000);
    }
    lastRes = res;
    lastModel = modelName;
    if (!FALLBACK_UPSTREAM_STATUSES.has(res.status)) {
      return { res, model: modelName, attempts };
    }
  }
  return rateLimitedRes
    ? { res: rateLimitedRes, model: rateLimitedModel, attempts }
    : { res: lastRes, model: lastModel, attempts };
}

function extractPartsText(parts) {
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const p of parts) {
    if (p && !p.thought && typeof p.text === 'string') {
      out += p.text;
    }
  }
  return out;
}

async function readSafeUpstreamDetail(res) {
  try {
    const errJson = await res.json();
    const rawMsg = String(errJson?.error?.message || '').trim();
    return rawMsg.replace(/[?&]key=[^&\s]+/gi, '').slice(0, 140);
  } catch (e) {
    return '';
  }
}

async function handleHealth(request, env, corsHeaders) {
  const liveModel = (env && env.GEMINI_LIVE_MODEL) || DEFAULT_LIVE_MODEL;
  const translateModel = (env && env.GEMINI_TRANSLATE_MODEL) || DEFAULT_TRANSLATE_MODEL;
  const payload = {
    ok: true,
    cloudReady: Boolean(env && env.GEMINI_API_KEY),
    liveModel,
    translateModel,
    ...(request && request.cf && request.cf.colo ? { colo: request.cf.colo } : {})
  };
  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.get('models') === '1' && env && env.GEMINI_API_KEY && isOriginPermitted(request, env)) {
    try {
      const mRes = await fetch(`${GEMINI_API_BASE}v1beta/models?pageSize=100`, {
        method: 'GET',
        headers: { 'x-goog-api-key': env.GEMINI_API_KEY }
      });
      if (mRes.ok) {
        const mData = await mRes.json();
        payload.availableModels = (mData.models || [])
          .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
          .map(m => String(m.name || '').replace(/^models\//, ''))
          .filter(Boolean);
      } else {
        payload.modelsStatus = mRes.status;
      }
    } catch (e) {
      payload.modelsStatus = 502;
    }
  }
  return jsonResponse(payload, 200, corsHeaders);
}

async function handleLiveToken(request, env, corsHeaders) {
  if (!env || !env.GEMINI_API_KEY) {
    return jsonResponse({ ok: false, error: '伺服器尚未設定 GEMINI_API_KEY' }, 503, corsHeaders);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {}

  const liveModel = (env.GEMINI_LIVE_MODEL) || DEFAULT_LIVE_MODEL;
  const setup = buildLiveSetupConfig({
    lang: body.lang || 'KO',
    customVocabulary: body.customVocabulary || [],
    liveModel
  });

  const urlObj = new URL(request.url);
  const wsProto = urlObj.protocol === 'http:' ? 'ws:' : 'wss:';
  const relayWsUrl = `${wsProto}//${urlObj.host}/ws/live`;

  const now = Date.now();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
  const expireTime = new Date(now + 30 * 60 * 1000).toISOString();

  const tokenRequestBody = {
    uses: 1,
    newSessionExpireTime,
    expireTime,
    bidiGenerateContentSetup: setup
  };

  for (const apiVer of ['v1alpha', 'v1beta']) {
    try {
      const res = await fetch(`${GEMINI_API_BASE}${apiVer}/auth_tokens`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY
        },
        body: JSON.stringify(tokenRequestBody)
      });

      if (res.ok) {
        const data = await res.json();
        if (data && data.name) {
          const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${apiVer}.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(data.name)}`;
          return jsonResponse({
            ok: true,
            mode: 'ephemeral',
            apiVersion: apiVer,
            token: data.name,
            wsUrl,
            relayWsUrl,
            setup,
            expiresAt: expireTime
          }, 200, corsHeaders);
        }
      } else if (res.status !== 404 && res.status !== 400) {
        break;
      }
    } catch (e) {
      // Fallback to next version or relay
    }
  }

  return jsonResponse({
    ok: true,
    mode: 'relay',
    wsUrl: relayWsUrl,
    relayWsUrl,
    setup,
    expiresAt: expireTime
  }, 200, corsHeaders);
}

async function handleWebSocketRelay(request, env, corsHeaders) {
  if (!env || !env.GEMINI_API_KEY) {
    return jsonResponse({ ok: false, error: '伺服器尚未設定 GEMINI_API_KEY' }, 503, corsHeaders);
  }

  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return jsonResponse({ ok: false, error: '需要 WebSocket Upgrade 連線' }, 426, corsHeaders);
  }

  const liveModel = (env.GEMINI_LIVE_MODEL) || DEFAULT_LIVE_MODEL;
  const upstreamUrl = `${GEMINI_API_BASE}ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  let upstreamResp;
  try {
    upstreamResp = await fetch(upstreamUrl, {
      headers: { Upgrade: 'websocket' }
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: '無法連接上游串流服務' }, 502, corsHeaders);
  }

  const upstreamWs = upstreamResp.webSocket;
  if (!upstreamWs) {
    return jsonResponse({ ok: false, error: '上游未接受 WebSocket 連線' }, 502, corsHeaders);
  }
  upstreamWs.accept();

  const pair = new WebSocketPair();
  const clientWs = pair[0];
  const serverWs = pair[1];
  serverWs.accept();

  let sawFirstSetup = false;

  serverWs.addEventListener('message', async (event) => {
    try {
      if (upstreamWs.readyState !== 1) return;
      let data = event.data;
      if (!sawFirstSetup) {
        if (typeof data === 'string') {
          data = sanitizeSetupPayload(data, liveModel);
          sawFirstSetup = true;
        } else if (data instanceof ArrayBuffer) {
          const decoded = new TextDecoder().decode(data);
          data = sanitizeSetupPayload(decoded, liveModel);
          sawFirstSetup = true;
        }
      }
      upstreamWs.send(data);
    } catch (e) {}
  });

  upstreamWs.addEventListener('message', (event) => {
    try {
      if (serverWs.readyState === 1) {
        serverWs.send(event.data);
      }
    } catch (e) {}
  });

  const closeBoth = (code, reason) => {
    const safeCode = (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006) ? code : 1000;
    try { serverWs.close(safeCode, reason || ''); } catch (e) {}
    try { upstreamWs.close(safeCode, reason || ''); } catch (e) {}
  };

  serverWs.addEventListener('close', (e) => closeBoth(e.code, e.reason));
  upstreamWs.addEventListener('close', (e) => closeBoth(e.code, e.reason));
  serverWs.addEventListener('error', () => closeBoth(1011, 'client error'));
  upstreamWs.addEventListener('error', () => closeBoth(1011, 'upstream error'));

  return new Response(null, {
    status: 101,
    webSocket: clientWs
  });
}

async function handleTranslateStream(request, env, corsHeaders) {
  if (!env || !env.GEMINI_API_KEY) {
    return jsonResponse({ ok: false, error: '伺服器尚未設定 GEMINI_API_KEY' }, 503, corsHeaders);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '無效的 JSON 請求內容' }, 400, corsHeaders);
  }

  const text = String(body.text || '').trim();
  if (!text) {
    return jsonResponse({ ok: true, skipped: true, translated: '' }, 200, corsHeaders);
  }

  const configuredModel = (env.GEMINI_TRANSLATE_MODEL) || DEFAULT_TRANSLATE_MODEL;
  // Round-robin across the two 500-RPD / 15-RPM Flash-Lite models to double free-tier throughput to 30 RPM
  const translateModel = (configuredModel === DEFAULT_TRANSLATE_MODEL && (translateRoundRobinIdx++ % 2 === 1))
    ? 'gemini-3.1-flash-lite'
    : configuredModel;
  const prompt = buildTranslatePrompt({
    text,
    lang: body.lang || 'KO',
    glossary: body.glossary || [],
    prevLines: body.prevLines || []
  });

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 160
    }
  };

  const { res: upstreamRes, model: usedModel, attempts } = await callGeminiWithModelFallback({
    primaryModel: translateModel,
    fallbackList: TRANSLATE_MODEL_FALLBACKS,
    endpointSuffix: 'streamGenerateContent?alt=sse',
    apiKey: env.GEMINI_API_KEY,
    payload,
    signal: request.signal
  });
  if (upstreamRes.status === 429) {
    const detail = await readSafeUpstreamDetail(upstreamRes);
    return jsonResponse(
      { ok: false, rateLimited: true, backoffMs: 8000, attempts, ...(detail ? { detail } : {}) },
      429,
      corsHeaders
    );
  }
  if (!upstreamRes.ok || !upstreamRes.body) {
    const detail = await readSafeUpstreamDetail(upstreamRes);
    return jsonResponse(
      { ok: false, error: `翻譯請求失敗 (${upstreamRes.status})`, attempts, ...(detail ? { detail } : {}) },
      upstreamRes.status || 502,
      corsHeaders
    );
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const stream = new ReadableStream({
    async start(controller) {
      const reader = upstreamRes.body.getReader();
      let buffer = '';
      let accumulated = '';

      const sendSse = (obj) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const rawJson = trimmed.slice(5).trim();
            if (!rawJson || rawJson === '[DONE]') continue;
            try {
              const chunkObj = JSON.parse(rawJson);
              const delta = extractPartsText(chunkObj?.candidates?.[0]?.content?.parts);
              if (delta) {
                accumulated += delta;
                sendSse({ delta });
              }
            } catch (e) {}
          }
        }

        if (buffer.trim().startsWith('data:')) {
          const rawJson = buffer.trim().slice(5).trim();
          if (rawJson && rawJson !== '[DONE]') {
            try {
              const chunkObj = JSON.parse(rawJson);
              const delta = extractPartsText(chunkObj?.candidates?.[0]?.content?.parts);
              if (delta) {
                accumulated += delta;
                sendSse({ delta });
              }
            } catch (e) {}
          }
        }

        sendSse({ done: true, translated: accumulated.trim() });
      } catch (err) {
        sendSse({ error: err.message || '串流中斷', done: true, translated: accumulated.trim() });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-LiveSub-Model': usedModel || translateModel,
      ...corsHeaders
    }
  });
}

async function handleTranslateUnary(request, env, corsHeaders) {
  if (!env || !env.GEMINI_API_KEY) {
    return jsonResponse({ ok: false, error: '伺服器尚未設定 GEMINI_API_KEY' }, 503, corsHeaders);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '無效的 JSON 請求內容' }, 400, corsHeaders);
  }

  const text = String(body.text || '').trim();
  if (!text) {
    return jsonResponse({ ok: true, skipped: true, translated: '' }, 200, corsHeaders);
  }

  const configuredModel = (env.GEMINI_TRANSLATE_MODEL) || DEFAULT_TRANSLATE_MODEL;
  // Round-robin across the two 500-RPD / 15-RPM Flash-Lite models to double free-tier throughput to 30 RPM
  const translateModel = (configuredModel === DEFAULT_TRANSLATE_MODEL && (translateRoundRobinIdx++ % 2 === 1))
    ? 'gemini-3.1-flash-lite'
    : configuredModel;
  const prompt = buildTranslatePrompt({
    text,
    lang: body.lang || 'KO',
    glossary: body.glossary || [],
    prevLines: body.prevLines || []
  });

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 160
    }
  };

  const { res, model: usedModel, attempts } = await callGeminiWithModelFallback({
    primaryModel: translateModel,
    fallbackList: TRANSLATE_MODEL_FALLBACKS,
    endpointSuffix: 'generateContent',
    apiKey: env.GEMINI_API_KEY,
    payload,
    signal: request.signal
  });
  if (res.status === 429) {
    const detail = await readSafeUpstreamDetail(res);
    return jsonResponse({ ok: false, rateLimited: true, backoffMs: 8000, attempts, ...(detail ? { detail } : {}) }, 429, corsHeaders);
  }
  if (!res.ok) {
    const detail = await readSafeUpstreamDetail(res);
    return jsonResponse({ ok: false, error: `翻譯失敗 (${res.status})`, attempts, ...(detail ? { detail } : {}) }, res.status, corsHeaders);
  }

  const data = await res.json();
  const translated = extractPartsText(data?.candidates?.[0]?.content?.parts).trim();
  return jsonResponse({ ok: true, translated, model: usedModel }, 200, corsHeaders);
}

async function handleVodChunk(request, env, corsHeaders) {
  if (!env || !env.GEMINI_API_KEY) {
    return jsonResponse({ ok: false, error: '伺服器尚未設定 GEMINI_API_KEY' }, 503, corsHeaders);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '無效的 JSON 請求內容' }, 400, corsHeaders);
  }

  const base64Audio = String(body.base64Audio || '').trim();
  if (!base64Audio) {
    return jsonResponse({ ok: false, error: '缺少音訊資料' }, 400, corsHeaders);
  }

  const cleanMime = String(body.mimeType || 'audio/wav').split(';')[0] || 'audio/wav';
  const durationSec = Number(body.durationSec) || 10;
  const translateModel = (env.GEMINI_TRANSLATE_MODEL) || DEFAULT_TRANSLATE_MODEL;
  const prompt = buildVodPrompt({
    durationSec,
    lang: body.lang || 'KO',
    glossary: body.glossary || [],
    prevLines: body.prevLines || []
  });

  const payload = {
    contents: [{
      parts: [
        { text: prompt },
        { inlineData: { mimeType: cleanMime, data: base64Audio } }
      ]
    }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json'
    }
  };

  const { res, model: usedModel, attempts } = await callGeminiWithModelFallback({
    primaryModel: translateModel,
    fallbackList: VOD_MODEL_FALLBACKS,
    endpointSuffix: 'generateContent',
    apiKey: env.GEMINI_API_KEY,
    payload,
    signal: request.signal
  });
  if (res.status === 429) {
    const detail = await readSafeUpstreamDetail(res);
    return jsonResponse({ ok: false, rateLimited: true, backoffMs: 12000, attempts, ...(detail ? { detail } : {}) }, 429, corsHeaders);
  }
  if (!res.ok) {
    const detail = await readSafeUpstreamDetail(res);
    return jsonResponse({ ok: false, error: `VOD 轉錄失敗 (${res.status})`, attempts, ...(detail ? { detail } : {}) }, res.status, corsHeaders);
  }

  const data = await res.json();
  const rawText = extractPartsText(data?.candidates?.[0]?.content?.parts);
  const segments = parseVodSegmentsJson(rawText, durationSec);
  return jsonResponse({ ok: true, segments, model: usedModel }, 200, corsHeaders);
}

export default {
  async fetch(request, env, ctx) {
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/health' && request.method === 'GET') {
      return handleHealth(request, env, corsHeaders);
    }

    if (
      path === '/api/live-token' ||
      path === '/ws/live' ||
      path === '/api/translate-stream' ||
      path === '/api/translate' ||
      path === '/api/vod-chunk'
    ) {
      if (!isOriginPermitted(request, env)) {
        return jsonResponse({ ok: false, error: '拒絕非授權網域連線' }, 403, corsHeaders);
      }
    }

    if (path === '/api/live-token' && request.method === 'POST') {
      return handleLiveToken(request, env, corsHeaders);
    }
    if (path === '/ws/live' && request.method === 'GET') {
      return handleWebSocketRelay(request, env, corsHeaders);
    }
    if (path === '/api/translate-stream' && request.method === 'POST') {
      return handleTranslateStream(request, env, corsHeaders);
    }
    if (path === '/api/translate' && request.method === 'POST') {
      return handleTranslateUnary(request, env, corsHeaders);
    }
    if (path === '/api/vod-chunk' && request.method === 'POST') {
      return handleVodChunk(request, env, corsHeaders);
    }

    if (path.startsWith('/api/') || path.startsWith('/ws/')) {
      return jsonResponse({ ok: false, error: '找不到對應的 API 路徑' }, 404, corsHeaders);
    }

    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }

    return new Response('LiveSub Studio Worker Running', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders }
    });
  }
};
