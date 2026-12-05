// ST-Coop 搭档引擎（Guest · Phase 2）：
// 1. 捕获阶段拦截 #send_but / #send_textarea，禁止本地触发 AI，加密发送 GUEST_DRAFT 给房主
// 2. 完整消费 SYNC_FULL / SYNC_DELTA / SYNC_UP_TO_DATE / STREAM_CHUNK / MSG_COMMIT / MSG_PATCH (edit/delete/swipe)
// 3. 适配双人合交模式（batchQueue 状态、撤回草稿、催一下房主 POKE）与房主审批态（PENDING_APPROVAL / ACCESS_DENIED）
// 4. 严格 isSyncing 互斥锁 + saveChat()->reloadCurrentChat() 顺序 + 精准派发 st-coop:synced 事件避免二次结算冲突

import {
  COOP_MODE,
  MSG_KIND,
  PATCH_OP,
  SHARED_CHAT_METADATA_KEYS,
  cloneChatMessage,
  getActiveCharacterName,
  makePayload,
} from "./protocol.js";

const STREAM_PREVIEW_ID = "st-coop-stream-preview";
const POKE_COOLDOWN_MS = 5000;
// 搭档端「联机专用聊天」：按 roomId 记在 sessionStorage，刷新页面重进同一房间时可复用
const BOUND_CHAT_SESSION_KEY = "st_coop_guest_chat_v1";
// 会触发本地 AI 生成的按钮：重新生成 / 继续 / 代拟
const LOCAL_GEN_SELECTORS = "#option_regenerate, #option_continue, #mes_continue, #mes_impersonate, #option_impersonate";
const LOCAL_GEN_NOTICE_COOLDOWN_MS = 3000;
const UNSAFE_META_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// 深拷贝房主发来的 chat_metadata 值：只留纯数据，跳过 __proto__ / constructor / prototype，防原型污染
function sanitizeMetaValue(value, depth = 0) {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object" || depth > 32) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const cleaned = sanitizeMetaValue(item, depth + 1);
      return cleaned === undefined ? null : cleaned;
    });
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_META_KEYS.has(key)) continue;
    const cleaned = sanitizeMetaValue(value[key], depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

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
    this.lastLocalGenNoticeAt = 0;

    // 收包串行队列：除流式分片外，前一个包的 saveChat / reloadCurrentChat 完成后才处理下一个
    this.applyQueue = Promise.resolve();
    // 联机专用聊天绑定状态
    this.boundChatId = null;
    this.chatPaused = false; // 搭档切去了别的聊天：暂停一切写入
    this.needsResync = false; // 有包没写进去，之后必须全量重同步
    this.bindingChat = false; // 正在 /newchat，期间的 CHAT_CHANGED 不算"切走"
    this.chatChangedEventName = null;

    this.onDocClickCapture = this.handleDocumentClickCapture.bind(this);
    this.onDocKeydownCapture = this.handleDocumentKeydownCapture.bind(this);
    this.onBodyHotkey = this.handleBodyHotkey.bind(this);
    this.onBodySwipe = this.handleBodySwipe.bind(this);
    this.hotkeyHost = null;
    this.onChatChanged = this.handleChatChanged.bind(this);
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
    this.bindChatChangedListener();
    this.emitState();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.detachSendInterceptors();
    this.unbindChatChangedListener();
    this.removeStreamPreview();
    this.boundChatId = null;
    this.chatPaused = false;
    this.needsResync = false;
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
      chatPaused: this.chatPaused,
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
    if (this.chatPaused) {
      // 暂停中（人在别的聊天）还手动点重新同步：解绑，下次全量同步另开一个专用聊天（专用聊天被删/改名时的出路）
      this.unbindChat();
      this.notify("info", "将为联机重新开一个专用聊天，当前这个聊天不会被改动。");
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
    // 有包没写进去时本地聊天已不可信，强制要全量
    forceFull = forceFull || this.needsResync;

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

  // 发给搭档的包只可能来自房主（私聊也由房主转发）。以服务器 peer_list 里 role=host 的 peerId 为准
  // （中转会强制覆盖 from），防止别的搭档冒充房主发 WELCOME / SYNC_FULL / MSG_PATCH。
  isFromHost(fromPeerId) {
    if (!fromPeerId) return false;
    const peers = Array.isArray(this.transport?.peers) ? this.transport.peers : null;
    const hostId = peers ? peers.find((p) => p && p.role === "host")?.peerId : this.hostPeerId;
    return Boolean(hostId) && fromPeerId === hostId;
  }

  async handleIncomingPayload(payload, fromPeerId) {
    if (!this.active || !payload || typeof payload !== "object") return;
    if (!this.isFromHost(fromPeerId)) return;

    // 流式分片只刷新预览、不碰聊天数据，不排队
    if (payload.kind === MSG_KIND.STREAM_CHUNK) {
      this.applyStreamChunk(payload);
      return;
    }

    // 其余包串行处理：ST 的 reloadCurrentChat 忙时直接返回不排队，两个同步包挨着到会互相踩（存成空聊天 / rev 前进但没刷新）
    const run = () => this.processIncomingPayload(payload);
    this.applyQueue = this.applyQueue.then(run, run);
    return this.applyQueue;
  }

  async processIncomingPayload(payload) {
    if (!this.active) return;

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
        // hostPeerId 只从服务器 peer_list 取，不再由 WELCOME 改写
        this.approvalPending = false;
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
        this.advanceRev(payload.rev);
        this.hostCharacterName = payload.characterName || this.hostCharacterName;
        this.checkCharacterConsistency();
        this.emitState();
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

  checkCharacterConsistency(silent = false) {
    const localChar = getActiveCharacterName(this.getContext?.());
    if (this.hostCharacterName && localChar && this.hostCharacterName !== localChar) {
      this.characterMismatch = true;
      if (!silent) {
        this.notify(
          "warning",
          `角色卡不一致：房主当前是「${this.hostCharacterName}」，你本地是「${localChar}」。为保护你的聊天记录，联机剧情暂不写入酒馆；请在酒馆里打开同一张角色卡（或改用手机伴侣页），切换后会自动同步。`
        );
      }
    } else {
      this.characterMismatch = false;
    }
  }

  // rev 只增不减：之前的包晚完成也不能把 lastRev 往回写
  advanceRev(rev) {
    if (Number.isInteger(rev) && rev > this.lastRev) {
      this.lastRev = rev;
    }
  }

  // ───────── 联机专用聊天（绝不写搭档自己的聊天） ─────────

  bindChatChangedListener() {
    const ctx = this.getContext?.();
    const es = ctx?.eventSource;
    const eventName = (ctx?.event_types || ctx?.eventTypes)?.CHAT_CHANGED;
    if (!es || typeof es.on !== "function" || !eventName) return;
    es.on(eventName, this.onChatChanged);
    this.chatChangedEventName = eventName;
  }

  unbindChatChangedListener() {
    if (!this.chatChangedEventName) return;
    const es = this.getContext?.()?.eventSource;
    const remover =
      typeof es?.removeListener === "function"
        ? es.removeListener.bind(es)
        : typeof es?.off === "function"
          ? es.off.bind(es)
          : null;
    try {
      remover?.(this.chatChangedEventName, this.onChatChanged);
    } catch {
      // ignore
    }
    this.chatChangedEventName = null;
  }

  getRoomStorageKey() {
    const roomId = this.transport?.roomId;
    return typeof roomId === "string" && roomId ? roomId : null;
  }

  loadStoredChatId() {
    const roomKey = this.getRoomStorageKey();
    if (!roomKey) return null;
    try {
      const map = JSON.parse(sessionStorage.getItem(BOUND_CHAT_SESSION_KEY) || "{}");
      return typeof map?.[roomKey] === "string" ? map[roomKey] : null;
    } catch {
      return null;
    }
  }

  bindChat(chatId) {
    this.boundChatId = chatId;
    this.chatPaused = false;
    const roomKey = this.getRoomStorageKey();
    if (!roomKey) return;
    try {
      const map = JSON.parse(sessionStorage.getItem(BOUND_CHAT_SESSION_KEY) || "{}") || {};
      map[roomKey] = chatId;
      sessionStorage.setItem(BOUND_CHAT_SESSION_KEY, JSON.stringify(map));
    } catch {
      // ignore
    }
  }

  unbindChat() {
    this.boundChatId = null;
    this.chatPaused = false;
  }

  pauseChatWrites() {
    this.needsResync = true;
    if (this.chatPaused) return;
    this.chatPaused = true;
    this.removeStreamPreview();
    this.notify("warning", "你切到了别的聊天：联机剧情暂停写入（不会改动这个聊天）。切回联机专用聊天后会自动补齐。");
    this.emitState();
  }

  handleChatChanged() {
    if (!this.active || this.bindingChat) return;
    const ctx = this.getContext?.();
    this.checkCharacterConsistency(true);
    if (typeof ctx?.getCurrentChatId !== "function") {
      this.emitState();
      return;
    }
    const currentId = ctx.getCurrentChatId();

    if (this.boundChatId) {
      if (currentId === this.boundChatId) {
        if (this.chatPaused) {
          this.chatPaused = false;
          if (this.hostPeerId) {
            this.notify("info", "已切回联机专用聊天，正在向房主补齐剧情...");
            this.requestResync(true).catch(() => {});
          }
        }
      } else {
        // 自己 reloadCurrentChat 也会触发 CHAT_CHANGED，那时 ID 不变，不会走到这里
        this.pauseChatWrites();
      }
    } else if (this.needsResync && !this.characterMismatch && currentId && getActiveCharacterName(ctx) && this.hostPeerId) {
      // 之前因为角色卡不一致 / 没开角色卡而没写入：切到对的卡后自动请求全量同步
      this.requestResync(true).catch(() => {});
    }
    this.emitState();
  }

  // 用 /newchat 新开聊天（1.12.6 与 1.18 的 context 都有 executeSlashCommandsWithOptions / executeSlashCommands）
  async openDedicatedChat(ctx) {
    const run =
      typeof ctx.executeSlashCommandsWithOptions === "function"
        ? () => ctx.executeSlashCommandsWithOptions("/newchat")
        : typeof ctx.executeSlashCommands === "function"
          ? () => ctx.executeSlashCommands("/newchat")
          : null;
    if (!run) return false;
    this.bindingChat = true;
    try {
      const result = await run();
      return !result?.isError;
    } catch {
      return false;
    } finally {
      this.bindingChat = false;
    }
  }

  /**
   * 全量同步写入前：找出（必要时新开）联机专用聊天，返回可写的 ctx；不能写时返回 null。
   * 拿不到 getCurrentChatId（测试环境 / 极旧版本）时沿用当前聊天，只保留角色卡校验。
   */
  async prepareChatForFullSync() {
    let ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return null;

    if (typeof ctx.getCurrentChatId !== "function") {
      return this.characterMismatch ? null : ctx;
    }

    const currentId = ctx.getCurrentChatId();
    if (this.boundChatId) {
      if (currentId !== this.boundChatId) {
        this.pauseChatWrites();
        return null;
      }
      if (this.characterMismatch) {
        // 房主换了角色卡：旧卡的专用聊天不再写，等搭档切到新卡后另开专用聊天
        this.unbindChat();
        return null;
      }
      return ctx;
    }

    if (this.characterMismatch) return null;
    if (!currentId || !getActiveCharacterName(ctx)) {
      this.notify(
        "warning",
        `请先在酒馆里打开角色卡「${this.hostCharacterName || "与房主相同"}」（或改用手机伴侣页），打开后会自动同步剧情。`
      );
      return null;
    }

    // 刷新页面后重进同一房间：当前开着的就是上次的联机专用聊天 → 直接复用
    if (this.loadStoredChatId() === currentId) {
      this.bindChat(currentId);
      return ctx;
    }

    const created = await this.openDedicatedChat(ctx);
    // /newchat 后 chat_metadata 换了新对象，必须重新取 ctx
    ctx = this.getContext?.();
    const newId = typeof ctx?.getCurrentChatId === "function" ? ctx.getCurrentChatId() : null;
    if (!created || !newId || newId === currentId || !Array.isArray(ctx?.chat)) {
      this.notify("error", "没能为联机新开专用聊天，剧情暂未写入，请稍后点「重新同步」重试。");
      return null;
    }
    this.bindChat(newId);
    this.notify("info", "已为本次联机新开一个专用聊天，你原来的聊天记录不受影响。");
    return ctx;
  }

  // 增量写入（MSG_COMMIT / MSG_PATCH / SYNC_DELTA）前的检查：只写已绑定且正开着的专用聊天
  getWritableContext() {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return null;
    if (typeof ctx.getCurrentChatId === "function") {
      if (!this.boundChatId) {
        this.needsResync = true;
        return null;
      }
      if (ctx.getCurrentChatId() !== this.boundChatId) {
        this.pauseChatWrites();
        return null;
      }
    }
    this.checkCharacterConsistency(true);
    if (this.characterMismatch || this.needsResync) {
      // 底稿已不可信，增量只会越补越乱：等全量
      this.needsResync = true;
      return null;
    }
    return ctx;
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
    this.hostCharacterName = payload.characterName || this.hostCharacterName;
    this.checkCharacterConsistency();

    // 只写联机专用聊天；角色卡不一致 / 人在别的聊天时一律不落盘，只记下需要重同步（lastRev 也不前进）
    const ctx = await this.prepareChatForFullSync();
    if (!ctx) {
      this.needsResync = true;
      this.emitState();
      return;
    }

    this.syncStartIdx = Number.isInteger(payload.startIdx) ? payload.startIdx : 0;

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

    this.needsResync = false;
    this.advanceRev(payload.rev);
    this.dispatchSyncedSignal({ type: "full", rev: this.lastRev });
    this.emitState();
  }

  async applyDeltaSync(payload) {
    const ctx = this.getWritableContext();
    if (!ctx) {
      this.emitState();
      return;
    }

    const events = Array.isArray(payload.events) ? payload.events : [];
    if (events.length === 0) {
      this.advanceRev(payload.toRev);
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
      this.needsResync = true;
      await this.requestResync(true);
      return;
    }

    this.advanceRev(payload.toRev);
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
    // 人在别的聊天时不往那个聊天的页面里插房主的流式预览
    if (this.chatPaused) return;

    const chatEl = document.getElementById("chat");
    if (!chatEl) return;

    const wasNearBottom =
      chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 180;

    const theme = this.getSettings?.()?.theme || "impasto";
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
    if (!payload.message) return;
    const ctx = this.getWritableContext();
    if (!ctx) {
      this.emitState();
      return;
    }

    const msgIdx = payload.msgIdx;
    if (!Number.isInteger(msgIdx) || msgIdx < 0) return;

    const localIdx = msgIdx - this.syncStartIdx;

    if (localIdx < 0 || localIdx > ctx.chat.length) {
      this.needsResync = true;
      await this.requestResync(true);
      return;
    }

    const cloned = cloneChatMessage(payload.message);
    if (!cloned) return;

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

    this.advanceRev(Number.isInteger(payload.rev) ? payload.rev : this.lastRev + 1);
    this.dispatchSyncedSignal({ type: "commit", rev: this.lastRev, msgIdx: localIdx });
    this.emitState();
  }

  async applyMessagePatch(payload) {
    const ctx = this.getWritableContext();
    if (!ctx) {
      this.emitState();
      return;
    }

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
      this.needsResync = true;
      await this.requestResync(true);
      return;
    }

    this.advanceRev(Number.isInteger(payload.rev) ? payload.rev : this.lastRev + 1);
    this.dispatchSyncedSignal({ type: "patch", op: payload.op, rev: this.lastRev, msgIdx: payload.msgIdx });
    this.emitState();
  }

  // 只合并白名单键（variables），深拷贝且跳过 __proto__ 等危险键；integrity / world_info / persona 等搭档自己的元数据绝不覆盖
  mergeChatMetadata(ctx, incomingMetadata) {
    if (!incomingMetadata || typeof incomingMetadata !== "object" || Array.isArray(incomingMetadata)) return;
    const target = ctx.chatMetadata ?? ctx.chat_metadata;
    if (!target || typeof target !== "object") return;
    for (const key of SHARED_CHAT_METADATA_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(incomingMetadata, key)) continue;
      const value = incomingMetadata[key];
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      target[key] = sanitizeMetaValue(value);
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
    // ST 的快捷键（Ctrl/Alt+Enter、→）和手机左滑（swiped-left）都挂在 document 冒泡阶段，且是用 jQuery
    // .trigger('click') 点按钮——捕获阶段的点击拦截拦不到。在 body 冒泡阶段截停：页面里其他输入框自己的回车照常工作
    this.hotkeyHost = document.body || null;
    this.hotkeyHost?.addEventListener("keydown", this.onBodyHotkey);
    this.hotkeyHost?.addEventListener("swiped-left", this.onBodySwipe);
  }

  detachSendInterceptors() {
    if (typeof document === "undefined") return;
    document.removeEventListener("click", this.onDocClickCapture, true);
    document.removeEventListener("keydown", this.onDocKeydownCapture, true);
    this.hotkeyHost?.removeEventListener("keydown", this.onBodyHotkey);
    this.hotkeyHost?.removeEventListener("swiped-left", this.onBodySwipe);
    this.hotkeyHost = null;
  }

  // 酒馆「回车发送」设置（1.12.6 起 context 上有 shouldSendOnEnter）；拿不到时保持原行为（回车即发送）
  shouldSendOnEnter() {
    const ctx = this.getContext?.();
    if (typeof ctx?.shouldSendOnEnter !== "function") return true;
    try {
      return Boolean(ctx.shouldSendOnEnter());
    } catch {
      return true;
    }
  }

  // 最后一楼已停在最后一个候选时再往右翻，ST 会直接重新生成（overswipe）；翻看已有候选照常放行
  wouldOverswipe(swipeEl = null) {
    const chat = this.getContext?.()?.chat;
    if (!Array.isArray(chat) || chat.length === 0) return false;
    const lastIdx = chat.length - 1;
    const mesEl = swipeEl?.closest?.(".mes");
    if (mesEl && mesEl.hasAttribute?.("mesid") && Number(mesEl.getAttribute("mesid")) !== lastIdx) return false;
    const last = chat[lastIdx];
    if (!last || last.is_user || last.is_system) return false;
    const total = Array.isArray(last.swipes) ? last.swipes.length : 1;
    const current = Number.isInteger(last.swipe_id) ? last.swipe_id : 0;
    return current >= total - 1;
  }

  isEditingMessage() {
    if (typeof document === "undefined") return false;
    return Array.from(document.querySelectorAll(".mes_edit_done, .mes_reasoning_edit_done")).some(
      (el) => el.getClientRects().length > 0
    );
  }

  blockLocalGeneration(event, quiet = false) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (quiet) return;
    const now = Date.now();
    if (now - this.lastLocalGenNoticeAt >= LOCAL_GEN_NOTICE_COOLDOWN_MS) {
      this.lastLocalGenNoticeAt = now;
      this.notify("info", "联机中由房主生成 AI 回复，本地的重新生成 / 继续 / 代拟已暂停。");
    }
  }

  handleDocumentClickCapture(event) {
    if (!this.active) return;
    const target = event.target;
    const sendBtn = target?.closest?.("#send_but");
    if (sendBtn) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.interceptAndSubmitFromTextarea();
      return;
    }

    // 重新生成 / 继续 / 代拟、最后一楼 overswipe 都会用搭档自己的 API 在本地生成并写进镜像聊天
    if (target?.closest?.(LOCAL_GEN_SELECTORS)) {
      this.blockLocalGeneration(event);
      return;
    }
    const swipeRight = target?.closest?.(".swipe_right");
    if (swipeRight && this.wouldOverswipe(swipeRight)) {
      this.blockLocalGeneration(event);
    }
  }

  handleDocumentKeydownCapture(event) {
    if (!this.active) return;
    if (event.target?.id !== "send_textarea") return;
    if (event.key !== "Enter") return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) {
      return;
    }
    // 手机上 ST 默认回车换行：没开「回车发送」时放行，让回车正常换行
    if (!this.shouldSendOnEnter()) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    this.interceptAndSubmitFromTextarea();
  }

  handleBodyHotkey(event) {
    if (!this.active || event.isComposing) return;
    // 页面里别的输入框（如剧场输入框）自己已经处理了这次回车：照样不让它冒到 ST 快捷键，但不弹提示
    const quiet = event.defaultPrevented;

    if (event.key === "Enter") {
      // Alt+Enter = 继续
      if (event.altKey) {
        this.blockLocalGeneration(event, quiet);
        return;
      }
      if (!event.ctrlKey) return;
      // Ctrl+Enter：编辑中是确认编辑（放行）；输入框有字时 ST 在开了回车发送时会直接发送 → 改成发给房主；否则是重新生成
      if (this.isEditingMessage()) return;
      const textarea = typeof document !== "undefined" ? document.getElementById("send_textarea") : null;
      if (textarea && textarea.value !== "") {
        if (!this.shouldSendOnEnter()) return;
        event.preventDefault();
        event.stopPropagation();
        this.interceptAndSubmitFromTextarea();
        return;
      }
      this.blockLocalGeneration(event, quiet);
      return;
    }

    // → 键翻候选：只拦会触发 overswipe 的那一下（条件对齐 ST：无修饰键、焦点不在输入框、输入框为空）
    if (event.key === "ArrowRight") {
      if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      if (event.target?.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return;
      const textarea = typeof document !== "undefined" ? document.getElementById("send_textarea") : null;
      if (textarea && textarea.value !== "") return;
      if (this.wouldOverswipe()) {
        this.blockLocalGeneration(event);
      }
    }
  }

  handleBodySwipe(event) {
    if (!this.active) return;
    if (!event.target?.closest?.("#sheld")) return;
    if (this.wouldOverswipe()) {
      this.blockLocalGeneration(event);
    }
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
