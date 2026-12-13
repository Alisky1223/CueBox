import { parseVideoUrl } from "../player/remote-file.js";
import { noLog } from "./log.js";

// Beyond these drifts a player jumps to its partner's time. Heartbeats tolerate more, since every jump stutters;
// a partner's own action is already a jump, so it's matched closely.
export const SEEK_DRIFT = 0.5;
const ACTION_DRIFT = 0.15;
const PAUSED_DRIFT = 0.05;
// Drift between these bounds is corrected by nudging the playback rate. A seek would stutter, and small
// differences are common after reconnecting, so the rate does the work instead.
const SMOOTH_DRIFT = 0.12;
const NUDGE_RATE = 0.03;
// A correction can only run for a few seconds; its own timer ends it even when no further message arrives.
const NUDGE_MS = 4000;
export const HEARTBEAT_MS = 2000;
const PING_MS = 5000;
const PEER_SLOW_MS = 15000;
const PEER_UNRESPONSIVE_MS = 30000;
// Local events this soon after applying a remote state are taken as its echo, and heartbeats this soon
// after a local action are stale.
const SETTLE_MS = 2000;
const DURATION_TOLERANCE = 2;
const MAX_LINK_LENGTH = 8192;
const SHARED_START_TIMEOUT_MS = 15000;

function sharedVideoUrl(input) {
  if (typeof input !== "string" || input.length > MAX_LINK_LENGTH) return null;
  const url = parseVideoUrl(input);
  if (!url || url.length > MAX_LINK_LENGTH) return null;
  const { username, password } = new URL(url);
  return username || password ? null : url;
}

function validPlayback({ playing, time, rate, linkVersion }) {
  return (
    typeof playing === "boolean" &&
    Number.isFinite(time) &&
    time >= 0 &&
    Number.isFinite(rate) &&
    rate >= 0.5 &&
    rate <= 2 &&
    validLinkVersion(linkVersion)
  );
}

function validLinkVersion(version) {
  return version == null || (Number.isSafeInteger(version) && version >= 0);
}

/**
 * @typedef {object} Media
 * @property {boolean} ready  metadata loaded
 * @property {boolean} seeking
 * @property {number} time
 * @property {number} duration
 * @property {boolean} playing
 * @property {number} rate
 * @property {() => Promise<void>|void} play
 * @property {() => void} pause
 * @property {(time: number) => void} seek
 * @property {(rate: number) => void} setRate
 */

/**
 * Keeps two players in step over a message channel. Either side can play, pause, seek or change speed;
 * the leader also sends a heartbeat that the follower corrects its drift against.
 */
export class SyncSession {
  /**
   * @param {object} options
   * @param {Media} options.media
   * @param {(msg: object) => void} options.send
   * @param {boolean} options.leader
   * @param {string} [options.chatId] chat identity for the current room
   * @param {number|null} [options.resumeAt] time of the latest local playback change during the outage
   * @param {(local: number, remote: number) => void} [options.onMismatch] called when the two videos' lengths differ
   * @param {(url: string, shared: object) => void} [options.onVideoLink] opens a video shared by the partner
   * @param {(status: "waiting"|"buffering"|"playing"|"blocked"|"failed", reason?: string) => void} [options.onSharedVideo] reports shared link playback
   * @param {(health: "verifying"|"connected"|"slow"|"unresponsive") => void} [options.onPeerHealth] called when partner activity changes
   * @param {(stats: { rttMs: number, latencyMs: number }) => void} [options.onStats] called after each partner round trip
   * @param {{ add: (event: string, data: object) => void }} [options.log]
   * @param {() => number} [options.now] clock in ms
   */
  constructor({
    media,
    send,
    leader,
    chatId,
    resumeAt = null,
    onMismatch = () => {},
    onVideoLink = () => {},
    onSharedVideo = () => {},
    onPeerHealth = () => {},
    onStats = () => {},
    log = noLog,
    now = () => Date.now(),
  }) {
    this.media = media;
    this.send = send;
    this.leader = leader;
    this.chatId = chatId;
    this.resumeAt = resumeAt;
    this.resumeFromGuest = false;
    this.onMismatch = onMismatch;
    this.onVideoLink = onVideoLink;
    this.onSharedVideo = onSharedVideo;
    this.onPeerHealth = onPeerHealth;
    this.onStats = onStats;
    this.log = log;
    this.now = now;
    this.latency = 0;
    this.remoteDuration = null;
    this.remoteCanShareVideo = null;
    this.linkVersion = 0;
    this.sharedVideo = null;
    this.remoteGuardsSharedVideo = null;
    this.warned = null;
    this.expected = null;
    this.applying = false;
    this.nudgeBase = null;
    this.nudgeDelta = 0;
    this.nudgeTimer = undefined;
    this.internalRate = null;
    this.lastLocal = -Infinity;
    this.timers = [];
    this.lastPeerActivity = null;
    this.verified = false;
    this.peerHealth = "verifying";
  }

  start() {
    if (this.lastPeerActivity !== null) return;
    this.lastPeerActivity = this.now();
    this.verified = false;
    this.peerHealth = "verifying";
    this.checkPeerHealth();
    this.send(this.hello());
    this.ping();
    this.timers = [setInterval(() => this.heartbeat(), HEARTBEAT_MS), setInterval(() => this.ping(), PING_MS)];
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    clearTimeout(this.peerHealthTimer);
    this.endNudge();
    this.lastPeerActivity = null;
    this.verified = false;
    this.failSharedVideo("The connection to your partner was lost.", false);
  }

  recordPeerActivity() {
    if (this.lastPeerActivity === null) return;
    this.lastPeerActivity = this.now();
    this.verified = true;
    if (this.peerHealth !== "connected") this.checkPeerHealth();
  }

  checkPeerHealth() {
    clearTimeout(this.peerHealthTimer);
    const idle = Math.max(0, this.now() - this.lastPeerActivity);
    const health = !this.verified
      ? idle >= PEER_UNRESPONSIVE_MS
        ? "unresponsive"
        : idle >= PEER_SLOW_MS
          ? "slow"
          : "verifying"
      : idle >= PEER_UNRESPONSIVE_MS
        ? "unresponsive"
        : idle >= PEER_SLOW_MS
          ? "slow"
          : "connected";
    if (health !== "unresponsive") {
      const deadline = health === "slow" ? PEER_UNRESPONSIVE_MS : PEER_SLOW_MS;
      this.peerHealthTimer = setTimeout(() => this.checkPeerHealth(), deadline - idle);
    }
    if (this.peerHealth === health) return;
    this.peerHealth = health;
    this.log.add("peer.health", { state: health, idleMs: Math.round(idle), verified: this.verified });
    if (health === "unresponsive") this.failSharedVideo("Your partner stopped responding.");
    this.onPeerHealth(health);
  }

  get ready() {
    return (!this.sharedVideo || this.sharedVideo.active) && this.media.ready && this.remoteDuration !== null;
  }

  /** Call when a new video has loaded its metadata. */
  mediaLoaded() {
    if (!this.media.ready || (this.sharedVideo && !this.sharedVideo.localReady)) return;
    this.expected = null;
    this.send(this.hello());
    this.checkDuration();
    this.sendReadyState();
  }

  /** Let the partner know while this viewer opens a different video. */
  mediaUnloaded() {
    this.send(this.hello(null));
  }

  shareVideoLink(input) {
    const url = sharedVideoUrl(input);
    if (!url) return;
    // Host versions are odd and guest versions are even. The host wins simultaneous selections.
    const linkVersion = 2 * (Math.floor(this.linkVersion / 2) + 1) + Number(this.leader);
    const shared = this.beginSharedVideo(url, linkVersion, true);
    if (this.remoteGuardsSharedVideo === false || this.remoteCanShareVideo === false) {
      this.failSharedVideo("Both viewers need the updated CueBox to play a link together.");
    } else if (this.remoteGuardsSharedVideo) {
      this.announceSharedVideo();
    }
    return shared;
  }

  announceSharedVideo() {
    const shared = this.sharedVideo;
    if (shared.failed || shared.announced) return;
    if (this.send({ t: "video-link", url: shared.url, linkVersion: this.linkVersion, waitForPeer: true }) === false) {
      return this.failSharedVideo("The link could not be sent to your partner.", false);
    }
    shared.announced = true;
    if (shared.localReady) this.announceSharedReadiness();
  }

  beginSharedVideo(url, linkVersion, opener) {
    clearTimeout(this.sharedVideo?.starting?.timer);
    this.linkVersion = linkVersion;
    const shared = (this.sharedVideo = {
      url,
      opener,
      announced: !opener,
      round: 0,
      localReady: false,
      remoteReady: false,
      localStarted: false,
      remoteStarted: false,
      localBlocked: false,
      remoteBlocked: false,
      active: false,
      failed: false,
      starting: null,
    });
    this.remoteDuration = null;
    this.expected = null;
    this.lastLocal = -Infinity;
    this.resumeFromGuest = false;
    if (this.media.playing) this.media.pause();
    this.endNudge();
    this.onSharedVideo("waiting");
    return shared;
  }

  sharedMediaReady(shared) {
    if (shared !== this.sharedVideo || !shared || shared.failed || shared.localReady || !this.media.ready) return;
    shared.localReady = true;
    if (shared.announced) this.announceSharedReadiness();
  }

  announceSharedReadiness() {
    this.mediaLoaded();
    if (this.sendSharedStatus("ready") === false) {
      return this.failSharedVideo("Readiness could not be confirmed with your partner.", false);
    }
    this.tryStartSharedVideo();
  }

  sharedMediaWaiting(shared) {
    if (!shared || shared !== this.sharedVideo || shared.failed || !shared.localReady || !this.media.playing) return;
    shared.localReady = false;
    // Both viewers confirm readiness again after buffering. Earlier confirmations cannot restart this round.
    shared.round++;
    this.pauseSharedStart(shared);
    if (this.sendSharedStatus("waiting") === false) {
      this.failSharedVideo("Buffering could not be reported to your partner.", false);
    }
  }

  sendSharedStatus(status) {
    return this.send({ t: "video-link-status", linkVersion: this.linkVersion, round: this.sharedVideo.round, status });
  }

  failSharedVideo(reason, notify = true) {
    const shared = this.sharedVideo;
    if (!shared || shared.failed) return;
    shared.failed = true;
    shared.active = false;
    clearTimeout(shared.starting?.timer);
    shared.starting = null;
    this.endNudge();
    if (this.media.playing) this.media.pause();
    if (notify && shared.announced) this.sendSharedStatus("failed");
    this.onSharedVideo("failed", reason);
  }

  clearSharedVideo() {
    if (!this.sharedVideo) return;
    this.failSharedVideo("The shared link was replaced on this device.");
    this.sharedVideo = null;
    this.remoteDuration = null;
  }

  allowsSharedPlayback(shared) {
    return (
      shared &&
      shared === this.sharedVideo &&
      !shared.failed &&
      (shared.active || shared.starting || shared.localStarted)
    );
  }

  requestSharedPlay(shared) {
    if (!shared || shared !== this.sharedVideo || shared.failed) return;
    if (shared.active) return this.playMedia();
    return this.tryStartSharedVideo(true);
  }

  async tryStartSharedVideo(manual = false) {
    const shared = this.sharedVideo;
    // The viewer receiving the link starts first. Its play promise must resolve before the opener can start.
    if (
      !shared ||
      shared.failed ||
      shared.active ||
      shared.starting ||
      shared.localStarted ||
      shared.remoteBlocked ||
      (shared.localBlocked && !manual) ||
      !shared.localReady ||
      !shared.remoteReady ||
      this.remoteDuration === null ||
      (shared.opener && !shared.remoteStarted)
    )
      return;
    if (Math.abs(this.media.duration - this.remoteDuration) > DURATION_TOLERANCE) {
      return this.failSharedVideo("The shared link loaded different videos for each viewer.");
    }
    const attempt = (shared.starting = {});
    shared.localBlocked = false;
    attempt.timer = setTimeout(() => {
      if (shared === this.sharedVideo && shared.starting === attempt) {
        this.failSharedVideo("Playback did not start on this device.");
      }
    }, SHARED_START_TIMEOUT_MS);
    try {
      await this.media.play();
      if (shared !== this.sharedVideo || shared.starting !== attempt) return;
      shared.localStarted = true;
      if (this.sendSharedStatus("started") === false) {
        return this.failSharedVideo("Playback could not be confirmed with your partner.", false);
      }
      this.finishSharedStart();
    } catch (error) {
      if (shared !== this.sharedVideo || shared.starting !== attempt) return;
      if (error?.name !== "NotAllowedError") return this.failSharedVideo("This device couldn't play the shared link.");
      shared.localBlocked = true;
      if (this.media.playing) this.media.pause();
      if (this.sendSharedStatus("blocked") === false) {
        return this.failSharedVideo("Playback could not be confirmed with your partner.", false);
      }
      this.onSharedVideo("blocked");
    } finally {
      clearTimeout(attempt.timer);
      if (shared.starting === attempt) shared.starting = null;
    }
  }

  finishSharedStart() {
    const shared = this.sharedVideo;
    if (shared.active || !shared.localStarted || !shared.remoteStarted) return;
    shared.active = true;
    this.onSharedVideo("playing");
    this.sendReadyState();
  }

  pauseSharedStart(shared) {
    shared.active = shared.localStarted = shared.remoteStarted = false;
    shared.remoteReady = shared.remoteBlocked = false;
    clearTimeout(shared.starting?.timer);
    shared.starting = null;
    this.endNudge();
    if (this.media.playing) this.media.pause();
    this.onSharedVideo("buffering");
  }

  receiveSharedStatus(msg) {
    if (
      !["waiting", "ready", "started", "blocked", "failed"].includes(msg.status) ||
      !Number.isSafeInteger(msg.linkVersion) ||
      msg.linkVersion < 1 ||
      !Number.isSafeInteger(msg.round) ||
      msg.round < 0
    )
      return;
    this.recordPeerActivity();
    const shared = this.sharedVideo;
    if (!shared || shared.failed || msg.linkVersion !== this.linkVersion) return;
    if (msg.status === "failed") return this.failSharedVideo("Your partner couldn't continue the shared video.", false);
    if (msg.status === "waiting") {
      if (msg.round <= shared.round) return;
      shared.round = msg.round;
      this.pauseSharedStart(shared);
      if (shared.localReady) this.announceSharedReadiness();
      return;
    }
    if (msg.round !== shared.round) return;
    if (msg.status === "blocked") {
      shared.active = shared.localStarted = shared.remoteStarted = false;
      shared.remoteBlocked = true;
      clearTimeout(shared.starting?.timer);
      shared.starting = null;
      this.endNudge();
      if (this.media.playing) this.media.pause();
      this.onSharedVideo("waiting", "Waiting for your partner to press Play.");
      return;
    }
    if (msg.status === "ready") {
      shared.remoteReady = true;
    } else {
      if (!shared.remoteReady) return;
      shared.remoteBlocked = false;
      shared.remoteStarted = true;
      this.finishSharedStart();
    }
    this.tryStartSharedVideo();
  }

  async playMedia() {
    const shared = this.sharedVideo;
    try {
      await this.media.play();
    } catch (error) {
      if (shared && shared === this.sharedVideo && !shared.failed && error?.name !== "AbortError") {
        this.failSharedVideo("This device couldn't resume the shared video.");
      } else if (!shared && error?.name === "NotAllowedError") {
        this.onSharedVideo("blocked");
      }
    }
  }

  /** Call on the video's play, pause, seeked and ratechange events. */
  localChange(event) {
    if (event === "ratechange" && this.internalRate !== null) {
      // A correction starting or ending is not a user speed change, even when its event arrives out of order.
      const ours = Math.abs(this.media.rate - this.internalRate) < 0.001;
      this.internalRate = null;
      if (ours) return;
    }
    if (!this.ready || this.isEcho()) return;
    if (this.nudgeBase !== null) {
      // The user now owns playback: keep a deliberately chosen speed, but drop a temporary correction.
      const base = this.nudgeBase;
      const atCorrection = Math.abs(this.media.rate - (base + this.nudgeDelta)) < 0.001;
      this.clearNudge(false);
      if (atCorrection) {
        this.applying = true;
        try {
          this.setMediaRate(base);
        } finally {
          this.applying = false;
        }
      }
    }
    this.lastLocal = this.now();
    this.send(this.state("state"));
  }

  receive(msg) {
    switch (msg?.t) {
      case "hello":
        if (msg.duration !== null && (!Number.isFinite(msg.duration) || msg.duration < 0)) return;
        if (validLinkVersion(msg.linkVersion)) this.recordPeerActivity();
        if (this.remoteCanShareVideo === null) {
          if (Object.hasOwn(msg, "resumeAt")) {
            const guestAt = this.leader ? msg.resumeAt : this.resumeAt;
            const hostAt = this.leader ? this.resumeAt : msg.resumeAt;
            this.resumeFromGuest = Number.isFinite(guestAt) && (!Number.isFinite(hostAt) || guestAt > hostAt);
          }
          this.remoteCanShareVideo = msg.canShareVideo === true;
          this.remoteGuardsSharedVideo = msg.waitForPeer === true;
          if (this.sharedVideo) {
            if (!this.remoteGuardsSharedVideo || !this.remoteCanShareVideo) {
              this.failSharedVideo("Both viewers need the updated CueBox to play a link together.");
            } else if (this.sharedVideo.opener) {
              this.announceSharedVideo();
            }
          }
        }
        if ((msg.linkVersion ?? 0) !== this.linkVersion) return;
        this.remoteDuration = msg.duration;
        if (this.sharedVideo && msg.duration === null && this.sharedVideo.remoteReady) {
          this.failSharedVideo("Your partner's shared video is no longer available.");
        }
        this.checkDuration();
        this.sendReadyState();
        break;
      case "video-link": {
        const { linkVersion } = msg;
        if (
          !Number.isSafeInteger(linkVersion) ||
          linkVersion < 1 ||
          linkVersion >= Number.MAX_SAFE_INTEGER - 2 ||
          linkVersion % 2 === Number(this.leader)
        )
          return;
        const url = sharedVideoUrl(msg.url);
        if (!url) return;
        this.recordPeerActivity();
        if (linkVersion <= this.linkVersion) return;
        const shared = this.beginSharedVideo(url, linkVersion, false);
        if (msg.waitForPeer !== true)
          this.failSharedVideo("Both viewers need the updated CueBox to play a link together.");
        this.onVideoLink(url, shared);
        break;
      }
      case "video-link-status":
        this.receiveSharedStatus(msg);
        break;
      case "state":
        if (!validPlayback(msg)) return;
        this.recordPeerActivity();
        if (
          (msg.linkVersion ?? 0) === this.linkVersion &&
          this.apply(msg, msg.playing ? ACTION_DRIFT : PAUSED_DRIFT) &&
          this.leader
        ) {
          this.resumeFromGuest = false;
        }
        break;
      case "tick":
        if (!validPlayback(msg)) return;
        this.recordPeerActivity();
        if (
          (msg.linkVersion ?? 0) === this.linkVersion &&
          this.now() - this.lastLocal > SETTLE_MS &&
          !this.media.seeking
        )
          this.apply(msg, SEEK_DRIFT);
        break;
      case "ping":
        if (!Number.isFinite(msg.sent)) return;
        this.recordPeerActivity();
        this.send({ t: "pong", sent: msg.sent });
        break;
      case "pong": {
        if (!Number.isFinite(msg.sent)) return;
        const elapsed = this.now() - msg.sent;
        if (elapsed < 0) return;
        this.recordPeerActivity();
        this.log.add("peer.pong", { rttMs: Math.round(elapsed) });
        if (elapsed > 30000) return;
        const oneWay = elapsed / 2;
        this.latency = this.latency ? this.latency * 0.7 + oneWay * 0.3 : oneWay;
        this.onStats({ rttMs: Math.round(elapsed), latencyMs: Math.round(this.latency) });
        break;
      }
    }
  }

  hello(
    duration = this.media.ready && (!this.sharedVideo || this.sharedVideo.localReady) ? this.media.duration : null,
  ) {
    return {
      t: "hello",
      duration,
      canShareVideo: true,
      waitForPeer: true,
      linkVersion: this.linkVersion,
      chatId: this.chatId,
      resumeAt: this.resumeAt,
    };
  }

  sendReadyState() {
    if (!this.ready || this.leader === this.resumeFromGuest) return;
    const sent = this.send(this.state("state"));
    if (!this.leader && sent !== false) this.resumeFromGuest = false;
  }

  state(t) {
    const { playing, time } = this.media;
    return { t, playing, time, rate: this.nominalRate(), linkVersion: this.linkVersion };
  }

  heartbeat() {
    if (this.leader && this.ready && !this.resumeFromGuest) this.send(this.state("tick"));
  }

  ping() {
    this.send({ t: "ping", sent: this.now() });
  }

  /** The speed both viewers agreed on, ignoring a temporary drift-correction nudge. */
  nominalRate() {
    const nudged = this.nudgeBase === null ? null : this.nudgeBase + this.nudgeDelta;
    // Only hide the nudge while the media is actually at the nudged speed; a manual speed change wins.
    return nudged !== null && Math.abs(this.media.rate - nudged) < 0.001 ? this.nudgeBase : this.media.rate;
  }

  apply({ playing, time, rate }, maxDrift) {
    const m = this.media;
    if (!this.ready) return;
    const target = Math.min(time + (playing ? (this.latency / 1000) * rate : 0), m.duration);
    this.expected = { playing, time: target, rate, at: this.now() };
    this.applying = true;
    try {
      if (this.nudgeBase !== null && this.nudgeBase !== rate) this.endNudge();
      if (this.nudgeBase === null && m.rate !== rate) this.setMediaRate(rate);
      const drift = target - m.time;
      if (Math.abs(drift) > maxDrift) {
        this.endNudge();
        this.log.add("peer.seek", { driftMs: Math.round(drift * 1000), limitMs: Math.round(maxDrift * 1000) });
        m.seek(target);
      } else if (playing && Math.abs(drift) > SMOOTH_DRIFT) {
        this.startNudge(drift);
      } else {
        this.endNudge();
      }
      if (playing && !m.playing) void this.playMedia();
      else if (!playing && m.playing) m.pause();
    } finally {
      this.applying = false;
    }
    return true;
  }

  /** Moves the playback rate a few percent toward the partner's position instead of seeking. */
  startNudge(drift) {
    const base = this.expected.rate;
    const direction = Math.sign(drift);
    if (this.nudgeBase === base && Math.sign(this.nudgeDelta) === direction) return;
    this.log.add("peer.nudge", { driftMs: Math.round(drift * 1000), direction });
    this.nudgeBase = base;
    this.nudgeDelta = direction * NUDGE_RATE * base;
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => this.endNudge(), NUDGE_MS);
    this.setMediaRate(base + this.nudgeDelta);
  }

  endNudge() {
    this.clearNudge(true);
  }

  /** Drops a correction without necessarily touching the media, e.g. when the user chose a new speed. */
  clearNudge(restore) {
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = undefined;
    if (this.nudgeBase === null) return;
    const base = this.nudgeBase;
    this.nudgeBase = null;
    this.nudgeDelta = 0;
    if (restore && this.media.rate !== base) this.setMediaRate(base);
  }

  /** Sets the media speed and remembers it, so its asynchronous change event is not sent as a user action. */
  setMediaRate(rate) {
    this.internalRate = rate;
    this.media.setRate(rate);
  }

  isEcho() {
    if (this.applying) return true;
    const e = this.expected;
    if (!e) return false;
    const elapsed = this.now() - e.at;
    if (elapsed > SETTLE_MS) return false;
    const m = this.media;
    const time = e.time + (e.playing ? (elapsed / 1000) * e.rate : 0);
    // Only the exact rate this session set is an echo; a manual speed change still gets sent.
    const sameRate =
      this.nudgeBase === null ? m.rate === e.rate : Math.abs(m.rate - (this.nudgeBase + this.nudgeDelta)) < 0.001;
    return m.playing === e.playing && sameRate && Math.abs(m.time - time) <= SEEK_DRIFT;
  }

  checkDuration() {
    if (!this.ready) return;
    const local = this.media.duration;
    const remote = this.remoteDuration;
    if (Math.abs(local - remote) <= DURATION_TOLERANCE) return;
    const key = `${local}/${remote}`;
    if (this.warned === key) return;
    this.warned = key;
    this.onMismatch(local, remote);
  }
}
