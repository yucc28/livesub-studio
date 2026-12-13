/* ==========================================================================
   LiveSub Studio v4.0 - Shared Vocal-Band VAD & AudioWorklet Processor
   Works in AudioWorkletGlobalScope, Window, and Node.js test environments.
   ========================================================================== */
(function initLiveSubVad(root) {
  const TARGET_RATE = 16000;
  const DEFAULT_MIN_FREQ = 280;
  const DEFAULT_MAX_FREQ = 3400;

  function createVocalVadState(opts = {}) {
    const sampleRate = Number(opts.sampleRate) || TARGET_RATE;
    const thresholdPct = Number(opts.thresholdPct) || 18;
    const dt = 1 / sampleRate;
    const rcHp = 1 / (2 * Math.PI * DEFAULT_MIN_FREQ);
    const rcLp = 1 / (2 * Math.PI * DEFAULT_MAX_FREQ);

    return {
      sampleRate,
      thresholdPct,
      hpAlpha: rcHp / (rcHp + dt),
      lpAlpha: dt / (rcLp + dt),
      prevIn: 0,
      prevHp: 0,
      prevLp: 0,
      noiseFloor: 0.008,
      hangoverFrames: 0,
      activeSpeech: false,
      activeFrames: 0
    };
  }

  function analyzePcmFrame(vadState, float32Samples) {
    const len = float32Samples ? float32Samples.length : 0;
    if (len === 0) {
      return {
        totalRms: 0,
        vocalRms: 0,
        vocalRatio: 0,
        zcr: 0,
        vocalPct: 0,
        isSpeech: false
      };
    }

    let sumSqTotal = 0;
    let sumSqVocal = 0;
    let zeroCrossings = 0;
    let prevSign = 0;

    let prevIn = vadState.prevIn;
    let prevHp = vadState.prevHp;
    let prevLp = vadState.prevLp;
    const hpAlpha = vadState.hpAlpha;
    const lpAlpha = vadState.lpAlpha;

    for (let i = 0; i < len; i++) {
      const x = float32Samples[i];
      sumSqTotal += x * x;

      // 1st-order high-pass at ~280 Hz to strip bass thump & AC hum
      const hp = hpAlpha * (prevHp + x - prevIn);
      prevIn = x;
      prevHp = hp;

      // 1st-order low-pass at ~3,400 Hz to strip high-frequency hiss & cymbals
      const bp = prevLp + lpAlpha * (hp - prevLp);
      prevLp = bp;

      sumSqVocal += bp * bp;

      const sign = bp >= 0 ? 1 : -1;
      if (i > 0 && sign !== prevSign) {
        zeroCrossings++;
      }
      prevSign = sign;
    }

    vadState.prevIn = prevIn;
    vadState.prevHp = prevHp;
    vadState.prevLp = prevLp;

    const totalRms = Math.sqrt(sumSqTotal / len);
    const vocalRms = Math.sqrt(sumSqVocal / len);
    const vocalRatio = vocalRms / (totalRms + 1e-6);
    const zcr = len > 1 ? zeroCrossings / (len - 1) : 0;

    // Adaptive ambient noise floor: tracks quiet gaps gently without drifting into speech volume
    if (vocalRms < vadState.noiseFloor) {
      vadState.noiseFloor = vadState.noiseFloor * 0.85 + vocalRms * 0.15;
    } else if (vocalRms < vadState.noiseFloor * 1.35) {
      vadState.noiseFloor = vadState.noiseFloor * 0.998 + vocalRms * 0.002;
    }
    vadState.noiseFloor = Math.max(0.003, Math.min(0.018, vadState.noiseFloor));

    const effectiveVocal = Math.max(0, vocalRms - vadState.noiseFloor * 0.7);
    const vocalPct = Math.min(100, Math.round(effectiveVocal * 520));

    const isSpeech =
      vocalPct >= vadState.thresholdPct &&
      vocalRatio >= 0.32 &&
      zcr >= 0.008 &&
      zcr <= 0.45;

    return {
      totalRms,
      vocalRms,
      vocalRatio,
      zcr,
      vocalPct,
      isSpeech
    };
  }

  function downsampleTo16kInt16(float32Input, inputSampleRate) {
    const len = float32Input ? float32Input.length : 0;
    if (len === 0) {
      return {
        int16: new Int16Array(0),
        float16k: new Float32Array(0)
      };
    }

    const srcRate = Number(inputSampleRate) || TARGET_RATE;
    if (srcRate === TARGET_RATE) {
      const float16k = new Float32Array(float32Input);
      const int16 = new Int16Array(len);
      for (let i = 0; i < len; i++) {
        const s = Math.max(-1, Math.min(1, float16k[i]));
        int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
      return { int16, float16k };
    }

    const ratio = srcRate / TARGET_RATE;
    const outLen = Math.max(1, Math.floor(len / ratio));
    const float16k = new Float32Array(outLen);
    const int16 = new Int16Array(outLen);

    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(len, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += float32Input[j];
        count++;
      }
      const sample = count > 0 ? sum / count : float32Input[Math.min(start, len - 1)];
      const clamped = Math.max(-1, Math.min(1, sample));
      float16k[i] = clamped;
      int16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }

    return { int16, float16k };
  }

  function segmentAudioBufferByVad(audioBuffer, opts = {}) {
    const sr = Number(audioBuffer && audioBuffer.sampleRate) || TARGET_RATE;
    const totalLength = Number(audioBuffer && audioBuffer.length) || 0;
    const numChannels = Math.max(1, Number(audioBuffer && audioBuffer.numberOfChannels) || 1);
    const duration = Number(audioBuffer && audioBuffer.duration) || (totalLength / sr);

    if (totalLength <= 0 || duration <= 0) {
      return {
        segments: [],
        totalSpeechSec: 0,
        skippedSilenceSec: 0,
        skippedSegments: 0
      };
    }

    const thresholdPct = Number(opts.thresholdPct) || 18;
    const minChunkSec = Number(opts.minChunkSec) || 5;
    const targetMaxSec = Number(opts.targetMaxSec) || 14;
    const hardMaxSec = Number(opts.hardMaxSec) || 18;
    const silenceGapSec = Number(opts.silenceGapSec) || 0.42;
    const padSec = Number(opts.padSec) || 0.2;
    const stepSec = 0.05;
    const stepSamples = Math.max(160, Math.floor(sr * stepSec));

    const vadState = createVocalVadState({ sampleRate: sr, thresholdPct });
    const monoScratch = new Float32Array(stepSamples);
    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channels.push(audioBuffer.getChannelData(ch));
    }

    const frames = [];
    for (let offset = 0; offset < totalLength; offset += stepSamples) {
      const end = Math.min(totalLength, offset + stepSamples);
      const count = end - offset;
      const slice = count === stepSamples ? monoScratch : new Float32Array(count);

      if (numChannels === 1) {
        slice.set(channels[0].subarray(offset, end));
      } else {
        for (let i = 0; i < count; i++) {
          let sum = 0;
          for (let ch = 0; ch < numChannels; ch++) {
            sum += channels[ch][offset + i];
          }
          slice[i] = sum / numChannels;
        }
      }

      const res = analyzePcmFrame(vadState, slice);
      frames.push({
        startSec: offset / sr,
        endSec: end / sr,
        vocalPct: res.vocalPct,
        isSpeech: res.isSpeech
      });
    }

    // Build raw speech islands bridging tiny < silenceGapSec pauses
    const minGapFrames = Math.max(2, Math.round(silenceGapSec / stepSec));
    const islands = [];
    let currentStart = -1;
    let silentRun = 0;

    for (let i = 0; i < frames.length; i++) {
      if (frames[i].isSpeech) {
        if (currentStart === -1) currentStart = i;
        silentRun = 0;
      } else if (currentStart !== -1) {
        silentRun++;
        if (silentRun >= minGapFrames) {
          const endIdx = i - silentRun;
          islands.push({ startIdx: currentStart, endIdx });
          currentStart = -1;
          silentRun = 0;
        }
      }
    }
    if (currentStart !== -1) {
      islands.push({ startIdx: currentStart, endIdx: frames.length - 1 - silentRun });
    }

    if (islands.length === 0) {
      return {
        segments: [],
        totalSpeechSec: 0,
        skippedSilenceSec: duration,
        skippedSegments: Math.max(1, Math.ceil(duration / 10))
      };
    }

    // Merge close islands up to targetMaxSec, and split long islands cleanly at low-energy valleys
    const segments = [];
    let activeStartSec = Math.max(0, frames[islands[0].startIdx].startSec - padSec);
    let activeEndSec = Math.min(duration, frames[islands[0].endIdx].endSec + padSec);

    const pushSplitRange = (startSec, endSec) => {
      let cursor = startSec;
      while (endSec - cursor > hardMaxSec) {
        const minFrame = Math.min(frames.length - 1, Math.floor((cursor + minChunkSec) / stepSec));
        const maxFrame = Math.min(frames.length - 1, Math.floor((cursor + hardMaxSec) / stepSec));
        let bestIdx = Math.min(frames.length - 1, Math.floor((cursor + targetMaxSec) / stepSec));
        let lowestPct = Infinity;
        for (let k = minFrame; k <= maxFrame; k++) {
          if (frames[k].vocalPct < lowestPct) {
            lowestPct = frames[k].vocalPct;
            bestIdx = k;
          }
        }
        const splitAt = Math.min(endSec, Math.max(cursor + minChunkSec, frames[bestIdx].endSec));
        segments.push({ startSec: Number(cursor.toFixed(2)), endSec: Number(splitAt.toFixed(2)) });
        cursor = Math.max(splitAt - 0.1, cursor + minChunkSec);
      }
      if (endSec - cursor >= 0.4) {
        segments.push({ startSec: Number(cursor.toFixed(2)), endSec: Number(endSec.toFixed(2)) });
      }
    };

    for (let i = 1; i < islands.length; i++) {
      const nextStartSec = Math.max(0, frames[islands[i].startIdx].startSec - padSec);
      const nextEndSec = Math.min(duration, frames[islands[i].endIdx].endSec + padSec);
      const gap = nextStartSec - activeEndSec;
      const mergedDur = nextEndSec - activeStartSec;

      if (gap <= 1.2 && mergedDur <= targetMaxSec) {
        activeEndSec = nextEndSec;
      } else if (activeEndSec - activeStartSec < minChunkSec && gap <= 2.5 && mergedDur <= hardMaxSec) {
        activeEndSec = nextEndSec;
      } else {
        pushSplitRange(activeStartSec, activeEndSec);
        activeStartSec = nextStartSec;
        activeEndSec = nextEndSec;
      }
    }
    pushSplitRange(activeStartSec, activeEndSec);

    const totalSpeechSec = segments.reduce((acc, s) => acc + (s.endSec - s.startSec), 0);
    const skippedSilenceSec = Math.max(0, duration - totalSpeechSec);
    const skippedSegments = Math.max(0, Math.round(skippedSilenceSec / 10));

    return {
      segments,
      totalSpeechSec: Number(totalSpeechSec.toFixed(2)),
      skippedSilenceSec: Number(skippedSilenceSec.toFixed(2)),
      skippedSegments
    };
  }

  root.LiveSubVAD = {
    TARGET_RATE,
    createVocalVadState,
    analyzePcmFrame,
    downsampleTo16kInt16,
    segmentAudioBufferByVad
  };

  if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
    class LiveSubVadProcessor extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const opts = (options && options.processorOptions) || {};
        this.thresholdPct = Number(opts.thresholdPct) || 18;
        this.vadState = createVocalVadState({
          sampleRate: TARGET_RATE,
          thresholdPct: this.thresholdPct
        });
        this.chunkSamples16k = 1600; // 100 ms at 16 kHz
        this.pendingFloat = [];
        this.pendingCount = 0;
        this.preRollQueue = [];
        this.maxPreRoll = 3; // 300 ms pre-roll
        this.hangoverFrames = 0;
        this.maxHangover = 8; // 800 ms hangover to bridge natural breath pauses
        this.isSpeechActive = false;
        this.activeFrames = 0;
        this.maxActiveFrames = 120; // 12 s soft boundary flush

        this.port.onmessage = (e) => {
          if (e.data && e.data.type === 'config' && e.data.thresholdPct != null) {
            this.thresholdPct = Number(e.data.thresholdPct) || 18;
            this.vadState.thresholdPct = this.thresholdPct;
          }
        };
      }

      process(inputs) {
        const input = inputs && inputs[0];
        if (!input || input.length === 0) return true;

        const ch0 = input[0];
        if (!ch0 || ch0.length === 0) return true;

        let mono = ch0;
        if (input.length > 1 && input[1] && input[1].length === ch0.length) {
          mono = new Float32Array(ch0.length);
          const ch1 = input[1];
          for (let i = 0; i < ch0.length; i++) {
            mono[i] = (ch0[i] + ch1[i]) * 0.5;
          }
        }

        const { float16k } = downsampleTo16kInt16(mono, sampleRate);
        this.pendingFloat.push(float16k);
        this.pendingCount += float16k.length;

        while (this.pendingCount >= this.chunkSamples16k) {
          const merged = new Float32Array(this.chunkSamples16k);
          let written = 0;
          while (written < this.chunkSamples16k && this.pendingFloat.length > 0) {
            const head = this.pendingFloat[0];
            const need = this.chunkSamples16k - written;
            if (head.length <= need) {
              merged.set(head, written);
              written += head.length;
              this.pendingFloat.shift();
            } else {
              merged.set(head.subarray(0, need), written);
              this.pendingFloat[0] = head.subarray(need);
              written += need;
            }
          }
          this.pendingCount -= this.chunkSamples16k;

          this.emitChunk(merged);
        }

        return true;
      }

      emitChunk(float16k) {
        const int16 = new Int16Array(float16k.length);
        for (let i = 0; i < float16k.length; i++) {
          const s = Math.max(-1, Math.min(1, float16k[i]));
          int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
        }

        // Evaluate 32 ms (512-sample) sub-frames inside the 100 ms chunk
        let maxVocalPct = 0;
        let maxTotalRms = 0;
        let anySpeech = false;
        for (let off = 0; off < float16k.length; off += 512) {
          const sub = float16k.subarray(off, Math.min(float16k.length, off + 512));
          if (sub.length < 160) break;
          const res = analyzePcmFrame(this.vadState, sub);
          if (res.vocalPct > maxVocalPct) maxVocalPct = res.vocalPct;
          if (res.totalRms > maxTotalRms) maxTotalRms = res.totalRms;
          if (res.isSpeech) anySpeech = true;
        }
        const hasAudio = anySpeech || maxTotalRms >= 0.004;

        let speechStarted = false;
        let speechEnded = false;
        let preRollBuffers = null;

        if (hasAudio) {
          if (!this.isSpeechActive) {
            this.isSpeechActive = true;
            this.activeFrames = 0;
            speechStarted = true;
            preRollBuffers = this.preRollQueue.splice(0, this.preRollQueue.length);
          }
          this.hangoverFrames = this.maxHangover;
          this.activeFrames++;
        } else if (this.isSpeechActive) {
          if (this.hangoverFrames > 0) {
            this.hangoverFrames--;
            this.activeFrames++;
          } else {
            this.isSpeechActive = false;
            this.activeFrames = 0;
            speechEnded = true;
          }
        }

        if (this.isSpeechActive && this.activeFrames >= this.maxActiveFrames) {
          speechEnded = true;
          this.isSpeechActive = false;
          this.hangoverFrames = 0;
          this.activeFrames = 0;
        }

        if (!this.isSpeechActive && !speechEnded) {
          this.preRollQueue.push(int16.buffer.slice(0));
          if (this.preRollQueue.length > this.maxPreRoll) {
            this.preRollQueue.shift();
          }
        }

        const shouldStream = this.isSpeechActive || speechEnded;
        const transferables = [int16.buffer];
        if (preRollBuffers) {
          for (let i = 0; i < preRollBuffers.length; i++) {
            transferables.push(preRollBuffers[i]);
          }
        }

        this.port.postMessage(
          {
            type: 'frame',
            pcmBuffer: int16.buffer,
            preRollBuffers,
            vocalPct: maxVocalPct,
            isSpeech: anySpeech || this.isSpeechActive,
            hasAudio: shouldStream,
            speechStarted,
            speechEnded
          },
          transferables
        );
      }
    }

    registerProcessor('livesub-vad-processor', LiveSubVadProcessor);
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
