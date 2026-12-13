/* ==========================================================================
   LiveSub Studio v4.0 - VOD Vocal-VAD Segmentation & 2-Worker Queue
   ========================================================================== */
const VOD_CONCURRENCY = 2;

let currentVodFile = null;
let currentVodObjectUrl = null;
let currentVodAudioBuffer = null;
let vodTranscribing = false;
let vodAbortFlag = false;
let vodAbortController = null;
let pausedVodState = null;
let lastActiveVodRowId = null;

function setupVodDragDrop() {
  const dz = document.getElementById('vod-dropzone');
  if (dz) {
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleVodFile(e.dataTransfer.files[0]);
      }
    });
  }

  const audio = document.getElementById('vod-audio');
  if (audio) {
    audio.addEventListener('timeupdate', () => {
      if (!audio.duration || !isFinite(audio.duration)) return;
      document.getElementById('vod-curr-time').textContent = fmtSec(audio.currentTime);
      document.getElementById('vod-dur-time').textContent = fmtSec(audio.duration);
      document.getElementById('vod-seek').value = Math.round((audio.currentTime / audio.duration) * 100);
      highlightActiveVodRow(audio.currentTime);
    });
    audio.addEventListener('play', () => updateVodPlayIcon(true));
    audio.addEventListener('pause', () => updateVodPlayIcon(false));
    audio.addEventListener('ended', () => updateVodPlayIcon(false));
  }
}

function highlightActiveVodRow(currentSec) {
  if (!Array.isArray(state.vodLines) || state.vodLines.length === 0) return;
  let activeId = null;
  for (let i = 0; i < state.vodLines.length; i++) {
    const line = state.vodLines[i];
    const start = Number(line.sourceSec) || 0;
    const end = line.endSec != null ? Number(line.endSec) : start + 8;
    if (currentSec >= start && currentSec < end) {
      activeId = line.id;
      break;
    }
  }
  if (activeId === lastActiveVodRowId) return;
  if (lastActiveVodRowId) {
    const prevEl = document.getElementById('row-' + lastActiveVodRowId);
    if (prevEl) prevEl.classList.remove('playing');
  }
  lastActiveVodRowId = activeId;
  if (activeId) {
    const nextEl = document.getElementById('row-' + activeId);
    if (nextEl) nextEl.classList.add('playing');
  }
}

function updateVodPlayIcon(isPlaying) {
  const icon = document.getElementById('vod-play-icon');
  if (!icon) return;
  icon.innerHTML = isPlaying
    ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'
    : '<polygon points="6 4 20 12 6 20 6 4"/>';
}

function updateVodTranscribeBar({ pct = 0, status = '', showCancel = false, showRerun = false, visible = true }) {
  const bar = document.getElementById('vod-transcribe-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !visible);
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  document.getElementById('vod-progress-pct').textContent = clamped + '%';
  document.getElementById('vod-progress-fill').style.width = clamped + '%';
  document.getElementById('vod-transcribe-status').textContent = status;
  document.getElementById('vod-cancel-btn').classList.toggle('hidden', !showCancel);
  document.getElementById('vod-rerun-btn').classList.toggle('hidden', !showRerun);
}

function writeAsciiToView(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function encodeAudioBufferTo16kWav(monoBuffer) {
  const samples = monoBuffer.getChannelData(0);
  const sampleRate = monoBuffer.sampleRate;
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  writeAsciiToView(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeAsciiToView(view, 8, 'WAVE');
  writeAsciiToView(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAsciiToView(view, 36, 'data');
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return buffer;
}

async function sliceAudioTo16kWavBuffer(audioBuffer, startSec, endSec) {
  const sliceDur = Math.max(0.1, endSec - startSec);
  const targetRate = 16000;
  const frameCount = Math.max(1, Math.ceil(sliceDur * targetRate));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;

  if (!OfflineCtx) {
    throw new Error('此瀏覽器不支援 OfflineAudioContext 音訊切片');
  }

  const offlineCtx = new OfflineCtx(1, frameCount, targetRate);
  const src = offlineCtx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(offlineCtx.destination);
  src.start(0, startSec, sliceDur);
  const rendered = await offlineCtx.startRendering();
  return encodeAudioBufferTo16kWav(rendered);
}

async function decodeVodAudioFile(file) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('此瀏覽器不支援 Web Audio API 解碼');
  }
  const decodeCtx = new AudioCtx();
  try {
    const arrayBuf = await file.arrayBuffer();
    return await decodeCtx.decodeAudioData(arrayBuf);
  } finally {
    await decodeCtx.close().catch(() => {});
  }
}

async function sleepInterruptible(ms) {
  const step = 250;
  let waited = 0;
  while (waited < ms) {
    if (vodAbortFlag) return false;
    await new Promise(r => setTimeout(r, Math.min(step, ms - waited)));
    waited += step;
  }
  return !vodAbortFlag;
}

async function handleVodFile(file) {
  if (!file) return;
  cancelVodTranscription(false);
  pausedVodState = null;

  if (currentVodObjectUrl) {
    URL.revokeObjectURL(currentVodObjectUrl);
    currentVodObjectUrl = null;
  }

  currentVodFile = file;
  currentVodAudioBuffer = null;
  currentVodObjectUrl = URL.createObjectURL(file);

  const audio = document.getElementById('vod-audio');
  audio.src = currentVodObjectUrl;
  setVodRate(1);
  document.getElementById('vod-curr-time').textContent = '00:00';
  document.getElementById('vod-seek').value = 0;

  document.getElementById('vod-upload-wrap').classList.add('hidden');
  document.getElementById('vod-workspace').classList.remove('hidden');

  updateVodTranscribeBar({
    pct: 0,
    status: `正在解碼音訊並分析人聲片段：${file.name}`,
    showCancel: false,
    showRerun: false
  });

  try {
    currentVodAudioBuffer = await decodeVodAudioFile(file);
    state.vodDuration = currentVodAudioBuffer.duration;
    document.getElementById('vod-dur-time').textContent = fmtSec(state.vodDuration);
  } catch (err) {
    console.error('VOD 音訊解碼失敗:', err);
    currentVodAudioBuffer = null;
    state.isVodDemo = true;
    state.vodLines = getVodDemoCopy();
    renderVodList();
    updateVodTranscribeBar({
      pct: 0,
      status: '音訊解碼失敗，請確認檔案包含有效音軌',
      showCancel: false,
      showRerun: false
    });
    showToast('音訊解碼失敗：請確認檔案包含有效音軌', 'amber');
    return;
  }

  if (typeof refreshCloudBackendStatus === 'function' && state.cloudStatus !== 'ready') {
    await refreshCloudBackendStatus();
  }

  const canRun = state.cloudStatus === 'ready' || (typeof getStoredApiKey === 'function' && getStoredApiKey().length > 10);
  if (!canRun) {
    state.isVodDemo = true;
    state.vodLines = getVodDemoCopy();
    renderVodList();
    updateVodTranscribeBar({
      pct: 0,
      status: '尚未連接雲端服務：目前顯示範例時間軸（連接 Worker 或設定備援金鑰後點「重新轉錄」即可啟動）',
      showCancel: false,
      showRerun: true
    });
    showToast(`已載入 ${file.name}（${fmtSec(state.vodDuration)}）；請連接雲端服務或填入備援金鑰`, 'amber');
    return;
  }

  await startVodTranscription({ resetSession: true });
}

function getVodDemoCopy() {
  const demo = (window.LIVESUB_DATA && window.LIVESUB_DATA.VOD_DEMO) || [];
  return demo.map(item => ({ ...item }));
}

function loadVodDemo() {
  cancelVodTranscription(false);
  pausedVodState = null;
  currentVodFile = null;
  currentVodAudioBuffer = null;
  if (currentVodObjectUrl) {
    URL.revokeObjectURL(currentVodObjectUrl);
    currentVodObjectUrl = null;
  }
  const audio = document.getElementById('vod-audio');
  audio.pause();
  audio.removeAttribute('src');

  state.isVodDemo = true;
  state.vodDuration = 32;
  state.vodLines = getVodDemoCopy();
  document.getElementById('vod-curr-time').textContent = '00:00';
  document.getElementById('vod-dur-time').textContent = '00:32';
  document.getElementById('vod-seek').value = 0;

  document.getElementById('vod-upload-wrap').classList.add('hidden');
  document.getElementById('vod-workspace').classList.remove('hidden');
  updateVodTranscribeBar({
    pct: 100,
    status: '範例時間軸預覽：上傳真實音訊或影片即可透過人聲斷句自動轉錄',
    showCancel: false,
    showRerun: false
  });
  renderVodList();
  showToast('已載入 fromm 回放範例時間軸');
}

function resetVodStage() {
  cancelVodTranscription(false);
  pausedVodState = null;
  currentVodFile = null;
  currentVodAudioBuffer = null;
  if (currentVodObjectUrl) {
    URL.revokeObjectURL(currentVodObjectUrl);
    currentVodObjectUrl = null;
  }
  const audio = document.getElementById('vod-audio');
  audio.pause();
  audio.removeAttribute('src');
  const fileInput = document.getElementById('vod-file-input');
  if (fileInput) fileInput.value = '';
  document.getElementById('vod-workspace').classList.add('hidden');
  document.getElementById('vod-upload-wrap').classList.remove('hidden');
}

function buildVodSpeechPlan(audioBuffer) {
  if (window.LiveSubVAD && typeof window.LiveSubVAD.segmentAudioBufferByVad === 'function') {
    return window.LiveSubVAD.segmentAudioBufferByVad(audioBuffer, {
      thresholdPct: state.prefs.vadThreshold,
      minChunkSec: 5,
      targetMaxSec: 14,
      hardMaxSec: 18,
      silenceGapSec: 0.42,
      padSec: 0.2
    });
  }
  const dur = audioBuffer.duration;
  const segments = [];
  for (let s = 0; s < dur; s += 10) {
    segments.push({ startSec: s, endSec: Math.min(dur, s + 10) });
  }
  return { segments, skippedSilenceSec: 0, skippedSegments: 0 };
}

async function startVodTranscription({ resetSession = true, plan = null, startIndex = 0 } = {}) {
  if (!currentVodAudioBuffer) {
    showToast('請先上傳有效音檔後再啟動轉錄', 'amber');
    return;
  }

  const canRun = state.cloudStatus === 'ready' || (typeof getStoredApiKey === 'function' && getStoredApiKey().length > 10);
  if (!canRun) {
    showToast('尚未連接雲端服務，請於設定面板確認後端網址或備援金鑰', 'amber');
    openDrawer('settings');
    return;
  }

  if (state.isCapturing) stopCapture();
  if (state.isSimulating) stopSimulation();
  state.breakerTripped = false;
  dismissBreakerBanner();

  state.isVodDemo = false;
  if (resetSession) {
    state.vodLines = [];
    renderVodList();
    await createNewSession(false, {
      mode: 'vod',
      title: currentVodFile ? `VOD · ${currentVodFile.name}` : 'VOD 回放轉錄場次',
      vodDuration: currentVodAudioBuffer.duration
    });
  }

  const speechPlan = plan || buildVodSpeechPlan(currentVodAudioBuffer);
  if (!speechPlan.segments || speechPlan.segments.length === 0) {
    updateVodTranscribeBar({
      pct: 100,
      status: '未偵測到清晰人聲說話段落（可嘗試調低人聲靈敏度門檻後重試）',
      showCancel: false,
      showRerun: true
    });
    showToast('未偵測到人聲片段，已跳過請求', 'amber');
    return;
  }

  if (resetSession && state.currentSession && speechPlan.skippedSegments > 0) {
    state.currentSession.savedCount = (state.currentSession.savedCount || 0) + speechPlan.skippedSegments;
    await persistSessionMeta();
    updateStatsUI();
  }

  await runVodQueue(speechPlan, startIndex);
}

async function runVodQueue(speechPlan, startIndex = 0) {
  const audioBuffer = currentVodAudioBuffer;
  const duration = audioBuffer.duration;
  const segments = speechPlan.segments;
  const totalChunks = segments.length;
  const skippedSec = Math.round(speechPlan.skippedSilenceSec || 0);

  let nextIdx = startIndex;
  let completedCount = startIndex;
  let breakerPaused = false;

  vodTranscribing = true;
  vodAbortFlag = false;
  vodAbortController = new AbortController();
  pausedVodState = null;
  setStatusPill('live', '回放平行轉錄中');

  updateVodTranscribeBar({
    pct: Math.round((startIndex / totalChunks) * 100),
    status: `人聲分段完成：共 ${totalChunks} 段人聲（已略過 ${skippedSec} 秒靜默與純音樂），啟動 ${VOD_CONCURRENCY} 路平行轉錄`,
    showCancel: true,
    showRerun: false
  });

  const workerLoop = async () => {
    while (!vodAbortFlag) {
      const idx = nextIdx;
      if (idx >= totalChunks) break;
      nextIdx++;

      const seg = segments[idx];
      const cap = typeof getEffectiveRequestCap === 'function' ? getEffectiveRequestCap() : Infinity;
      if (cap !== Infinity && state.currentSession && state.currentSession.requestCount >= cap) {
        if (!pausedVodState) {
          pausedVodState = { plan: speechPlan, nextIndex: idx };
          breakerPaused = true;
          vodAbortFlag = true;
          triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
        }
        return;
      }

      const sliceDur = Math.max(0.4, seg.endSec - seg.startSec);
      const wavBuf = await sliceAudioTo16kWavBuffer(audioBuffer, seg.startSec, seg.endSec);
      const base64Audio = arrayBufferToBase64(wavBuf);

      let result = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (vodAbortFlag) return;
        if (state.currentSession) {
          state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
          await persistSessionMeta();
          updateStatsUI();
        }

        const contextSlice = state.vodLines
          .filter(l => Number(l.sourceSec) < seg.startSec)
          .slice(-3);

        try {
          result = await requestVodSegmentSubtitle({
            base64Audio,
            mimeType: 'audio/wav',
            durationSec: sliceDur,
            lang: state.lang,
            glossary: state.glossary,
            prevLines: contextSlice,
            model: state.prefs.model,
            signal: vodAbortController.signal
          });
        } catch (chunkErr) {
          if (chunkErr && chunkErr.name === 'AbortError') return;
          console.warn(`VOD 片段 ${idx + 1} 轉錄異常 (第 ${attempt + 1} 次):`, chunkErr);
          if (attempt === 0) {
            const ok = await sleepInterruptible(2000);
            if (!ok) return;
            continue;
          }
          result = { ok: false, segments: [] };
          break;
        }

        if (result && result.rateLimited) {
          showToast('遇到 API 頻率限制 (429)，已自動退避 12 秒重試', 'amber');
          const ok = await sleepInterruptible(result.backoffMs || 12000);
          if (!ok) return;
          continue;
        }
        break;
      }

      if (vodAbortFlag) return;

      if (result && result.ok && Array.isArray(result.segments) && result.segments.length > 0) {
        for (let k = 0; k < result.segments.length; k++) {
          const sub = result.segments[k];
          const absStart = Math.min(duration, Math.max(0, seg.startSec + (Number(sub.offsetSec) || 0)));
          const absEnd = Math.min(duration, Math.max(absStart + 0.4, seg.startSec + (Number(sub.endOffsetSec) || sliceDur)));
          const line = {
            id: `line_${Date.now()}_${idx}_${k}_${Math.random().toString(36).slice(2, 5)}`,
            sessionId: state.currentSession ? state.currentSession.id : 'vod_temp',
            timestamp: fmtSec(absStart),
            sourceSec: Number(absStart.toFixed(2)),
            endSec: Number(absEnd.toFixed(2)),
            original: sub.original,
            translated: sub.translated,
            starred: false,
            mode: 'vod',
            createdAt: Date.now() + k
          };
          state.vodLines.push(line);
          if (db) await dbPut('lines', line);
        }

        state.vodLines.sort((a, b) => (Number(a.sourceSec) || 0) - (Number(b.sourceSec) || 0));
        if (state.currentSession) {
          state.currentSession.lineCount = state.vodLines.length;
          state.currentSession.updatedAt = Date.now();
          if (db) await dbPut('sessions', state.currentSession);
          updateStatsUI();
          await refreshSessionListUI();
        }
        renderVodList();
      }

      completedCount++;
      const pctDone = Math.round((completedCount / totalChunks) * 100);
      updateVodTranscribeBar({
        pct: pctDone,
        status: `平行轉錄中：完成 ${completedCount} / ${totalChunks} 段人聲（已略過 ${skippedSec} 秒靜默）`,
        showCancel: true,
        showRerun: false
      });
    }
  };

  try {
    const workers = [];
    const workerCount = Math.min(VOD_CONCURRENCY, totalChunks - startIndex);
    for (let w = 0; w < workerCount; w++) {
      workers.push(workerLoop());
    }
    await Promise.all(workers);

    if (breakerPaused && pausedVodState) {
      updateVodTranscribeBar({
        pct: Math.round((completedCount / totalChunks) * 100),
        status: `已達單場請求上限，暫停於第 ${pausedVodState.nextIndex + 1} / ${totalChunks} 段`,
        showCancel: false,
        showRerun: true
      });
      return;
    }

    if (vodAbortFlag) {
      updateVodTranscribeBar({
        pct: Math.round((completedCount / totalChunks) * 100),
        status: `已取消轉錄：保留已產出之 ${state.vodLines.length} 句字幕`,
        showCancel: false,
        showRerun: true
      });
      if (!state.breakerTripped) setStatusPill('', '待命');
    } else {
      updateVodTranscribeBar({
        pct: 100,
        status: `轉錄完成：${fmtSec(duration)} 音檔共產出 ${state.vodLines.length} 句字幕（VAD 略過 ${skippedSec} 秒靜默）`,
        showCancel: false,
        showRerun: true
      });
      if (!state.breakerTripped) setStatusPill('', '待命');
      showToast('VOD 人聲斷句轉錄完成');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      updateVodTranscribeBar({
        pct: Math.round((completedCount / totalChunks) * 100),
        status: `已取消轉錄：保留已產出之 ${state.vodLines.length} 句字幕`,
        showCancel: false,
        showRerun: true
      });
    } else {
      console.error('VOD 轉錄失敗:', err);
      updateVodTranscribeBar({
        pct: Math.round((completedCount / totalChunks) * 100),
        status: `轉錄中斷：${err.message || '發生未知錯誤'}`,
        showCancel: false,
        showRerun: true
      });
      showToast('VOD 轉錄異常：' + (err.message || '請檢查網路連線'), 'amber');
    }
    if (!state.breakerTripped) setStatusPill('', '待命');
  } finally {
    vodTranscribing = false;
    vodAbortController = null;
  }
}

function cancelVodTranscription(notify = true) {
  if (!vodTranscribing) return;
  vodAbortFlag = true;
  if (vodAbortController) {
    try { vodAbortController.abort(); } catch (e) {}
  }
  if (notify) showToast('已停止後續轉錄，並保留已產出字幕', 'amber');
}

async function rerunVodTranscription() {
  if (vodTranscribing) return;
  if (!currentVodAudioBuffer) {
    showToast('目前無已解碼之真實音檔，請先上傳音訊檔', 'amber');
    return;
  }
  pausedVodState = null;
  state.sessionRequestCap = null;
  await startVodTranscription({ resetSession: true });
}

function pauseVodForBreaker() {
  if (!vodTranscribing) return;
  vodAbortFlag = true;
  if (vodAbortController) {
    try { vodAbortController.abort(); } catch (e) {}
  }
}

function hasPausedVodTranscription() {
  return Boolean(pausedVodState && currentVodAudioBuffer);
}

async function resumeVodFromBreaker() {
  if (!hasPausedVodTranscription()) return;
  const { plan, nextIndex } = pausedVodState;
  pausedVodState = null;
  showToast(`從第 ${nextIndex + 1} 段繼續 VOD 轉錄`);
  await runVodQueue(plan, nextIndex);
}

function toggleVodPlay() {
  const audio = document.getElementById('vod-audio');
  if (!audio || !audio.src) {
    showToast('目前為範例時間軸；上傳真實音檔即可播放聲音');
    return;
  }
  if (audio.paused) {
    audio.play().catch(() => {});
  } else {
    audio.pause();
  }
}

function seekVodTo(sec) {
  const audio = document.getElementById('vod-audio');
  document.getElementById('vod-curr-time').textContent = fmtSec(sec);
  const dur = (audio && audio.duration && isFinite(audio.duration)) ? audio.duration : (state.vodDuration || 32);
  if (dur > 0) {
    document.getElementById('vod-seek').value = Math.min(100, Math.round((sec / dur) * 100));
  }
  if (audio && audio.src) {
    audio.currentTime = sec;
    audio.play().catch(() => {});
  } else {
    showToast(`已定位至 ${fmtSec(sec)}`);
  }
}

function seekVodSlider(pct) {
  const audio = document.getElementById('vod-audio');
  if (audio && audio.duration && isFinite(audio.duration)) {
    audio.currentTime = (pct / 100) * audio.duration;
  }
}

function setVodRate(rate) {
  const audio = document.getElementById('vod-audio');
  if (audio) audio.playbackRate = rate;
  document.querySelectorAll('.vod-speed-btn').forEach(b => {
    b.classList.toggle('active', parseFloat(b.dataset.rate) === rate);
  });
}
