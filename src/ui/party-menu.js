import { ChatDelivery } from "../party/chat.js";
import { parseCode } from "../party/code.js";
import { PartyLink, describeError } from "../party/link.js";
import { NetLog, recordAppVersion, watchNetwork } from "../party/log.js";
import { FREE_RELAY, activeRelay, customIceServer, readRelays } from "../party/net.js";
import { SyncSession } from "../party/sync.js";
import { VoiceChat } from "../party/voice.js";
import { escapeHtml, formatTime } from "./format.js";
import { icon } from "./icons.js";
import { toggleMenu } from "./menu.js";
import { initPartyChat } from "./party-chat.js";
import { initPartyVoice } from "./party-voice.js";
import { load, save } from "./storage.js";
import { toast } from "./toast.js";

const ICE_KEY = "partyIce";
const RELAYS_KEY = "partyRelays";
const VOICE_RELAY_KEY = "partyVoiceRelay";
const LOG_KEY = "partyLog";
const SLOW_MS = 8000;
const REJOIN_GAP_MS = 2000;
const MAX_REJOIN_GAP_MS = 30000;
const RECOVERY_COOLDOWN_MS = 30000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PEER_HEALTH_LABEL = {
  verifying: "Verifying partner connection",
  connected: "Connected",
  slow: "Slow connection",
  unresponsive: "Partner unresponsive",
};
const SHARED_VIDEO_LABEL = {
  waiting: "Waiting for both viewers to start the shared link.",
  buffering: "Paused while the shared video buffers.",
  blocked: "Press Play to start the shared video.",
  playing: "",
};

const formatCode = (code) => `${code.slice(0, 3)} ${code.slice(3)}`;

function validVoiceSignal(msg) {
  if (msg.t === "rtc-request") return true;
  if (typeof msg.id !== "string") return false;
  if (msg.t === "rtc-offer" || msg.t === "rtc-answer") return typeof msg.sdp === "string";
  if (msg.t === "rtc-ice") return typeof msg.candidate?.candidate === "string";
  return msg.t === "rtc-stop";
}

export function initPartyMenu({
  button,
  startButton,
  startTools,
  menu,
  video,
  stage,
  chatButton,
  chatPanel,
  micButton,
  voiceMode,
  onDuck,
  onVideoLink,
  isOpeningLink,
}) {
  const media = {
    get ready() {
      return (
        !isOpeningLink() &&
        (!sharedSource || (sharedSource === session?.sharedVideo && !sharedSource.failed)) &&
        video.readyState >= HTMLMediaElement.HAVE_METADATA &&
        Number.isFinite(video.duration)
      );
    },
    get seeking() {
      return video.seeking;
    },
    get time() {
      return video.currentTime;
    },
    get duration() {
      return video.duration;
    },
    get playing() {
      return !video.paused;
    },
    get rate() {
      return video.playbackRate;
    },
    play: () => video.play(),
    pause: () => video.pause(),
    seek: (time) => (video.currentTime = time),
    setRate: (rate) => (video.playbackRate = rate),
  };

  const state = { status: "idle", role: null, error: "", lastCode: "", slow: false };
  let onStartScreen = true;
  let session = null;
  let reconnectAttempt;
  let recoveredAt = -Infinity;
  let pendingGreeting = null;
  let paired = false;
  let resumeAt = null;
  let sharedSource = null;
  let sharedStatus = "";
  const relays = readRelays(load(RELAYS_KEY, null), load(ICE_KEY, null));
  const ice = () => activeRelay(relays);
  const saveRelays = () => save(RELAYS_KEY, relays);
  let netOpen = load(VOICE_RELAY_KEY, false) === true || relays.active !== FREE_RELAY;
  let diagnosticsOpen = false;
  const log = new NetLog({
    load: () => load(LOG_KEY, []),
    save: (entries) => save(LOG_KEY, entries),
    saveDelayMs: 1000,
  });
  recordAppVersion(log);
  watchNetwork(log);

  /** Starts a log section for one attempt, with what's known about this browser and network. */
  const logStart = (event, data) =>
    log.add(event, {
      ...data,
      online: navigator.onLine,
      net: navigator.connection?.effectiveType,
      relay: ice()?.name ?? "free",
      relayUrls: customIceServer(ice())?.urls,
      ua: navigator.userAgent,
    });

  const link = new PartyLink(
    {
      onOpen() {
        const rejoined = paired || state.status === "reconnecting";
        reconnectAttempt = null;
        endSession();
        paired = true;
        pendingGreeting = rejoined ? "Reconnected." : "Partner connected.";
        startSession();
        voiceUi.setConnected(true);
        voice.open(link, { leader: state.role === "host" });
        set({ status: "connected", error: "" });
      },
      onPeerRestart() {
        // The partner replaced its socket without leaving. Both sessions restart from a fresh hello,
        // so the new connection can become ready instead of waiting on a hello that never comes.
        if (!paired || !session) return;
        log.add("partner.restarted", { role: state.role });
        stopSession();
        delivery.disconnect();
        startSession();
        set({ status: "connected", error: "" });
      },
      onMessage(msg) {
        if (msg.t.startsWith("rtc-")) {
          if (validVoiceSignal(msg)) session?.recordPeerActivity();
          return voice.receiveSignal(msg);
        }
        if (msg.t === "hello") delivery.connect(msg.chatId);
        if (delivery.receive(msg)) {
          // Delivery also consumes chat envelopes addressed to a different participant.
          const addressed =
            delivery.ready &&
            delivery.partner &&
            msg.from === delivery.partner &&
            msg.to === delivery.id &&
            Number.isSafeInteger(msg.seq) &&
            msg.seq >= 1;
          if (addressed || msg.t === "react" || (msg.t === "chat" && msg.seq === undefined)) {
            session?.recordPeerActivity();
          }
        } else if (session) {
          const wasReady = session.ready;
          session.receive(msg);
          if (session.ready && !session.resumeFromGuest) resumeAt = null;
          if (session.ready !== wasReady) render();
        }
      },
      onVoice(packet) {
        session?.recordPeerActivity();
        voice.receiveVoice(packet);
      },
      onClose({ left }) {
        log.add("partner.lost", { left, role: state.role });
        endSession();
        if (left) {
          delivery.forgetPartner();
          paired = false;
          resumeAt = null;
        }
        // The host keeps its code (and the chat so far) so the partner can rejoin.
        if (state.role === "host") {
          toast(left ? "Your partner left." : "Lost your partner. Waiting for them to reconnect…");
          return set({ status: "waiting" });
        }
        if (!left) {
          toast("Lost your partner. Waiting for them to reconnect…");
          set({ status: "reconnecting" });
          return;
        }
        toast("Your partner left.");
        stopWithError("Your partner left.");
      },
      onDisconnect() {
        endSession();
        void rejoin();
      },
    },
    log,
  );
  link.voiceRelay = load(VOICE_RELAY_KEY, false) === true;

  const voice = new VoiceChat({
    onChange: () => voiceUi.update(),
    onLevel: (db) => voiceUi.meter(db),
    onDuck,
    onError: (err) => toast(err.message, { type: "error", duration: 6000 }),
    getIce: ice,
    log,
  });
  const playerActions = voiceMode.parentElement;
  startTools.append(chatButton, micButton, voiceMode);
  startTools.after(chatPanel);
  const voiceUi = initPartyVoice({ voice, button: micButton, modeSwitch: voiceMode, stage, startTools, menu });

  const chat = initPartyChat({
    stage,
    button: chatButton,
    panel: chatPanel,
    sendText: (msg) => (paired ? delivery.sendText(msg) : null),
    sendReaction: (msg) => link.send(msg),
  });
  const delivery = new ChatDelivery({
    send: (msg) => link.send(msg),
    receive: chat.receive,
    updateStatus: chat.updateStatus,
    log,
  });

  const endSession = () => {
    stopSession();
    delivery.disconnect();
    voice.close();
    voiceUi.setConnected(false);
  };

  const stopSession = () => {
    session?.stop();
    session = null;
  };

  function startSession() {
    session = new SyncSession({
      media,
      leader: state.role === "host",
      chatId: delivery.id,
      resumeAt,
      log,
      send: (msg) => link.send(msg),
      onVideoLink,
      onSharedVideo(status, reason) {
        if (status === "blocked" && !session?.sharedVideo) {
          toast("Your partner pressed play. Press Play to join in.", { duration: 6000 });
          return;
        }
        sharedStatus =
          status === "failed" ? `${reason} Open the link again to retry.` : (reason ?? SHARED_VIDEO_LABEL[status]);
        if (status === "waiting" || status === "blocked" || status === "failed") {
          toast(sharedStatus, { type: status === "failed" ? "error" : "info", duration: 6000 });
        }
        render();
      },
      onPeerHealth: updatePeerHealth,
      onStats: () => updatePeerHealth(),
      onMismatch: (local, remote) =>
        toast(
          `Your videos have different lengths (${formatTime(local)} here, ${formatTime(remote)} for your partner). Make sure you both opened the same version.`,
          { type: "error", duration: 8000 },
        ),
    });
    session.start();
  }

  for (const ev of ["play", "pause", "seeked", "ratechange"]) {
    video.addEventListener(ev, () => {
      if (ev === "play" && (sharedSource || session?.sharedVideo) && !session?.allowsSharedPlayback(sharedSource)) {
        video.pause();
        return;
      }
      if (
        ev === "pause" &&
        sharedSource &&
        sharedSource === session?.sharedVideo &&
        !sharedSource.active &&
        !sharedSource.failed &&
        !sharedSource.localBlocked &&
        (sharedSource.starting || sharedSource.localStarted)
      ) {
        session.failSharedVideo("Shared playback was stopped before both viewers started.");
      }
      if (paired && !link.connected && media.ready) resumeAt = Date.now();
      session?.localChange(ev);
    });
  }
  video.addEventListener("canplay", () => {
    if (sharedSource && video.src === sharedSource.url) session?.sharedMediaReady(sharedSource);
  });
  video.addEventListener("error", () => {
    if (sharedSource && sharedSource === session?.sharedVideo && video.error) {
      session.failSharedVideo("This device couldn't load the shared link.");
    }
  });
  video.addEventListener("waiting", () => {
    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) session?.sharedMediaWaiting(sharedSource);
  });
  video.addEventListener("loadedmetadata", () => {
    if (!session) return;
    session.mediaLoaded();
    render();
  });
  video.addEventListener("emptied", () => {
    if (!session) return;
    session.mediaUnloaded();
    render();
  });
  addEventListener("pagehide", (event) => {
    if (!event.persisted) stopWithError();
    log.flush();
  });

  const set = (patch) => {
    Object.assign(state, patch);
    render();
  };

  const busy = (patch) => {
    set({ status: "busy", error: "", slow: false, ...patch });
    setTimeout(() => state.status === "busy" && set({ slow: true }), SLOW_MS);
  };

  async function host() {
    busy({ role: "host" });
    logStart("--- host");
    try {
      await link.host();
      if (state.status === "busy") set({ status: "waiting" });
    } catch (err) {
      link.leave();
      set({ status: "idle", role: null, error: describeError(err) });
    }
  }

  async function join(input) {
    const code = parseCode(input);
    if (!code) return set({ error: "Codes are 6 letters and numbers, like abc 234." });
    busy({ role: "guest", lastCode: code });
    logStart("--- join");
    try {
      await link.join(code);
    } catch (err) {
      link.leave();
      set({ status: "idle", role: null, error: describeError(err) });
    }
  }

  async function rejoin() {
    const attempt = (reconnectAttempt = {});
    set({ status: "reconnecting" });
    toast("Connection lost. Reconnecting…");
    let delay = REJOIN_GAP_MS;
    for (let count = 1; reconnectAttempt === attempt; count++) {
      logStart("--- rejoin", { try: count });
      try {
        await link.reconnect();
        if (reconnectAttempt === attempt) {
          reconnectAttempt = null;
          if (state.role === "host" && !link.connected) set({ status: "waiting" });
        }
        return;
      } catch (err) {
        if (reconnectAttempt !== attempt) return;
        if (err.type === "room-full" || err.type === "bad-room") {
          return stopWithError(`Lost the connection to your partner. ${describeError(err)}`);
        }
      }
      await wait(delay);
      delay = Math.min(delay * 2, MAX_REJOIN_GAP_MS);
    }
  }

  /**
   * The relay can stay online while the partner is unreachable. Reopen the socket so both browsers and the room
   * rebuild their presence, instead of waiting forever on a session that will never answer.
   */
  function recoverPartner() {
    const now = Date.now();
    if (reconnectAttempt || state.status !== "connected" || now - recoveredAt < RECOVERY_COOLDOWN_MS) return;
    recoveredAt = now;
    log.add("peer.recovery", { role: state.role, latencyMs: Math.round(session?.latency ?? 0) });
    void rejoin();
  }

  function stopWithError(error = "") {
    reconnectAttempt = null;
    pendingGreeting = null;
    paired = false;
    resumeAt = null;
    endSession();
    delivery.reset();
    chat.reset();
    link.leave();
    set({ status: "idle", role: null, error });
  }

  function connectedMessage() {
    if (sharedStatus) return escapeHtml(sharedStatus);
    if (!media.ready) return "Open your copy of the video.";
    if (!session?.ready) return "Waiting for your partner to open a video.";
    return "Play, pause and seeking are shared. Chat with the chat button, talk with the mic button.";
  }

  function peerHealthLabel() {
    const health = session?.peerHealth ?? "verifying";
    const latency = session?.latency ? ` · ${Math.round(session.latency)} ms` : "";
    return `${PEER_HEALTH_LABEL[health]}${health === "connected" ? latency : ""}`;
  }

  function updatePeerHealth(health = session?.peerHealth) {
    const label = peerHealthLabel();
    const status = menu.querySelector("[data-peer-health]");
    if (status) status.textContent = `${label}.`;
    button.title = `Watch together · ${label.toLowerCase()}`;
    if (health === "unresponsive") recoverPartner();
    else if (health === "connected" && pendingGreeting) {
      // The relay only proves someone occupies the other seat; wait for the partner to answer first.
      toast(pendingGreeting, { type: "success" });
      pendingGreeting = null;
    }
  }

  function render() {
    const { status, error } = state;
    const code = link.code ? `<div class="party-code" title="Code">${formatCode(link.code)}</div>` : "";
    const note = (text) => `<p class="menu-note">${text}</p>`;
    const action = (name, iconName, label) =>
      `<button class="menu-item menu-action" data-action="${name}"><span class="menu-check">${icon(iconName)}</span><span class="menu-label">${label}</span></button>`;
    const logControls = `
      <p class="menu-note party-log-note">Connection timing and status for troubleshooting.</p>
      <div class="party-log">
        <button class="btn" type="button" data-action="log-copy">Copy log</button>
        <button class="btn" type="button" data-action="log-save">Download</button>
        <button class="btn" type="button" data-action="log-clear">Clear</button>
      </div>`;

    let body;
    if (status === "busy")
      body = note(state.slow ? "Still connecting… On a slow network this can take up to 30 seconds." : "Connecting…");
    else if (status === "reconnecting")
      body = `${note("Connection lost. Reconnecting…")}<div class="menu-sep"></div>${action("leave", "x", "Leave")}`;
    else if (status === "waiting")
      body = `${code}${action("copy", "copy", "Copy code")}${note("Send this code to your partner. Waiting for them to join…")}<div class="menu-sep"></div>${action("leave", "x", "Stop")}`;
    else if (status === "connected")
      body = `${note(`<span class="party-dot"></span>Relay online. <span role="status" aria-label="Partner connection" data-peer-health>${peerHealthLabel()}.</span>`)}${note(connectedMessage())}${note("When you play a video from a link, the link opens for both viewers.")}${state.role === "host" ? code : ""}${voiceUi.section()}<div class="menu-sep"></div>${action("leave", "x", "Leave")}`;
    else
      body = `${note("Watch in sync with someone on another device. You each open your own copy of the same video; only play, pause, seeking, chat and voice are shared.")}
        ${action("host", "users", "Create a code")}
        <div class="menu-sep"></div>
        <form class="party-join">
          <input name="code" placeholder="Partner's code" value="${escapeHtml(state.lastCode)}" maxlength="12" autocomplete="off" spellcheck="false" aria-label="Partner's code" />
          <button class="btn btn-primary" type="submit">Join</button>
        </form>
        ${error ? `<p class="menu-note menu-error">${escapeHtml(error)}</p>` : ""}
        <details class="party-net"${netOpen ? " open" : ""}>
          <summary>Network settings</summary>
          <select name="voice-transport" aria-label="Voice connection">
            <option value="webrtc"${link.voiceRelay ? "" : " selected"}>WebRTC (default)</option>
            <option value="cloudflare"${link.voiceRelay ? " selected" : ""}>Cloudflare voice relay</option>
          </select>
          ${
            link.voiceRelay
              ? note(
                  "Both viewers must choose Cloudflare voice relay before joining. Mic audio passes through Cloudflare.",
                )
              : `${note("You can add a TURN server to help WebRTC connect on restricted networks.")}${relayFields()}`
          }
          ${logControls}
        </details>`;

    if (status !== "idle")
      body += `<details class="party-net party-diagnostics"${diagnosticsOpen ? " open" : ""}><summary>Connection log</summary>${logControls}</details>`;
    menu.innerHTML = `${onStartScreen ? "" : '<div class="menu-title">Watch together</div>'}${body}`;
    chat.setAvailable(paired);
    startTools.hidden = !paired;
    button.classList.toggle("on", status === "connected");
    button.title = status === "connected" ? `Watch together · ${peerHealthLabel().toLowerCase()}` : "Watch together";
  }

  function relayFields() {
    const relay = ice();
    const option = (value, label) =>
      `<option value="${escapeHtml(value)}"${value === relays.active ? " selected" : ""}>${escapeHtml(label)}</option>`;
    const select = `<select name="relay" aria-label="Relay server">
      ${option(FREE_RELAY, "Default voice connection (STUN)")}
      ${relays.list.map((r) => option(r.id, r.name || "Unnamed relay")).join("")}
      <option value="new">Add a relay…</option>
    </select>`;
    if (!relay) return select;
    return `${select}
      <input name="name" placeholder="Name" value="${escapeHtml(relay.name)}" autocomplete="off" aria-label="Relay name" />
      <input name="urls" placeholder="turns:relay.example.com:443 turn:relay.example.com:80" value="${escapeHtml(relay.urls)}" autocomplete="off" spellcheck="false" aria-label="Relay server URLs, separated by spaces" />
      <input name="username" placeholder="Username" value="${escapeHtml(relay.username)}" autocomplete="off" aria-label="Relay username" />
      <input name="credential" type="password" placeholder="Password" value="${escapeHtml(relay.credential)}" autocomplete="off" aria-label="Relay password" />
      <button class="btn party-relay-delete" type="button" data-action="relay-delete">Delete this relay</button>`;
  }

  menu.addEventListener(
    "toggle",
    (e) => {
      if (e.target.matches?.(".party-diagnostics")) diagnosticsOpen = e.target.open;
      else if (e.target.matches?.(".party-net")) netOpen = e.target.open;
    },
    true,
  );
  menu.addEventListener("input", (e) => {
    const field = e.target.closest(".party-net input");
    const relay = ice();
    if (!field || !relay) return;
    relay[field.name] = field.name === "name" ? field.value : field.value.trim();
    saveRelays();
    if (field.name === "name") {
      const option = menu.querySelector(`.party-net option[value="${CSS.escape(relay.id)}"]`);
      if (option) option.textContent = relay.name || "Unnamed relay";
    }
  });
  menu.addEventListener("change", (e) => {
    const select = e.target.closest(".party-net select");
    if (!select) return;
    if (select.name === "voice-transport") {
      link.voiceRelay = select.value === "cloudflare";
      save(VOICE_RELAY_KEY, link.voiceRelay);
      render();
      menu.querySelector('[name="voice-transport"]').focus();
      return;
    }
    if (select.value === "new") {
      const relay = {
        id: `r${Date.now().toString(36)}`,
        name: `Relay ${relays.list.length + 1}`,
        urls: "",
        username: "",
        credential: "",
      };
      relays.list.push(relay);
      relays.active = relay.id;
    } else relays.active = select.value;
    saveRelays();
    set({ error: "" });
  });
  menu.addEventListener("submit", (e) => {
    e.preventDefault();
    join(e.target.elements.code.value);
  });
  menu.addEventListener("click", (e) => {
    const t = e.target.closest("[data-action]");
    if (!t) return;
    if (t.dataset.action === "host") host();
    else if (t.dataset.action === "leave") stopWithError();
    else if (t.dataset.action === "relay-delete") {
      relays.list = relays.list.filter((r) => r.id !== relays.active);
      relays.active = FREE_RELAY;
      saveRelays();
      render();
    } else if (t.dataset.action === "log-copy")
      navigator.clipboard
        ?.writeText(log.text())
        .then(() => toast("Log copied", { type: "success" }))
        .catch(() => toast("Couldn't copy. Use Download instead.", { type: "error" }));
    else if (t.dataset.action === "log-save") downloadLog();
    else if (t.dataset.action === "log-clear") {
      log.clear();
      recordAppVersion(log);
      toast("Log cleared");
    } else if (t.dataset.action === "copy")
      navigator.clipboard
        ?.writeText(link.code)
        .then(() => toast("Code copied", { type: "success" }))
        .catch(() => toast("Couldn't copy. Select the code and copy it by hand.", { type: "error" }));
  });

  function downloadLog() {
    const url = URL.createObjectURL(new Blob([`${log.text()}\n`], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), {
      href: url,
      download: `cuebox-connection-log-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.txt`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  button.onclick = () => {
    toggleMenu(button, menu);
    if (!menu.hidden) menu.querySelector("input")?.focus();
  };
  startButton.onclick = () => {
    menu.hidden = !menu.hidden;
    startButton.setAttribute("aria-expanded", String(!menu.hidden));
  };
  render();

  return {
    shareVideoLink(url) {
      if (session) return session.shareVideoLink(url) ?? null;
      return paired ? null : undefined;
    },
    setVideoSource(shared) {
      sharedSource = shared;
      if (!shared) {
        session?.clearSharedVideo();
        sharedStatus = "";
      }
    },
    playVideo() {
      if (sharedSource || session?.sharedVideo) return session?.requestSharedPlay(sharedSource);
      return video.play().catch(() => {});
    },
    showPlayer() {
      if (!onStartScreen) return;
      onStartScreen = false;
      menu.hidden = true;
      menu.classList.remove("start-party-menu");
      button.before(micButton, chatButton);
      playerActions.append(voiceMode);
      stage.append(menu, chatPanel);
      voiceUi.showPlayer();
      render();
    },
  };
}
