import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/vad-processor.js';
import worker, {
  buildLiveSetupConfig,
  sanitizeSetupPayload,
  parseVodSegmentsJson
} from '../worker/src/index.js';

const VAD = globalThis.LiveSubVAD;

function makeSineBuffer(freqHz, amp, durationSec, sampleRate = 16000) {
  const len = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeSpeechLikeBuffer(amp, durationSec, sampleRate = 16000) {
  const len = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const mod = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.5 * t);
    out[i] = amp * mod * (0.6 * Math.sin(2 * Math.PI * 520 * t) + 0.4 * Math.sin(2 * Math.PI * 1350 * t));
  }
  return out;
}

test('Vocal-Band VAD rejects pure silence and sub-bass / high-frequency hiss', () => {
  const vadState = VAD.createVocalVadState({ sampleRate: 16000, thresholdPct: 18 });

  const silence = new Float32Array(512);
  const silRes = VAD.analyzePcmFrame(vadState, silence);
  assert.equal(silRes.isSpeech, false);
  assert.equal(silRes.vocalPct, 0);

  // 65 Hz loud bass rumble (high total RMS, very low vocal-band ratio)
  const bass = makeSineBuffer(65, 0.35, 0.4);
  let bassDetected = false;
  for (let off = 0; off + 512 <= bass.length; off += 512) {
    const r = VAD.analyzePcmFrame(vadState, bass.subarray(off, off + 512));
    if (r.isSpeech) bassDetected = true;
  }
  assert.equal(bassDetected, false, '65 Hz sub-bass should be filtered out');

  // 6500 Hz high-frequency hiss
  const hiss = makeSineBuffer(6500, 0.3, 0.4);
  let hissDetected = false;
  for (let off = 0; off + 512 <= hiss.length; off += 512) {
    const r = VAD.analyzePcmFrame(vadState, hiss.subarray(off, off + 512));
    if (r.isSpeech) hissDetected = true;
  }
  assert.equal(hissDetected, false, '6500 Hz hiss should be filtered out');
});

test('Vocal-Band VAD detects speech-formant modulated audio', () => {
  const vadState = VAD.createVocalVadState({ sampleRate: 16000, thresholdPct: 18 });
  const speech = makeSpeechLikeBuffer(0.28, 0.5);
  let speechFrames = 0;
  for (let off = 0; off + 512 <= speech.length; off += 512) {
    const r = VAD.analyzePcmFrame(vadState, speech.subarray(off, off + 512));
    if (r.isSpeech) speechFrames++;
  }
  assert.ok(speechFrames >= 5, `Expected vocal speech frames, got ${speechFrames}`);
});

test('VOD VAD segmenter skips silence and splits at natural pauses', () => {
  const sr = 16000;
  const totalSec = 34;
  const data = new Float32Array(totalSec * sr);

  // Speech block 1: 2s - 9s
  const sp1 = makeSpeechLikeBuffer(0.26, 7, sr);
  data.set(sp1, 2 * sr);

  // Silence/bass-only gap: 9s - 20s
  const bassGap = makeSineBuffer(60, 0.25, 11, sr);
  data.set(bassGap, 9 * sr);

  // Speech block 2: 20s - 29s
  const sp2 = makeSpeechLikeBuffer(0.26, 9, sr);
  data.set(sp2, 20 * sr);

  const mockBuffer = {
    sampleRate: sr,
    length: data.length,
    numberOfChannels: 1,
    duration: totalSec,
    getChannelData: () => data
  };

  const plan = VAD.segmentAudioBufferByVad(mockBuffer, {
    thresholdPct: 18,
    minChunkSec: 4,
    targetMaxSec: 14,
    hardMaxSec: 18,
    silenceGapSec: 0.42
  });

  assert.equal(plan.segments.length, 2);
  assert.ok(plan.segments[0].startSec >= 1.5 && plan.segments[0].endSec <= 9.6);
  assert.ok(plan.segments[1].startSec >= 19.5 && plan.segments[1].endSec <= 29.6);
  assert.ok(plan.skippedSilenceSec >= 15, `Expected skipped silence >= 15s, got ${plan.skippedSilenceSec}`);
});

test('Worker buildLiveSetupConfig & sanitizeSetupPayload protect tools and model prefix', () => {
  const setup = buildLiveSetupConfig({
    lang: 'AUTO',
    customVocabulary: ['백현', '伯賢', '백현', ''],
    liveModel: 'gemini-transcribe-live-1'
  });
  assert.equal(setup.model, 'models/gemini-transcribe-live-1');
  assert.deepEqual(setup.inputAudioTranscription.languageCodes, []);
  assert.deepEqual(setup.inputAudioTranscription.customVocabulary, ['백현', '伯賢']);

  const malicious = JSON.stringify({
    setup: {
      model: 'models/evil-model',
      tools: [{ codeExecution: {} }],
      toolConfig: { mode: 'ANY' }
    }
  });
  const sanitized = JSON.parse(sanitizeSetupPayload(malicious, 'gemini-transcribe-live-1'));
  assert.equal(sanitized.setup.tools, undefined);
  assert.equal(sanitized.setup.toolConfig, undefined);
  assert.equal(sanitized.setup.model, 'models/gemini-transcribe-live-1');
});

test('Worker /api/health, /api/live-token, /api/translate-stream, and /api/vod-chunk work end-to-end with mocked upstream', async () => {
  const originalFetch = globalThis.fetch;
  const mockEnv = {
    GEMINI_API_KEY: 'test-mock-key',
    GEMINI_LIVE_MODEL: 'gemini-transcribe-live-1',
    GEMINI_TRANSLATE_MODEL: 'gemini-2.5-flash',
    ALLOWED_ORIGINS: '*'
  };

  try {
    // 1. /api/health
    const healthRes = await worker.fetch(new Request('http://localhost/api/health'), mockEnv, {});
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.cloudReady, true);
    assert.equal(healthJson.liveModel, 'gemini-transcribe-live-1');

    // 2. /api/live-token (mocking auth_tokens success)
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/auth_tokens')) {
        const body = JSON.parse(init.body);
        assert.equal(body.uses, 1);
        assert.equal(body.bidiGenerateContentSetup.model, 'models/gemini-transcribe-live-1');
        return new Response(JSON.stringify({ name: 'auth_tokens/mock-ephemeral-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (String(url).includes(':streamGenerateContent')) {
        const sse = [
          'data: {"candidates":[{"content":{"parts":[{"text":"愛麗們"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"晚安！"}]}}]}\n\n'
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        });
      }
      if (String(url).includes(':generateContent')) {
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  segments: [
                    { offsetSec: 0.2, endOffsetSec: 3.1, original: '에리들 안녕', translated: '愛麗們安妞' }
                  ]
                })
              }]
            }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error('Unexpected fetch url: ' + url);
    };

    const tokRes = await worker.fetch(new Request('http://localhost/api/live-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'KO', customVocabulary: ['백현'] })
    }), mockEnv, {});
    const tokJson = await tokRes.json();
    assert.equal(tokRes.status, 200);
    assert.equal(tokJson.mode, 'ephemeral');
    assert.ok(tokJson.wsUrl.includes('BidiGenerateContentConstrained'));
    assert.ok(tokJson.wsUrl.includes('mock-ephemeral-123'));

    // 3. /api/translate-stream
    const trRes = await worker.fetch(new Request('http://localhost/api/translate-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '에리들 잘 자요!', lang: 'KO', glossary: [] })
    }), mockEnv, {});
    assert.equal(trRes.status, 200);
    const trBody = await trRes.text();
    assert.ok(trBody.includes('"delta":"愛麗們"'));
    assert.ok(trBody.includes('"done":true,"translated":"愛麗們晚安！"'));

    // 4. /api/vod-chunk
    const vodRes = await worker.fetch(new Request('http://localhost/api/vod-chunk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base64Audio: 'UklGRg==', mimeType: 'audio/wav', durationSec: 6, lang: 'KO' })
    }), mockEnv, {});
    const vodJson = await vodRes.json();
    assert.equal(vodRes.status, 200);
    assert.equal(vodJson.segments.length, 1);
    assert.equal(vodJson.segments[0].translated, '愛麗們安妞');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('parseVodSegmentsJson handles markdown fences and bounds timestamps cleanly', () => {
  const parsed = parseVodSegmentsJson('```json\n{"segments":[{"offsetSec":-2,"endOffsetSec":50,"original":"hello","translated":"哈囉"}]}\n```', 12);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].offsetSec, 0);
  assert.equal(parsed[0].endOffsetSec, 12);
});

test('Worker Mode B anti-hotlinking allows yucc28.github.io and blocks untrusted origins', async () => {
  const originalFetch = globalThis.fetch;
  const modeBEnv = {
    GEMINI_API_KEY: 'test-mock-key',
    GEMINI_LIVE_MODEL: 'gemini-transcribe-live-1',
    GEMINI_TRANSLATE_MODEL: 'gemini-2.5-flash'
  };

  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/auth_tokens')) {
        return new Response(JSON.stringify({ name: 'auth_tokens/mode-b-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error('Unexpected fetch url: ' + url);
    };

    // Direct browser open of /api/health without Origin header -> allowed
    const healthRes = await worker.fetch(
      new Request('https://livesub-studio-api.demo.workers.dev/api/health'),
      modeBEnv,
      {}
    );
    assert.equal(healthRes.status, 200);

    // Authorized GitHub Pages origin -> allowed
    const okRes = await worker.fetch(
      new Request('https://livesub-studio-api.demo.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://yucc28.github.io'
        },
        body: JSON.stringify({ lang: 'KO' })
      }),
      modeBEnv,
      {}
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('Access-Control-Allow-Origin'), 'https://yucc28.github.io');

    // Untrusted third-party origin -> blocked 403
    const blockedRes = await worker.fetch(
      new Request('https://livesub-studio-api.demo.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://untrusted-site.example.com'
        },
        body: JSON.stringify({ lang: 'KO' })
      }),
      modeBEnv,
      {}
    );
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.headers.get('Access-Control-Allow-Origin'), null);

    // Missing Origin on remote quota endpoint -> blocked 403
    const noOriginRes = await worker.fetch(
      new Request('https://livesub-studio-api.demo.workers.dev/api/live-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: 'KO' })
      }),
      modeBEnv,
      {}
    );
    assert.equal(noOriginRes.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Worker /api/live-token prefers v1alpha first and client thinkingConfig 400 fallback retries cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const fs = await import('node:fs');
  const vm = await import('node:vm');

  try {
    const authTokenUrls = [];
    globalThis.fetch = async (url) => {
      authTokenUrls.push(String(url));
      if (String(url).includes('/v1alpha/auth_tokens')) {
        return new Response(JSON.stringify({ name: 'auth_tokens/v1alpha-fast' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const res = await worker.fetch(
      new Request('http://localhost/api/live-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: 'KO' })
      }),
      { GEMINI_API_KEY: 'mock-key', ALLOWED_ORIGINS: '*' },
      {}
    );
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(authTokenUrls.length, 1);
    assert.ok(authTokenUrls[0].includes('/v1alpha/auth_tokens'));
    assert.equal(json.apiVersion, 'v1alpha');

    // Verify client fetchDirectGeminiWithThinkingFallback strips thinkingConfig on 400
    const clientCode = fs.readFileSync(new URL('../js/gemini-client.js', import.meta.url), 'utf8');
    let directCalls = 0;
    const ctx = {
      console,
      window: { location: { protocol: 'https:', hostname: 'yucc28.github.io', origin: 'https://yucc28.github.io' } },
      TextDecoder,
      AbortController,
      setTimeout,
      clearTimeout,
      btoa,
      fetch: async (_url, init) => {
        directCalls++;
        const parsed = JSON.parse(init.body);
        if (parsed.generationConfig && parsed.generationConfig.thinkingConfig) {
          return new Response(JSON.stringify({ error: { message: 'thinkingBudget 0 unsupported on pro' } }), { status: 400 });
        }
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"segments":[{"offsetSec":0,"endOffsetSec":3,"original":"안녕","translated":"安妞"}]}' }] } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    };
    vm.createContext(ctx);
    vm.runInContext(clientCode, ctx);

    const fallbackRes = await ctx.fetchDirectGeminiWithThinkingFallback(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
      {
        contents: [{ parts: [{ text: 'hi' }] }],
        generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 0 } }
      }
    );
    assert.equal(fallbackRes.status, 200);
    assert.equal(directCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Worker /api/translate-stream defaults to gemini-3.5-flash-lite, falls back to gemini-3.1-flash-lite on 429, skips cooled-down models, and strips thought parts', async () => {
  const originalFetch = globalThis.fetch;
  const workerMod = await import('../worker/src/index.js');
  if (typeof workerMod.resetModelCooldowns === 'function') workerMod.resetModelCooldowns();
  try {
    const healthRes = await worker.fetch(
      new Request('http://localhost/api/health', { method: 'GET' }),
      { GEMINI_API_KEY: 'mock-key', ALLOWED_ORIGINS: '*' },
      {}
    );
    const healthJson = await healthRes.json();
    assert.equal(healthJson.translateModel, 'gemini-3.5-flash-lite');

    const attempts = [];
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      const parsedBody = JSON.parse(init.body);
      attempts.push({ url: urlStr, thinkingConfig: parsedBody?.generationConfig?.thinkingConfig });
      if (urlStr.includes('gemini-3.1-flash-lite')) {
        const sse = 'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"internal reasoning"},{"text":"大家好"}]}}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (urlStr.includes('gemini-3.5-flash-lite')) {
        return new Response(JSON.stringify({ error: { code: 429, message: 'quota exhausted' } }), { status: 429 });
      }
      return new Response(JSON.stringify({ error: { code: 404, message: 'not found' } }), { status: 404 });
    };

    const streamRes = await worker.fetch(
      new Request('http://localhost/api/translate-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '안녕하세요', lang: 'KO' })
      }),
      { GEMINI_API_KEY: 'mock-key', ALLOWED_ORIGINS: '*' },
      {}
    );
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get('X-LiveSub-Model'), 'gemini-3.1-flash-lite');
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('大家好'));
    assert.ok(!sseText.includes('internal reasoning'));
    assert.ok(attempts[0].url.includes('gemini-3.5-flash-lite'));
    assert.deepEqual(attempts[0].thinkingConfig, { thinkingBudget: 0 });
    assert.ok(attempts[1].url.includes('gemini-3.1-flash-lite'));

    // Second request should skip cooled-down gemini-3.5-flash-lite and hit gemini-3.1-flash-lite directly
    const prevCount = attempts.length;
    const secondRes = await worker.fetch(
      new Request('http://localhost/api/translate-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '고마워요', lang: 'KO' })
      }),
      { GEMINI_API_KEY: 'mock-key', ALLOWED_ORIGINS: '*' },
      {}
    );
    assert.equal(secondRes.status, 200);
    assert.equal(attempts.length - prevCount, 1);
    assert.ok(attempts[attempts.length - 1].url.includes('gemini-3.1-flash-lite'));
  } finally {
    if (typeof workerMod.resetModelCooldowns === 'function') workerMod.resetModelCooldowns();
    globalThis.fetch = originalFetch;
  }
});

test('audio-live enforces cooldown on 429 and preserves spoken subtitle instead of dropping it', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const audioLiveCode = fs.readFileSync(new URL('../js/audio-live.js', import.meta.url), 'utf8');

  let translateCalls = 0;
  let toastCount = 0;
  let draftCleared = 0;
  const addedLines = [];
  const ctx = {
    console,
    Date,
    Math,
    Infinity,
    Number,
    AbortController,
    setTimeout,
    clearTimeout,
    state: {
      isCapturing: true,
      breakerTripped: false,
      lang: 'KO',
      glossary: [],
      lines: [],
      prefs: { model: 'gemini-3.8-flash', requestLimit: 0 },
      currentSession: { requestCount: 0 }
    },
    persistSessionMeta: async () => {},
    updateStatsUI: () => {},
    setStatusPill: () => {},
    clearLiveDraftUI: () => { draftCleared++; },
    updateLiveDraftUI: () => {},
    showToast: () => { toastCount++; },
    addSubtitleLine: async (orig, trans) => {
      const row = { id: 'old_' + addedLines.length, orig, trans };
      addedLines.push(row);
      return row;
    },
    updateSubtitleLineTranslation: async (id, trans) => {
      const row = addedLines.find(l => l.id === id);
      if (row) row.trans = trans;
    },
    streamTranslateText: async ({ text }) => {
      translateCalls++;
      if (translateCalls === 1) {
        return { ok: false, rateLimited: true, backoffMs: 60 };
      }
      return { ok: true, translated: `補翻:${text}` };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(audioLiveCode, ctx);

  await ctx.handleLiveFinalTranscript('이렇게', Date.now());

  assert.equal(translateCalls, 2);
  assert.equal(toastCount, 1);
  assert.equal(addedLines.length, 1);
  assert.equal(addedLines[0].orig, '이렇게');
  assert.equal(addedLines[0].trans, '補翻:이렇게');
});

test('audio-live queues rapid final utterances without aborting previous translations and VAD noise floor stays bounded', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const audioLiveCode = fs.readFileSync(new URL('../js/audio-live.js', import.meta.url), 'utf8');

  const addedLines = [];
  let abortedCount = 0;
  const ctx = {
    console,
    Date,
    Math,
    Infinity,
    Number,
    AbortController,
    setTimeout,
    clearTimeout,
    state: {
      isCapturing: true,
      breakerTripped: false,
      lang: 'KO',
      glossary: [],
      lines: [],
      prefs: { model: 'gemini-3.5-flash-lite', requestLimit: 0, ollamaEnabled: true },
      currentSession: { requestCount: 0 }
    },
    persistSessionMeta: async () => {},
    updateStatsUI: () => {},
    setStatusPill: () => {},
    clearLiveDraftUI: () => {},
    updateLiveDraftUI: () => {},
    showToast: () => {},
    addSubtitleLine: async (orig, trans) => { const line = { id: 'l_' + addedLines.length, orig, trans }; addedLines.push(line); return line; },
    streamTranslateText: async ({ text, signal }) => {
      signal.addEventListener('abort', () => { abortedCount++; });
      await new Promise(r => setTimeout(r, 35));
      return { ok: true, translated: `ZH:${text}` };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(audioLiveCode, ctx);

  await Promise.all([
    ctx.handleLiveFinalTranscript('첫 번째 문장', Date.now()),
    ctx.handleLiveFinalTranscript('두 번째 문장', Date.now()),
    ctx.handleLiveFinalTranscript('세 번째 문장', Date.now())
  ]);

  assert.equal(abortedCount, 0);
  assert.ok(addedLines.length >= 2);
  assert.ok(addedLines.map(l => l.orig).join(' ').includes('첫 번째 문장'));
  assert.ok(addedLines.map(l => l.orig).join(' ').includes('세 번째 문장'));

  // Verify VAD noiseFloor never drifts upward into normal speech level after 400 soft-audio frames
  const vadState = VAD.createVocalVadState({ sampleRate: 16000, thresholdPct: 18 });
  const softSpeech = new Float32Array(512);
  for (let i = 0; i < softSpeech.length; i++) {
    softSpeech[i] = 0.09 * Math.sin((2 * Math.PI * 650 * i) / 16000);
  }
  let lastRes = null;
  for (let frame = 0; frame < 400; frame++) {
    lastRes = VAD.analyzePcmFrame(vadState, softSpeech);
  }
  assert.ok(vadState.noiseFloor <= 0.018);
  assert.equal(lastRes.isSpeech, true);
});

test('GeminiLiveSession commits utterance on ACTIVITY_END when inputTranscription is omitted and deduplicates', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const clientCode = fs.readFileSync(new URL('../js/gemini-client.js', import.meta.url), 'utf8');
  const ctx = {
    window: { location: { protocol: 'https:', hostname: 'yucc28.github.io', origin: 'https://yucc28.github.io' }, LIVESUB_DATA: {} },
    console,
    Date,
    setTimeout,
    clearTimeout,
    TextDecoder,
    AbortController,
    btoa,
    fetch: globalThis.fetch
  };
  vm.createContext(ctx);
  vm.runInContext(clientCode, ctx);
  const GeminiLiveSession = vm.runInContext('GeminiLiveSession', ctx);

  const finals = [];
  const session = new GeminiLiveSession({
    lang: 'EN',
    onFinal: (text) => finals.push(text)
  });

  // Sentence 1: normal inputTranscription followed immediately by ACTIVITY_END -> must commit ONCE
  session.handleServerMessage({ serverContent: { interimInputTranscription: { text: 'Hello everyone.' } } });
  session.handleServerMessage({ serverContent: { inputTranscription: { text: 'Hello everyone.' } } });
  session.handleServerMessage({ serverContent: { speechState: 'NON_SPEECH' }, voiceActivity: { type: 'ACTIVITY_END' } });
  await new Promise(r => setTimeout(r, 220));
  assert.deepEqual(finals, ['Hello everyone.']);

  // Sentence 2: interimInputTranscription followed by ACTIVITY_END WITHOUT inputTranscription -> must still commit!
  session.handleServerMessage({ serverContent: { speechState: 'SPEECH' }, voiceActivity: { type: 'ACTIVITY_START' } });
  session.handleServerMessage({ serverContent: { interimInputTranscription: { text: 'Second sentence works.' } } });
  session.handleServerMessage({ serverContent: { speechState: 'NON_SPEECH' }, voiceActivity: { type: 'ACTIVITY_END' } });
  await new Promise(r => setTimeout(r, 220));
  assert.deepEqual(finals, ['Hello everyone.', 'Second sentence works.']);

  // Sentence 3: continuous multi-sentence interim commits completed clause immediately without waiting for ACTIVITY_END
  session.handleServerMessage({ serverContent: { interimInputTranscription: { text: '너무 피곤해져요. 나중 되면 아예 그냥 잘하기 전에' } } });
  assert.equal(finals[2], '너무 피곤해져요.');
  // Repeated identical interim every 250ms must NOT reset idle commit timer
  session.handleServerMessage({ serverContent: { interimInputTranscription: { text: '너무 피곤해져요. 나중 되면 아예 그냥 잘하기 전에' } } });
  session.handleServerMessage({ serverContent: { inputTranscription: { text: '너무 피곤해져요. 나중 되면 아예 그냥 잘하기 전에' } } });
  assert.equal(finals[3], '나중 되면 아예 그냥 잘하기 전에');
  session.close();
});

test('Chrome extension manifest is valid MV3 and bridges LiveSub Studio to video sites', async () => {
  const fs = await import('node:fs');
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2);
});


