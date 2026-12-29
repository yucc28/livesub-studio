/* ==========================================================================
   LiveSub Studio v4.0 - Sub-2s Streaming Audio Capture, AudioWorklet & VAD
   ========================================================================== */
let mediaStream = null;
let audioCtx = null;
let workletNode = null;
let fallbackProcessorNode = null;
let fallbackMuteGain = null;
let liveSession = null;
let wakeLockSentinel = null;
let consecutiveSilenceMs = 0;
let silenceBucketMs = 0;
let simTimers = [];
let simTimer = null;
let simIndex = 0;
let wakeLockListenerBound = false;

let speculativeAbortController = null;
let finalTranslateAbortController = null;
let lastSpeculativeSentAt = 0;
let lastSpeculativeText = '';
let lastSpeculativeCompletedText = '';
let lastSpeculativeCompletedTranslation = '';
let currentDraftOriginal = '';
let currentDraftTranslated = '';
let currentDraftTurnStart = 0;
let currentDraftLatencyMs = null;
let translateCooldownUntil = 0;
let lastCloudTranslateAt = 0;
let lastRateLimitToastAt = 0;
let pendingFinalQueue = [];
let finalQueueDrainPromise = null;
const CLOUD_TRANSLATE_MIN_INTERVAL_MS = 900;

function notifyLiveConfigUpdated() {
  if (liveSession && state.isCapturing) {
    liveSession.updateConfig({
      lang: state.lang,
      glossary: state.glossary
    });
  }
}

function initAudioLifecycleListeners() {
  if (wakeLockListenerBound) return;
  wakeLockListenerBound = true;
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      state.isCapturing &&
      (!wakeLockSentinel || wakeLockSentinel.released)
    ) {
      requestWakeLock();
    }
  });
}

async function toggleCapture() {
  if (state.isCapturing) {
    stopCapture();
  } else {
    await startCapture();
  }
}

async function requestWakeLock() {
  const badge = document.getElementById('hw-wakelock-status');
  if (!('wakeLock' in navigator)) {
    if (badge) {
      badge.textContent = '瀏覽器不支援';
      badge.className = 'badge-muted';
    }
    return;
  }
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    if (badge) {
      badge.textContent = '常亮鎖定中';
      badge.className = 'badge-ok';
    }
    wakeLockSentinel.addEventListener('release', () => {
      if (badge) {
        badge.textContent = '待機';
        badge.className = 'badge-muted';
      }
    });
  } catch (e) {
    if (badge) {
      badge.textContent = '未啟用';
      badge.className = 'badge-muted';
    }
  }
}

async function releaseWakeLock() {
  if (wakeLockSentinel) {
    try { await wakeLockSentinel.release(); } catch (e) {}
    wakeLockSentinel = null;
  }
}

async function applyLiveSpeakerConstraints() {
  if (!state.isCapturing || state.source !== 'mic' || !mediaStream) return;
  const track = mediaStream.getAudioTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return;
  try {
    await track.applyConstraints({
      echoCancellation: !state.speakerOpt,
      noiseSuppression: !state.speakerOpt,
      autoGainControl: !state.speakerOpt
    });
  } catch (e) {}
}

function getEffectiveRequestCap() {
  if (state.sessionRequestCap != null && state.sessionRequestCap > 0) {
    return state.sessionRequestCap;
  }
  const prefCap = Number(state.prefs.requestLimit) || 0;
  return prefCap > 0 ? prefCap : Infinity;
}

function hasAnyTranslationEngine() {
  const hasCloud = state.cloudStatus === 'ready';
  const hasPersonalKey = typeof getStoredApiKey === 'function' && getStoredApiKey().length > 10;
  return hasCloud || hasPersonalKey;
}

async function startCapture() {
  stopSimulation();
  state.breakerTripped = false;
  state.sessionRequestCap = null;
  dismissBreakerBanner();
  consecutiveSilenceMs = 0;
  silenceBucketMs = 0;
  resetStreamingDraftState();

  try {
    // 1. 先取得螢幕分頁或麥克風權限，再向後端簽發短期 Token，避免權限詢問過久導致 Token 過期
    if (state.source === 'tab') {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        throw new Error('此瀏覽器不支援分頁音訊擷取，請使用電腦版 Chrome 或 Edge');
      }
      mediaStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true
      });

      const vTracks = mediaStream.getVideoTracks();
      vTracks.forEach(t => {
        t.stop();
        mediaStream.removeTrack(t);
      });

      if (mediaStream.getAudioTracks().length === 0) {
        mediaStream.getTracks().forEach(t => t.stop());
        throw new Error('未取得音訊軌，請於分享視窗勾選「分享分頁音訊」');
      }

      const hwVideo = document.getElementById('hw-video-status');
      if (hwVideo) hwVideo.textContent = '已釋放 (純音訊)';
      showToast('已自動釋放視訊軌，僅保留純音訊串流');
    } else {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('此瀏覽器不支援麥克風收音');
      }
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: !state.speakerOpt,
          noiseSuppression: !state.speakerOpt,
          autoGainControl: !state.speakerOpt
        }
      });
    }

    await requestWakeLock();
    await setupStreamingAudioPipeline(mediaStream);

    state.isCapturing = true;
    updateCtaUI(true);
    setStatusPill('live', '連線串流中');

    const firstAudioTrack = mediaStream.getAudioTracks()[0];
    if (firstAudioTrack) {
      firstAudioTrack.onended = () => {
        stopCapture();
        showToast('音訊來源已結束');
      };
    }

    if (typeof refreshCloudBackendStatus === 'function' && state.cloudStatus !== 'ready') {
      await refreshCloudBackendStatus();
    }

    if (!hasAnyTranslationEngine()) {
      setStatusPill('silent', '人聲偵測待命');
      showToast('目前尚未連接雲端後端；您可先體驗人聲 VAD 與模擬直播，或於設定連接 Worker', 'amber');
      return;
    }

    liveSession = new GeminiLiveSession({
      lang: state.lang,
      glossary: state.glossary,
      onStatus: (mode) => {
        if (mode === 'reconnecting') {
          setStatusPill('silent', '串流重連中...');
          return;
        }
        const label = mode === 'byok' ? '串流翻譯中 (自備金鑰)' : '串流翻譯中';
        setStatusPill('live', label);
      },
      onInterim: (text, turnStartAt) => handleLiveInterimTranscript(text, turnStartAt),
      onFinal: (text, turnStartAt) => handleLiveFinalTranscript(text, turnStartAt),
      onError: (err) => {
        console.warn('串流連線警告:', err);
        showToast(err.message || '串流連線不穩定，正在重試', 'amber');
      }
    });

    await liveSession.connect();
    setStatusPill('live', '串流翻譯中');
  } catch (err) {
    showToast(err.message || '無法啟動收音', 'amber');
    stopCapture();
  }
}

function stopCapture() {
  state.isCapturing = false;
  if (speculativeAbortController) {
    try { speculativeAbortController.abort(); } catch (e) {}
    speculativeAbortController = null;
  }
  if (finalTranslateAbortController) {
    try { finalTranslateAbortController.abort(); } catch (e) {}
    finalTranslateAbortController = null;
  }
  if (liveSession) {
    liveSession.close();
    liveSession = null;
  }
  if (workletNode) {
    try { workletNode.port.onmessage = null; workletNode.disconnect(); } catch (e) {}
    workletNode = null;
  }
  if (fallbackProcessorNode) {
    try { fallbackProcessorNode.onaudioprocess = null; fallbackProcessorNode.disconnect(); } catch (e) {}
    fallbackProcessorNode = null;
  }
  if (fallbackMuteGain) {
    try { fallbackMuteGain.disconnect(); } catch (e) {}
    fallbackMuteGain = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach(t => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  releaseWakeLock();
  resetStreamingDraftState();
  if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
  updateCtaUI(false);
  updateMeterUI(0);
  if (!state.breakerTripped && !state.isSimulating) {
    setStatusPill('', '待命');
  }
}

function updateCtaUI(running) {
  const btn = document.getElementById('main-cta-btn');
  if (btn) btn.classList.toggle('running', running);
  const lbl = document.getElementById('main-cta-label');
  if (lbl) lbl.textContent = running ? '停止' : '開始翻譯';
}

function resetStreamingDraftState() {
  lastSpeculativeSentAt = 0;
  lastSpeculativeText = '';
  lastSpeculativeCompletedText = '';
  lastSpeculativeCompletedTranslation = '';
  currentDraftOriginal = '';
  currentDraftTranslated = '';
  currentDraftTurnStart = 0;
  currentDraftLatencyMs = null;
  translateCooldownUntil = 0;
  lastCloudTranslateAt = 0;
  lastRateLimitToastAt = 0;
  pendingFinalQueue = [];
  finalQueueDrainPromise = null;
}

function notifyRateLimitOnce() {
  const now = Date.now();
  if (now - lastRateLimitToastAt >= 10000) {
    lastRateLimitToastAt = now;
    showToast('觸發 API 頻率限制 (429)，已自動暫緩請求並保留原文', 'amber');
  }
}

async function setupStreamingAudioPipeline(stream) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AudioCtx({ sampleRate: 16000 });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }
  const src = audioCtx.createMediaStreamSource(stream);

  const canUseWorklet = Boolean(audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined');
  if (canUseWorklet) {
    try {
      const ver = encodeURIComponent(window.ASSET_VERSION || '1');
      await audioCtx.audioWorklet.addModule(`js/vad-processor.js?v=${ver}`);
      workletNode = new AudioWorkletNode(audioCtx, 'livesub-vad-processor', {
        processorOptions: {
          thresholdPct: state.prefs.vadThreshold
        }
      });
      workletNode.port.onmessage = (event) => {
        if (event.data && event.data.type === 'frame') {
          handleProcessedAudioFrame(event.data);
        }
      };
      src.connect(workletNode);
      return;
    } catch (e) {
      console.warn('AudioWorklet 載入失敗，改用相容處理器:', e);
    }
  }

  setupScriptProcessorFallback(src);
}

function setupScriptProcessorFallback(sourceNode) {
  const vadHelper = window.LiveSubVAD;
  if (!vadHelper || typeof audioCtx.createScriptProcessor !== 'function') return;

  const vadState = vadHelper.createVocalVadState({
    sampleRate: 16000,
    thresholdPct: state.prefs.vadThreshold
  });
  let pendingFloat = [];
  let pendingCount = 0;
  let preRoll = [];
  let hangover = 0;
  let speechActive = false;

  fallbackProcessorNode = audioCtx.createScriptProcessor(2048, 1, 1);
  fallbackMuteGain = audioCtx.createGain();
  fallbackMuteGain.gain.value = 0;

  fallbackProcessorNode.onaudioprocess = (ev) => {
    if (!state.isCapturing) return;
    vadState.thresholdPct = state.prefs.vadThreshold;
    const input = ev.inputBuffer.getChannelData(0);
    const { float16k } = vadHelper.downsampleTo16kInt16(input, audioCtx.sampleRate);
    pendingFloat.push(float16k);
    pendingCount += float16k.length;

    while (pendingCount >= 1600) {
      const merged = new Float32Array(1600);
      let written = 0;
      while (written < 1600 && pendingFloat.length > 0) {
        const head = pendingFloat[0];
        const need = 1600 - written;
        if (head.length <= need) {
          merged.set(head, written);
          written += head.length;
          pendingFloat.shift();
        } else {
          merged.set(head.subarray(0, need), written);
          pendingFloat[0] = head.subarray(need);
          written += need;
        }
      }
      pendingCount -= 1600;

      const res = vadHelper.analyzePcmFrame(vadState, merged);
      const int16 = new Int16Array(1600);
      for (let i = 0; i < 1600; i++) {
        const s = Math.max(-1, Math.min(1, merged[i]));
        int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }

      let speechStarted = false;
      let speechEnded = false;
      let preRollBuffers = null;
      const hasAudio = res.isSpeech || res.totalRms >= 0.004;
      if (hasAudio) {
        if (!speechActive) {
          speechActive = true;
          speechStarted = true;
          preRollBuffers = preRoll.splice(0, preRoll.length);
        }
        hangover = 8;
      } else if (speechActive) {
        if (hangover > 0) hangover--;
        else {
          speechActive = false;
          speechEnded = true;
        }
      }
      if (!speechActive && !speechEnded) {
        preRoll.push(int16.buffer.slice(0));
        if (preRoll.length > 3) preRoll.shift();
      }

      handleProcessedAudioFrame({
        pcmBuffer: int16.buffer,
        preRollBuffers,
        vocalPct: res.vocalPct,
        isSpeech: res.isSpeech || speechActive,
        hasAudio: speechActive || speechEnded,
        speechStarted,
        speechEnded
      });
    }
  };

  sourceNode.connect(fallbackProcessorNode);
  fallbackProcessorNode.connect(fallbackMuteGain);
  fallbackMuteGain.connect(audioCtx.destination);
}

function handleProcessedAudioFrame(frame) {
  if (!state.isCapturing || state.breakerTripped) return;

  updateMeterUI(frame.vocalPct || 0);

  // Continuously stream 100ms PCM frames (including silence) so server neural VAD
  // cleanly detects ACTIVITY_END without client-side starvation or forced 12s cuts.
  if (liveSession && frame.pcmBuffer) {
    liveSession.sendPcm16Chunk(frame.pcmBuffer, Boolean(frame.isSpeech || (frame.vocalPct || 0) >= 15));
  }

  if (frame.hasAudio || frame.isSpeech) {
    consecutiveSilenceMs = 0;
    silenceBucketMs = 0;

    if (currentDraftLatencyMs != null) {
      setStatusPill('live', `串流翻譯中 · ${(currentDraftLatencyMs / 1000).toFixed(1)}s`);
    } else if (liveSession) {
      setStatusPill('live', '串流翻譯中');
    }
    return;
  }

  // Silence / non-vocal BGM frame
  consecutiveSilenceMs += 100;
  silenceBucketMs += 100;
  if (silenceBucketMs >= 5000) {
    silenceBucketMs -= 5000;
    if (state.currentSession) {
      state.currentSession.savedCount = (state.currentSession.savedCount || 0) + 1;
      persistSessionMeta();
      updateStatsUI();
    }
  }

  if (consecutiveSilenceMs >= 1200) {
    setStatusPill('silent', '人聲靜默省額中');
  }

  const limitMs = Math.max(1, Number(state.prefs.silenceLimitMin) || 10) * 60 * 1000;
  if (consecutiveSilenceMs >= limitMs) {
    triggerCircuitBreaker(`連續無人聲達 ${state.prefs.silenceLimitMin} 分鐘`);
  }
}

function handleLiveInterimTranscript(text, turnStartAt) {
  if (!state.isCapturing || state.breakerTripped) return;
  currentDraftOriginal = text;
  if (!currentDraftTurnStart) {
    currentDraftTurnStart = turnStartAt || Date.now();
  }

  if (typeof updateLiveDraftUI === 'function') {
    updateLiveDraftUI({
      original: currentDraftOriginal,
      translated: currentDraftTranslated || '正在聆聽辨識...',
      isStreaming: true
    });
  }
}

async function runSpeculativeTranslation(text) {
  if (speculativeAbortController) {
    try { speculativeAbortController.abort(); } catch (e) {}
  }
  speculativeAbortController = new AbortController();
  const signal = speculativeAbortController.signal;

  try {
    const specRes = await streamTranslateText({
      text,
      lang: state.lang,
      glossary: state.glossary,
      prevLines: state.lines,
      model: state.prefs.model,
      signal,
      onDelta: (_delta, acc) => {
        if (signal.aborted || !state.isCapturing) return;
        currentDraftTranslated = acc;
        if (typeof updateLiveDraftUI === 'function') {
          updateLiveDraftUI({
            original: currentDraftOriginal,
            translated: currentDraftTranslated,
            isStreaming: true
          });
        }
      }
    });
    if (!signal.aborted && specRes) {
      if (specRes.rateLimited) {
        translateCooldownUntil = Math.max(translateCooldownUntil, Date.now() + (specRes.backoffMs || 10000));
        return;
      }
      if (specRes.ok && specRes.translated) {
        lastSpeculativeCompletedText = text;
        lastSpeculativeCompletedTranslation = specRes.translated;
      }
    }
  } catch (e) {
    // Ignore aborted speculative previews
  }
}

async function handleLiveFinalTranscript(text, turnStartAt) {
  if (!state.isCapturing || state.breakerTripped) return;
  const cleanText = String(text || '').trim();
  if (!cleanText) return;

  if (speculativeAbortController) {
    try { speculativeAbortController.abort(); } catch (e) {}
    speculativeAbortController = null;
  }

  const startedAt = turnStartAt || currentDraftTurnStart || Date.now();
  currentDraftTurnStart = 0;
  lastSpeculativeText = '';

  const cachedTranslation = (cleanText === lastSpeculativeCompletedText && lastSpeculativeCompletedTranslation)
    ? lastSpeculativeCompletedTranslation
    : '';
  lastSpeculativeCompletedText = '';
  lastSpeculativeCompletedTranslation = '';

  const fallbackDraft = currentDraftTranslated;
  currentDraftOriginal = '';
  currentDraftTranslated = '';

  pendingFinalQueue.push({
    text: cleanText,
    startedAt,
    fallbackDraft,
    cachedTranslation
  });

  // Coalesce backlog only when >3 queued sentences pile up during ultra-fast speech
  while (pendingFinalQueue.length > 3) {
    const first = pendingFinalQueue.shift();
    const second = pendingFinalQueue[0];
    second.text = `${first.text} ${second.text}`.trim();
    second.startedAt = Math.min(first.startedAt, second.startedAt);
    second.cachedTranslation = '';
    second.fallbackDraft = '';
  }

  if (!finalQueueDrainPromise) {
    finalQueueDrainPromise = drainFinalTranslationQueue().finally(() => {
      finalQueueDrainPromise = null;
    });
  }
  return finalQueueDrainPromise;
}

function sleepWhileCapturing(ms) {
  return new Promise((resolve) => {
    const endAt = Date.now() + Math.max(0, ms);
    const tick = () => {
      if (!state.isCapturing || state.breakerTripped || Date.now() >= endAt) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(200, endAt - Date.now()));
    };
    tick();
  });
}

async function drainFinalTranslationQueue() {
  while (pendingFinalQueue.length > 0) {
    if (!state.isCapturing || state.breakerTripped) {
      pendingFinalQueue = [];
      return;
    }

    const useLocalOllama = Boolean(state.prefs && state.prefs.ollamaEnabled);

    // Backpressure pacing: wait out cooldown or cloud minimum interval, then coalesce
    // rapid consecutive sentences into 1 request so free-tier RPM never trips 429.
    if (!useLocalOllama) {
      const now = Date.now();
      const waitUntil = Math.max(translateCooldownUntil, lastCloudTranslateAt + CLOUD_TRANSLATE_MIN_INTERVAL_MS);
      if (waitUntil > now) {
        const previewText = pendingFinalQueue.map(x => x.text).join(' ');
        if (typeof updateLiveDraftUI === 'function') {
          updateLiveDraftUI({
            original: previewText,
            translated: translateCooldownUntil > now ? '頻率冷卻中，稍後自動合併補翻...' : '排隊合併翻譯中...',
            isStreaming: true
          });
        }
        await sleepWhileCapturing(waitUntil - now);
        if (!state.isCapturing || state.breakerTripped) {
          pendingFinalQueue = [];
          return;
        }
      }
    }

    // Coalesce queued short utterances only up to 85 chars so rapid speech stays under 2-3s latency
    const item = pendingFinalQueue.shift();
    while (pendingFinalQueue.length > 0 && (item.text.length + pendingFinalQueue[0].text.length) <= 85) {
      const next = pendingFinalQueue.shift();
      item.text = `${item.text} ${next.text}`.trim();
      item.startedAt = Math.min(item.startedAt, next.startedAt);
      item.cachedTranslation = '';
      item.fallbackDraft = '';
    }
    const { text, startedAt, fallbackDraft, cachedTranslation } = item;

    const cap = getEffectiveRequestCap();
    if (state.currentSession && state.currentSession.requestCount >= cap) {
      pendingFinalQueue = [];
      triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
      return;
    }

    if (cachedTranslation) {
      currentDraftLatencyMs = Math.max(150, Date.now() - startedAt);
      setStatusPill('live', `串流翻譯中 · ${(currentDraftLatencyMs / 1000).toFixed(1)}s`);
      if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
      await addSubtitleLine(text, cachedTranslation);
      continue;
    }

    finalTranslateAbortController = new AbortController();
    const signal = finalTranslateAbortController.signal;
    let streamTranslated = '';

    if (typeof updateLiveDraftUI === 'function') {
      updateLiveDraftUI({
        original: text,
        translated: fallbackDraft || '正在完成翻譯...',
        isStreaming: true
      });
    }

    try {
      if (state.currentSession) {
        state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
        await persistSessionMeta();
        updateStatsUI();
      }

      if (!useLocalOllama) {
        lastCloudTranslateAt = Date.now();
      }

      let firstDeltaAt = 0;
      const res = await streamTranslateText({
        text,
        lang: state.lang,
        glossary: state.glossary,
        prevLines: state.lines,
        model: state.prefs.model,
        signal,
        onDelta: (_delta, acc) => {
          if (signal.aborted) return;
          if (!firstDeltaAt) firstDeltaAt = Date.now();
          streamTranslated = acc;
          if (typeof updateLiveDraftUI === 'function') {
            updateLiveDraftUI({
              original: text,
              translated: acc,
              isStreaming: true
            });
          }
        }
      });

      if (res && res.rateLimited) {
        const backoffMs = res.backoffMs || 8000;
        translateCooldownUntil = Math.max(translateCooldownUntil, Date.now() + backoffMs);
        notifyRateLimitOnce();
        // Never drop a sentence permanently: show placeholder immediately and re-queue for backfill
        let lineId = item.retryLineId || null;
        if (!lineId) {
          if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
          const savedLine = await addSubtitleLine(text, '（頻率冷卻 · 排隊補翻中...）');
          lineId = savedLine ? savedLine.id : null;
        }
        if ((item.retryCount || 0) < 3) {
          pendingFinalQueue.unshift({
            ...item,
            retryLineId: lineId,
            retryCount: (item.retryCount || 0) + 1
          });
        }
        continue;
      }

      const finalTranslated = (res && res.translated) ? res.translated : (streamTranslated || fallbackDraft || text);
      const doneAt = Date.now();
      currentDraftLatencyMs = Math.max(180, (firstDeltaAt || doneAt) - startedAt);
      setStatusPill('live', `串流翻譯中 · ${(currentDraftLatencyMs / 1000).toFixed(1)}s`);

      if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
      if (item.retryLineId && typeof updateSubtitleLineTranslation === 'function') {
        await updateSubtitleLineTranslation(item.retryLineId, finalTranslated);
      } else {
        await addSubtitleLine(text, finalTranslated);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error('翻譯失敗:', err);
      showToast('翻譯異常：' + (err.message || '請稍後再試'), 'amber');
      if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
      if (item.retryLineId && typeof updateSubtitleLineTranslation === 'function') {
        await updateSubtitleLineTranslation(item.retryLineId, streamTranslated || fallbackDraft || '（翻譯暫時異常 · 原文保留）');
      } else {
        await addSubtitleLine(text, streamTranslated || fallbackDraft || '（翻譯暫時異常 · 原文保留）');
      }
    } finally {
      if (finalTranslateAbortController && finalTranslateAbortController.signal === signal) {
        finalTranslateAbortController = null;
      }
    }
  }
}

function updateMeterUI(pct) {
  const topFill = document.getElementById('top-meter-fill');
  const setFill = document.getElementById('settings-vad-fill');
  if (topFill) topFill.style.width = pct + '%';
  if (setFill) setFill.style.width = pct + '%';
}

function updateVadThreshold(val, shouldSave = true) {
  state.prefs.vadThreshold = parseInt(val, 10) || 18;
  const lbl = document.getElementById('vad-val-label');
  const mark = document.getElementById('settings-vad-mark');
  if (lbl) lbl.textContent = state.prefs.vadThreshold + '%';
  if (mark) mark.style.left = state.prefs.vadThreshold + '%';
  if (workletNode && workletNode.port) {
    workletNode.port.postMessage({ type: 'config', thresholdPct: state.prefs.vadThreshold });
  }
  if (shouldSave) savePrefs();
}

function triggerCircuitBreaker(reason) {
  state.breakerTripped = true;
  state.breakerReason = reason;
  if (state.isCapturing) stopCapture();
  if (state.isSimulating) stopSimulation();
  if (typeof pauseVodForBreaker === 'function') {
    pauseVodForBreaker(reason);
  }
  setStatusPill('tripped', '靜默暫停');

  const banner = document.getElementById('breaker-banner');
  const msg = document.getElementById('breaker-banner-msg');
  if (msg) {
    msg.textContent = `已觸發保護機制（${reason}），已自動暫停翻譯`;
  }
  if (banner) banner.classList.remove('hidden');
  closeDrawers();
  showToast(`已自動暫停：${reason}`, 'amber');
}

function dismissBreakerBanner() {
  const banner = document.getElementById('breaker-banner');
  if (banner) banner.classList.add('hidden');
}

function resumeFromBreaker() {
  state.breakerTripped = false;
  consecutiveSilenceMs = 0;
  silenceBucketMs = 0;
  const cap = getEffectiveRequestCap();
  if (cap !== Infinity && state.currentSession && state.currentSession.requestCount >= cap) {
    state.sessionRequestCap = state.currentSession.requestCount + (Number(state.prefs.requestLimit) || 200);
  }
  dismissBreakerBanner();
  setStatusPill('', '待命');
  if (typeof hasPausedVodTranscription === 'function' && hasPausedVodTranscription()) {
    resumeVodFromBreaker();
    return;
  }
  showToast('已恢復待命，可隨時繼續翻譯');
}

function toggleSimulation() {
  if (state.isSimulating) {
    stopSimulation();
  } else {
    startSimulation();
  }
}

function clearSimTimers() {
  if (simTimer) {
    clearTimeout(simTimer);
    simTimer = null;
  }
  while (simTimers.length > 0) {
    clearTimeout(simTimers.pop());
  }
}

function startSimulation() {
  if (state.isCapturing) stopCapture();
  if (state.mode !== 'live') switchMode('live');
  state.breakerTripped = false;
  dismissBreakerBanner();
  clearSimTimers();

  state.isSimulating = true;
  simIndex = 0;
  const simBtn = document.getElementById('dock-sim-btn');
  if (simBtn) simBtn.classList.add('sim-active');
  setStatusPill('live', '串流翻譯中 · 1.1s');

  const scripts = (window.LIVESUB_DATA && window.LIVESUB_DATA.SIM_LINES) || {};
  const script = scripts[state.lang] || scripts.KO || [];
  if (script.length === 0) return;

  const scheduleNext = () => {
    if (!state.isSimulating) return;
    const item = script[simIndex % script.length];
    simIndex++;

    if (item.silence) {
      updateMeterUI(5);
      setStatusPill('silent', '人聲靜默省額中');
      if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
      if (state.currentSession) {
        state.currentSession.savedCount = (state.currentSession.savedCount || 0) + 1;
        persistSessionMeta();
        updateStatsUI();
      }
      simTimer = setTimeout(scheduleNext, 1600);
      return;
    }

    const origTokens = item.original.split(/(\s+)/);
    const transChars = Array.from(item.translated);
    let partialOrig = '';
    let partialTrans = '';
    const latency = (0.9 + Math.random() * 0.5).toFixed(1);

    setStatusPill('live', `串流翻譯中 · ${latency}s`);
    updateMeterUI(48 + Math.floor(Math.random() * 32));

    // Simulate word-by-word ASR partial appearance (~0.4s) + streaming translation (~1.1s)
    const steps = 4;
    for (let s = 1; s <= steps; s++) {
      const t = setTimeout(() => {
        if (!state.isSimulating) return;
        const origCut = Math.ceil((origTokens.length * s) / steps);
        const transCut = s === 1 ? 0 : Math.ceil((transChars.length * (s - 1)) / (steps - 1));
        partialOrig = origTokens.slice(0, origCut).join('');
        partialTrans = transChars.slice(0, transCut).join('');
        updateMeterUI(40 + Math.floor(Math.random() * 40));
        if (typeof updateLiveDraftUI === 'function') {
          updateLiveDraftUI({
            original: partialOrig,
            translated: partialTrans || '正在即時口譯...',
            isStreaming: true
          });
        }
      }, s * 280);
      simTimers.push(t);
    }

    const commitTimer = setTimeout(async () => {
      if (!state.isSimulating) return;
      if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
      if (state.currentSession) {
        state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
      }
      await addSubtitleLine(item.original, item.translated);

      const cap = getEffectiveRequestCap();
      if (cap !== Infinity && state.currentSession && state.currentSession.requestCount >= cap) {
        triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
        return;
      }
      simTimer = setTimeout(scheduleNext, 900);
    }, 1500);
    simTimers.push(commitTimer);
  };

  scheduleNext();
}

function stopSimulation() {
  state.isSimulating = false;
  clearSimTimers();
  if (typeof clearLiveDraftUI === 'function') clearLiveDraftUI();
  const simBtn = document.getElementById('dock-sim-btn');
  if (simBtn) simBtn.classList.remove('sim-active');
  updateMeterUI(0);
  if (!state.breakerTripped && !state.isCapturing) {
    setStatusPill('', '待命');
  }
}
