/* ==========================================================================
   LiveSub Studio v3.0 - VOD Audio Decode, 10s VAD Slice & WAV Pipeline
   ========================================================================== */
const VOD_CHUNK_SEC = 10;

let currentVodFile = null;
let currentVodObjectUrl = null;
let currentVodAudioBuffer = null;
let vodTranscribing = false;
let vodAbortFlag = false;
let vodAbortController = null;
let pausedVodState = null;

function setupVodDragDrop() {
  const dz = document.getElementById('vod-dropzone');
  if (!dz) return;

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

  const audio = document.getElementById('vod-audio');
  if (audio) {
    audio.addEventListener('timeupdate', () => {
      if (!audio.duration || !isFinite(audio.duration)) return;
      document.getElementById('vod-curr-time').textContent = fmtSec(audio.currentTime);
      document.getElementById('vod-dur-time').textContent = fmtSec(audio.duration);
      document.getElementById('vod-seek').value = Math.round((audio.currentTime / audio.duration) * 100);
    });
    audio.addEventListener('play', () => updateVodPlayIcon(true));
    audio.addEventListener('pause', () => updateVodPlayIcon(false));
    audio.addEventListener('ended', () => updateVodPlayIcon(false));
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

function computeSlicePeakPct(audioBuffer, startSec, endSec) {
  const sr = audioBuffer.sampleRate;
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(audioBuffer.length, Math.ceil(endSec * sr));
  const totalSamples = endIdx - startIdx;
  if (totalSamples <= 0) return 0;

  const numChannels = audioBuffer.numberOfChannels;
  const windowSamples = Math.max(1, Math.floor(sr * 0.05));
  let maxPct = 0;

  for (let offset = startIdx; offset < endIdx; offset += windowSamples) {
    const winEnd = Math.min(endIdx, offset + windowSamples);
    const count = winEnd - offset;
    let sumSq = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = offset; i < winEnd; i++) {
        const s = data[i];
        sumSq += s * s;
      }
    }
    const rms = Math.sqrt(sumSq / (count * numChannels));
    const pct = Math.min(100, Math.round(rms * 260));
    if (pct > maxPct) maxPct = pct;
  }

  return maxPct;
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
  const sliceDur = Math.max(0.05, endSec - startSec);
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
    status: `正在解碼音訊檔案：${file.name}…`,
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
      status: '音訊解碼失敗，請確認檔案格式為有效音訊或影片',
      showCancel: false,
      showRerun: false
    });
    showToast('音訊解碼失敗：請確認檔案包含有效音軌', 'amber');
    return;
  }

  const apiKey = getStoredApiKey();
  if (apiKey.length <= 10) {
    state.isVodDemo = true;
    state.vodLines = getVodDemoCopy();
    renderVodList();
    updateVodTranscribeBar({
      pct: 0,
      status: '未填入 Gemini API Key：目前顯示範例時間軸（填入 Key 後點「重新轉錄」即可轉錄此音檔）',
      showCancel: false,
      showRerun: true
    });
    showToast(`已載入 ${file.name}（${fmtSec(state.vodDuration)}）；填入 API Key 可啟動真實轉錄`, 'amber');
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
    status: '範例時間軸預覽（未發送 API 請求）；上傳真實音檔並填入 API Key 可啟動切片轉錄',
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

async function startVodTranscription({ resetSession = true, startIndex = 0, skippedInit = 0 } = {}) {
  const apiKey = getStoredApiKey();
  if (!currentVodAudioBuffer) {
    showToast('請先上傳有效音檔後再啟動轉錄', 'amber');
    return;
  }
  if (apiKey.length <= 10) {
    showToast('請先於設定面板填入有效 Gemini API Key', 'amber');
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

  await runVodQueueFromIndex(startIndex, skippedInit, apiKey);
}

async function runVodQueueFromIndex(startIndex, skippedInit, apiKey) {
  const audioBuffer = currentVodAudioBuffer;
  const duration = audioBuffer.duration;
  const totalChunks = Math.max(1, Math.ceil(duration / VOD_CHUNK_SEC));
  let skippedChunks = skippedInit;
  let processedChunks = startIndex;

  vodTranscribing = true;
  vodAbortFlag = false;
  vodAbortController = new AbortController();
  pausedVodState = null;
  setStatusPill('live', '回放轉錄中');

  updateVodTranscribeBar({
    pct: Math.round((startIndex / totalChunks) * 100),
    status: `準備轉錄：共 ${totalChunks} 段（${fmtSec(duration)}）…`,
    showCancel: true,
    showRerun: false
  });

  try {
    for (let i = startIndex; i < totalChunks; i++) {
      if (vodAbortFlag) break;

      const startSec = i * VOD_CHUNK_SEC;
      const endSec = Math.min(duration, startSec + VOD_CHUNK_SEC);
      const pctDone = Math.round(((i + 1) / totalChunks) * 100);

      const peakPct = computeSlicePeakPct(audioBuffer, startSec, endSec);
      if (peakPct < state.prefs.vadThreshold) {
        skippedChunks++;
        processedChunks = i + 1;
        if (state.currentSession) {
          state.currentSession.savedCount = (state.currentSession.savedCount || 0) + 1;
          await persistSessionMeta();
          updateStatsUI();
        }
        updateVodTranscribeBar({
          pct: pctDone,
          status: `轉錄中：已完成 ${i + 1} / ${totalChunks} 段（${fmtSec(endSec)} / ${fmtSec(duration)}）· 靜默跳過 ${skippedChunks} 段`,
          showCancel: true,
          showRerun: false
        });
        continue;
      }

      const cap = getEffectiveRequestCap();
      if (state.currentSession && state.currentSession.requestCount >= cap) {
        pausedVodState = { nextIndex: i, totalChunks, skippedChunks };
        updateVodTranscribeBar({
          pct: Math.round((i / totalChunks) * 100),
          status: `已達單場請求上限 (${cap} 次)，暫停於第 ${i + 1} / ${totalChunks} 段（點「恢復翻譯」可續跑）`,
          showCancel: false,
          showRerun: true
        });
        triggerCircuitBreaker(`已達單場請求上限 (${cap} 次)`);
        return;
      }

      updateVodTranscribeBar({
        pct: Math.round((i / totalChunks) * 100),
        status: `轉錄中：正在送出第 ${i + 1} / ${totalChunks} 段（${fmtSec(startSec)} - ${fmtSec(endSec)}）· 靜默跳過 ${skippedChunks} 段`,
        showCancel: true,
        showRerun: false
      });

      const wavBuf = await sliceAudioTo16kWavBuffer(audioBuffer, startSec, endSec);
      const base64Audio = arrayBufferToBase64(wavBuf);

      let result = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (vodAbortFlag) break;
        if (state.currentSession) {
          state.currentSession.requestCount = (state.currentSession.requestCount || 0) + 1;
          await persistSessionMeta();
          updateStatsUI();
        }

        result = await requestGeminiSubtitle({
          base64Audio,
          mimeType: 'audio/wav',
          apiKey: getStoredApiKey() || apiKey,
          model: state.prefs.model,
          lang: state.lang,
          glossary: state.glossary,
          prevLines: state.vodLines,
          signal: vodAbortController.signal
        });

        if (result.rateLimited) {
          showToast('觸發 API 頻率限制 (429)，已自動退避 15 秒後重試該片段', 'amber');
          updateVodTranscribeBar({
            pct: Math.round((i / totalChunks) * 100),
            status: `遇到 429 頻率限制，退避 15 秒後重試第 ${i + 1} / ${totalChunks} 段…`,
            showCancel: true,
            showRerun: false
          });
          const okToContinue = await sleepInterruptible(result.backoffMs || 15000);
          if (!okToContinue) break;
          continue;
        }
        break;
      }

      if (vodAbortFlag) break;

      if (result && result.ok && (result.original || result.translated)) {
        const line = {
          id: 'line_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          sessionId: state.currentSession ? state.currentSession.id : 'vod_temp',
          timestamp: fmtSec(startSec),
          sourceSec: startSec,
          endSec,
          original: result.original || '（人聲片段）',
          translated: result.translated || result.original,
          starred: false,
          mode: 'vod',
          createdAt: Date.now()
        };
        state.vodLines.push(line);
        if (state.currentSession) {
          state.currentSession.lineCount = state.vodLines.length;
          state.currentSession.updatedAt = Date.now();
          if (db) {
            await dbPut('lines', line);
            await dbPut('sessions', state.currentSession);
          }
          updateStatsUI();
          await refreshSessionListUI();
        }
        renderVodList();
      }

      processedChunks = i + 1;
      updateVodTranscribeBar({
        pct: pctDone,
        status: `轉錄中：已完成 ${i + 1} / ${totalChunks} 段（${fmtSec(endSec)} / ${fmtSec(duration)}）· 靜默跳過 ${skippedChunks} 段`,
        showCancel: true,
        showRerun: false
      });
    }

    if (vodAbortFlag) {
      updateVodTranscribeBar({
        pct: Math.round((processedChunks / totalChunks) * 100),
        status: `已取消轉錄：保留已產出之 ${state.vodLines.length} 句字幕（靜默跳過 ${skippedChunks} 段）`,
        showCancel: false,
        showRerun: true
      });
      if (!state.breakerTripped) setStatusPill('', '待命');
    } else {
      updateVodTranscribeBar({
        pct: 100,
        status: `轉錄完成：共 ${totalChunks} 段（${fmtSec(duration)}），產出 ${state.vodLines.length} 句字幕，靜默跳過 ${skippedChunks} 段`,
        showCancel: false,
        showRerun: true
      });
      if (!state.breakerTripped) setStatusPill('', '待命');
      showToast('VOD 音檔切片轉錄完成');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      updateVodTranscribeBar({
        pct: Math.round((processedChunks / totalChunks) * 100),
        status: `已取消轉錄：保留已產出之 ${state.vodLines.length} 句字幕`,
        showCancel: false,
        showRerun: true
      });
    } else {
      console.error('VOD 轉錄失敗:', err);
      updateVodTranscribeBar({
        pct: Math.round((processedChunks / totalChunks) * 100),
        status: `轉錄中斷：${err.message || '發生未知錯誤'}`,
        showCancel: false,
        showRerun: true
      });
      showToast('VOD 轉錄異常：' + (err.message || '請檢查金鑰與網路狀態'), 'amber');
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
  if (notify) showToast('已停止後續切片轉錄，並保留已產出字幕', 'amber');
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
  const { nextIndex, skippedChunks } = pausedVodState;
  pausedVodState = null;
  const apiKey = getStoredApiKey();
  if (apiKey.length <= 10) {
    showToast('缺少有效 Gemini API Key，無法續跑', 'amber');
    return;
  }
  showToast(`從第 ${nextIndex + 1} 段繼續 VOD 轉錄`);
  await runVodQueueFromIndex(nextIndex, skippedChunks, apiKey);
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
