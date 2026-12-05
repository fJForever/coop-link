// ST-Coop WSS 加密传输层：裸 ping/pong 零唤醒心跳、自动重连、64KB 分片透明重组

import { encryptJson, decryptJson, randomToken } from "./crypto.js";
import { CHUNK_WRAPPER_KEY, MAX_CHUNK_PLAIN_BYTES, splitUtf8Chunks, utf8ByteLength } from "./protocol.js";

export const TRANSPORT_STATUS = Object.freeze({
  DISCONNECTED: "disconnected",
  CONNECTING: "connecting",
  CONNECTED: "connected",
  RECONNECTING: "reconnecting",
  ERROR: "error",
});

const FATAL_SERVER_ERRORS = new Set(["HOST_EXISTS", "ROOM_FULL", "INVALID_ROOM_ID"]);

// 分片重组上限（防持口令者发大量永不完成的分组把内存撑爆）
const MAX_CHUNK_PIECES = 256;
const MAX_CHUNK_BUFFERS = 8; // 同时在重组的分组数
const MAX_CHUNK_BUFFER_CHARS = 12 * 1024 * 1024; // 单个分组累计字符数
const MAX_CHUNK_TOTAL_CHARS = 24 * 1024 * 1024; // 所有分组合计字符数

export function normalizeRelayBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("中转服务器地址不能为空。");
  }
  let candidate = trimmed;
  if (!/^[a-zA-Z]+:\/\//.test(candidate)) {
    candidate = /^127\.0\.0\.1|^localhost/i.test(candidate)
      ? `ws://${candidate}`
      : `wss://${candidate}`;
  }
  const parsed = new URL(candidate);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`不支持的协议：${parsed.protocol}`);
  }
  // 去掉误填的 /ws/... 后缀和尾部斜杠
  let pathname = parsed.pathname.replace(/\/ws\/.*$/, "").replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function relayToHttpBaseUrl(rawUrl) {
  const wsBase = normalizeRelayBaseUrl(rawUrl);
  return wsBase.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}

export function relayToHealthUrl(rawUrl) {
  return `${relayToHttpBaseUrl(rawUrl)}/health`;
}

export function isLocalRelayUrl(rawUrl) {
  try {
    const http = relayToHttpBaseUrl(rawUrl);
    const host = new URL(http).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host.startsWith("192.168.") || host.startsWith("10.");
  } catch {
    return false;
  }
}

/**
 * 四维联机节点体检：HTTP /health 延迟、真实 WSS 握手、手机伴侣页静态托管、浏览器 E2EE 能力。
 */
export async function probeRelayDiagnostics(rawUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? 6500;
  const WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
  const e2eeOk = Boolean(globalThis.crypto?.subtle && globalThis.crypto?.getRandomValues);

  let wsBase = "";
  let httpBase = "";
  try {
    wsBase = normalizeRelayBaseUrl(rawUrl);
    httpBase = relayToHttpBaseUrl(rawUrl);
  } catch (err) {
    return {
      ok: false,
      wsBase: "",
      httpBase: "",
      httpOk: false,
      wsOk: false,
      companionOk: false,
      e2eeOk,
      latencyMs: null,
      wsMs: null,
      version: "",
      service: "",
      summary: `地址格式无效：${err?.message || err}`,
      diagnosis: "请填写有效域名或地址，例如 coop.yourdomain.com 或 ws://127.0.0.1:8787。",
    };
  }

  let httpOk = false;
  let companionOk = false;
  let latencyMs = null;
  let version = "";
  let service = "";
  let httpError = "";

  try {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const t0 = performance.now();
    const res = await fetch(`${httpBase}/health`, {
      method: "GET",
      signal: controller?.signal,
    });
    if (timer) clearTimeout(timer);
    latencyMs = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.ok) throw new Error("健康检查返回值异常");
    httpOk = true;
    companionOk = Boolean(data.companion);
    version = String(data.version || "0.3.0");
    service = String(data.service || "st-coop-relay");
  } catch (err) {
    httpError = err?.name === "AbortError" ? "请求超时" : (err?.message || String(err));
  }

  let wsOk = false;
  let wsMs = null;
  let wsError = "";
  if (httpOk && typeof WebSocketImpl === "function") {
    wsOk = await new Promise((resolve) => {
      const t0 = performance.now();
      let settled = false;
      let sock = null;
      const done = (ok, errMsg = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && errMsg) wsError = errMsg;
        if (ok) wsMs = Math.round(performance.now() - t0);
        try {
          sock?.close(1000, "diag-done");
        } catch {
          // ignore
        }
        resolve(ok);
      };
      const timer = setTimeout(() => done(false, "WSS 握手超时"), timeoutMs);
      try {
        sock = new WebSocketImpl(`${wsBase}/ws/probe_diag_0001`);
        sock.addEventListener("open", () => {
          try {
            sock.send(JSON.stringify({ t: "join", peerId: "g_diag", role: "guest" }));
          } catch {
            done(true);
          }
        });
        sock.addEventListener("message", () => done(true));
        sock.addEventListener("error", () => done(false, "WebSocket 握手失败"));
        sock.addEventListener("close", (ev) => {
          if (!settled) done(false, ev?.reason || `连接关闭 (${ev?.code || 0})`);
        });
      } catch (err) {
        done(false, err?.message || "无法创建 WebSocket");
      }
    });
  }

  const ok = httpOk && wsOk && e2eeOk;
  let diagnosis = "";
  const isWorkersDev = /\.workers\.dev$/i.test(new URL(httpBase).hostname);
  const pageIsHttps = typeof window !== "undefined" && window.location?.protocol === "https:";

  if (!httpOk) {
    if (isWorkersDev) {
      diagnosis = "国内网络直连 *.workers.dev 经常被阻断：请开代理测试，或点下方部署向导绑定个人自定义域名。";
    } else if (pageIsHttps && wsBase.startsWith("ws://") && !isLocalRelayUrl(wsBase)) {
      diagnosis = "当前页面是 HTTPS，浏览器禁止连明文 ws://，请改用 wss:// 公网地址。";
    } else {
      diagnosis = `无法访问 ${httpBase}/health（${httpError}）。请确认已部署 Worker 或本地已运行 npm.cmd run dev。`;
    }
  } else if (!wsOk) {
    diagnosis = `HTTP 已通，但 WebSocket 握手失败（${wsError || "被拦截"}）。请确认域名开启了 WebSockets 且使用 wss://。`;
  } else if (!e2eeOk) {
    diagnosis = "中转连通正常，但当前页面缺少 Web Crypto API（请用 localhost 或 HTTPS 访问酒馆）。";
  }

  const summary = ok
    ? `全项通过 · HTTP ${latencyMs}ms · WSS ${wsMs}ms · ${service} v${version}`
    : httpOk
      ? `HTTP ${latencyMs}ms，但 ${!wsOk ? "WSS 握手未通" : "浏览器缺少 E2EE 支持"}`
      : `连接失败：${httpError}`;

  return {
    ok,
    wsBase,
    httpBase,
    httpOk,
    wsOk,
    companionOk,
    e2eeOk,
    latencyMs,
    wsMs,
    version,
    service,
    summary,
    diagnosis,
  };
}

export class CoopTransport {
  constructor(options) {
    this.relayUrl = normalizeRelayBaseUrl(options.relayUrl);
    this.roomId = options.roomId;
    this.key = options.key;
    this.peerId = options.peerId;
    this.role = options.role; // "host" | "guest"

    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.heartbeatMs = options.heartbeatMs ?? 25_000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 55_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
    this.chunkTtlMs = options.chunkTtlMs ?? 30_000;

    this.callbacks = {
      onStatus: options.onStatus || (() => {}),
      onJoined: options.onJoined || (() => {}),
      onPeers: options.onPeers || (() => {}),
      onPayload: options.onPayload || (() => {}),
      onError: options.onError || (() => {}),
      onDecryptError: options.onDecryptError || (() => {}),
      onKicked: options.onKicked || (() => {}),
    };

    this.ws = null;
    this.status = TRANSPORT_STATUS.DISCONNECTED;
    this.joined = false;
    this.peers = [];
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.lastActivityAt = 0;
    this.chunkBuffers = new Map();
    this.sendQueue = Promise.resolve();
    // 收帧串行：每帧解密是异步的，并发解密可能乱序完成；串起来保证上层按中转转发的顺序拿到包
    this.recvQueue = Promise.resolve();
  }

  get wsEndpoint() {
    // 严格只把 roomId 放进路径，绝不携带 passphrase
    return `${this.relayUrl}/ws/${encodeURIComponent(this.roomId)}`;
  }

  connect() {
    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.openSocket(false);
  }

  disconnect(reason = "Client disconnected") {
    this.intentionalClose = true;
    this.joined = false;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    this.chunkBuffers.clear();

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, reason);
      } catch {
        // ignore
      }
    }
    this.peers = [];
    this.setStatus(TRANSPORT_STATUS.DISCONNECTED, reason);
  }

  openSocket(isReconnect) {
    this.clearHeartbeatTimer();
    if (this.ws) {
      try {
        this.ws.close(1000, "Reopening");
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.joined = false;
    this.setStatus(
      isReconnect ? TRANSPORT_STATUS.RECONNECTING : TRANSPORT_STATUS.CONNECTING,
      isReconnect ? `第 ${this.reconnectAttempts} 次重连中...` : "正在连接中转服务器..."
    );

    let sock;
    try {
      sock = new this.WebSocketImpl(this.wsEndpoint);
    } catch (err) {
      this.callbacks.onError("CONNECT_FAILED", err?.message || "无法建立 WebSocket 连接");
      this.scheduleReconnect();
      return;
    }

    this.ws = sock;

    sock.addEventListener("open", () => {
      if (this.ws !== sock) return;
      this.reconnectAttempts = 0;
      this.lastActivityAt = Date.now();
      this.startHeartbeat();
      // 发送入房握手（仅声明临时 peerId 与角色，无明文隐私）
      this.sendRaw(JSON.stringify({
        t: "join",
        peerId: this.peerId,
        role: this.role,
      }));
    });

    sock.addEventListener("message", (event) => {
      if (this.ws !== sock) return;
      this.lastActivityAt = Date.now();
      const data = event.data;
      this.recvQueue = this.recvQueue
        .then(() => this.handleRawMessage(data))
        .catch((err) => {
          this.callbacks.onError("MESSAGE_HANDLE_ERROR", err?.message || String(err));
        });
    });

    sock.addEventListener("error", () => {
      if (this.ws !== sock) return;
      // close 事件会紧接着触发重连，这里只记录日志态不重复调度
    });

    sock.addEventListener("close", (event) => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.joined = false;
      this.clearHeartbeatTimer();

      if (this.intentionalClose) {
        this.setStatus(TRANSPORT_STATUS.DISCONNECTED, "已断开联机");
        return;
      }

      const detail = event?.reason || `连接关闭 (code ${event?.code ?? 0})`;
      this.scheduleReconnect(detail);
    });
  }

  setStatus(nextStatus, detail = "") {
    this.status = nextStatus;
    this.callbacks.onStatus(nextStatus, detail);
  }

  startHeartbeat() {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      const idleMs = Date.now() - this.lastActivityAt;
      if (idleMs > this.pongTimeoutMs) {
        try {
          this.ws.close(4000, "Heartbeat timeout");
        } catch {
          // ignore
        }
        return;
      }
      // 裸 "ping" 触发 Cloudflare DO 自动休眠应答 "pong"，零计算消耗
      this.sendRaw("ping");
      this.gcChunkBuffers();
    }, this.heartbeatMs);
  }

  clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  scheduleReconnect(reason = "") {
    if (this.intentionalClose) return;
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const baseDelay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts - 1),
      this.reconnectMaxMs
    );
    const jitter = Math.floor(Math.random() * 400);
    const delay = baseDelay + jitter;

    this.setStatus(
      TRANSPORT_STATUS.RECONNECTING,
      `${reason ? `${reason}，` : ""}${(delay / 1000).toFixed(1)}s 后重连...`
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionalClose) {
        this.openSocket(true);
      }
    }, delay);
  }

  sendRaw(text) {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("WebSocket 未就绪，无法发送消息。");
    }
    this.ws.send(text);
  }

  /**
   * 仅房主可用：通知中转 DO 立即断开指定 peerId 连接并刷新成员列表。
   */
  sendKick(targetPeerId, reason = "已被房主移出房间") {
    if (!this.ws || this.ws.readyState !== 1 || !this.joined) {
      throw new Error("尚未连接并加入联机房间。");
    }
    this.sendRaw(JSON.stringify({
      t: "kick",
      targetPeerId,
      reason,
    }));
  }

  /**
   * 端到端加密并发送业务负载；超过 44KB 明文自动透明分片（每片 <= 64KB 密文帧）。
   * 通过串行队列保障分片与消息严格有序。
   */
  sendEncrypted(payload, to = "all") {
    const task = this.sendQueue.then(async () => {
      if (!this.ws || this.ws.readyState !== 1 || !this.joined) {
        throw new Error("尚未连接并加入联机房间。");
      }

      const serialized = JSON.stringify(payload);
      if (utf8ByteLength(serialized) <= MAX_CHUNK_PLAIN_BYTES) {
        const { iv, ct } = await encryptJson(this.key, payload);
        this.sendRaw(JSON.stringify({
          t: "cipher",
          from: this.peerId,
          to,
          iv,
          ct,
        }));
        return;
      }

      // 大负载自动按 UTF-8 边界分片，每片独立随机 IV 加密
      const pieces = splitUtf8Chunks(serialized, MAX_CHUNK_PLAIN_BYTES);
      const chunkId = randomToken(8);
      for (let idx = 0; idx < pieces.length; idx++) {
        const wrapper = {
          [CHUNK_WRAPPER_KEY]: {
            id: chunkId,
            idx,
            total: pieces.length,
            data: pieces[idx],
          },
        };
        const { iv, ct } = await encryptJson(this.key, wrapper);
        this.sendRaw(JSON.stringify({
          t: "cipher",
          from: this.peerId,
          to,
          iv,
          ct,
        }));
      }
    });

    // 防止单次失败阻断后续队列
    this.sendQueue = task.catch(() => {});
    return task;
  }

  async handleRawMessage(rawData) {
    if (typeof rawData !== "string") return;
    if (rawData === "pong") return;
    if (rawData === "ping") {
      try {
        this.sendRaw("pong");
      } catch {
        // ignore
      }
      return;
    }

    let frame;
    try {
      frame = JSON.parse(rawData);
    } catch {
      return;
    }

    switch (frame.t) {
      case "joined":
        this.joined = true;
        this.setStatus(TRANSPORT_STATUS.CONNECTED, "已加密接入房间");
        this.callbacks.onJoined(frame);
        return;

      case "peer_list":
        if (Array.isArray(frame.peers)) {
          this.peers = frame.peers;
          this.callbacks.onPeers(this.peers);
        }
        return;

      case "error":
        this.callbacks.onError(frame.code || "RELAY_ERROR", frame.message || "中转服务器返回错误", frame);
        if (FATAL_SERVER_ERRORS.has(frame.code)) {
          this.intentionalClose = true;
          this.setStatus(TRANSPORT_STATUS.ERROR, frame.message || frame.code);
          try {
            this.ws?.close(1000, frame.code);
          } catch {
            // ignore
          }
        }
        return;

      case "kicked":
        this.intentionalClose = true;
        this.joined = false;
        this.clearReconnectTimer();
        this.clearHeartbeatTimer();
        this.setStatus(TRANSPORT_STATUS.DISCONNECTED, frame.reason || "已被房主移出房间");
        this.callbacks.onKicked(frame.reason || "已被房主移出房间");
        try {
          this.ws?.close(1000, "Kicked");
        } catch {
          // ignore
        }
        return;

      case "cipher":
        await this.handleCipherFrame(frame);
        return;

      default:
        return;
    }
  }

  async handleCipherFrame(frame) {
    let decrypted;
    try {
      decrypted = await decryptJson(this.key, frame);
    } catch (err) {
      this.callbacks.onDecryptError(frame.from || "unknown", err);
      return;
    }

    if (decrypted && typeof decrypted === "object" && decrypted[CHUNK_WRAPPER_KEY]) {
      const assembled = this.receiveChunk(frame.from || "unknown", decrypted[CHUNK_WRAPPER_KEY]);
      if (assembled !== null) {
        this.callbacks.onPayload(assembled, frame.from || "unknown");
      }
      return;
    }

    this.callbacks.onPayload(decrypted, frame.from || "unknown");
  }

  receiveChunk(from, chunkMeta) {
    // 每收一片顺手清过期分组（原来只在 25 秒心跳里清）
    this.gcChunkBuffers();

    const { id, idx, total, data } = chunkMeta || {};
    if (
      typeof id !== "string" ||
      id.length > 64 ||
      !Number.isInteger(idx) ||
      !Number.isInteger(total) ||
      total < 1 ||
      idx < 0 ||
      idx >= total ||
      total > MAX_CHUNK_PIECES ||
      typeof data !== "string" ||
      // 发送端按 UTF-8 字节 <= MAX_CHUNK_PLAIN_BYTES 切片，而字符串长度（UTF-16 码元）永远 <= UTF-8 字节数
      data.length > MAX_CHUNK_PLAIN_BYTES
    ) {
      return null;
    }

    const bufKey = `${from}:${id}`;
    let entry = this.chunkBuffers.get(bufKey);
    if (!entry) {
      // 分组数到上限：挤掉最久没动静的那个（正常传输是连续发片，总在最新的几个里）
      while (this.chunkBuffers.size >= MAX_CHUNK_BUFFERS && this.evictStalestChunkBuffer(null)) {
        // keep evicting
      }
      entry = {
        total,
        received: 0,
        chars: 0,
        parts: new Array(total),
        updatedAt: Date.now(),
      };
      this.chunkBuffers.set(bufKey, entry);
    } else if (entry.total !== total) {
      // total 必须与首片一致（idx 已按本片 total 校验过，两者一致即落在首片声明的范围内）
      return null;
    }

    if (entry.parts[idx] === undefined) {
      entry.parts[idx] = data;
      entry.received += 1;
      entry.chars += data.length;
      if (entry.chars > MAX_CHUNK_BUFFER_CHARS) {
        this.chunkBuffers.delete(bufKey);
        return null;
      }
      // 全部分组合计超预算：从最久没动静的别的分组开始删
      while (this.getChunkBufferedChars() > MAX_CHUNK_TOTAL_CHARS && this.evictStalestChunkBuffer(bufKey)) {
        // keep evicting
      }
    }
    entry.updatedAt = Date.now();

    if (entry.received < entry.total) {
      return null;
    }

    this.chunkBuffers.delete(bufKey);
    const fullJson = entry.parts.join("");
    try {
      return JSON.parse(fullJson);
    } catch {
      this.callbacks.onError("CHUNK_PARSE_ERROR", "分片重组后 JSON 解析失败。");
      return null;
    }
  }

  gcChunkBuffers() {
    const now = Date.now();
    for (const [k, entry] of this.chunkBuffers.entries()) {
      if (now - entry.updatedAt > this.chunkTtlMs) {
        this.chunkBuffers.delete(k);
      }
    }
  }

  getChunkBufferedChars() {
    let sum = 0;
    for (const entry of this.chunkBuffers.values()) sum += entry.chars || 0;
    return sum;
  }

  evictStalestChunkBuffer(exceptKey) {
    let stalestKey = null;
    let stalestAt = Infinity;
    for (const [k, entry] of this.chunkBuffers.entries()) {
      if (k === exceptKey) continue;
      if (entry.updatedAt < stalestAt) {
        stalestAt = entry.updatedAt;
        stalestKey = k;
      }
    }
    if (stalestKey === null) return false;
    this.chunkBuffers.delete(stalestKey);
    return true;
  }
}
