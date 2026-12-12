/* ==========================================================================
   LiveSub Studio v3.0 - Gemini BYOK Client, MIME Probe & JSON Parser
   ========================================================================== */
function pickSupportedAudioMimeType() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    ''
  ];

  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { recorderMimeType: '', inlineMimeType: 'audio/webm' };
  }

  for (const mime of candidates) {
    if (!mime) {
      return { recorderMimeType: '', inlineMimeType: 'audio/webm' };
    }
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return {
          recorderMimeType: mime,
          inlineMimeType: mime.split(';')[0]
        };
      }
    } catch (e) {}
  }

  return { recorderMimeType: '', inlineMimeType: 'audio/webm' };
}

function parseGeminiSubtitleJson(rawText) {
  const emptyResult = { original: '', translated: '' };
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return emptyResult;
  }

  let cleaned = rawText.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryExtract = (str) => {
    const parsed = JSON.parse(str);
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!obj || typeof obj !== 'object') return emptyResult;
    return {
      original: String(obj.original != null ? obj.original : '').trim(),
      translated: String(obj.translated != null ? obj.translated : '').trim()
    };
  };

  try {
    return tryExtract(cleaned);
  } catch (e) {
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return tryExtract(cleaned.slice(firstObj, lastObj + 1));
      } catch (innerErr) {}
    }

    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return tryExtract(cleaned.slice(firstArr, lastArr + 1));
      } catch (innerErr) {}
    }

    console.warn('Gemini JSON 解析容錯跳過非預期格式:', cleaned.slice(0, 120));
    return emptyResult;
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

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error('音訊讀取失敗'));
    reader.readAsDataURL(blob);
  });
}

async function requestGeminiSubtitle({
  base64Audio,
  mimeType,
  apiKey,
  model,
  lang,
  glossary,
  prevLines,
  signal
}) {
  const activeGlossary = (glossary || [])
    .filter(g => g.enabled !== false && (g.src || g.source) && (g.tgt || g.target))
    .map(g => `${g.src || g.source} -> ${g.tgt || g.target}`)
    .join(', ');

  const prevCtx = (prevLines || [])
    .slice(-2)
    .map(l => l.translated)
    .filter(Boolean)
    .join(' / ');

  const prompt = `你是 fromm 追星直播即時口譯員。音訊語言：${lang || 'KO'}。目標語言：台灣繁體中文（保留偶像親切寵粉的自然口語）。
專有名詞對照：${activeGlossary || '無'}
前文脈絡：${prevCtx || '無'}
若無清晰人聲請回傳 {"original":"","translated":""}。否則嚴格回傳 JSON：{"original":"原文","translated":"繁體中文翻譯"}`;

  const cleanMime = String(mimeType || 'audio/webm').split(';')[0] || 'audio/webm';
  const modelName = model || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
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
    })
  });

  if (res.status === 429) {
    return { ok: false, rateLimited: true, backoffMs: 15000 };
  }
  if (!res.ok) {
    throw new Error(`API 錯誤 (${res.status})`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = parseGeminiSubtitleJson(text);
  return {
    ok: true,
    rateLimited: false,
    original: parsed.original,
    translated: parsed.translated
  };
}
