import { noLog } from "./log.js";

export const MAX_TEXT = 500;
export const MAX_NAME = 24;
export const REACTIONS = ["👍", "😂", "😮", "😢", "❤️", "🔥"];

export const cleanName = (name) =>
  typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME) : "";

export function chatMessage(text, name) {
  const clean = typeof text === "string" ? text.trim().slice(0, MAX_TEXT) : "";
  return clean ? { t: "chat", text: clean, name: cleanName(name) } : null;
}

export function reactionMessage(emoji, name) {
  return REACTIONS.includes(emoji) ? { t: "react", emoji, name: cleanName(name) } : null;
}

/** Validates a partner's chat or reaction message; anything else (sync traffic, junk) gives null. */
export function readChat(msg) {
  if (msg?.t === "chat") {
    const valid = chatMessage(msg.text, msg.name);
    return valid && { kind: "text", text: valid.text, name: valid.name };
  }
  if (msg?.t === "react") {
    const valid = reactionMessage(msg.emoji, msg.name);
    return valid && { kind: "react", emoji: valid.emoji, name: valid.name };
  }
  return null;
}

export const MAX_PENDING_CHAT = 100;
const validChatId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const makeChatId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Keeps text tied to the same partner across reconnects. Acks refer to the current sender's sequence. */
export class ChatDelivery {
  constructor({ send, receive, updateStatus, log = noLog, now = () => performance.now() }) {
    this.send = send;
    this.show = receive;
    this.updateStatus = updateStatus;
    this.log = log;
    this.now = now;
    this.pending = new Map();
    this.reset();
  }

  reset() {
    this.id = makeChatId();
    this.nextMessage = 0;
    this.partner = undefined;
    this.lastReceived = 0;
    this.disconnect();
    this.pending.clear();
  }

  disconnect() {
    this.ready = false;
  }

  forgetPartner() {
    for (const id of this.pending.keys()) this.updateStatus(id, "Not delivered");
    this.pending.clear();
    this.partner = undefined;
    this.lastReceived = 0;
  }

  connect(id) {
    if (this.ready) return;
    const partner = validChatId(id) ? id : null;
    if (!partner || (this.partner !== undefined && this.partner !== partner)) this.forgetPartner();
    this.partner = partner;
    this.ready = true;
    if (!partner) return;
    for (const pending of this.pending.values()) pending.sent = false;
    this.flush();
  }

  sendText(msg) {
    if (this.ready && this.partner === null) {
      return this.send(msg) ? { status: "Unconfirmed" } : null;
    }
    if (this.pending.size >= MAX_PENDING_CHAT) return null;
    const seq = ++this.nextMessage;
    this.pending.set(seq, { msg, sent: false, queuedAt: this.now(), attempts: 0 });
    if (this.ready) this.flush();
    return { id: seq, status: "Pending" };
  }

  flush() {
    // Send in order so the receiver can track a single high-water mark.
    for (const [seq, pending] of this.pending) {
      if (pending.sent) continue;
      if (!this.send({ ...pending.msg, seq, from: this.id, to: this.partner })) break;
      pending.sent = true;
      pending.sentAt = this.now();
      pending.attempts++;
    }
  }

  receive(msg) {
    const incoming = readChat(msg);
    if (msg.t !== "chat-ack" && !incoming) return false;
    if (msg.t === "react" || (msg.t === "chat" && msg.seq === undefined)) {
      this.show(incoming);
      return true;
    }
    const { seq } = msg;
    if (
      !this.ready ||
      !this.partner ||
      msg.from !== this.partner ||
      msg.to !== this.id ||
      !Number.isSafeInteger(seq) ||
      seq < 1
    )
      return true;
    if (msg.t === "chat-ack") {
      const pending = this.pending.get(seq);
      if (pending) {
        this.pending.delete(seq);
        const now = this.now();
        this.log.add("chat.ack", {
          seq,
          deliveryMs: Math.round(now - pending.queuedAt),
          sinceSendMs: pending.sentAt === undefined ? undefined : Math.round(now - pending.sentAt),
          attempts: pending.attempts,
        });
        this.updateStatus(seq, "Delivered");
      }
      return true;
    }
    if (seq > this.lastReceived) {
      this.show(incoming);
      this.lastReceived = seq;
    }
    this.send({ t: "chat-ack", seq, from: this.id, to: this.partner });
    return true;
  }
}
