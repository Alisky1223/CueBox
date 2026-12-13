import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatDelivery,
  MAX_NAME,
  MAX_PENDING_CHAT,
  MAX_TEXT,
  REACTIONS,
  chatMessage,
  reactionMessage,
  readChat,
} from "../src/party/chat.js";
import { makeCode, parseCode } from "../src/party/code.js";
import { NetLog } from "../src/party/log.js";
import { HEARTBEAT_MS, SEEK_DRIFT, SyncSession } from "../src/party/sync.js";

describe("party codes", () => {
  it("makes 6-char codes that parse back", () => {
    for (let i = 0; i < 50; i++) {
      const code = makeCode();
      expect(code).toHaveLength(6);
      expect(parseCode(code)).toBe(code);
    }
  });

  it.each([
    [" AB3-DEF ", "ab3def"],
    ["ab3 def", "ab3def"],
    ["ab3de", null],
    ["ab3de0", null],
    ["", null],
  ])("parseCode(%j) -> %j", (input, expected) => expect(parseCode(input)).toBe(expected));
});

/** A video stand-in: changes fire the session's local-event hook like real media events would. */
function fakeMedia(duration = 100) {
  const m = {
    ready: true,
    seeking: false,
    time: 0,
    duration,
    playing: false,
    rate: 1,
    onEvent: () => {},
    play: () => ((m.playing = true), m.onEvent("play")),
    pause: () => ((m.playing = false), m.onEvent("pause")),
    seek: (t) => ((m.time = t), m.onEvent("seeked")),
    setRate: (r) => ((m.rate = r), m.onEvent("ratechange")),
  };
  return m;
}

function pair({ hostDuration = 100, guestDuration = 100, hostResumeAt, guestResumeAt } = {}) {
  let clock = 0;
  const now = () => clock;
  const queue = [];
  const flush = () => {
    while (queue.length) {
      const [to, msg] = queue.shift();
      to.receive(structuredClone(msg));
    }
  };
  const hostMedia = fakeMedia(hostDuration);
  const guestMedia = fakeMedia(guestDuration);
  const onMismatch = vi.fn();
  const hostLink = vi.fn();
  const guestLink = vi.fn();
  const host = new SyncSession({
    media: hostMedia,
    leader: true,
    resumeAt: hostResumeAt,
    now,
    onVideoLink: hostLink,
    send: (m) => queue.push([guest, m]),
  });
  const guest = new SyncSession({
    media: guestMedia,
    leader: false,
    resumeAt: guestResumeAt,
    now,
    onMismatch,
    onVideoLink: guestLink,
    send: (m) => queue.push([host, m]),
  });
  hostMedia.onEvent = (ev) => host.localChange(ev);
  guestMedia.onEvent = (ev) => guest.localChange(ev);
  const advance = (ms) => {
    clock += ms;
    for (const m of [hostMedia, guestMedia]) if (m.playing) m.time += (ms / 1000) * m.rate;
    vi.advanceTimersByTime(ms);
    flush();
  };
  return { host, guest, hostMedia, guestMedia, flush, advance, queue, onMismatch, hostLink, guestLink };
}

describe("SyncSession", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("guest adopts the host's state on connect", () => {
    const p = pair();
    p.hostMedia.time = 42;
    p.hostMedia.playing = true;
    p.host.start();
    p.guest.start();
    p.flush();
    expect(p.guestMedia.playing).toBe(true);
    expect(p.guestMedia.time).toBeCloseTo(42, 1);
  });

  it.each([
    [3000, 2000, "host"],
    [1000, 2000, "guest"],
    [null, 2000, "guest"],
    [2000, 2000, "host"],
  ])("restores one current snapshot from the %s / %s changes", (hostResumeAt, guestResumeAt, winner) => {
    const p = pair({ hostResumeAt, guestResumeAt });
    const sender = p[`${winner}Media`];
    sender.seek(15);
    sender.seek(40);
    sender.seek(65);
    sender.play();
    sender.setRate(1.5);
    const receiver = p[winner === "host" ? "guestMedia" : "hostMedia"];
    const seek = vi.spyOn(receiver, "seek");
    p.host.start();
    p.guest.start();
    p.flush();
    expect(seek).toHaveBeenCalledExactlyOnceWith(65);
    expect(receiver.playing).toBe(true);
    expect(receiver.rate).toBe(1.5);
    p.advance(HEARTBEAT_MS);
    expect(seek).toHaveBeenCalledTimes(1);
  });

  it("relays play, pause, seek and speed from either side", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();

    p.guestMedia.play();
    p.flush();
    expect(p.hostMedia.playing).toBe(true);

    p.advance(5000);
    p.hostMedia.seek(80);
    p.flush();
    expect(p.guestMedia.time).toBeCloseTo(80, 1);

    p.advance(3000);
    p.guestMedia.setRate(1.5);
    p.flush();
    expect(p.hostMedia.rate).toBe(1.5);

    p.advance(3000);
    p.hostMedia.pause();
    p.flush();
    expect(p.guestMedia.playing).toBe(false);
  });

  it("doesn't echo applied remote changes back", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();
    p.hostMedia.play();
    p.queue.length = 0;
    p.host.localChange();
    const [, msg] = p.queue.shift();
    p.guest.receive(msg);
    expect(p.guestMedia.playing).toBe(true);
    expect(p.queue.filter(([to, m]) => to === p.host && m.t === "state")).toHaveLength(0);
  });

  it("follower jumps back in sync on heartbeat when it drifts", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    p.guestMedia.time += 3; // e.g. host stalled while buffering
    p.advance(HEARTBEAT_MS);
    expect(Math.abs(p.guestMedia.time - p.hostMedia.time)).toBeLessThan(0.5);
  });

  it("ignores drift inside the smoothing window", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    const seek = vi.spyOn(p.guestMedia, "seek");
    p.guestMedia.time += 0.1;
    p.advance(HEARTBEAT_MS);
    expect(seek).not.toHaveBeenCalled();
    expect(p.guestMedia.rate).toBe(1);
  });

  it("eases the playback rate for small drift and restores it once synced", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    const seek = vi.spyOn(p.guestMedia, "seek");
    p.guestMedia.time -= 0.3;
    p.advance(HEARTBEAT_MS);
    expect(seek).not.toHaveBeenCalled();
    expect(p.guestMedia.rate).toBeGreaterThan(1);
    for (let i = 0; i < 6 && p.guestMedia.rate !== 1; i++) p.advance(HEARTBEAT_MS);
    expect(seek).not.toHaveBeenCalled();
    expect(p.guestMedia.rate).toBe(1);
  });

  it.each([
    [0.5, 0.015],
    [1, 0.03],
    [2, 0.06],
  ])("corrects %sx by three percent", (rate, delta) => {
    const media = fakeMedia();
    media.playing = true;
    media.rate = rate;
    const session = new SyncSession({ media, leader: false, send: () => {} });
    session.receive({ t: "hello", duration: 100 });
    session.apply({ playing: true, time: 0.3, rate }, SEEK_DRIFT);
    expect(media.rate).toBeCloseTo(rate + delta, 6);
    session.stop();
  });

  it("ends a leader correction after a few seconds without announcing it", () => {
    const media = fakeMedia();
    media.time = 10;
    media.playing = true;
    const sent = [];
    let session;
    // Browsers deliver media events asynchronously, after the call that changed the element.
    media.onEvent = (ev) => setTimeout(() => session?.localChange(ev), 0);
    session = new SyncSession({ media, leader: true, send: (msg) => sent.push(msg) });
    session.receive({ t: "hello", duration: 100 });
    const before = sent.length;
    // The follower reports a time just far enough off to smooth rather than seek.
    session.receive({ t: "state", playing: true, time: media.time - 0.13, rate: 1 });
    vi.advanceTimersByTime(1);
    expect(media.rate).toBeLessThan(1);
    expect(sent).toHaveLength(before);
    // Only the leader's own heartbeats run from here; the correction still has to end by itself, and its
    // ratechange arrives long after the echo window, so it must be suppressed on its own.
    vi.advanceTimersByTime(4000);
    vi.advanceTimersByTime(1);
    expect(media.rate).toBe(1);
    expect(sent).toHaveLength(before);
    // A deliberate speed change still reaches the partner.
    media.setRate(1.5);
    vi.advanceTimersByTime(1);
    expect(sent.at(-1)).toMatchObject({ t: "state", rate: 1.5 });
    session.stop();
  });

  it("keeps a speed the user picks while a correction is running", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    p.guestMedia.time -= 0.3;
    p.advance(HEARTBEAT_MS);
    expect(p.guestMedia.rate).toBeGreaterThan(1);
    p.guestMedia.setRate(1.5);
    p.flush();
    expect(p.guestMedia.rate).toBe(1.5);
    expect(p.hostMedia.rate).toBe(1.5);
    p.advance(HEARTBEAT_MS * 3);
    expect(p.guestMedia.rate).toBe(1.5);
    expect(p.hostMedia.rate).toBe(1.5);
  });

  it("drops a correction when playback pauses locally", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    p.guestMedia.time -= 0.3;
    p.advance(HEARTBEAT_MS);
    expect(p.guestMedia.rate).toBeGreaterThan(1);
    p.guestMedia.pause();
    p.flush();
    expect(p.guestMedia.rate).toBe(1);
    expect(p.hostMedia.playing).toBe(false);
  });

  it("restores the nominal rate when the session stops during a correction", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    p.guestMedia.time -= 0.3;
    p.advance(HEARTBEAT_MS);
    expect(p.guestMedia.rate).toBeGreaterThan(1);
    p.guest.stop();
    expect(p.guestMedia.rate).toBe(1);
  });

  it("lines up exactly on a partner's pause", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.hostMedia.play();
    p.flush();
    p.advance(HEARTBEAT_MS * 2);
    p.guestMedia.time += 0.3;
    p.hostMedia.pause();
    p.flush();
    expect(p.guestMedia.playing).toBe(false);
    expect(p.guestMedia.time).toBeCloseTo(p.hostMedia.time, 2);
  });

  it("does nothing until the video is loaded", () => {
    const p = pair();
    p.guestMedia.ready = false;
    p.hostMedia.time = 30;
    p.hostMedia.playing = true;
    p.host.start();
    p.guest.start();
    p.flush();
    expect(p.guestMedia.playing).toBe(false);

    p.guestMedia.ready = true;
    p.guest.mediaLoaded();
    p.flush();
    expect(p.guestMedia.playing).toBe(true);
    expect(p.guestMedia.time).toBeCloseTo(30, 1);
  });

  it.each(["host", "guest"])("pairs before either video loads, then syncs when the %s opens first", (first) => {
    const p = pair();
    const second = first === "host" ? "guest" : "host";
    p.hostMedia.ready = p.guestMedia.ready = false;
    p.host.start();
    p.guest.start();
    p.flush();

    p[`${first}Media`].ready = true;
    p[first].mediaLoaded();
    p[`${first}Media`].seek(30);
    p[`${first}Media`].play();
    p.host.heartbeat();
    expect(p.queue.map(([, msg]) => msg.t)).toEqual(["hello"]);
    p.flush();
    expect(p.host.ready).toBe(false);
    expect(p.guest.ready).toBe(false);

    p[`${second}Media`].ready = true;
    p[second].mediaLoaded();
    p.flush();
    expect(p.host.ready).toBe(true);
    expect(p.guest.ready).toBe(true);
    expect(p.guestMedia.time).toBe(p.hostMedia.time);
    expect(p.guestMedia.playing).toBe(p.hostMedia.playing);

    p.guestMedia.seek(50);
    p.flush();
    expect(p.hostMedia.time).toBe(50);
  });

  it("warns once when video lengths differ", () => {
    const p = pair({ guestDuration: 90 });
    p.host.start();
    p.guest.start();
    p.flush();
    p.guest.mediaLoaded();
    p.flush();
    expect(p.onMismatch).toHaveBeenCalledTimes(1);
    expect(p.onMismatch).toHaveBeenCalledWith(90, 100);
  });

  it("waits for the host to start a guest's shared link and ignores old playback messages while loading", async () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();

    const url = "https://example.com/movie.mp4";
    p.guest.shareVideoLink(url);
    p.flush();
    expect(p.hostLink).toHaveBeenCalledExactlyOnceWith(url, p.host.sharedVideo);
    expect(p.guestLink).not.toHaveBeenCalled();
    p.host.receive({ t: "hello", duration: 10, canShareVideo: true, linkVersion: 0 });
    p.host.receive({ t: "state", time: 80, rate: 1, playing: true, linkVersion: 0 });
    expect(p.hostMedia.time).toBe(0);
    expect(p.host.ready).toBe(false);
    p.guest.sharedMediaReady(p.guest.sharedVideo);
    p.flush();
    expect(p.guestMedia.playing).toBe(false);
    expect(p.hostMedia.playing).toBe(false);

    p.host.sharedMediaReady(p.host.sharedVideo);
    p.flush();
    expect(p.hostMedia.playing).toBe(true);
    expect(p.guestMedia.playing).toBe(false);
    await Promise.resolve();
    p.flush();
    expect(p.guestMedia.playing).toBe(true);
    await Promise.resolve();
    p.flush();
    expect(p.host.ready).toBe(true);
    expect(p.guest.ready).toBe(true);
  });

  it("uses the host's link when both viewers submit at the same time", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();
    p.host.shareVideoLink("https://example.com/host.mp4");
    p.guest.shareVideoLink("https://example.com/guest.mp4");
    p.flush();
    expect(p.guestLink).toHaveBeenCalledExactlyOnceWith("https://example.com/host.mp4", p.guest.sharedVideo);
    expect(p.hostLink).not.toHaveBeenCalled();
  });

  it("queues a link selected before the partner confirms support", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.host.shareVideoLink("https://example.com/movie.mp4");
    expect(p.queue.some(([, msg]) => msg.t === "video-link")).toBe(false);
    p.flush();
    expect(p.guestLink).toHaveBeenCalledExactlyOnceWith("https://example.com/movie.mp4", p.guest.sharedVideo);
  });

  it("keeps a shared link paused when an older partner cannot confirm readiness", () => {
    const media = fakeMedia();
    const host = new SyncSession({ media, leader: true, send: vi.fn() });
    host.shareVideoLink("https://example.com/movie.mp4");
    expect(host.ready).toBe(false);
    host.receive({ t: "hello", duration: 100 });
    host.receive({ t: "state", time: 25, rate: 1, playing: false });
    expect(host.ready).toBe(false);
    expect(host.sharedVideo.failed).toBe(true);
    expect(media.time).toBe(0);
  });

  it("ignores unsupported links without interrupting existing playback sync", () => {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();
    p.guest.shareVideoLink("https://user:password@example.com/movie.mp4");
    p.host.receive({ t: "video-link", url: "file:///movie.mp4", linkVersion: 2 });
    p.flush();
    expect(p.hostLink).not.toHaveBeenCalled();
    expect(p.host.ready).toBe(true);
    expect(p.guest.ready).toBe(true);
  });

  it("accepts lengths within a couple of seconds", () => {
    const p = pair({ guestDuration: 101.2 });
    p.host.start();
    p.guest.start();
    p.flush();
    expect(p.onMismatch).not.toHaveBeenCalled();
  });
});

describe("shared link playback", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const url = "https://example.com/movie.mp4";

  function share() {
    const p = pair();
    p.host.start();
    p.guest.start();
    p.flush();
    p.host.shareVideoLink(url);
    p.flush();
    return p;
  }

  async function startBoth(p) {
    p.host.sharedMediaReady(p.host.sharedVideo);
    p.guest.sharedMediaReady(p.guest.sharedVideo);
    p.flush();
    await Promise.resolve();
    p.flush();
    await Promise.resolve();
    p.flush();
  }

  it("pauses both viewers when either player reports a failure during playback", async () => {
    const p = share();
    await startBoth(p);
    expect(p.hostMedia.playing && p.guestMedia.playing).toBe(true);
    p.guest.failSharedVideo("Decode error.");
    p.flush();
    expect(p.hostMedia.playing || p.guestMedia.playing).toBe(false);
    expect(p.host.sharedVideo.failed && p.guest.sharedVideo.failed).toBe(true);
    p.host.requestSharedPlay(p.host.sharedVideo);
    p.host.receive({ t: "state", playing: true, time: 0, rate: 1, linkVersion: p.host.linkVersion });
    expect(p.hostMedia.playing).toBe(false);
  });

  it("keeps the opener paused on a load failure and ignores a replaced link's readiness", () => {
    const p = share();
    const old = p.guest.sharedVideo;
    p.guest.failSharedVideo("Load error.");
    p.flush();
    expect(p.host.sharedVideo.failed).toBe(true);
    p.host.shareVideoLink("https://example.com/next.mp4");
    p.flush();
    p.guest.sharedMediaReady(old);
    expect(p.guest.sharedVideo.localReady).toBe(false);
    p.host.receive({ t: "video-link-status", status: "started", linkVersion: 3, round: 0 });
    expect(p.host.sharedVideo.remoteStarted).toBe(false);
    expect(p.hostMedia.playing).toBe(false);
  });

  it("keeps both paused when the opener is blocked and allows a manual Play retry", async () => {
    const p = share();
    vi.spyOn(p.hostMedia, "play").mockRejectedValueOnce(new DOMException("Gesture required", "NotAllowedError"));
    await startBoth(p);
    expect(p.host.sharedVideo.localBlocked).toBe(true);
    expect(p.hostMedia.playing || p.guestMedia.playing).toBe(false);
    await p.host.requestSharedPlay(p.host.sharedVideo);
    p.flush();
    await Promise.resolve();
    p.flush();
    expect(p.hostMedia.playing && p.guestMedia.playing).toBe(true);
  });

  it("drops a drift correction when shared playback starts buffering", async () => {
    const p = share();
    await startBoth(p);
    p.guestMedia.time -= 0.3;
    p.advance(HEARTBEAT_MS);
    expect(p.guestMedia.rate).toBeGreaterThan(1);
    p.guest.sharedMediaWaiting(p.guest.sharedVideo);
    expect(p.guestMedia.rate).toBe(1);
    expect(p.guestMedia.playing).toBe(false);
  });

  it("pauses both during buffering and waits for a new playback confirmation before resuming", async () => {
    const p = share();
    await startBoth(p);
    p.guest.sharedMediaWaiting(p.guest.sharedVideo);
    p.flush();
    expect(p.hostMedia.playing || p.guestMedia.playing).toBe(false);
    p.host.receive({
      t: "video-link-status",
      status: "started",
      linkVersion: p.host.linkVersion,
      round: 0,
    });
    expect(p.host.sharedVideo.remoteStarted).toBe(false);
    p.guest.sharedMediaReady(p.guest.sharedVideo);
    p.flush();
    expect(p.guestMedia.playing).toBe(true);
    expect(p.hostMedia.playing).toBe(false);
    await Promise.resolve();
    p.flush();
    await Promise.resolve();
    p.flush();
    expect(p.hostMedia.playing && p.guestMedia.playing).toBe(true);
  });

  it("stops a shared video when the partner goes silent while the sync session keeps probing", async () => {
    const p = share();
    await startBoth(p);
    // Drop all partner traffic before the local timers fire.
    p.advance(30_000);
    expect(p.host.sharedVideo.failed).toBe(true);
    expect(p.hostMedia.playing).toBe(false);
    expect(p.host.timers).toHaveLength(2);
  });
});

describe("partner connection health", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  function monitor() {
    const send = vi.fn();
    const onPeerHealth = vi.fn();
    const media = fakeMedia();
    media.ready = false;
    const log = new NetLog();
    const session = new SyncSession({ media, send, leader: false, onPeerHealth, log });
    session.start();
    return { session, send, onPeerHealth, log };
  }

  it("reports both thresholds and continues probing every five seconds without media", () => {
    const { session, send, onPeerHealth } = monitor();
    expect(session.peerHealth).toBe("verifying");
    vi.advanceTimersByTime(14_999);
    expect(session.peerHealth).toBe("verifying");
    vi.advanceTimersByTime(1);
    expect(session.peerHealth).toBe("slow");
    vi.advanceTimersByTime(14_999);
    expect(session.peerHealth).toBe("slow");
    vi.advanceTimersByTime(1);
    expect(session.peerHealth).toBe("unresponsive");
    vi.advanceTimersByTime(15_000);
    expect(send.mock.calls.map(([msg]) => msg).filter((msg) => msg.t === "ping")).toEqual(
      Array.from({ length: 10 }, (_, i) => ({ t: "ping", sent: i * 5000 })),
    );
    expect(onPeerHealth.mock.calls).toEqual([["slow"], ["unresponsive"]]);

    session.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only reports connected after the partner answers a probe", () => {
    const { session, onPeerHealth } = monitor();
    vi.advanceTimersByTime(10_000);
    expect(session.peerHealth).toBe("verifying");
    expect(onPeerHealth).not.toHaveBeenCalled();
    session.receive({ t: "pong", sent: 9000 });
    expect(session.peerHealth).toBe("connected");
    expect(session.verified).toBe(true);
    expect(session.latency).toBe(500);
    expect(onPeerHealth.mock.calls).toEqual([["connected"]]);
  });

  it("resets the full deadline on valid traffic even when playback is not ready", () => {
    const { session, onPeerHealth } = monitor();
    vi.advanceTimersByTime(12_500);
    session.receive({ t: "hello", duration: null });
    expect(session.peerHealth).toBe("connected");
    vi.advanceTimersByTime(14_999);
    expect(session.peerHealth).toBe("connected");
    vi.advanceTimersByTime(1);
    expect(session.peerHealth).toBe("slow");
    session.receive({ t: "tick", playing: false, time: 20, rate: 1 });
    expect(session.peerHealth).toBe("connected");
    expect(session.ready).toBe(false);
    expect(onPeerHealth.mock.calls).toEqual([["connected"], ["slow"], ["connected"]]);
  });

  it("ignores malformed traffic and recovers immediately on a late partner pong", () => {
    const { session, onPeerHealth, log } = monitor();
    vi.advanceTimersByTime(20_000);
    for (const msg of [
      { t: "unknown" },
      { t: "hello", duration: "100" },
      { t: "state", playing: "false", time: 20, rate: 1 },
      { t: "ping", sent: "20000" },
      { t: "pong", sent: 60_000 },
    ]) {
      session.receive(msg);
    }
    vi.advanceTimersByTime(11_000);
    expect(session.peerHealth).toBe("unresponsive");
    session.receive({ t: "pong", sent: 0 });
    expect(session.peerHealth).toBe("connected");
    expect(session.latency).toBe(0);
    expect(onPeerHealth.mock.calls).toEqual([["slow"], ["unresponsive"], ["connected"]]);
    expect(log.entries.filter(({ e }) => e === "peer.pong").map(({ d }) => d)).toEqual([{ rttMs: 31_000 }]);
  });

  it("uses validated traffic from other party features and ignores it after stop", () => {
    const { session, onPeerHealth } = monitor();
    vi.advanceTimersByTime(31_000);
    session.recordPeerActivity();
    expect(session.peerHealth).toBe("connected");
    vi.advanceTimersByTime(15_000);
    session.stop();
    onPeerHealth.mockClear();
    session.recordPeerActivity();
    vi.advanceTimersByTime(60_000);
    expect(onPeerHealth).not.toHaveBeenCalled();
  });
});

describe("chat messages", () => {
  it("trims text and names, and drops empty text", () => {
    expect(chatMessage("  hi  ", "  Sam  Lee ")).toEqual({ t: "chat", text: "hi", name: "Sam Lee" });
    expect(chatMessage("   ", "Sam")).toBeNull();
    expect(chatMessage(42, "Sam")).toBeNull();
  });

  it("caps text and name lengths", () => {
    const msg = chatMessage("x".repeat(MAX_TEXT + 50), "n".repeat(MAX_NAME + 5));
    expect(msg.text).toHaveLength(MAX_TEXT);
    expect(msg.name).toHaveLength(MAX_NAME);
  });

  it("only allows the listed reactions", () => {
    expect(reactionMessage(REACTIONS[0], "")).toEqual({ t: "react", emoji: REACTIONS[0], name: "" });
    expect(reactionMessage("<b>", "")).toBeNull();
  });

  it("reads a partner's chat and reactions, rejecting junk", () => {
    expect(readChat({ t: "chat", text: " yo ", name: 5 })).toEqual({ kind: "text", text: "yo", name: "" });
    expect(readChat({ t: "react", emoji: REACTIONS[1], name: "Al" })).toEqual({
      kind: "react",
      emoji: REACTIONS[1],
      name: "Al",
    });
    expect(readChat({ t: "react", emoji: "💩" })).toBeNull();
    expect(readChat({ t: "chat", text: "" })).toBeNull();
    expect(readChat({ t: "state", playing: true })).toBeNull();
    expect(readChat(null)).toBeNull();
  });
});

describe("chat delivery", () => {
  function peer(options = {}) {
    const wire = [];
    const receive = vi.fn();
    const updateStatus = vi.fn();
    const send = vi.fn((msg) => {
      wire.push(msg);
      return true;
    });
    const chat = new ChatDelivery({ send, receive, updateStatus, ...options });
    return { chat, wire, send, receive, updateStatus };
  }

  it("resends unacknowledged text in order and displays a retransmission only once", () => {
    const a = peer();
    const b = peer();
    a.chat.connect(b.chat.id);
    b.chat.connect(a.chat.id);
    a.chat.sendText(chatMessage("first", "A"));
    b.chat.receive(a.wire.shift());
    b.wire.length = 0; // The connection drops before the ack arrives.
    a.chat.disconnect();
    b.chat.disconnect();
    a.chat.sendText(chatMessage("second", "A"));
    expect(a.wire).toHaveLength(0);

    a.chat.connect(b.chat.id);
    b.chat.connect(a.chat.id);
    expect(a.wire.map((msg) => msg.text)).toEqual(["first", "second"]);
    for (const msg of a.wire.splice(0)) b.chat.receive(msg);
    expect(b.receive.mock.calls.map(([msg]) => msg.text)).toEqual(["first", "second"]);
    expect(b.wire).toHaveLength(2);
    for (const ack of b.wire) a.chat.receive(ack);
    expect(a.updateStatus.mock.calls).toEqual([
      [1, "Delivered"],
      [2, "Delivered"],
    ]);
    a.chat.disconnect();
    a.chat.connect(b.chat.id);
    expect(a.wire).toHaveLength(0);
  });

  it("does not deliver pending text to a replacement partner", () => {
    const a = peer();
    const b = peer();
    a.chat.connect(b.chat.id);
    a.chat.disconnect();
    a.chat.sendText(chatMessage("for B", "A"));
    a.chat.connect(peer().chat.id);
    expect(a.wire).toHaveLength(0);
    expect(a.updateStatus).toHaveBeenCalledWith(1, "Not delivered");
  });

  it("ignores an ack addressed to a different sender", () => {
    const a = peer();
    const b = peer();
    a.chat.connect(b.chat.id);
    a.chat.sendText(chatMessage("pending", "A"));
    a.chat.receive({ t: "chat-ack", seq: 1, from: b.chat.id, to: b.chat.id });
    expect(a.updateStatus).not.toHaveBeenCalled();
  });

  it("measures delivery across a reconnect separately from the last send without logging text", () => {
    let time = 0;
    const log = new NetLog({}, () => time);
    const a = peer({ log, now: () => time });
    const b = peer();
    a.chat.connect(b.chat.id);
    b.chat.connect(a.chat.id);
    a.chat.sendText(chatMessage("private test text", "Somebody"));
    a.chat.disconnect();
    time = 6000;
    a.chat.connect(b.chat.id);
    b.chat.receive(a.wire.at(-1));
    time = 6100;
    a.chat.receive(b.wire[0]);
    a.chat.receive(b.wire[0]);
    expect(log.entries).toEqual([
      { t: 6100, e: "chat.ack", d: { seq: 1, deliveryMs: 6100, sinceSendMs: 100, attempts: 2 } },
    ]);
    expect(log.text()).not.toMatch(/private test text|Somebody/);
  });

  it("reports unconfirmed delivery for older clients and bounds the offline queue", () => {
    const a = peer();
    a.chat.connect(undefined);
    expect(a.chat.sendText(chatMessage("legacy", "A"))).toEqual({ status: "Unconfirmed" });
    expect(a.wire).toEqual([chatMessage("legacy", "A")]);
    a.chat.disconnect();
    for (let i = 0; i < MAX_PENDING_CHAT; i++) expect(a.chat.sendText(chatMessage("pending", "A"))).toBeTruthy();
    expect(a.chat.sendText(chatMessage("full", "A"))).toBeNull();
  });
});
