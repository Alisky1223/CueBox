import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatMessage } from "../src/party/chat.js";
import { PartyLink } from "../src/party/link.js";
import { NetLog } from "../src/party/log.js";
import { initPartyChat } from "../src/ui/party-chat.js";
import { initPartyMenu } from "../src/ui/party-menu.js";

vi.mock("../src/ui/party-chat.js", () => ({
  initPartyChat: vi.fn(() => ({ setAvailable: vi.fn(), receive: vi.fn(), updateStatus: vi.fn(), reset: vi.fn() })),
}));
vi.mock("../src/ui/party-voice.js", () => ({
  initPartyVoice: () => ({ setConnected: vi.fn(), section: () => "", update: vi.fn(), meter: vi.fn() }),
}));
vi.mock("../src/party/voice.js", () => ({
  VoiceChat: class {
    open() {}
    close() {}
  },
}));
vi.mock("../src/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("../src/ui/menu.js", () => ({ toggleMenu: vi.fn() }));

class MockSocket extends EventTarget {
  static OPEN = 1;
  readyState = MockSocket.OPEN;
  send = vi.fn();
  close = vi.fn();

  constructor(url) {
    super();
    this.url = url;
  }

  message(data) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  closed(code, reason = "", wasClean = false) {
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason, wasClean }));
  }
}

describe("Watch Party heartbeat", () => {
  let link;
  let handlers;
  let log;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockSocket);
    handlers = { onOpen: vi.fn(), onClose: vi.fn(), onDisconnect: vi.fn(), onMessage: vi.fn() };
    log = new NetLog();
    link = new PartyLink(handlers, log, "ws://localhost/ws");
  });

  afterEach(() => {
    link.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function connect() {
    const joining = link.join("abc234");
    const socket = link.socket;
    socket.message('{"type":"joined","player":2,"peer":true}');
    await joining;
    return socket;
  }

  const events = (name) => log.entries.filter(({ e }) => e === name).map(({ d }) => d);

  it("keeps the initial join deadline at 30 seconds", async () => {
    const failed = expect(link.join("abc234")).rejects.toMatchObject({ type: "network" });
    vi.advanceTimersByTime(29_999);
    expect(link.socket).toBeTruthy();
    vi.advanceTimersByTime(1);
    await failed;
    expect(events("relay.timeout")).toEqual([{ connection: 1, role: "guest", phase: "join", idleMs: 30_000 }]);
  });

  it("tolerates multiple missed pongs and restarts the deadline on a delayed pong", async () => {
    const socket = await connect();
    vi.advanceTimersByTime(50_000);
    expect(socket.send).toHaveBeenCalledTimes(5);
    socket.message("pong");
    vi.advanceTimersByTime(50_000);
    expect(link.connected).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(socket.close).toHaveBeenCalledWith(4002);
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    socket.closed(4002, "", true);
    expect(events("relay.pong")).toEqual([{ connection: 1, role: "guest", ping: 1, rttMs: 40_000, outstanding: 5 }]);
    expect(events("relay.timeout")).toEqual([{ connection: 1, role: "guest", phase: "heartbeat", idleMs: 60_000 }]);
    expect(events("relay.closed")[0]).toMatchObject({
      source: "heartbeat-timeout",
      requestedCode: 4002,
      code: 4002,
      wasClean: true,
    });
  });

  it("counts relay traffic and ignores malformed or unrecognized frames", async () => {
    const socket = await connect();
    vi.advanceTimersByTime(30_000);
    socket.message('{"type":"app-data","payload":{"t":"chat","text":"Hello"}}');
    expect(handlers.onMessage).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(50_000);
    socket.message("{");
    socket.message('{"type":"unknown"}');
    socket.message('{"type":"app-data","payload":{"t":42}}');
    expect(link.connected).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(link.connected).toBe(false);
  });

  it("sends a fresh probe after waking and still closes if there is no response", async () => {
    const clock = vi.spyOn(Date, "now");
    const socket = await connect();
    clock.mockReturnValue(Date.now() + 120_000);
    vi.advanceTimersByTime(10_000);
    clock.mockRestore();
    expect(socket.send).toHaveBeenLastCalledWith("ping");
    expect(link.connected).toBe(true);
    expect(events("relay.timer-gap")).toEqual([{ connection: 1, role: "guest", gapMs: 120_000 }]);
    vi.advanceTimersByTime(59_999);
    expect(link.connected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(socket.close).toHaveBeenCalledWith(4002);
  });

  it("drops playback ticks while the socket already has buffered frames", async () => {
    const socket = await connect();
    socket.bufferedAmount = 100;
    expect(link.send({ t: "tick" })).toBe(false);
    expect(link.send({ t: "state" })).toBe(true);
    expect(socket.send).toHaveBeenCalledOnce();
    socket.bufferedAmount = 0;
    expect(link.send({ t: "tick" })).toBe(true);
    expect(events("relay.buffer")).toEqual([{ connection: 1, role: "guest", bytes: 100, trigger: "tick" }]);
  });

  it("captures a transport error's close frame after the next socket starts, without recording arbitrary text", async () => {
    const first = await connect();
    first.dispatchEvent(new Event("error"));
    const joining = link.reconnect();
    const second = link.socket;
    second.message('{"type":"joined","player":2,"peer":true}');
    await joining;
    first.closed(1006, "https://example.com/private?token=secret");
    expect(events("relay.closed")).toEqual([
      {
        connection: 1,
        role: "guest",
        source: "socket-error",
        type: "network",
        requestedCode: undefined,
        code: 1006,
        wasClean: false,
        reason: "[redacted]",
      },
    ]);
    expect(link.connected).toBe(true);
    expect(log.text()).not.toContain("secret");
    link.leave();
    second.closed(4000, "", true);
    expect(events("relay.closed").at(-1)).toMatchObject({ connection: 2, source: "leave", code: 4000, wasClean: true });
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
  });

  it("logs RTT from an isolated relay ping", async () => {
    const socket = await connect();
    vi.advanceTimersByTime(10_000);
    expect(log.entries.find(({ e }) => e === "relay.ping")).toMatchObject({
      t: expect.any(Number),
      d: { connection: 1, role: "guest", ping: 1 },
    });
    vi.advanceTimersByTime(27);
    socket.message("pong");
    expect(events("relay.pong")).toEqual([{ connection: 1, role: "guest", ping: 1, rttMs: 27, outstanding: 1 }]);
  });

  it("distinguishes a server close frame from an inactivity timeout", async () => {
    const socket = await connect();
    socket.closed(1011, "WebSocket error", true);
    expect(events("relay.closed")).toEqual([
      {
        connection: 1,
        role: "guest",
        source: "socket-close",
        type: "network",
        code: 1011,
        reason: "WebSocket error",
        wasClean: true,
      },
    ]);
    expect(events("relay.timeout")).toEqual([]);
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
  });
});

describe("Watch Party reconnect", () => {
  const peerId = "a".repeat(32);
  let sockets;
  let menu;
  let video;
  let party;
  const element = () =>
    Object.assign(new EventTarget(), {
      classList: { toggle: vi.fn() },
      append: vi.fn(),
      after: vi.fn(),
      querySelector: () => null,
    });

  function join() {
    const event = new Event("submit", { cancelable: true });
    Object.defineProperty(event, "target", { value: { elements: { code: { value: "abc234" } } } });
    menu.dispatchEvent(event);
    const socket = sockets.at(-1);
    socket.message('{"type":"joined","player":2,"peer":true}');
    return socket;
  }

  const appData = (socket, payload) => socket.message(JSON.stringify({ type: "app-data", payload }));
  const frames = (socket) =>
    socket.send.mock.calls.flatMap(([frame]) => (frame === "ping" ? [] : [JSON.parse(frame).payload]));

  function click(action) {
    const event = new Event("click");
    Object.defineProperty(event, "target", { value: { closest: () => ({ dataset: { action } }) } });
    menu.dispatchEvent(event);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    vi.stubGlobal(
      "WebSocket",
      class extends MockSocket {
        constructor(url) {
          super(url);
          sockets.push(this);
        }
      },
    );
    vi.stubGlobal("addEventListener", vi.fn());
    vi.stubGlobal("HTMLMediaElement", { HAVE_METADATA: 1, HAVE_FUTURE_DATA: 3 });
    menu = element();
    video = Object.assign(element(), {
      readyState: 1,
      duration: 100,
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      play: vi.fn(async () => {
        video.paused = false;
        video.dispatchEvent(new Event("play"));
      }),
      pause: vi.fn(() => {
        video.paused = true;
        video.dispatchEvent(new Event("pause"));
      }),
    });
    party = initPartyMenu({
      button: element(),
      startButton: element(),
      startTools: element(),
      menu,
      video,
      stage: element(),
      chatButton: element(),
      chatPanel: element(),
      micButton: element(),
      voiceMode: element(),
      isOpeningLink: () => false,
    });
  });

  afterEach(() => {
    click("leave");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("recovers a guest after four failures and cancels future attempts on leave", async () => {
    const original = join();
    const hello = { t: "hello", duration: 100, chatId: peerId, resumeAt: null };
    const text = chatMessage("Saved through the outage", "Guest");
    appData(original, hello);
    original.message('{"type":"peer-left","left":false}');
    const { sendText } = initPartyChat.mock.lastCall[0];
    expect(sendText(text)).toEqual({ id: 1, status: "Pending" });
    expect(frames(original).some((msg) => msg.t === "chat")).toBe(false);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(menu.innerHTML).toContain("Reconnecting");

    original.dispatchEvent(new Event("close"));
    for (const delay of [2000, 4000, 8000, 16000, 30000]) {
      sockets.at(-1).message('{"type":"rejected","reason":"peer-unavailable"}');
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(sockets).toHaveLength(7);
    expect(sockets.every((socket) => socket.url.href === original.url.href)).toBe(true);
    for (const time of [25, 50, 75]) {
      video.currentTime = time;
      video.dispatchEvent(new Event("seeked"));
    }
    const recovered = sockets.at(-1);
    recovered.message('{"type":"joined","player":2,"peer":true}');
    appData(recovered, hello);
    expect(menu.innerHTML).toContain("Connected.");
    const sent = frames(recovered);
    expect(sent.filter((msg) => msg.t === "chat")).toEqual([{ ...text, from: sent[0].chatId, to: peerId, seq: 1 }]);
    expect(sent.filter((msg) => msg.t === "state").map((msg) => msg.time)).toEqual([75]);
    appData(recovered, { t: "chat-ack", from: peerId, to: sent[0].chatId, seq: 1 });
    expect(initPartyChat.mock.results.at(-1).value.updateStatus).toHaveBeenCalledWith(1, "Delivered");

    recovered.dispatchEvent(new Event("close"));
    sockets.at(-1).dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(0);
    click("leave");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(8);
  });

  it("holds the opener at the player controls and reports a media failure without reconnecting", async () => {
    const socket = join();
    appData(socket, { t: "hello", duration: null, canShareVideo: true, waitForPeer: true });
    const url = "https://example.com/movie.mp4";
    const shared = party.shareVideoLink(url);
    party.setVideoSource(shared);
    video.src = url;
    video.readyState = 3;
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("canplay"));
    party.playVideo();
    expect(video.play).not.toHaveBeenCalled();

    appData(socket, { t: "hello", duration: 100, linkVersion: 2 });
    appData(socket, { t: "video-link-status", status: "ready", linkVersion: 2, round: 0 });
    expect(video.play).not.toHaveBeenCalled();
    appData(socket, { t: "video-link-status", status: "started", linkVersion: 2, round: 0 });
    await Promise.resolve();
    expect(video.paused).toBe(false);

    video.error = { code: 3 };
    video.dispatchEvent(new Event("error"));
    expect(video.paused).toBe(true);
    expect(frames(socket)).toContainEqual({ t: "video-link-status", status: "failed", linkVersion: 2, round: 0 });
    expect(socket.close).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    party.playVideo();
    expect(video.play).toHaveBeenCalledOnce();
  });
});
