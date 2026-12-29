// Web Audio API auto-ducking (Voice Activity Detection) + Call Participants GainNode.
// Smoothly reduces movie video volume when anyone in the call speaks,
// and lets the user adjust/boost incoming call volume independently (0-150%).

export class AudioDuckingManager {
  constructor(options = {}) {
    this.autoDuckEnabled = options.autoDuckEnabled ?? true;
    this.duckVolume = options.duckVolume ?? 0.3; // 0..1 target video multiplier when speaking
    this.callVolume = options.callVolume ?? 1.0; // 0..1.5 incoming friend audio gain
    this.onDuckFactorChange = options.onDuckFactorChange || (() => {});
    this.onSpeakingChange = options.onSpeakingChange || (() => {});

    this.ctx = null;
    this.remoteGain = null;
    this.remoteAnalyser = null;
    this.localAnalyser = null;
    this.remoteSource = null;
    this.localSource = null;

    this.rafId = null;
    this.isSpeaking = false;
    this.remoteSpeaking = false;
    this.localSpeaking = false;
    this.lastSpeechAt = 0;
    this.currentFactor = 1.0;
    this.rmsBuffer = new Float32Array(512);

    this.startThreshold = 0.032; // RMS energy to enter speaking state
    this.holdMs = 650; // Hold ducked volume briefly between words
  }

  ensureContext() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  attachRemoteStream(stream) {
    this.detachRemote();
    if (!stream || stream.getAudioTracks().length === 0) return;

    const ctx = this.ensureContext();
    this.remoteSource = ctx.createMediaStreamSource(stream);
    this.remoteGain = ctx.createGain();
    this.remoteGain.gain.value = this.callVolume;

    this.remoteAnalyser = ctx.createAnalyser();
    this.remoteAnalyser.fftSize = 512;
    this.remoteAnalyser.smoothingTimeConstant = 0.35;

    this.remoteSource.connect(this.remoteAnalyser);
    this.remoteSource.connect(this.remoteGain);
    this.remoteGain.connect(ctx.destination);
    this.startLoop();
  }

  detachRemote() {
    if (this.remoteSource) {
      try { this.remoteSource.disconnect(); } catch {}
      this.remoteSource = null;
    }
    if (this.remoteGain) {
      try { this.remoteGain.disconnect(); } catch {}
      this.remoteGain = null;
    }
    this.remoteAnalyser = null;
    this.remoteSpeaking = false;
  }

  attachLocalStream(stream) {
    this.detachLocal();
    if (!stream || stream.getAudioTracks().length === 0) return;

    const ctx = this.ensureContext();
    this.localSource = ctx.createMediaStreamSource(stream);
    this.localAnalyser = ctx.createAnalyser();
    this.localAnalyser.fftSize = 512;
    this.localAnalyser.smoothingTimeConstant = 0.35;
    // Do NOT connect local mic to ctx.destination (avoids hearing your own echo!)
    this.localSource.connect(this.localAnalyser);
    this.startLoop();
  }

  detachLocal() {
    if (this.localSource) {
      try { this.localSource.disconnect(); } catch {}
      this.localSource = null;
    }
    this.localAnalyser = null;
    this.localSpeaking = false;
  }

  setCallVolume(vol) {
    this.callVolume = Math.min(1.5, Math.max(0, Number(vol) || 0));
    if (this.remoteGain && this.ctx) {
      this.remoteGain.gain.setTargetAtTime(this.callVolume, this.ctx.currentTime, 0.03);
    }
  }

  setDuckVolume(vol) {
    this.duckVolume = Math.min(1, Math.max(0, Number(vol) || 0));
    if (this.isSpeaking && this.autoDuckEnabled) {
      this.emitFactor(this.duckVolume);
    }
  }

  setAutoDuckEnabled(enabled) {
    this.autoDuckEnabled = Boolean(enabled);
    if (!this.autoDuckEnabled) {
      this.emitFactor(1.0);
    } else if (this.isSpeaking) {
      this.emitFactor(this.duckVolume);
    }
  }

  readRms(analyser) {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(this.rmsBuffer);
    let sum = 0;
    for (let i = 0; i < this.rmsBuffer.length; i++) {
      const s = this.rmsBuffer[i];
      sum += s * s;
    }
    return Math.sqrt(sum / this.rmsBuffer.length);
  }

  emitFactor(nextFactor) {
    if (Math.abs(nextFactor - this.currentFactor) > 0.01) {
      this.currentFactor = nextFactor;
      this.onDuckFactorChange(nextFactor);
    }
  }

  startLoop() {
    if (this.rafId) return;
    let lastSampleAt = 0;
    const tick = (now) => {
      if (!this.remoteAnalyser && !this.localAnalyser) {
        this.rafId = null;
        return;
      }
      if (now - lastSampleAt >= 60) {
        lastSampleAt = now;
        const remoteRms = this.readRms(this.remoteAnalyser);
        const localRms = this.readRms(this.localAnalyser);
        const remoteActive = remoteRms > this.startThreshold;
        const localActive = localRms > this.startThreshold * 1.15;

        if (remoteActive !== this.remoteSpeaking || localActive !== this.localSpeaking) {
          this.remoteSpeaking = remoteActive;
          this.localSpeaking = localActive;
          this.onSpeakingChange({
            local: localActive,
            remote: remoteActive,
          });
        }

        if (remoteActive || localActive) {
          this.lastSpeechAt = now;
          if (!this.isSpeaking) {
            this.isSpeaking = true;
            if (this.autoDuckEnabled) this.emitFactor(this.duckVolume);
          }
        } else if (this.isSpeaking && now - this.lastSpeechAt > this.holdMs) {
          this.isSpeaking = false;
          this.emitFactor(1.0);
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  dispose() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.detachRemote();
    this.detachLocal();
    this.emitFactor(1.0);
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
