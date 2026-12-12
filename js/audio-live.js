/* ==========================================================================
   LiveSub Studio v3.0 - Live Audio Capture, Wake Lock, VAD & Circuit Breaker
   ========================================================================== */
let mediaStream = null;
let audioCtx = null;
let analyser = null;
let rafId = null;
let chunkTimer = null;
let chunkStopTimeout = null;
let mediaRecorder = null;
let wakeLockSentinel = null;
let peakEnergyInChunk = 0;
let consecutiveSilenceMs = 0;
let simTimer = null;
let simIndex = 0;
let backoffMs = 0;
let wakeLockListenerBound = false;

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

async function startCapture() {
  stopSimulation();
  state.breakerTripped = false;
  state.sessionRequestCap = null;
  dismissBreakerBanner();
  consecutiveSilenceMs = 0;
  backoffMs = 0;

  try {
    if (state.source === 'tab') {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        throw new Error('此瀏覽器不支援分頁音訊擷取，請使用電腦版 Chrome / Edge');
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

      document.getElementById('hw-video-status').textContent = '已釋放 (純音訊)';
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
    setupAudioMeter(mediaStream);

    state.isCapturing = true;
    updateCtaUI(true);
    setStatusPill('live', '翻譯中');

    const firstAudioTrack = mediaStream.getAudioTracks()[0];
    if (firstAudioTrack) {
      firstAudioTrack.onended = () => {
        stopCapture();
        showToast('音訊來源已結束');
      };
    }

    const apiKey = getStoredApiKey();
    if (apiKey.length > 10) {
      startGeminiChunkLoop(mediaStream, apiKey);
    } else {
      showToast('已接通音訊與 VAD 偵測；填入 Gemini API Key 即可啟動真實翻譯', 'amber');
    }
  } catch (err) {
    showToast(err.message || '無法啟動收音', 'amber');
    stopCapture();
  }
}

function stopCapture() {
  state.isCapturing = false;
  if (chunkTimer) { clearInterval(chunkTimer); chunkTimer = null; }
  if (chunkStopTimeout) { clearTimeout(chunkStopTimeout); chunkStopTimeout = null; }
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.stop(); } catch (e) {}
  }
  mediaRecorder = null;
  if (mediaStream) {
    mediaStream.getTracks().forEach(t => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  releaseWakeLock();
  updateCtaUI(false);
  updateMeterUI(0);
  if (!state.breakerTripped && !state.isSimulating) {
    setStatusPill('', '待命');
  }
}

function updateCtaUI(running) {
  const btn = document.getElementById('main-cta-btn');
  btn.classList.toggle('running', running);
  document.getElementById('main-cta-label').textContent = running ? '停止' : '開始翻譯';
}

function setupAudioMeter(stream) {
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);

  const buf = new Uint8Array(analyser.fftSize);
  const tick = () => {
    if (!state.isCapturing || !analyser) return;
    analyser.getByteTimeDomainData(buf);
    let sumSq = 0;
    for (let i = 0; i < buf.length; i++) {
      const norm = (buf[i] - 128) / 128;
      sumSq += norm * norm;
    }
    const rms = Math.sqrt(sumSq / buf.length);
    const pct = Math.min(100, Math.round(rms * 260));
    if (pct > peakEnergyInChunk) peakEnergyInChunk = pct;
    updateMeterUI(pct);
    rafId = requestAnimationFrame(tick);
  };
  tick();
}

function updateMeterUI(pct) {
  document.getElementById('top-meter-fill').style.width = pct + '%';
  document.getElementById('settings-vad-fill').style.width = pct + '%';
}

function updateVadThreshold(val, shouldSave = true) {
  state.prefs.vadThreshold = parseInt(val, 10) || 18;
  document.getElementById('vad-val-label').textContent = state.prefs.vadThreshold + '%';
  document.getElementById('settings-vad-mark').style.left = state.prefs.vadThreshold + '%';
  if (shouldSave) savePrefs();
}

function getEffectiveRequestCap() {
  return state.sessionRequestCap != null ? state.sessionRequestCap : state.prefs.requestLimit;
}

function startGeminiChunkLoop(stream, apiKey) {
  const CHUNK_MS = 5000;
  const audioOnly = new MediaStream(stream.getAudioTracks());
  const mimeInfo = pickSupportedAudioMimeType();

  const runChunk = () => {
    if (!state.isCapturing || state.breakerTripped) return;
    if (backoffMs > 0) {
      backoffMs = Math.max(0, backoffMs - CHUNK_MS);
      return;
    }

    const cap = getEffectiveRequestCap();
    if (state.currentSession && state.currentSession.requestCount >= cap) {
      triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
      return;
    }

    peakEnergyInChunk = 0;
    const chunks = [];
    try {
      mediaRecorder = mimeInfo.recorderMimeType
        ? new MediaRecorder(audioOnly, { mimeType: mimeInfo.recorderMimeType })
        : new MediaRecorder(audioOnly);
    } catch (e) {
      mediaRecorder = new MediaRecorder(audioOnly);
    }

    const activeRecorder = mediaRecorder;
    activeRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    activeRecorder.onstop = async () => {
      if (!state.isCapturing || state.breakerTripped || chunks.length === 0) return;

      if (peakEnergyInChunk < state.prefs.vadThreshold) {
        consecutiveSilenceMs += CHUNK_MS;
        if (state.currentSession) {
          state.currentSession.savedCount = (state.currentSession.savedCount || 0) + 1;
          await persistSessionMeta();
          updateStatsUI();
        }
        setStatusPill('silent', '靜默省錢');

        if (consecutiveSilenceMs >= state.prefs.silenceLimitMin * 60 * 1000) {
          triggerCircuitBreaker(`連續靜默達 ${state.prefs.silenceLimitMin} 分鐘`);
        }
        return;
      }

      consecutiveSilenceMs = 0;
      setStatusPill('live', '翻譯中');
      const actualMime = (activeRecorder.mimeType || mimeInfo.inlineMimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type: actualMime });
      await sendLiveBlobToGemini(blob, actualMime, apiKey);
    };

    activeRecorder.start();
    chunkStopTimeout = setTimeout(() => {
      if (activeRecorder && activeRecorder.state === 'recording') {
        try { activeRecorder.stop(); } catch (e) {}
      }
    }, CHUNK_MS - 250);
  };

  runChunk();
  chunkTimer = setInterval(runChunk, CHUNK_MS);
}

async function sendLiveBlobToGemini(blob, mimeType, apiKey) {
  try {
    if (state.currentSession) {
      state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
      await persistSessionMeta();
      updateStatsUI();
    }

    const base64Audio = await blobToBase64(blob);
    const result = await requestGeminiSubtitle({
      base64Audio,
      mimeType,
      apiKey: getStoredApiKey() || apiKey,
      model: state.prefs.model,
      lang: state.lang,
      glossary: state.glossary,
      prevLines: state.lines
    });

    if (result.rateLimited) {
      backoffMs = result.backoffMs || 15000;
      showToast('觸發 API 頻率限制 (429)，已自動退避 15 秒', 'amber');
      return;
    }

    if (result.original && result.translated) {
      await addSubtitleLine(result.original, result.translated);
    }
  } catch (err) {
    console.error('Gemini 翻譯失敗:', err);
    showToast('翻譯請求異常：' + err.message, 'amber');
  }
}

function triggerCircuitBreaker(reason) {
  state.breakerTripped = true;
  state.breakerReason = reason;
  if (state.isCapturing) stopCapture();
  if (state.isSimulating) stopSimulation();
  if (typeof pauseVodForBreaker === 'function') {
    pauseVodForBreaker(reason);
  }
  setStatusPill('tripped', '熔斷暫停');

  const banner = document.getElementById('breaker-banner');
  document.getElementById('breaker-banner-msg').textContent =
    `已觸發單場省錢熔斷（${reason}），已自動暫停以防額度流失`;
  banner.classList.remove('hidden');
  closeDrawers();
  showToast('已觸發單場省錢熔斷，自動暫停翻譯', 'amber');
}

function dismissBreakerBanner() {
  document.getElementById('breaker-banner').classList.add('hidden');
}

function resumeFromBreaker() {
  state.breakerTripped = false;
  consecutiveSilenceMs = 0;
  if (state.currentSession && state.currentSession.requestCount >= getEffectiveRequestCap()) {
    state.sessionRequestCap = state.currentSession.requestCount + state.prefs.requestLimit;
  }
  dismissBreakerBanner();
  setStatusPill('', '待命');
  if (typeof hasPausedVodTranscription === 'function' && hasPausedVodTranscription()) {
    resumeVodFromBreaker();
    return;
  }
  showToast('已解除熔斷狀態，隨時可重新開始翻譯');
}

function toggleSimulation() {
  if (state.isSimulating) {
    stopSimulation();
  } else {
    startSimulation();
  }
}

function startSimulation() {
  if (state.isCapturing) stopCapture();
  if (state.mode !== 'live') switchMode('live');
  state.breakerTripped = false;
  dismissBreakerBanner();

  state.isSimulating = true;
  simIndex = 0;
  document.getElementById('dock-sim-btn').classList.add('sim-active');
  setStatusPill('live', '翻譯中');

  const scripts = (window.LIVESUB_DATA && window.LIVESUB_DATA.SIM_LINES) || {};
  const script = scripts[state.lang] || scripts.KO || [];
  if (script.length === 0) return;

  const step = async () => {
    if (!state.isSimulating) return;
    const item = script[simIndex % script.length];
    simIndex++;

    if (item.silence) {
      updateMeterUI(6);
      setStatusPill('silent', '靜默省錢');
      if (state.currentSession) {
        state.currentSession.savedCount = (state.currentSession.savedCount || 0) + 1;
        await persistSessionMeta();
        updateStatsUI();
      }
      return;
    }

    updateMeterUI(45 + Math.floor(Math.random() * 35));
    setStatusPill('live', '翻譯中');
    if (state.currentSession) {
      state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
    }
    await addSubtitleLine(item.original, item.translated);

    const cap = getEffectiveRequestCap();
    if (state.currentSession && state.currentSession.requestCount >= cap) {
      triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
    }
  };

  step();
  simTimer = setInterval(step, 2600);
}

function stopSimulation() {
  state.isSimulating = false;
  if (simTimer) { clearInterval(simTimer); simTimer = null; }
  document.getElementById('dock-sim-btn').classList.remove('sim-active');
  updateMeterUI(0);
  if (!state.breakerTripped && !state.isCapturing) {
    setStatusPill('', '待命');
  }
}
