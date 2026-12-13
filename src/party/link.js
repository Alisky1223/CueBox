import { makeCode } from "./code.js";
import { diagnosticCloseReason, noLog } from "./log.js";
import { isVoicePacket, VOICE_PACKET_BYTES } from "./voice-packet.js";

const JOIN_TIMEOUT_MS = 30000;
const PING_MS = 10000;
const DEAD_TIMEOUT_MS = 60000;
const MAX_PENDING_PINGS = 12;
const BUFFER_SAMPLE_MS = 1000;
const LARGE_BUFFER_BYTES = 16 * 1024;
// Ticks are tiny and stale quickly, so only drop them once the socket is genuinely behind.
const TICK_DROP_BYTES = 4 * 1024;
const REJECT_REASONS = ["room-full", "peer-unavailable", "bad-room"];
const LEFT = 4000;
const LOCAL_RELAY_URL = "ws://127.0.0.1:8787/ws";
const RELAY_URL =
  import.meta.env?.VITE_PARTY_RELAY_URL?.trim() ||
  "wss://cuebox-watch-together.alirezaasadi3saleazzanjan.workers.dev/ws";

const MESSAGES = {
  "room-full": "This code is already in use.",
  "peer-unavailable": "No one is waiting with that code. Check it and try again.",
  "bad-room": "Enter a valid CueBox room code.",
  network: "Can't reach the Watch together relay. Check your internet connection.",
  "local-relay-offline": "Can't reach the local Watch together relay on port 8787. Start it and try again.",
  cancelled: "Connection cancelled.",
};

const linkError = (type) => Object.assign(new Error(MESSAGES[type] ?? MESSAGES.network), { type });

export function describeError(err) {
  return MESSAGES[err?.type] ?? err?.message ?? "Connection failed.";
}

const makeToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** One WebSocket per participant. A session starts when both seats are occupied. */
export class PartyLink {
  constructor(handlers, log = noLog, endpoint = RELAY_URL) {
    this.handlers = handlers;
    this.log = log;
    this.endpoint = endpoint;
    this.socket = null;
    this.connectionId = 0;
    this.code = null;
    this.role = null;
    this.token = null;
    this.retiring = null;
    this.peer = false;
    this.voiceRelay = false;
    this.supportsVoiceRelay = false;
    this.peerVoiceRelay = false;
  }

  get connected() {
    return this.peer && this.socket?.readyState === WebSocket.OPEN;
  }

  async host() {
    this.token = makeToken();
    for (let attempt = 0; ; attempt++) {
      try {
        const code = makeCode();
        await this.connect(code, "host");
        return code;
      } catch (err) {
        if (err.type !== "room-full" || attempt >= 2) throw err;
      }
    }
  }

  async join(code) {
    this.token = makeToken();
    await this.connect(code, "guest");
  }

  reconnect() {
    return this.connect(this.code, this.role);
  }

  connect(code, role) {
    const url = new URL(this.endpoint);
    url.searchParams.set("room", code);
    url.searchParams.set("role", role);
    url.searchParams.set("token", this.token);
    if (this.voiceRelay) url.searchParams.set("voice", "relay");

    this.code = code;
    this.role = role;
    // A new socket has to confirm the partner again; without this a reconnect with a still-present peer never
    // reports onOpen, and the menu stays stuck on "Reconnecting".
    this.peer = false;
    const previous = this.socket;
    const socket = (this.socket = new WebSocket(url));
    this.retiring = previous && previous !== socket ? previous : null;
    const connection = ++this.connectionId;
    this.lastBufferSampleAt = -Infinity;
    const diagnostic = (event, data) => this.log.add(event, { connection, role, ...data });
    socket.binaryType = "arraybuffer";
    this.supportsVoiceRelay = this.peerVoiceRelay = false;
    const networkError = this.endpoint === LOCAL_RELAY_URL ? "local-relay-offline" : "network";
    diagnostic("relay.connecting");

    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const pendingPings = [];
      let pingCount = 0;
      let canMatchPongs = true;
      let joined = false;
      let pinger;
      let lastReceivedAt;
      let lastTickAt;
      let closure;
      // A replaced socket must not outlive the connection that superseded it, or the room can keep routing
      // to a connection this client no longer listens to.
      const releasePrevious = () => {
        const old = this.retiring;
        this.retiring = null;
        if (old && old.readyState === WebSocket.OPEN) old.close(4001, "Reconnected");
      };
      const received = () => {
        lastReceivedAt = performance.now();
      };
      const closing = (source, type, requestedCode) => {
        const safeType = source === "rejected" && !REJECT_REASONS.includes(type) ? "rejected" : type;
        closure = { source, type: safeType, requestedCode };
        if (source !== "socket-close") diagnostic("relay.closing", closure);
      };
      const stop = (type, source, code) => {
        clearTimeout(timeout);
        clearInterval(pinger);
        if (this.socket !== socket) return;
        releasePrevious();
        closing(source, type, code);
        this.socket = null;
        this.peer = false;
        this.cancel = null;
        socket.close(code);
        if (joined) this.handlers.onDisconnect();
        else reject(linkError(type));
      };

      const timeout = setTimeout(() => {
        diagnostic("relay.timeout", {
          phase: "join",
          idleMs: Math.round(performance.now() - (lastReceivedAt ?? startedAt)),
        });
        stop(networkError, "join-timeout");
      }, JOIN_TIMEOUT_MS);
      this.cancel = () => {
        clearTimeout(timeout);
        clearInterval(pinger);
        closing("leave", "cancelled", LEFT);
        reject(linkError("cancelled"));
      };

      socket.addEventListener("close", ({ code, reason, wasClean }) => {
        diagnostic("relay.closed", {
          ...(closure ?? { source: "socket-close", type: networkError }),
          code,
          reason: diagnosticCloseReason(reason ?? ""),
          wasClean,
        });
        stop(networkError, "socket-close");
      });
      socket.addEventListener("error", () => stop(networkError, "socket-error"));
      socket.addEventListener("message", ({ data }) => {
        if (this.socket !== socket) return;
        if (typeof data !== "string") {
          if (this.relayVoiceReady && isVoicePacket(data)) {
            received();
            this.handlers.onVoice?.(data);
          }
          return;
        }
        if (data === "pong") {
          received();
          const outstanding = pendingPings.length;
          const ping = pendingPings.shift();
          diagnostic("relay.pong", {
            ping: ping?.number,
            rttMs: ping && Math.round(lastReceivedAt - ping.at),
            outstanding,
          });
          return;
        }
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          return;
        }

        if (!joined) {
          if (event?.type === "rejected") return stop(event.reason, "rejected");
          if (event?.type !== "joined" || event.player !== (role === "host" ? 1 : 2)) return;
          joined = true;
          this.supportsVoiceRelay = event.voiceRelay === true;
          this.peerVoiceRelay = event.peerVoiceRelay === true;
          clearTimeout(timeout);
          diagnostic("relay.joined", { player: event.player });
          received();
          lastTickAt = Date.now();
          pinger = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            const tickAt = Date.now();
            // Wall time also catches system sleep on clocks that pause performance.now().
            const gapMs = tickAt - lastTickAt;
            const suspended = gapMs > 2 * PING_MS;
            lastTickAt = tickAt;
            if (suspended) {
              diagnostic("relay.timer-gap", { gapMs });
              received();
            }
            const idleMs = performance.now() - lastReceivedAt;
            if (idleMs >= DEAD_TIMEOUT_MS) {
              diagnostic("relay.timeout", { phase: "heartbeat", idleMs: Math.round(idleMs) });
              return stop(networkError, "heartbeat-timeout", 4002);
            }
            this.sampleBuffer("ping");
            const at = performance.now();
            try {
              socket.send("ping");
            } catch {
              return stop(networkError, "send-error", 4002);
            }
            const number = ++pingCount;
            if (canMatchPongs && pendingPings.length >= MAX_PENDING_PINGS) {
              // Plain pongs arrive in order but carry no ID. Beyond the cap, leave RTT unknown.
              pendingPings.length = 0;
              canMatchPongs = false;
            }
            if (canMatchPongs) pendingPings.push({ number, at });
            diagnostic("relay.ping", { ping: number });
          }, PING_MS);
          releasePrevious();
          resolve();
          if (event.peer === true) this.setPeer(true);
          return;
        }

        if (event?.type === "peer-joined") {
          received();
          this.peerVoiceRelay = event.peerVoiceRelay === true;
          // A partner that was already present has replaced its socket, not re-joined the room. It needs a
          // fresh session on this side too, or neither side receives the hello that makes playback ready.
          if (this.peer) this.handlers.onPeerRestart?.();
          else this.setPeer(true);
        } else if (event?.type === "peer-left") {
          received();
          this.peerVoiceRelay = false;
          this.setPeer(false, event.left === true);
        } else if (event?.type === "app-data" && this.connected && typeof event.payload?.t === "string") {
          received();
          this.handlers.onMessage(event.payload);
        }
      });
    });
  }

  setPeer(present, left = false) {
    if (this.peer === present) return;
    this.peer = present;
    if (present) this.handlers.onOpen();
    else this.handlers.onClose({ left });
  }

  send(msg) {
    if (!this.connected) return false;
    if (msg.t === "tick" && this.socket.bufferedAmount >= TICK_DROP_BYTES) {
      this.sampleBuffer("tick");
      return false;
    }
    if (this.socket.bufferedAmount >= LARGE_BUFFER_BYTES) this.sampleBuffer("send");
    try {
      this.socket.send(JSON.stringify({ type: "app-data", payload: msg }));
      return true;
    } catch {
      return false;
    }
  }

  sampleBuffer(trigger) {
    const bytes = this.socket?.bufferedAmount;
    const now = performance.now();
    if (!(bytes > 0) || now - this.lastBufferSampleAt < BUFFER_SAMPLE_MS) return;
    this.lastBufferSampleAt = now;
    this.log.add("relay.buffer", { connection: this.connectionId, role: this.role, bytes, trigger });
  }

  get relayVoiceReady() {
    return this.connected && this.supportsVoiceRelay && this.voiceRelay && this.peerVoiceRelay;
  }

  sendVoice(packet) {
    if (this.relayVoiceReady && this.socket.bufferedAmount < 4 * VOICE_PACKET_BYTES && isVoicePacket(packet)) {
      this.socket.send(packet);
    }
  }

  leave() {
    const socket = this.socket;
    const retiring = this.retiring;
    this.socket = this.code = this.role = this.token = this.retiring = null;
    this.peer = false;
    this.cancel?.();
    this.cancel = null;
    // A superseded socket still holds a seat at the relay; leaving must release both.
    if (retiring && retiring.readyState === WebSocket.OPEN) retiring.close(LEFT);
    socket?.close(LEFT);
  }
}
