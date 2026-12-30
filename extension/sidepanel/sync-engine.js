// Pure JS IDMS synchronization engine:
// - Cristian's Algorithm + NTP min-RTT clock filter (monotonic clock domain)
// - W3C Timing Object vector model (position, velocity/state, ref timestamp)
// - Tiered drift correction: deadband (<80ms), pitch-preserving soft slew (80-1500ms), hard seek (>1500ms)
// - Deterministic version tie-breaking (clock master wins ties)

export const SYNC_DEFAULTS = {
  DEADBAND_SEC: 0.08,
  SLEW_THRESHOLD_SEC: 1.5,
  SLEW_GAIN: 0.25,
  MAX_SLEW_DELTA: 0.06,
  CLOCK_WINDOW_SIZE: 8,
  CLOCK_EMA_ALPHA: 0.3,
};

export function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export class ClockSyncEstimator {
  constructor(options = {}) {
    this.windowSize = options.windowSize ?? SYNC_DEFAULTS.CLOCK_WINDOW_SIZE;
    this.emaAlpha = options.emaAlpha ?? SYNC_DEFAULTS.CLOCK_EMA_ALPHA;
    this.samples = [];
    this.offsetMs = 0; // add to local monotonic time to get reference monotonic time
    this.minRttMs = null;
    this.synced = false;
  }

  reset() {
    this.samples = [];
    this.offsetMs = 0;
    this.minRttMs = null;
    this.synced = false;
  }

  /**
   * Record one 4-timestamp probe:
   * t1 = local send, t2 = ref receive, t3 = ref send, t4 = local receive
   */
  addSample(t1, t2, t3, t4) {
    const rttMs = (t4 - t1) - (t3 - t2);
    if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > 10_000) return null;
    const offsetSample = ((t2 - t1) + (t3 - t4)) / 2;
    this.samples.push({ rttMs, offsetMs: offsetSample, at: t4 });
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }

    // NTP clock filter: pick the sample with minimum RTT in the sliding window
    let best = this.samples[0];
    for (let i = 1; i < this.samples.length; i++) {
      if (this.samples[i].rttMs < best.rttMs) best = this.samples[i];
    }

    this.minRttMs = best.rttMs;
    if (!this.synced || Math.abs(best.offsetMs - this.offsetMs) > 100) {
      this.offsetMs = best.offsetMs;
      this.synced = true;
    } else {
      this.offsetMs = this.offsetMs * (1 - this.emaAlpha) + best.offsetMs * this.emaAlpha;
    }

    return { offsetMs: this.offsetMs, minRttMs: this.minRttMs, sampleRttMs: rttMs };
  }

  toRefTime(localNow) {
    return localNow + this.offsetMs;
  }
}

export class WatchSyncEngine {
  constructor(options = {}) {
    this.isMaster = Boolean(options.isMaster);
    this.localPeerId = options.localPeerId || "local";
    this.clock = new ClockSyncEstimator();
    this.nowFn = options.nowFn || (() => performance.now());

    this.highestSeenVersion = 0;

    // Authoritative W3C-style Timing Vector
    this.vector = {
      version: 0,
      state: "paused", // 'playing' | 'paused' | 'buffering' | 'ad'
      position: 0,
      atRefTime: this.refNow(),
      receivedAtLocal: this.nowFn(),
      unsyncedClock: false,
      playbackRate: 1.0,
      updatedBy: this.localPeerId,
      bufferedBy: null,
      adBy: null,
      userAction: false,
      sentAt: Date.now(),
    };

    this.lastLocalState = {
      currentTime: 0,
      paused: true,
      buffering: false,
      adPlaying: false,
    };
  }

  setMaster(isMaster) {
    this.isMaster = Boolean(isMaster);
    if (this.isMaster) {
      this.clock.reset();
    }
  }

  refNow() {
    const local = this.nowFn();
    return this.isMaster ? local : this.clock.toRefTime(local);
  }

  /**
   * Build a new Timing Vector triggered by a local interaction or state reply.
   */
  createLocalVector(nextState, position, extra = {}) {
    const nowLocal = this.nowFn();
    const nextVersion =
      extra.keepVersion && this.vector.version > 0
        ? this.vector.version
        : Math.max(this.vector.version, this.highestSeenVersion) + 1;
    this.highestSeenVersion = Math.max(this.highestSeenVersion, nextVersion);
    this.vector = {
      version: nextVersion,
      state: nextState,
      position: Math.max(0, Number(position) || 0),
      atRefTime: this.isMaster ? nowLocal : this.clock.toRefTime(nowLocal),
      receivedAtLocal: nowLocal,
      unsyncedClock: !this.isMaster && !this.clock.synced,
      playbackRate: 1.0,
      updatedBy: this.localPeerId,
      bufferedBy: extra.bufferedBy ?? (nextState === "buffering" ? this.localPeerId : null),
      adBy: extra.adBy ?? (nextState === "ad" ? this.localPeerId : null),
      userAction: Boolean(extra.userAction),
      sentAt: Date.now(),
    };
    return { ...this.vector };
  }

  /**
   * Apply an incoming remote Timing Vector with equal bidirectional control for user actions.
   * Returns { accepted: boolean, vector }
   */
  applyRemoteVector(incoming, senderIsMaster = false) {
    if (!incoming || typeof incoming.version !== "number") {
      return { accepted: false, vector: this.vector };
    }
    this.highestSeenVersion = Math.max(this.highestSeenVersion, incoming.version);
    const cur = this.vector;
    const incomingSentAt = Number(incoming.sentAt) || 0;
    const curSentAt = Number(cur.sentAt) || 0;

    let newer = false;
    if (incoming.force) {
      newer = true;
    } else if (incoming.userAction) {
      if (!cur.userAction) {
        newer = incoming.version >= cur.version || incomingSentAt >= curSentAt;
      } else if (incomingSentAt !== curSentAt) {
        newer = incomingSentAt > curSentAt;
      } else {
        newer =
          incoming.version > cur.version ||
          (incoming.version === cur.version && senderIsMaster && !this.isMaster);
      }
    } else {
      newer =
        incoming.version > cur.version ||
        (incoming.version === cur.version &&
          !cur.userAction &&
          senderIsMaster &&
          !this.isMaster);
    }

    if (!newer) {
      return { accepted: false, vector: cur };
    }

    const nowLocal = this.nowFn();
    this.vector = {
      version: Math.max(incoming.version, cur.version),
      state: incoming.state || "paused",
      position: Math.max(0, Number(incoming.position) || 0),
      atRefTime: Number.isFinite(incoming.atRefTime) ? incoming.atRefTime : this.refNow(),
      receivedAtLocal: nowLocal,
      unsyncedClock: Boolean(incoming.unsyncedClock),
      playbackRate: Number(incoming.playbackRate) || 1.0,
      updatedBy: incoming.updatedBy || "remote",
      bufferedBy: incoming.bufferedBy ?? null,
      adBy: incoming.adBy ?? null,
      userAction: Boolean(incoming.userAction),
      sentAt: incomingSentAt || Date.now(),
    };
    return { accepted: true, vector: { ...this.vector } };
  }

  computeExpectedPosition(refNow = this.refNow()) {
    const v = this.vector;
    if (v.state !== "playing") return v.position;
    // If monotonic clocks aren't aligned yet, advance cleanly from local receipt time
    if (v.unsyncedClock || (!this.isMaster && !this.clock.synced)) {
      const localElapsed = Math.max(0, (this.nowFn() - (v.receivedAtLocal ?? this.nowFn())) / 1000);
      return v.position + localElapsed * (v.playbackRate || 1.0);
    }
    const elapsedSec = Math.max(0, (refNow - v.atRefTime) / 1000);
    return v.position + elapsedSec * (v.playbackRate || 1.0);
  }

  /**
   * Compute the drift correction action for the local HTML5 video element.
   * Returns { action: 'none' | 'play' | 'pause' | 'seek' | 'slew', targetTime?, rate?, driftSec }
   */
  evaluateDrift(localVideoState, refNow = this.refNow()) {
    this.lastLocalState = { ...localVideoState };
    const v = this.vector;

    if (localVideoState.adPlaying) {
      return { action: "none", driftSec: 0, reason: "ad-playing" };
    }

    const expected = this.computeExpectedPosition(refNow);
    const localTime = Number(localVideoState.currentTime) || 0;
    const driftSec = expected - localTime; // + means behind, - means ahead
    const absDrift = Math.abs(driftSec);

    if (v.state === "paused" || v.state === "buffering" || v.state === "ad") {
      if (!localVideoState.paused) {
        return {
          action: "pause",
          targetTime: absDrift > 0.6 ? expected : undefined,
          driftSec,
          expected,
        };
      }
      if (absDrift > 0.6) {
        return { action: "seek", targetTime: expected, driftSec, expected };
      }
      return { action: "none", driftSec, expected };
    }

    // Desired state is 'playing'
    if (localVideoState.paused) {
      return {
        action: "play",
        targetTime: absDrift > 0.8 ? expected : undefined,
        driftSec,
        expected,
      };
    }

    if (absDrift < SYNC_DEFAULTS.DEADBAND_SEC) {
      return { action: "slew", rate: 1.0, driftSec, expected, inDeadband: true };
    }

    if (absDrift <= SYNC_DEFAULTS.SLEW_THRESHOLD_SEC) {
      const delta = clamp(
        driftSec * SYNC_DEFAULTS.SLEW_GAIN,
        -SYNC_DEFAULTS.MAX_SLEW_DELTA,
        SYNC_DEFAULTS.MAX_SLEW_DELTA
      );
      const rate = Number((1.0 + delta).toFixed(3));
      return { action: "slew", rate, driftSec, expected };
    }

    return { action: "seek", targetTime: expected, driftSec, expected };
  }

  /**
   * Compute immediate hard-sync target for One-Click Sync button.
   */
  getForceSyncAction(refNow = this.refNow()) {
    const expected = this.computeExpectedPosition(refNow);
    if (this.vector.state === "playing") {
      return { action: "play", targetTime: expected, forceSeek: true };
    }
    return { action: "pause", targetTime: expected, forceSeek: true };
  }
}
