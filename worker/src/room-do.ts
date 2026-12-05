import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

type PeerRole = "host" | "guest" | "unknown";

interface PeerAttachment {
  peerId: string;
  role: PeerRole;
  joined: boolean;
  joinedAt: number;
}

interface JoinEnvelope {
  t: "join";
  peerId: string;
  role: "host" | "guest";
}

interface CipherEnvelope {
  t: "cipher";
  from?: string;
  to?: string;
  iv: string;
  ct: string;
}

interface KickEnvelope {
  t: "kick";
  targetPeerId: string;
  reason?: string;
}

const PEER_ID_RE = /^[A-Za-z0-9_-]{4,48}$/;
const DEFAULT_MAX_PEERS = 6;
const DEFAULT_MAX_FRAME_BYTES = 512 * 1024; // 512 KB

export class CoopRoomDO extends DurableObject<Env> {
  private readonly textEncoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 裸字符串 ping/pong 由边缘节点自动响应，完全不唤醒 DO，不消耗计算与请求配额
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private get maxPeers(): number {
    const parsed = Number.parseInt(this.env.MAX_PEERS_PER_ROOM ?? "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PEERS;
  }

  private get maxFrameBytes(): number {
    const parsed = Number.parseInt(this.env.MAX_FRAME_BYTES ?? "", 10);
    return Number.isFinite(parsed) && parsed >= 65536 ? parsed : DEFAULT_MAX_FRAME_BYTES;
  }

  async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const activeSockets = this.ctx.getWebSockets();
    if (activeSockets.length >= this.maxPeers) {
      return new Response(
        JSON.stringify({ ok: false, error: "ROOM_FULL", maxPeers: this.maxPeers }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // 必须使用 Hibernation API：ctx.acceptWebSocket(server)
    this.ctx.acceptWebSocket(server);

    const initialAttachment: PeerAttachment = {
      peerId: `tmp_${crypto.randomUUID().slice(0, 8)}`,
      role: "unknown",
      joined: false,
      joinedAt: Date.now(),
    };
    server.serializeAttachment(initialAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      this.sendJson(ws, { t: "error", code: "BINARY_UNSUPPORTED", message: "Only UTF-8 text frames are supported." });
      return;
    }

    if (message === "ping") {
      ws.send("pong");
      return;
    }

    const byteLength = this.textEncoder.encode(message).byteLength;
    if (byteLength > this.maxFrameBytes) {
      this.sendJson(ws, {
        t: "error",
        code: "FRAME_TOO_LARGE",
        message: `Frame size (${byteLength}B) exceeds limit (${this.maxFrameBytes}B).`,
      });
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(message);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Not an object");
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      this.sendJson(ws, { t: "error", code: "INVALID_JSON", message: "Malformed JSON frame." });
      return;
    }

    switch (parsed.t) {
      case "join":
        this.handleJoin(ws, parsed as unknown as JoinEnvelope);
        return;
      case "cipher":
        this.handleCipher(ws, parsed as unknown as CipherEnvelope);
        return;
      case "kick":
        this.handleKick(ws, parsed as unknown as KickEnvelope);
        return;
      case "ping":
        this.sendJson(ws, { t: "pong", ts: Date.now() });
        return;
      default:
        this.sendJson(ws, { t: "error", code: "UNKNOWN_TYPE", message: "Unsupported envelope type." });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code || 1000, reason || "Closed");
    } catch {
      // ignore already closed
    }
    this.broadcastPeerList(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
    this.broadcastPeerList(ws);
  }

  private getAttachment(ws: WebSocket): PeerAttachment {
    const att = ws.deserializeAttachment() as PeerAttachment | null;
    if (att && typeof att.peerId === "string") {
      return att;
    }
    return {
      peerId: "unknown",
      role: "unknown",
      joined: false,
      joinedAt: 0,
    };
  }

  private handleJoin(ws: WebSocket, msg: JoinEnvelope): void {
    const peerId = typeof msg.peerId === "string" ? msg.peerId.trim() : "";
    const role = msg.role === "host" || msg.role === "guest" ? msg.role : null;

    if (!PEER_ID_RE.test(peerId) || !role) {
      this.sendJson(ws, {
        t: "error",
        code: "INVALID_JOIN",
        message: "Join requires valid peerId (4-48 chars) and role ('host' | 'guest').",
      });
      return;
    }

    const sockets = this.ctx.getWebSockets();
    for (const other of sockets) {
      if (other === ws) continue;
      const otherAtt = this.getAttachment(other);

      // 相同 peerId 断线重连：关闭旧僵尸连接
      if (otherAtt.joined && otherAtt.peerId === peerId) {
        try {
          other.close(1000, "Replaced by reconnection");
        } catch {
          // ignore
        }
        continue;
      }

      // 同一房间仅允许一个活跃房主（同 peerId 重连已在上面放行）
      if (role === "host" && otherAtt.joined && otherAtt.role === "host") {
        this.sendJson(ws, {
          t: "error",
          code: "HOST_EXISTS",
          message: "Room already has an active host.",
        });
        return;
      }
    }

    const nextAtt: PeerAttachment = {
      peerId,
      role,
      joined: true,
      joinedAt: Date.now(),
    };
    ws.serializeAttachment(nextAtt);

    this.sendJson(ws, {
      t: "joined",
      peerId: nextAtt.peerId,
      role: nextAtt.role,
    });
    this.broadcastPeerList();
  }

  private handleCipher(ws: WebSocket, msg: CipherEnvelope): void {
    const senderAtt = this.getAttachment(ws);
    if (!senderAtt.joined) {
      this.sendJson(ws, {
        t: "error",
        code: "NOT_JOINED",
        message: "Must complete 'join' handshake before sending cipher frames.",
      });
      return;
    }

    if (typeof msg.iv !== "string" || typeof msg.ct !== "string" || !msg.iv || !msg.ct) {
      this.sendJson(ws, {
        t: "error",
        code: "INVALID_CIPHER",
        message: "Cipher frame requires non-empty string 'iv' and 'ct'.",
      });
      return;
    }

    const target = typeof msg.to === "string" && msg.to.trim() ? msg.to.trim() : "all";

    // 盲转发：强制覆盖 from 为服务端认证的 peerId，绝不解析或落盘密文
    const outbound = JSON.stringify({
      t: "cipher",
      from: senderAtt.peerId,
      to: target,
      iv: msg.iv,
      ct: msg.ct,
    });

    const sockets = this.ctx.getWebSockets();
    let delivered = 0;

    for (const peerWs of sockets) {
      if (peerWs === ws) continue;
      const peerAtt = this.getAttachment(peerWs);
      if (!peerAtt.joined) continue;

      if (target === "all" || peerAtt.peerId === target) {
        try {
          peerWs.send(outbound);
          delivered++;
        } catch {
          // ignore dead socket; webSocketClose/Error will clean it up
        }
      }
    }

    if (target !== "all" && delivered === 0) {
      this.sendJson(ws, {
        t: "error",
        code: "PEER_NOT_FOUND",
        to: target,
        message: "Target peer is not connected.",
      });
    }
  }

  private handleKick(ws: WebSocket, msg: KickEnvelope): void {
    const senderAtt = this.getAttachment(ws);
    if (!senderAtt.joined || senderAtt.role !== "host") {
      this.sendJson(ws, {
        t: "error",
        code: "FORBIDDEN",
        message: "Only the room host can kick peers.",
      });
      return;
    }

    const targetId = typeof msg.targetPeerId === "string" ? msg.targetPeerId.trim() : "";
    if (!targetId || targetId === senderAtt.peerId) {
      this.sendJson(ws, {
        t: "error",
        code: "INVALID_TARGET",
        message: "Invalid kick target peerId.",
      });
      return;
    }

    const reason =
      typeof msg.reason === "string" && msg.reason.trim()
        ? msg.reason.trim().slice(0, 80)
        : "Kicked by host";

    let kickedWs: WebSocket | null = null;
    for (const peerWs of this.ctx.getWebSockets()) {
      if (peerWs === ws) continue;
      const peerAtt = this.getAttachment(peerWs);
      if (peerAtt.joined && peerAtt.peerId === targetId) {
        kickedWs = peerWs;
        this.sendJson(peerWs, { t: "kicked", reason });
        try {
          peerWs.close(4003, reason);
        } catch {
          // ignore
        }
        break;
      }
    }

    if (!kickedWs) {
      this.sendJson(ws, {
        t: "error",
        code: "PEER_NOT_FOUND",
        to: targetId,
        message: "Target peer is not connected.",
      });
      return;
    }

    this.broadcastPeerList(kickedWs);
  }

  private broadcastPeerList(excludeWs?: WebSocket): void {
    const sockets = this.ctx.getWebSockets();
    const peers: Array<{ peerId: string; role: PeerRole; joinedAt: number }> = [];

    for (const s of sockets) {
      if (s === excludeWs) continue;
      const att = this.getAttachment(s);
      if (!att.joined) continue;
      peers.push({
        peerId: att.peerId,
        role: att.role,
        joinedAt: att.joinedAt,
      });
    }

    const frame = JSON.stringify({ t: "peer_list", peers });
    for (const s of sockets) {
      if (s === excludeWs) continue;
      const att = this.getAttachment(s);
      if (!att.joined) continue;
      try {
        s.send(frame);
      } catch {
        // ignore
      }
    }
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore
    }
  }
}
