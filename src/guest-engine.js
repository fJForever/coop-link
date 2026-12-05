// ST-Coop 搭档引擎（Guest · Phase 2）：
// 1. 捕获阶段拦截 #send_but / #send_textarea，禁止本地触发 AI，加密发送 GUEST_DRAFT 给房主
// 2. 完整消费 SYNC_FULL / SYNC_DELTA / SYNC_UP_TO_DATE / STREAM_CHUNK / MSG_COMMIT / MSG_PATCH (edit/delete/swipe)
// 3. 适配双人合交模式（batchQueue 状态、撤回草稿、催一下房主 POKE）与房主审批态（PENDING_APPROVAL / ACCESS_DENIED）
// 4. 严格 isSyncing 互斥锁 + saveChat()->reloadCurrentChat() 顺序 + 精准派发 st-coop:synced 事件避免二次结算冲突

import {
  COOP_MODE,
  MSG_KIND,
  PATCH_OP,
  cloneChatMessage,
  getActiveCharacterName,
  makePayload,
} from "./protocol.js";

const STREAM_PREVIEW_ID = "st-coop-stream-preview";
const POKE_COOLDOWN_MS = 5000;

export class GuestEngine {
  constructor(options) {
    this.transport = options.transport;
    this.getContext = options.getContext;
    this.getSettings = options.getSettings;
    this.onStateChange = options.onStateChange || (() => {});
    this.notify = options.notify || (() => {});
    this.onPoke = options.onPoke || (() => {});

    this.active = false;
    this.syncDepth = 0;

    this.hostPeerId = null;
    this.hostName = "";
    this.hostCharacterName = "";
    this.characterMismatch = false;
    this.mode = COOP_MODE.ALT;
    this.hostBusy = false;
    this.approvalPending = false;
    this.lastRev = 0;
    this.syncStartIdx = 0;
    this.members = [];
    this.batchQueue = [];
    this.privateChat = [];
    this.whisperSummary = [];
    this.roleBoard = null;
    this.hostCharacterProfile = null;
    this.helloSentForHostId = null;
    this.lastPokeSentAt = 0;

    this.onDocClickCapture = this.handleDocumentClickCapture.bind(this);
    this.onDocKeydownCapture = this.handleDocumentKeydownCapture.bind(this);
  }

  get isSyncing() {
    return this.syncDepth > 0;
  }

  async withSyncLock(fn) {
    this.syncDepth += 1;
    try {
      return await fn();
    } finally {
      this.syncDepth = Math.max(0, this.syncDepth - 1);
    }
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.attachSendInterceptors();
    this.emitState();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.detachSendInterceptors();
    this.removeStreamPreview();
    this.hostPeerId = null;
    this.helloSentForHostId = null;
    this.hostBusy = false;
    this.approvalPending = false;
    this.characterMismatch = false;
    this.members = [];
    this.batchQueue = [];
    this.privateChat = [];
    this.whisperSummary = [];
    this.roleBoard = null;
    this.hostCharacterProfile = null;
    this.emitState();
  }

  getMyDraft() {
    const myId = this.transport?.peerId;
    if (!myId) return null;
    return this.batchQueue.find((d) => d.peerId === myId) || null;
  }

  emitState() {
    this.onStateChange({
      role: "guest",
      mode: this.mode,
      rev: this.lastRev,
      busy: this.hostBusy,
      approvalPending: this.approvalPending,
      hostOnline: Boolean(this.hostPeerId),
      hostName: this.hostName,
      hostCharacterName: this.hostCharacterName,
      localCharacterName: getActiveCharacterName(this.getContext?.()),
      characterMismatch: this.characterMismatch,
      members: this.members,
      batchQueue: this.batchQueue,
      myDraft: this.getMyDraft(),
      privateChat: this.privateChat.slice(),
      whisperSummary: this.whisperSummary.slice(),
      roleBoard: this.roleBoard,
      hostCharacterProfile: this.hostCharacterProfile,
    });
  }

  handleJoined() {
    if (!this.active) return;
    this.helloSentForHostId = null;
    this.tryHandshakeWithHost(this.transport?.peers || []);
  }

  handlePeersChanged(peers) {
    if (!this.active) return;
    const hostPeer = (peers || []).find((p) => p.role === "host") || null;
    const nextHostId = hostPeer ? hostPeer.peerId : null;

    if (!nextHostId) {
      if (this.hostPeerId) {
        this.notify("warning", "房主暂时离线，等待房主重新连回...");
      }
      this.hostPeerId = null;
      this.helloSentForHostId = null;
      this.hostBusy = false;
      this.removeStreamPreview();
      this.emitState();
      return;
    }

    const hostChanged = nextHostId !== this.hostPeerId;
    this.hostPeerId = nextHostId;
    if (hostChanged || this.helloSentForHostId !== nextHostId) {
      this.sendHelloToHost(nextHostId, false);
    }
    this.emitState();
  }

  tryHandshakeWithHost(peers) {
    const hostPeer = (peers || []).find((p) => p.role === "host");
    if (hostPeer) {
      this.hostPeerId = hostPeer.peerId;
      this.sendHelloToHost(hostPeer.peerId, false);
    }
  }

  async requestResync(forceFull = true) {
    if (!this.active || !this.hostPeerId) {
      this.notify("warning", "房主当前不在线，无法请求同步。");
      return;
    }
    this.helloSentForHostId = null;
    await this.sendHelloToHost(this.hostPeerId, forceFull);
  }

  async sendHelloToHost(targetHostId, forceFull = false) {
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const nickname = (settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    const roleName = (settings.roleName || nickname).trim() || nickname;
    const localCount = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;

    this.helloSentForHostId = targetHostId;
    try {
      await this.transport.sendEncrypted(
        makePayload(
          MSG_KIND.HELLO,
          {
            nickname,
            roleName,
            localRev: forceFull ? 0 : this.lastRev,
            localCount,
            syncStartIdx: this.syncStartIdx,
            forceFull,
          },
          this.lastRev
        ),
        targetHostId
      );
    } catch {
      this.helloSentForHostId = null;
    }
  }

  async sendDraft(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return false;

    if (!this.hostPeerId) {
      this.notify("warning", "房主尚未在线，消息未发出。");
      return false;
    }

    if (this.approvalPending) {
      this.notify("warning", "正在等待房主审批入房，通过后才能发送台词。");
      return false;
    }

    if (this.hostBusy && this.mode === COOP_MODE.ALT) {
      this.notify("warning", "房主正在生成 AI 回复，请稍后再发送。");
      return false;
    }

    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const nickname = (settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    const roleName = (settings.roleName || nickname).trim() || nickname;

    await this.transport.sendEncrypted(
      makePayload(
        MSG_KIND.GUEST_DRAFT,
        {
          nickname,
          roleName,
          text,
          mode: this.mode,
        },
        this.lastRev
      ),
      this.hostPeerId
    );

    if (this.mode === COOP_MODE.BATCH) {
      this.notify("info", "合交草稿已提交，等待房主发送合并触发 AI。");
    }
    return true;
  }

  async cancelMyDraft() {
    if (!this.active || !this.hostPeerId) return false;
    await this.transport.sendEncrypted(
      makePayload(MSG_KIND.GUEST_CANCEL_DRAFT, {}, this.lastRev),
      this.hostPeerId
    );
    return true;
  }

  async pokeHost() {
    const now = Date.now();
    if (now - this.lastPokeSentAt < POKE_COOLDOWN_MS) {
      this.notify("info", "戳得太快啦，等几秒再催～");
      return false;
    }
    if (!this.active || !this.hostPeerId || this.approvalPending) {
      this.notify("warning", "尚未接入房主，无法催一下。");
      return false;
    }
    this.lastPokeSentAt = now;
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const roleName = (settings.roleName || settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    await this.transport.sendEncrypted(
      makePayload(
        MSG_KIND.POKE,
        { fromName: roleName, message: `搭档「${roleName}」戳了戳你，等你发下一段啦！` },
        this.lastRev
      ),
      this.hostPeerId
    );
    this.notify("info", "已戳了一下房主。");
    return true;
  }

  async sendPrivateMessage(rawText) {
    const text = String(rawText || "").trim().slice(0, 1500);
    if (!text) return false;
    if (!this.active || !this.hostPeerId || this.approvalPending) {
      this.notify("warning", "尚未接入房主，私聊未发送。");
      return false;
    }
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const fromName = (settings.roleName || settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    const entry = {
      id: `pm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromPeerId: this.transport?.peerId || "guest",
      fromRole: "guest",
      fromName,
      text,
      ts: Date.now(),
    };
    this.privateChat.push(entry);
    if (this.privateChat.length > 80) this.privateChat.splice(0, this.privateChat.length - 80);
    this.emitState();

    await this.transport.sendEncrypted(
      makePayload(MSG_KIND.PRIVATE_CHAT, { message: entry, fromName, text }, this.lastRev),
      this.hostPeerId
    );
    return true;
  }

  async sendWhisperNote(rawText, sticky = false) {
    const text = String(rawText || "").trim().slice(0, 600);
    if (!text) return false;
    if (!this.active || !this.hostPeerId || this.approvalPending) {
      this.notify("warning", "尚未接入房主，小纸条未发送。");
      return false;
    }
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const fromName = (settings.roleName || settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    await this.transport.sendEncrypted(
      makePayload(MSG_KIND.AI_WHISPER, { fromName, text, sticky: Boolean(sticky) }, this.lastRev),
      this.hostPeerId
    );
    this.notify("success", "隐藏小纸条已加密递给房主，下一轮 AI 回复时自动生效！");
    return true;
  }

  async claimRole(roleId) {
    if (!this.active || !this.hostPeerId || this.approvalPending) {
      this.notify("warning", "尚未接入房主，无法认领角色。");
      return false;
    }
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    const playerLabel = (settings.nickname || ctx?.name1 || "搭档").trim() || "搭档";
    await this.transport.sendEncrypted(
      makePayload(MSG_KIND.ROLE_CLAIM, { roleId: roleId || "", playerLabel }, this.lastRev),
      this.hostPeerId
    );
    return true;
  }

  // ───────── 收包分发 ─────────

  async handleIncomingPayload(payload, fromPeerId) {
    if (!this.active || !payload || typeof payload !== "object") return;

    switch (payload.kind) {
      case MSG_KIND.PENDING_APPROVAL:
        this.approvalPending = true;
        this.emitState();
        this.notify("info", payload.message || "正在等待房主审批入房...");
        return;

      case MSG_KIND.ACCESS_DENIED:
        this.approvalPending = false;
        this.emitState();
        this.notify("error", payload.reason || "房主拒绝了你的入房申请。");
        return;

      case MSG_KIND.WELCOME:
        this.approvalPending = false;
        this.hostPeerId = fromPeerId || this.hostPeerId;
        this.hostName = payload.hostName || "房主";
        this.mode = payload.mode || COOP_MODE.ALT;
        this.hostBusy = Boolean(payload.busy);
        this.hostCharacterName = payload.characterName || "";
        this.hostCharacterProfile = payload.characterProfile || null;
        this.members = Array.isArray(payload.members) ? payload.members : [];
        this.batchQueue = Array.isArray(payload.batchQueue) ? payload.batchQueue : [];
        if (Array.isArray(payload.privateChat)) this.privateChat = payload.privateChat.slice(-80);
        if (Array.isArray(payload.whisperSummary)) this.whisperSummary = payload.whisperSummary;
        if (payload.roleBoard !== undefined) this.roleBoard = payload.roleBoard;
        this.checkCharacterConsistency();
        this.emitState();
        return;

      case MSG_KIND.ROLE_BOARD:
        this.roleBoard = payload.roleBoard || null;
        this.emitState();
        return;

      case MSG_KIND.PRIVATE_CHAT:
        if (payload.message && payload.message.text) {
          const exists = this.privateChat.some((m) => m.id === payload.message.id);
          if (!exists) {
            this.privateChat.push(payload.message);
            if (this.privateChat.length > 80) this.privateChat.splice(0, this.privateChat.length - 80);
            this.emitState();
          }
        }
        return;

      case MSG_KIND.WHISPER_STATE:
        this.whisperSummary = Array.isArray(payload.items) ? payload.items : [];
        this.emitState();
        return;

      case MSG_KIND.MODE_CHANGE:
        this.mode = payload.mode === COOP_MODE.BATCH ? COOP_MODE.BATCH : COOP_MODE.ALT;
        if (Array.isArray(payload.batchQueue)) {
          this.batchQueue = payload.batchQueue;
        }
        this.emitState();
        this.notify(
          "info",
          this.mode === COOP_MODE.BATCH
            ? "房主已切换为「双人合交模式」，你的发言将先送入合交缓冲区。"
            : "房主已切换为「轮流模式」，你的发言将直接触发 AI。"
        );
        return;

      case MSG_KIND.BATCH_STATE:
        if (payload.mode) {
          this.mode = payload.mode === COOP_MODE.BATCH ? COOP_MODE.BATCH : COOP_MODE.ALT;
        }
        this.batchQueue = Array.isArray(payload.queue) ? payload.queue : [];
        this.emitState();
        return;

      case MSG_KIND.SYNC_FULL:
        await this.applyFullSync(payload);
        return;

      case MSG_KIND.SYNC_DELTA:
        await this.applyDeltaSync(payload);
        return;

      case MSG_KIND.SYNC_UP_TO_DATE:
        this.lastRev = Number.isInteger(payload.rev) ? payload.rev : this.lastRev;
        this.hostCharacterName = payload.characterName || this.hostCharacterName;
        this.checkCharacterConsistency();
        this.emitState();
        return;

      case MSG_KIND.STREAM_CHUNK:
        this.applyStreamChunk(payload);
        return;

      case MSG_KIND.MSG_COMMIT:
        await this.applyMessageCommit(payload);
        return;

      case MSG_KIND.MSG_PATCH:
        await this.applyMessagePatch(payload);
        return;

      case MSG_KIND.POKE:
        this.onPoke(payload);
        this.notify("info", payload.message || `房主「${payload.fromName || "房主"}」戳了戳你！`);
        return;

      case MSG_KIND.HOST_BUSY:
        this.hostBusy = Boolean(payload.busy);
        if (!this.hostBusy) {
          this.removeStreamPreview();
        }
        this.emitState();
        return;

      case MSG_KIND.ERROR_NOTICE:
        this.notify("warning", payload.message || "房主端返回错误提示。");
        return;

      default:
        return;
    }
  }

  checkCharacterConsistency() {
    const localChar = getActiveCharacterName(this.getContext?.());
    if (this.hostCharacterName && localChar && this.hostCharacterName !== localChar) {
      this.characterMismatch = true;
      this.notify(
        "warning",
        `角色卡不一致：房主当前是「${this.hostCharacterName}」，你本地是「${localChar}」。请切换同一张角色卡后点击「重新同步」。`
      );
    } else {
      this.characterMismatch = false;
    }
  }

  dispatchSyncedSignal(detail) {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      try {
        window.dispatchEvent(new CustomEvent("st-coop:synced", { detail }));
      } catch {
        // ignore
      }
    }
  }

  async applyFullSync(payload) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;

    this.lastRev = Number.isInteger(payload.rev) ? payload.rev : this.lastRev;
    this.syncStartIdx = Number.isInteger(payload.startIdx) ? payload.startIdx : 0;
    this.hostCharacterName = payload.characterName || this.hostCharacterName;
    this.checkCharacterConsistency();

    const incomingMessages = Array.isArray(payload.messages)
      ? payload.messages.map((m) => cloneChatMessage(m)).filter(Boolean)
      : [];

    await this.withSyncLock(async () => {
      this.removeStreamPreview();

      ctx.chat.length = 0;
      for (const msg of incomingMessages) {
        ctx.chat.push(msg);
      }

      this.mergeChatMetadata(ctx, payload.chatMetadata);

      // 关键顺序：先 saveChat() 落盘，再 reloadCurrentChat() 刷新 DOM 与第三方前端状态栏
      if (typeof ctx.saveChat === "function") {
        await ctx.saveChat();
      }
      if (typeof ctx.reloadCurrentChat === "function") {
        await ctx.reloadCurrentChat();
      } else if (typeof ctx.addOneMessage === "function") {
        this.clearChatDomFallback();
        for (let i = 0; i < ctx.chat.length; i++) {
          ctx.addOneMessage(ctx.chat[i], { forceId: i });
        }
      }
    });

    this.dispatchSyncedSignal({ type: "full", rev: this.lastRev });
    this.emitState();
  }

  async applyDeltaSync(payload) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;

    const events = Array.isArray(payload.events) ? payload.events : [];
    if (events.length === 0) {
      this.lastRev = Number.isInteger(payload.toRev) ? payload.toRev : this.lastRev;
      this.emitState();
      return;
    }

    let needFullFallback = false;
    await this.withSyncLock(async () => {
      this.removeStreamPreview();
      for (const ev of events) {
        const applied = this.mutateChatFromEvent(ctx, ev);
        if (!applied) {
          needFullFallback = true;
          break;
        }
      }

      if (!needFullFallback) {
        if (typeof ctx.saveChat === "function") {
          await ctx.saveChat();
        }
        if (typeof ctx.reloadCurrentChat === "function") {
          await ctx.reloadCurrentChat();
        }
      }
    });

    if (needFullFallback) {
      await this.requestResync(true);
      return;
    }

    this.lastRev = Number.isInteger(payload.toRev) ? payload.toRev : this.lastRev;
    this.dispatchSyncedSignal({ type: "delta", rev: this.lastRev, count: events.length });
    this.emitState();
  }

  mutateChatFromEvent(ctx, ev) {
    if (!ev || typeof ev !== "object") return false;

    if (ev.kind === MSG_KIND.MSG_COMMIT) {
      const localIdx = ev.msgIdx - this.syncStartIdx;
      if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx > ctx.chat.length) return false;
      const cloned = cloneChatMessage(ev.message);
      if (!cloned) return false;
      this.mergeChatMetadata(ctx, ev.chatMetadata);
      if (localIdx === ctx.chat.length) ctx.chat.push(cloned);
      else ctx.chat[localIdx] = cloned;
      return true;
    }

    if (ev.kind === MSG_KIND.MSG_PATCH) {
      const localIdx = ev.msgIdx - this.syncStartIdx;
      if (!Number.isInteger(localIdx) || localIdx < 0) return false;
      this.mergeChatMetadata(ctx, ev.chatMetadata);

      if (ev.op === PATCH_OP.DELETE) {
        const count = Number.isInteger(ev.deleteCount) && ev.deleteCount > 0 ? ev.deleteCount : 1;
        if (localIdx >= ctx.chat.length) return false;
        ctx.chat.splice(localIdx, count);
        return true;
      }

      if (ev.op === PATCH_OP.EDIT || ev.op === PATCH_OP.SWIPE) {
        if (localIdx >= ctx.chat.length) return false;
        const cloned = cloneChatMessage(ev.message);
        if (!cloned) return false;
        ctx.chat[localIdx] = cloned;
        return true;
      }
    }

    return false;
  }

  applyStreamChunk(payload) {
    if (typeof payload.text !== "string") return;
    if (typeof document === "undefined") return;

    const chatEl = document.getElementById("chat");
    if (!chatEl) return;

    const wasNearBottom =
      chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 180;

    const theme = this.getSettings?.()?.theme || "link-night";
    let previewEl = document.getElementById(STREAM_PREVIEW_ID);
    if (!previewEl) {
      previewEl = document.createElement("div");
      previewEl.id = STREAM_PREVIEW_ID;
      previewEl.className = "mes st-coop-stream-preview";

      const header = document.createElement("div");
      header.className = "st-coop-stream-header";

      const nameSpan = document.createElement("span");
      nameSpan.className = "st-coop-stream-name";

      const badge = document.createElement("span");
      badge.className = "st-coop-stream-badge";
      badge.textContent = "ST-Coop · 300ms 实时同步中";

      header.appendChild(nameSpan);
      header.appendChild(badge);

      const body = document.createElement("div");
      body.className = "mes_text st-coop-stream-body";

      const textSpan = document.createElement("span");
      textSpan.className = "st-coop-stream-text";

      const caret = document.createElement("span");
      caret.className = "stc-caret";

      body.appendChild(textSpan);
      body.appendChild(caret);

      previewEl.appendChild(header);
      previewEl.appendChild(body);
      chatEl.appendChild(previewEl);
    }

    previewEl.setAttribute("data-st-coop-theme", theme);

    const nameEl = previewEl.querySelector(".st-coop-stream-name");
    const textEl = previewEl.querySelector(".st-coop-stream-text");
    if (nameEl) {
      nameEl.textContent = payload.characterName || this.hostCharacterName || "AI";
    }
    if (textEl) {
      textEl.textContent = payload.text;
    }

    if (wasNearBottom) {
      chatEl.scrollTop = chatEl.scrollHeight;
    }
  }

  removeStreamPreview() {
    if (typeof document === "undefined") return;
    const el = document.getElementById(STREAM_PREVIEW_ID);
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }

  async applyMessageCommit(payload) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat) || !payload.message) return;

    const msgIdx = payload.msgIdx;
    if (!Number.isInteger(msgIdx) || msgIdx < 0) return;

    const localIdx = msgIdx - this.syncStartIdx;

    if (localIdx < 0 || localIdx > ctx.chat.length) {
      await this.requestResync(true);
      return;
    }

    const cloned = cloneChatMessage(payload.message);
    if (!cloned) return;

    this.lastRev = Number.isInteger(payload.rev) ? payload.rev : this.lastRev + 1;

    await this.withSyncLock(async () => {
      this.removeStreamPreview();
      this.mergeChatMetadata(ctx, payload.chatMetadata);

      const isAppend = localIdx === ctx.chat.length;
      if (isAppend) {
        ctx.chat.push(cloned);
        if (typeof ctx.addOneMessage === "function") {
          ctx.addOneMessage(cloned, { forceId: localIdx });
        }
        if (typeof ctx.saveChat === "function") {
          await ctx.saveChat();
        }
      } else {
        ctx.chat[localIdx] = cloned;
        if (typeof ctx.saveChat === "function") {
          await ctx.saveChat();
        }
        if (typeof ctx.reloadCurrentChat === "function") {
          await ctx.reloadCurrentChat();
        }
      }
    });

    this.dispatchSyncedSignal({ type: "commit", rev: this.lastRev, msgIdx: localIdx });
    this.emitState();
  }

  async applyMessagePatch(payload) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;

    let applied = false;
    await this.withSyncLock(async () => {
      this.removeStreamPreview();
      applied = this.mutateChatFromEvent(ctx, payload);
      if (applied) {
        if (typeof ctx.saveChat === "function") {
          await ctx.saveChat();
        }
        if (typeof ctx.reloadCurrentChat === "function") {
          await ctx.reloadCurrentChat();
        }
      }
    });

    if (!applied) {
      await this.requestResync(true);
      return;
    }

    this.lastRev = Number.isInteger(payload.rev) ? payload.rev : this.lastRev + 1;
    this.dispatchSyncedSignal({ type: "patch", op: payload.op, rev: this.lastRev, msgIdx: payload.msgIdx });
    this.emitState();
  }

  mergeChatMetadata(ctx, incomingMetadata) {
    if (!incomingMetadata || typeof incomingMetadata !== "object") return;
    const target = ctx.chatMetadata ?? ctx.chat_metadata;
    if (target && typeof target === "object") {
      Object.assign(target, incomingMetadata);
    }
  }

  clearChatDomFallback() {
    if (typeof document === "undefined") return;
    const chatEl = document.getElementById("chat");
    if (chatEl) {
      chatEl.innerHTML = "";
    }
  }

  attachSendInterceptors() {
    if (typeof document === "undefined") return;
    document.addEventListener("click", this.onDocClickCapture, true);
    document.addEventListener("keydown", this.onDocKeydownCapture, true);
  }

  detachSendInterceptors() {
    if (typeof document === "undefined") return;
    document.removeEventListener("click", this.onDocClickCapture, true);
    document.removeEventListener("keydown", this.onDocKeydownCapture, true);
  }

  handleDocumentClickCapture(event) {
    if (!this.active) return;
    const sendBtn = event.target?.closest?.("#send_but");
    if (!sendBtn) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    this.interceptAndSubmitFromTextarea();
  }

  handleDocumentKeydownCapture(event) {
    if (!this.active) return;
    if (event.target?.id !== "send_textarea") return;
    if (event.key !== "Enter") return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    this.interceptAndSubmitFromTextarea();
  }

  interceptAndSubmitFromTextarea() {
    if (typeof document === "undefined") return;
    const textarea = document.getElementById("send_textarea");
    if (!textarea) return;

    const text = textarea.value.trim();
    if (!text) return;

    if (!this.hostPeerId) {
      this.notify("warning", "房主尚未在线，消息未发送。");
      return;
    }
    if (this.approvalPending) {
      this.notify("warning", "正在等待房主审批入房，通过后才能发送台词。");
      return;
    }
    if (this.hostBusy && this.mode === COOP_MODE.ALT) {
      this.notify("warning", "房主正在生成 AI 回复，请稍后再发送。");
      return;
    }

    textarea.value = "";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    this.sendDraft(text).catch((err) => {
      if (!textarea.value) {
        textarea.value = text;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
      this.notify("error", `发送台词失败：${err?.message || err}`);
    });
  }
}
