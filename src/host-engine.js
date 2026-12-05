// ST-Coop 房主引擎（Host-Authoritative · Phase 2）：
// 1. 监听 ST 全量生命周期（生成流式 300ms 节流、落盘 150ms 扩展结算捕获、编辑/删除/切刷 MSG_PATCH）
// 2. 支持轮流模式 (alt) 与双人合交模式 (batch)，合交时自动拦截房主发送合并多人台词触发一次 AI
// 3. 维护 60 条 rev 增量历史日志，支持搭档断线重连 SYNC_DELTA 增量补齐 / SYNC_UP_TO_DATE 零流量对齐
// 4. 支持房主入房审批（pendingGuests）、一键踢人（kick）、催一下（POKE）

import {
  COOP_MODE,
  MSG_KIND,
  PATCH_OP,
  cloneChatMessage,
  extractSafeChatMetadata,
  formatBatchCombined,
  formatDraftLine,
  getActiveCharacterName,
  getActiveCharacterProfile,
  guardLeadingSlash,
  makePayload,
  neutralizeGuestText,
  safeJsonClone,
} from "./protocol.js";

const STREAM_THROTTLE_MS = 300;
const COMMIT_SETTLE_MS = 150;
const PATCH_SETTLE_MS = 150;
const CHAT_CHANGE_SETTLE_MS = 220;
const BUSY_WATCHDOG_MS = 5000;
const MAX_REV_LOG = 60;
const MAX_PRIVATE_CHAT = 80;
const POKE_COOLDOWN_MS = 5000;
const WHISPER_PROMPT_KEY = "st_coop_whisper";
// 搭档来源字符串的长度上限（进入引擎时就中和 + 截断）
const GUEST_TEXT_MAX = 4000;
const GUEST_NAME_MAX = 32;
const GUEST_WHISPER_MAX = 600;
// 这些 MESSAGE_RECEIVED 不是 AI 回复（开场白 / 斜杠命令 / 扩展插入），不消费单轮小纸条
const NON_REPLY_RECEIVE_TYPES = new Set(["first_message", "command", "extension"]);

function messageSummarySig(msg) {
  if (!msg || typeof msg !== "object") return "";
  const mes = typeof msg.mes === "string" ? msg.mes : String(msg.mes ?? "");
  return `${msg.is_user ? 1 : 0}|${msg.name || ""}|${msg.send_date || ""}|${mes.length}|${mes.slice(0, 48)}`;
}

// ST 停止键（#mes_stop）是否可见：任何真正在跑的生成（含后台静默生成）都会显示它。
// 返回 null 表示没有 DOM、无法判断。
function isStStopButtonVisible() {
  if (typeof document === "undefined") return null;
  const el = document.getElementById("mes_stop");
  if (!el) return null;
  const display = typeof getComputedStyle === "function" ? getComputedStyle(el).display : el.style.display;
  return display !== "none";
}

export class HostEngine {
  constructor(options) {
    this.transport = options.transport;
    this.getContext = options.getContext;
    this.getSettings = options.getSettings;
    this.onStateChange = options.onStateChange || (() => {});
    this.notify = options.notify || (() => {});
    this.onPoke = options.onPoke || (() => {});
    this.injectAndSendOverride = options.injectAndSend || null;

    const initSettings = this.getSettings?.() || {};
    this.active = false;
    this.mode = initSettings.coopMode === COOP_MODE.BATCH ? COOP_MODE.BATCH : COOP_MODE.ALT;
    this.requireApproval = Boolean(initSettings.requireApproval);
    this.rev = 0;
    this.busy = false;

    this.guestProfiles = new Map(); // peerId -> { peerId, nickname, roleName, joinedAt }
    this.approvedPeers = new Set(); // 已审批通过的 peerId
    this.kickedPeers = new Set(); // 本场被踢出的 peerId，重连一律拒绝
    this.pendingGuests = new Map(); // peerId -> { peerId, nickname, roleName, localRev, localCount, requestedAt }
    this.batchQueue = new Map(); // peerId -> { peerId, nickname, roleName, text, updatedAt }
    this.privateChat = []; // 双方加密私聊记录（仅内存，不进剧情）
    this.whispers = []; // 给 AI 递的隐藏小纸条（仅房主侧注入 Prompt）
    this.whisperArmed = false; // 本轮真正的 AI 生成已开始，等回复落地后再销毁单轮小纸条
    this.currentGenType = null; // 最近一次 GENERATION_STARTED 的类型（用于过滤代拟 / 静默生成的流式 token）
    this.roleBoard = null; // 提取人物角色板与认领状态

    // 增量同步环形日志与删除定位影子索引
    this.revLog = [];
    this.shadowSigs = [];

    this.boundListeners = [];
    this.isInjectingProgrammatically = false;
    this.lastPokeSentAt = 0;

    // 房主端合交发送捕获拦截器
    this.onDocClickCapture = this.handleHostClickCapture.bind(this);
    this.onDocKeydownCapture = this.handleHostKeydownCapture.bind(this);

    // 流式 300ms 节流状态
    this.streamThrottleTimer = null;
    this.lastStreamSentAt = 0;
    this.pendingStreamText = null;
    this.lastSentStreamText = null;

    // 落盘与补丁防抖计时器
    this.commitTimers = new Map();
    this.patchTimers = new Map();
    this.committedFingerprints = new Map();
    this.chatChangeTimer = null;
    this.busyWatchdogTimer = null;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.refreshShadowSigs();
    this.bindSillyTavernEvents();
    this.attachHostBatchInterceptors();
    this.emitState();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.unbindSillyTavernEvents();
    this.detachHostBatchInterceptors();
    this.clearAllTimers();
    this.guestProfiles.clear();
    this.approvedPeers.clear();
    this.kickedPeers.clear();
    this.pendingGuests.clear();
    this.batchQueue.clear();
    this.privateChat = [];
    this.whispers = [];
    this.whisperArmed = false;
    this.applyWhisperPromptToST();
    this.committedFingerprints.clear();
    this.revLog = [];
    this.shadowSigs = [];
    this.busy = false;
    this.emitState();
  }

  refreshShadowSigs() {
    const ctx = this.getContext?.();
    this.shadowSigs = Array.isArray(ctx?.chat) ? ctx.chat.map(messageSummarySig) : [];
  }

  getHostDisplayName() {
    const ctx = this.getContext?.();
    const settings = this.getSettings?.() || {};
    return (settings.roleName || settings.nickname || ctx?.name1 || "房主").trim() || "房主";
  }

  isPeerApproved(peerId) {
    if (this.kickedPeers.has(peerId)) return false;
    if (!this.requireApproval) return true;
    return this.approvedPeers.has(peerId);
  }

  getApprovedGuestIds() {
    const peers = this.transport?.peers || [];
    const ids = [];
    for (const p of peers) {
      if (p.role !== "guest") continue;
      if (this.isPeerApproved(p.peerId)) ids.push(p.peerId);
    }
    return ids;
  }

  getConnectedGuestCount() {
    return this.getApprovedGuestIds().length;
  }

  getBatchQueueArray() {
    return Array.from(this.batchQueue.values()).sort((a, b) => a.updatedAt - b.updatedAt);
  }

  getPendingGuestsArray() {
    return Array.from(this.pendingGuests.values()).sort((a, b) => a.requestedAt - b.requestedAt);
  }

  getMembersSnapshot() {
    const settings = this.getSettings?.() || {};
    const hostName = this.getHostDisplayName();
    const members = [
      {
        peerId: this.transport?.peerId || "host",
        role: "host",
        nickname: settings.nickname || hostName,
        roleName: hostName,
      },
    ];
    for (const peer of this.transport?.peers || []) {
      if (peer.role !== "guest") continue;
      if (!this.isPeerApproved(peer.peerId)) continue;
      const profile = this.guestProfiles.get(peer.peerId);
      members.push({
        peerId: peer.peerId,
        role: "guest",
        nickname: profile?.nickname || "搭档",
        roleName: profile?.roleName || profile?.nickname || "搭档",
      });
    }
    return members;
  }

  emitState() {
    this.onStateChange({
      role: "host",
      mode: this.mode,
      requireApproval: this.requireApproval,
      rev: this.rev,
      busy: this.busy,
      members: this.getMembersSnapshot(),
      batchQueue: this.getBatchQueueArray(),
      pendingGuests: this.getPendingGuestsArray(),
      privateChat: this.privateChat.slice(),
      whispers: this.whispers.slice(),
      roleBoard: this.roleBoard,
      characterName: getActiveCharacterName(this.getContext?.()),
      characterProfile: getActiveCharacterProfile(this.getContext?.()),
    });
  }

  // ───────── 模式切换、入房审批、踢人、催一下 ─────────

  async setMode(nextMode) {
    const resolved = nextMode === COOP_MODE.BATCH ? COOP_MODE.BATCH : COOP_MODE.ALT;
    if (this.mode === resolved) return;
    this.mode = resolved;
    this.emitState();

    await this.sendToApproved(
      makePayload(
        MSG_KIND.MODE_CHANGE,
        {
          mode: this.mode,
          batchQueue: this.getBatchQueueArray(),
        },
        this.rev
      )
    );
    this.notify(
      "info",
      this.mode === COOP_MODE.BATCH
        ? "已切换为「双人合交模式」：搭档台词将暂存缓冲区，待你发送时合并触发一次 AI。"
        : "已切换为「轮流模式」：搭档发来台词将立即注入并触发 AI。"
    );
  }

  setRequireApproval(enabled) {
    const next = Boolean(enabled);
    if (this.requireApproval === next) return;
    this.requireApproval = next;

    if (next) {
      // 开启审批时保留当前已在房间的搭档为已批准状态，仅拦截后续新入房者
      for (const peer of this.transport?.peers || []) {
        if (peer.role === "guest" && !this.pendingGuests.has(peer.peerId) && !this.kickedPeers.has(peer.peerId)) {
          this.approvedPeers.add(peer.peerId);
        }
      }
    } else {
      // 关闭审批时自动放行所有待审批队列
      for (const pending of this.getPendingGuestsArray()) {
        this.approveGuest(pending.peerId).catch(() => {});
      }
    }
    this.emitState();
  }

  async approveGuest(peerId) {
    const pending = this.pendingGuests.get(peerId);
    if (!pending) return;

    this.pendingGuests.delete(peerId);
    this.approvedPeers.add(peerId);
    this.guestProfiles.set(peerId, {
      peerId,
      nickname: pending.nickname,
      roleName: pending.roleName,
      joinedAt: Date.now(),
    });
    this.emitState();

    await this.completeGuestHandshake(peerId, pending);
    this.notify("success", `已同意搭档「${pending.roleName}」加入房间并完成同步。`);
  }

  async rejectGuest(peerId, reason = "房主拒绝了你的入房申请") {
    const pending = this.pendingGuests.get(peerId);
    this.pendingGuests.delete(peerId);
    this.approvedPeers.delete(peerId);
    this.emitState();

    await this.safeSend(
      makePayload(MSG_KIND.ACCESS_DENIED, { reason }, this.rev),
      peerId
    );
    try {
      this.transport.sendKick(peerId, reason);
    } catch {
      // ignore if already disconnected
    }
    if (pending) {
      this.notify("info", `已拒绝「${pending.roleName}」的入房请求。`);
    }
  }

  kickGuest(peerId, reason = "已被房主移出房间") {
    const profile = this.guestProfiles.get(peerId);
    // 中转只断连接不拉黑：记下被踢者，同一 peerId 重连时在 handleHello 直接拒绝
    this.kickedPeers.add(peerId);
    this.approvedPeers.delete(peerId);
    this.pendingGuests.delete(peerId);
    this.guestProfiles.delete(peerId);
    const hadDraft = this.batchQueue.delete(peerId);

    // 审批关闭时任何人凭邀请码都能直接进：自动打开审批（被踢者换个 peerId 重进也得等房主同意），
    // 当前仍在房间的其他搭档直接视为已批准。不走 setRequireApproval，免得把还没断开的被踢者也批准了
    let approvalTurnedOn = false;
    if (!this.requireApproval) {
      this.requireApproval = true;
      approvalTurnedOn = true;
      for (const peer of this.transport?.peers || []) {
        if (peer.role === "guest" && !this.kickedPeers.has(peer.peerId) && !this.pendingGuests.has(peer.peerId)) {
          this.approvedPeers.add(peer.peerId);
        }
      }
    }

    // 释放被踢者认领的角色
    let claimDirty = false;
    if (this.roleBoard?.claims && this.roleBoard.claims[peerId]) {
      const claims = { ...this.roleBoard.claims };
      delete claims[peerId];
      this.roleBoard = { ...this.roleBoard, claims };
      claimDirty = true;
    }

    try {
      this.transport.sendKick(peerId, reason);
    } catch {
      // ignore
    }
    if (hadDraft) {
      this.broadcastBatchState();
    }
    if (claimDirty) {
      this.broadcastRoleBoard().catch(() => {});
    }
    this.emitState();
    this.notify(
      "warning",
      `已将「${profile?.roleName || peerId}」移出房间。${approvalTurnedOn ? "已自动开启入房审批，新加入的人需要你同意。" : ""}`
    );
  }

  async pokeGuests() {
    const now = Date.now();
    if (now - this.lastPokeSentAt < POKE_COOLDOWN_MS) {
      this.notify("info", "戳得太快啦，等几秒再催～");
      return false;
    }
    if (this.getConnectedGuestCount() === 0) {
      this.notify("warning", "当前没有在线搭档可催。");
      return false;
    }
    this.lastPokeSentAt = now;
    const hostName = this.getHostDisplayName();
    await this.sendToApproved(
      makePayload(
        MSG_KIND.POKE,
        { fromName: hostName, message: `房主「${hostName}」戳了戳你，催你交台词啦！` },
        this.rev
      )
    );
    this.notify("info", "已戳一下在线搭档。");
    return true;
  }

  // ───────── 成员变动与收包分发 ─────────

  handlePeersChanged(peers) {
    const activeIds = new Set((peers || []).map((p) => p.peerId));
    let batchDirty = false;

    for (const knownId of Array.from(this.guestProfiles.keys())) {
      if (!activeIds.has(knownId)) {
        this.guestProfiles.delete(knownId);
      }
    }
    for (const pendingId of Array.from(this.pendingGuests.keys())) {
      if (!activeIds.has(pendingId)) {
        this.pendingGuests.delete(pendingId);
      }
    }
    for (const queuedId of Array.from(this.batchQueue.keys())) {
      if (!activeIds.has(queuedId)) {
        this.batchQueue.delete(queuedId);
        batchDirty = true;
      }
    }

    if (batchDirty) {
      this.broadcastBatchState();
    }
    this.emitState();
  }

  async handleIncomingPayload(payload, fromPeerId) {
    if (!this.active || !payload || typeof payload !== "object") return;

    switch (payload.kind) {
      case MSG_KIND.HELLO:
        await this.handleHello(payload, fromPeerId);
        return;

      case MSG_KIND.GUEST_DRAFT:
        await this.handleGuestDraft(payload, fromPeerId);
        return;

      case MSG_KIND.GUEST_CANCEL_DRAFT:
        await this.handleGuestCancelDraft(fromPeerId);
        return;

      case MSG_KIND.POKE:
        if (!this.isPeerApproved(fromPeerId)) return;
        this.onPoke(payload);
        this.notify(
          "info",
          String(payload.message || "").slice(0, 200) ||
            `搭档「${String(payload.fromName || "搭档").slice(0, GUEST_NAME_MAX)}」戳了戳你！`
        );
        return;

      case MSG_KIND.PRIVATE_CHAT:
        if (!this.isPeerApproved(fromPeerId)) return;
        await this.handleIncomingPrivateChat(payload, fromPeerId);
        return;

      case MSG_KIND.AI_WHISPER:
        if (!this.isPeerApproved(fromPeerId)) return;
        await this.handleIncomingWhisper(payload, fromPeerId);
        return;

      case MSG_KIND.ROLE_CLAIM:
        if (!this.isPeerApproved(fromPeerId)) return;
        await this.handleIncomingRoleClaim(payload, fromPeerId);
        return;

      default:
        return;
    }
  }

  // ───────── Phase 3：双方加密私聊（不进剧情）与给 AI 递隐藏小纸条 ─────────

  async sendPrivateMessage(rawText) {
    const text = String(rawText || "").trim().slice(0, 1500);
    if (!text) return false;
    const entry = {
      id: `pm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromPeerId: this.transport?.peerId || "host",
      fromRole: "host",
      fromName: this.getHostDisplayName(),
      text,
      ts: Date.now(),
    };
    this.pushPrivateMessage(entry);
    await this.sendToApproved(makePayload(MSG_KIND.PRIVATE_CHAT, { message: entry }, this.rev));
    return true;
  }

  async handleIncomingPrivateChat(payload, fromPeerId) {
    const text = String(payload.text || payload.message?.text || "").trim().slice(0, 1500);
    if (!text) return;
    const profile = this.guestProfiles.get(fromPeerId);
    // 私聊不进酒馆，只限长度和类型
    const rawId = payload.message?.id;
    const entry = {
      id: typeof rawId === "string" && rawId ? rawId.slice(0, 64) : `pm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromPeerId,
      fromRole: "guest",
      fromName:
        String(payload.fromName || payload.message?.fromName || profile?.roleName || "搭档").trim().slice(0, GUEST_NAME_MAX) || "搭档",
      text,
      ts: Number.isFinite(payload.message?.ts) ? payload.message.ts : Date.now(),
    };
    this.pushPrivateMessage(entry);
    // 多人房间中顺便转发给其他已批准搭档，使所有成员私聊区保持一致
    for (const peerId of this.getApprovedGuestIds()) {
      if (peerId === fromPeerId) continue;
      await this.safeSend(makePayload(MSG_KIND.PRIVATE_CHAT, { message: entry }, this.rev), peerId);
    }
  }

  pushPrivateMessage(entry) {
    this.privateChat.push(entry);
    if (this.privateChat.length > MAX_PRIVATE_CHAT) {
      this.privateChat.splice(0, this.privateChat.length - MAX_PRIVATE_CHAT);
    }
    this.emitState();
  }

  async addWhisperNote(rawText, sticky = false) {
    const text = String(rawText || "").trim().slice(0, 600);
    if (!text) return false;
    const item = {
      id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromPeerId: this.transport?.peerId || "host",
      fromName: this.getHostDisplayName(),
      text,
      sticky: Boolean(sticky),
      ts: Date.now(),
    };
    this.whispers.push(item);
    this.applyWhisperPromptToST();
    this.emitState();
    await this.broadcastWhisperState();
    return true;
  }

  async handleIncomingWhisper(payload, fromPeerId) {
    // 小纸条走 setExtensionPrompt，每轮生成 ST 都会再做一次宏替换，进入引擎时就中和
    const text = neutralizeGuestText(String(payload.text || "").trim(), GUEST_WHISPER_MAX).trim();
    if (!text) return;
    const profile = this.guestProfiles.get(fromPeerId);
    const fromName = neutralizeGuestText(String(payload.fromName || profile?.roleName || "搭档").trim(), GUEST_NAME_MAX).trim() || "搭档";
    const item = {
      id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromPeerId,
      fromName,
      text,
      sticky: Boolean(payload.sticky),
      ts: Date.now(),
    };
    this.whispers.push(item);
    this.applyWhisperPromptToST();
    this.emitState();
    await this.broadcastWhisperState();
    this.notify("info", `收到来自「${fromName}」的隐藏导演小纸条，将在下一轮静默注入 AI Prompt。`);
  }

  async clearWhispers(whisperId = null) {
    if (whisperId) {
      this.whispers = this.whispers.filter((w) => w.id !== whisperId);
    } else {
      this.whispers = [];
    }
    this.applyWhisperPromptToST();
    this.emitState();
    await this.broadcastWhisperState();
  }

  consumeOnceWhispers() {
    const hadOnce = this.whispers.some((w) => !w.sticky);
    if (!hadOnce) return;
    this.whispers = this.whispers.filter((w) => w.sticky);
    this.applyWhisperPromptToST();
    this.emitState();
    this.broadcastWhisperState();
  }

  applyWhisperPromptToST() {
    const ctx = this.getContext?.();
    if (!ctx || typeof ctx.setExtensionPrompt !== "function") return;
    if (this.whispers.length === 0) {
      try {
        ctx.setExtensionPrompt(WHISPER_PROMPT_KEY, "", 1, 1);
      } catch {
        // ignore
      }
      return;
    }
    const lines = this.whispers.map((w) => `- [${w.fromName}的暗线指令] ${w.text}`).join("\n");
    const prompt = `[OOC 隐藏导演纸条（自然融入接下来的剧情，不要直接复述或点破指令本身）]\n${lines}`;
    try {
      // position=1 (IN_CHAT), depth=1, scan=false, role=0 (SYSTEM)
      ctx.setExtensionPrompt(WHISPER_PROMPT_KEY, prompt, 1, 1, false, 0);
    } catch {
      // ignore
    }
  }

  getWhisperSummaryForGuests() {
    return this.whispers.map((w) => ({
      id: w.id,
      fromPeerId: w.fromPeerId,
      fromName: w.fromName,
      sticky: w.sticky,
      ts: w.ts,
    }));
  }

  async broadcastWhisperState() {
    await this.sendToApproved(
      makePayload(
        MSG_KIND.WHISPER_STATE,
        { count: this.whispers.length, items: this.getWhisperSummaryForGuests() },
        this.rev
      )
    );
  }

  // ───────── 提取人物角色板与双人认领同步 ─────────

  async setRoleBoard(board, broadcast = true) {
    this.roleBoard = board ? safeJsonClone(board) : null;
    this.emitState();
    if (broadcast && this.active && this.roleBoard) {
      await this.broadcastRoleBoard();
    }
  }

  /**
   * 给某个搭档的角色板副本：每个角色的 secret / goal（界面写“仅你可见”）只保留他自己认领的那个，其余清空。
   */
  buildRoleBoardForPeer(peerId) {
    if (!this.roleBoard) return null;
    const board = safeJsonClone(this.roleBoard);
    if (!board || typeof board !== "object") return null;
    const myRoleId = board.claims?.[peerId]?.roleId;
    if (Array.isArray(board.roles)) {
      board.roles = board.roles.map((r) =>
        r && typeof r === "object" && !(myRoleId && r.id === myRoleId) ? { ...r, secret: "", goal: "" } : r
      );
    }
    return board;
  }

  async broadcastRoleBoard(target = "all") {
    if (!this.roleBoard) return;
    // 每人一份裁剪过的板子单独发，不能整板广播（会把所有人的秘密发给所有人）
    const targets = target === "all" ? this.getApprovedGuestIds() : [target];
    for (const peerId of targets) {
      await this.safeSend(
        makePayload(MSG_KIND.ROLE_BOARD, { roleBoard: this.buildRoleBoardForPeer(peerId) }, this.rev),
        peerId
      );
    }
  }

  async handleIncomingRoleClaim(payload, fromPeerId) {
    if (!this.roleBoard || !Array.isArray(this.roleBoard.roles)) return;
    const roleId = String(payload.roleId || "");
    const claims = { ...(this.roleBoard.claims || {}) };
    if (!roleId) {
      delete claims[fromPeerId];
    } else {
      const role = this.roleBoard.roles.find((r) => r.id === roleId);
      if (!role) return;
      const profile = this.guestProfiles.get(fromPeerId);
      // playerLabel 会进 AI 角色分工提示词
      const label = neutralizeGuestText(String(payload.playerLabel || profile?.nickname || "搭档").trim(), GUEST_NAME_MAX).trim() || "搭档";
      claims[fromPeerId] = { roleId: role.id, roleName: role.name, playerLabel: label };
      if (profile) {
        profile.roleName = role.name;
      }
      this.notify("info", `搭档「${label}」认领了角色「${role.name}」。`);
    }
    this.roleBoard = { ...this.roleBoard, claims };
    this.emitState();
    await this.broadcastRoleBoard();
  }

  async handleHello(payload, fromPeerId) {
    // 被踢过的 peerId 用同一邀请码重连：直接拒绝，不再给全量同步
    if (this.kickedPeers.has(fromPeerId)) {
      await this.rejectGuest(fromPeerId, "你已被房主移出房间");
      return;
    }

    // 名字会拼进发往酒馆的台词行，进入引擎时就中和
    const nickname = neutralizeGuestText(String(payload.nickname || "搭档").trim(), GUEST_NAME_MAX).trim() || "搭档";
    const roleName = neutralizeGuestText(String(payload.roleName || nickname).trim(), GUEST_NAME_MAX).trim() || nickname;
    const helloMeta = {
      peerId: fromPeerId,
      nickname,
      roleName,
      localRev: Number.isInteger(payload.localRev) ? payload.localRev : 0,
      localCount: Number.isInteger(payload.localCount) ? payload.localCount : -1,
      forceFull: Boolean(payload.forceFull),
      requestedAt: Date.now(),
    };

    if (this.requireApproval && !this.approvedPeers.has(fromPeerId)) {
      this.pendingGuests.set(fromPeerId, helloMeta);
      this.emitState();
      await this.safeSend(
        makePayload(
          MSG_KIND.PENDING_APPROVAL,
          {
            hostName: this.getHostDisplayName(),
            message: `已向房主「${this.getHostDisplayName()}」发送入房申请，等待同意...`,
          },
          this.rev
        ),
        fromPeerId
      );
      this.notify("warning", `新搭档「${roleName}」申请加入房间，请在场控小窗里审批。`);
      return;
    }

    this.approvedPeers.add(fromPeerId);
    this.guestProfiles.set(fromPeerId, {
      peerId: fromPeerId,
      nickname,
      roleName,
      joinedAt: Date.now(),
    });
    this.emitState();

    await this.completeGuestHandshake(fromPeerId, helloMeta);
    this.notify("info", `搭档「${roleName}」已加密加入房间并完成同步。`);
  }

  async completeGuestHandshake(fromPeerId, helloMeta) {
    const ctx = this.getContext?.();
    const characterName = getActiveCharacterName(ctx);

    const welcome = makePayload(
      MSG_KIND.WELCOME,
      {
        hostName: this.getHostDisplayName(),
        mode: this.mode,
        characterName,
        characterProfile: getActiveCharacterProfile(ctx),
        busy: this.busy,
        members: this.getMembersSnapshot(),
        batchQueue: this.getBatchQueueArray(),
        privateChat: this.privateChat.slice(-30),
        whisperSummary: this.getWhisperSummaryForGuests(),
        roleBoard: this.buildRoleBoardForPeer(fromPeerId),
      },
      this.rev
    );
    await this.safeSend(welcome, fromPeerId);

    // 优先尝试增量补齐（断线重连零闪屏），不满足条件时回退全量 SYNC_FULL
    const totalMessages = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
    const canTryDelta =
      !helloMeta.forceFull &&
      helloMeta.localRev > 0 &&
      helloMeta.localRev <= this.rev;

    if (canTryDelta && helloMeta.localRev === this.rev && helloMeta.localCount === totalMessages) {
      await this.safeSend(
        makePayload(MSG_KIND.SYNC_UP_TO_DATE, { totalMessages, characterName }, this.rev),
        fromPeerId
      );
      return;
    }

    if (canTryDelta && helloMeta.localRev < this.rev && this.revLog.length > 0) {
      const missed = this.revLog.filter((item) => item.rev > helloMeta.localRev);
      const isContiguous =
        missed.length > 0 &&
        missed[0].rev === helloMeta.localRev + 1 &&
        missed[missed.length - 1].rev === this.rev;

      if (isContiguous) {
        await this.safeSend(
          makePayload(
            MSG_KIND.SYNC_DELTA,
            {
              fromRev: helloMeta.localRev,
              toRev: this.rev,
              totalMessages,
              characterName,
              events: missed.map((item) => item.payload),
            },
            this.rev
          ),
          fromPeerId
        );
        return;
      }
    }

    await this.sendFullSync(fromPeerId);
  }

  async sendFullSync(target = "all") {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;

    this.refreshShadowSigs();

    const settings = this.getSettings?.() || {};
    const maxSync = Number.isInteger(settings.maxSyncMessages)
      ? settings.maxSyncMessages
      : Number.parseInt(String(settings.maxSyncMessages ?? "100"), 10);

    const totalMessages = ctx.chat.length;
    const startIdx =
      Number.isFinite(maxSync) && maxSync > 0 && totalMessages > maxSync
        ? totalMessages - maxSync
        : 0;

    const messages = ctx.chat
      .slice(startIdx)
      .map((m) => cloneChatMessage(m))
      .filter(Boolean);

    const syncPayload = makePayload(
      MSG_KIND.SYNC_FULL,
      {
        characterName: getActiveCharacterName(ctx),
        totalMessages,
        startIdx,
        messages,
        chatMetadata: extractSafeChatMetadata(ctx),
      },
      this.rev
    );

    if (target === "all") {
      await this.sendToApproved(syncPayload);
    } else {
      await this.safeSend(syncPayload, target);
    }
  }

  // ───────── 处理搭档台词（alt 轮流 / batch 双人合交） ─────────

  async handleGuestDraft(payload, fromPeerId) {
    if (!this.isPeerApproved(fromPeerId)) {
      await this.safeSend(
        makePayload(MSG_KIND.PENDING_APPROVAL, { message: "房主尚未批准你的入房申请。" }, this.rev),
        fromPeerId
      );
      return;
    }

    // 搭档台词 / 名字会被塞进房主输入框发给酒馆：进入引擎时就中和宏、HTML、EJS
    const text = typeof payload.text === "string" ? neutralizeGuestText(payload.text.trim(), GUEST_TEXT_MAX).trim() : "";
    if (!text) return;

    const profile = this.guestProfiles.get(fromPeerId);
    const settings = this.getSettings?.() || {};
    const nickname = neutralizeGuestText(String(payload.nickname || profile?.nickname || "搭档").trim(), GUEST_NAME_MAX).trim() || "搭档";
    const roleName = neutralizeGuestText(String(payload.roleName || profile?.roleName || nickname).trim(), GUEST_NAME_MAX).trim() || nickname;

    // 双人合交模式：暂存草稿队列，等房主发送时合并
    if (this.mode === COOP_MODE.BATCH) {
      this.batchQueue.set(fromPeerId, {
        peerId: fromPeerId,
        nickname,
        roleName,
        text,
        updatedAt: Date.now(),
      });
      this.emitState();
      await this.broadcastBatchState();
      this.notify("info", `搭档「${roleName}」已提交合交草稿，等你输入发送即可合并触发 AI。`);
      return;
    }

    // 轮流模式：立即注入房主输入框并触发原生发送
    if (this.busy) {
      await this.safeSend(
        makePayload(
          MSG_KIND.ERROR_NOTICE,
          { code: "HOST_BUSY", message: "房主正在生成 AI 回复，请稍候再发送。" },
          this.rev
        ),
        fromPeerId
      );
      return;
    }

    // 房主模板若是 {text} / {role}：{text}，搭档能让整行以 / 开头被当斜杠命令执行
    const formatted = guardLeadingSlash(formatDraftLine(settings.prefixTemplate, roleName, text));
    try {
      await this.injectAndSendMessage(formatted);
    } catch (err) {
      await this.safeSend(
        makePayload(
          MSG_KIND.ERROR_NOTICE,
          { code: "INJECT_FAILED", message: `房主端触发发送失败：${err?.message || err}` },
          this.rev
        ),
        fromPeerId
      );
    }
  }

  async handleGuestCancelDraft(fromPeerId) {
    if (!this.isPeerApproved(fromPeerId)) return;
    const removed = this.batchQueue.get(fromPeerId);
    if (!removed) return;
    this.batchQueue.delete(fromPeerId);
    this.emitState();
    await this.broadcastBatchState();
    this.notify("info", `搭档「${removed.roleName}」撤回了合交草稿。`);
  }

  async broadcastBatchState() {
    await this.sendToApproved(
      makePayload(
        MSG_KIND.BATCH_STATE,
        {
          mode: this.mode,
          queue: this.getBatchQueueArray(),
        },
        this.rev
      )
    );
  }

  /**
   * 双人合交：合并房主台词 + 搭档草稿队列，作为一条统一消息发往酒馆触发一次 AI。
   */
  async submitHostBatch(hostRawText) {
    // 先检查再清队列：生成中（含后台静默生成）拒绝时不能把搭档草稿丢掉
    if (this.isHostSendBlocked()) {
      this.notify("warning", "AI 正在生成中，请等生成结束后再合交。");
      return false;
    }

    const hostText = String(hostRawText || "").trim();
    const queued = this.getBatchQueueArray();
    if (!hostText && queued.length === 0) return false;

    const settings = this.getSettings?.() || {};
    const entries = [];
    if (hostText) {
      entries.push({
        roleName: this.getHostDisplayName(),
        text: hostText,
      });
    }
    for (const item of queued) {
      entries.push(item);
    }

    let combined = formatBatchCombined(entries, settings.prefixTemplate);
    // 合并行里有搭档内容时不允许以 / 开头（房主独自一条时原样放行）
    if (queued.length > 0) {
      combined = guardLeadingSlash(combined);
    }
    this.batchQueue.clear();
    this.emitState();
    await this.broadcastBatchState();

    await this.injectAndSendMessage(combined, false);
    return true;
  }

  async flushBatchWithoutHost() {
    if (this.batchQueue.size === 0) {
      this.notify("info", "当前合交缓冲区为空。");
      return false;
    }
    return this.submitHostBatch("");
  }

  async clearBatchQueue() {
    if (this.batchQueue.size === 0) return;
    this.batchQueue.clear();
    this.emitState();
    await this.broadcastBatchState();
    this.notify("info", "已清空合交缓冲区。");
  }

  attachHostBatchInterceptors() {
    if (typeof document === "undefined") return;
    document.addEventListener("click", this.onDocClickCapture, true);
    document.addEventListener("keydown", this.onDocKeydownCapture, true);
  }

  detachHostBatchInterceptors() {
    if (typeof document === "undefined") return;
    document.removeEventListener("click", this.onDocClickCapture, true);
    document.removeEventListener("keydown", this.onDocKeydownCapture, true);
  }

  handleHostClickCapture(event) {
    if (!this.shouldInterceptHostSend()) return;
    const sendBtn = event.target?.closest?.("#send_but");
    if (!sendBtn) return;

    const textarea = document.getElementById("send_textarea");
    const hostText = textarea?.value?.trim() || "";
    // 房主自己打的斜杠命令不合并，交给 ST 正常执行
    if (!hostText || hostText.startsWith("/")) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    // 生成中先拦下并提示，不清空输入框（否则这句会被吞掉）
    if (this.isHostSendBlocked()) {
      this.notify("warning", "AI 正在生成中，请等生成结束后再合交。");
      return;
    }
    textarea.value = "";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    this.submitHostBatch(hostText).catch((err) => {
      this.notify("error", `双人合交发送失败：${err?.message || err}`);
    });
  }

  handleHostKeydownCapture(event) {
    if (!this.shouldInterceptHostSend()) return;
    if (event.target?.id !== "send_textarea") return;
    if (event.key !== "Enter") return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    // 尊重 ST「回车发送」设置：关闭时（含手机端默认）回车只是换行，不拦截
    const ctx = this.getContext?.();
    if (typeof ctx?.shouldSendOnEnter === "function" && !ctx.shouldSendOnEnter()) return;

    const textarea = event.target;
    const hostText = textarea?.value?.trim() || "";
    // 房主自己打的斜杠命令不合并，交给 ST 正常执行
    if (!hostText || hostText.startsWith("/")) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    // 生成中先拦下并提示，不清空输入框（否则这句会被吞掉）
    if (this.isHostSendBlocked()) {
      this.notify("warning", "AI 正在生成中，请等生成结束后再合交。");
      return;
    }
    textarea.value = "";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    this.submitHostBatch(hostText).catch((err) => {
      this.notify("error", `双人合交发送失败：${err?.message || err}`);
    });
  }

  // 房主侧是否不能发送：自己记录的 busy，或 ST 停止键可见（后台静默生成时 busy 不会置位，但 ST 一样会忽略发送）
  isHostSendBlocked() {
    return this.busy || isStStopButtonVisible() === true;
  }

  shouldInterceptHostSend() {
    return (
      this.active &&
      !this.isInjectingProgrammatically &&
      this.mode === COOP_MODE.BATCH &&
      this.batchQueue.size > 0
    );
  }

  async injectAndSendMessage(formattedText, preserveHostDraft = true) {
    // 静默生成等进行中时 ST 已标记 is_send_press，点发送会被直接忽略：
    // 此时拒绝注入（外层会回 INJECT_FAILED），也不去覆盖房主输入框里的草稿
    if (isStStopButtonVisible() === true) {
      throw new Error("酒馆正在生成中（可能是后台静默生成），请稍候再发送。");
    }
    this.isInjectingProgrammatically = true;
    try {
      if (this.injectAndSendOverride) {
        await this.injectAndSendOverride(formattedText);
        return;
      }

      if (typeof document === "undefined") {
        throw new Error("当前环境没有可用的 DOM。");
      }

      const textarea = document.getElementById("send_textarea");
      const sendBtn = document.getElementById("send_but");
      if (!textarea || !sendBtn) {
        throw new Error("未找到 SillyTavern 输入框 (#send_textarea / #send_but)。");
      }

      const savedHostDraft = preserveHostDraft ? textarea.value : "";
      textarea.value = formattedText;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      sendBtn.click();

      if (savedHostDraft) {
        setTimeout(() => {
          if (textarea.value === "") {
            textarea.value = savedHostDraft;
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }, 120);
      }
    } finally {
      this.isInjectingProgrammatically = false;
    }
  }

  // ───────── SillyTavern 事件挂钩（含 Phase 2 编辑/删除/切刷） ─────────

  bindSillyTavernEvents() {
    const ctx = this.getContext?.();
    const eventSource = ctx?.eventSource;
    const et = ctx?.event_types;
    if (!eventSource || !et) return;

    const add = (eventName, handler) => {
      if (!eventName || typeof eventSource.on !== "function") return;
      eventSource.on(eventName, handler);
      this.boundListeners.push([eventName, handler]);
    };

    // 记录生成类型，供 STREAM_TOKEN_RECEIVED 过滤代拟 / 静默生成（dryRun 只是拼 prompt 数 token，不改写）
    add(et.GENERATION_STARTED, (type, _options, dryRun) => {
      if (dryRun) return;
      this.currentGenType = type ?? null;
    });

    // busy 不能挂 GENERATION_STARTED：ST 在拦截斜杠命令之前就发它，命令执行完直接 return，
    // 停止键没显示过就不会有 GENERATION_ENDED → busy 永远卡住。改挂 GENERATION_AFTER_COMMANDS
    // （1.12.6 起就有；没有这个事件的环境退回 STARTED）。
    const genAfterCommands = et.GENERATION_AFTER_COMMANDS || et.GENERATION_STARTED;
    add(genAfterCommands, (type, _options, dryRun) => {
      if (dryRun || type === "quiet" || type === "impersonate") return;
      // clearChat 会把 extension_prompts 整个清空，每轮真正生成前重新挂一次小纸条，再标记“本轮已带上”
      this.applyWhisperPromptToST();
      this.whisperArmed = true;
      this.setBusy(true);
      this.resetStreamThrottle();
      this.armBusyWatchdog();
    });

    add(et.GENERATION_ENDED, () => {
      // 注意：ENDED 的真实含义是“停止键被隐藏”，静默生成、API 报错也会触发，不能在这里销毁小纸条
      this.flushStreamNow();
      this.setBusy(false);
    });

    add(et.GENERATION_STOPPED, () => {
      this.resetStreamThrottle();
      this.setBusy(false);
    });

    add(et.STREAM_TOKEN_RECEIVED, (accumulatedText) => {
      if (!this.active || typeof accumulatedText !== "string") return;
      // 代拟 / 静默生成的流式内容不是 AI 剧情回复，不推给搭档
      if (this.currentGenType === "impersonate" || this.currentGenType === "quiet") return;
      this.scheduleStreamChunk(accumulatedText);
    });

    add(et.MESSAGE_SENT, (messageId) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.broadcastCommit(idx);
      }
    });

    add(et.MESSAGE_RECEIVED, (messageId, type) => {
      if (!this.active) return;
      // 单轮小纸条：本轮生成带上了它、且真正的 AI 回复落地后才销毁
      if (this.whisperArmed && !NON_REPLY_RECEIVE_TYPES.has(type)) {
        this.whisperArmed = false;
        this.consumeOnceWhispers();
      }
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.scheduleSettledCommit(idx);
      }
    });

    add(et.CHARACTER_MESSAGE_RENDERED, (messageId) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.scheduleSettledCommit(idx);
      }
    });

    add(et.MESSAGE_EDITED, (messageId) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.schedulePatch(PATCH_OP.EDIT, idx);
      }
    });

    add(et.MESSAGE_SWIPED, (messageId) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.schedulePatch(PATCH_OP.SWIPE, idx);
      }
    });

    // 删除候选（swipe）：只改这一楼的 swipes，按切刷补丁同步整楼。事件不存在的旧版本 add() 会跳过
    add(et.MESSAGE_SWIPE_DELETED, (info) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(info && typeof info === "object" ? info.messageId : info);
      if (idx >= 0) {
        this.schedulePatch(PATCH_OP.SWIPE, idx);
      }
    });

    add(et.MESSAGE_UPDATED, (messageId) => {
      if (!this.active) return;
      const idx = this.resolveMessageIndex(messageId);
      if (idx >= 0) {
        this.schedulePatch(PATCH_OP.EDIT, idx);
      }
    });

    add(et.MESSAGE_DELETED, () => {
      if (!this.active) return;
      this.handleHostMessageDeleted();
    });

    add(et.CHAT_CHANGED, () => {
      if (!this.active) return;
      this.setBusy(false);
      this.committedFingerprints.clear();
      this.revLog = [];
      this.resetStreamThrottle();
      // 换聊天后旧下标的待发落盘 / 补丁计时器全部作废，否则会拿旧下标读新聊天的楼层发出去
      for (const timer of this.commitTimers.values()) clearTimeout(timer);
      this.commitTimers.clear();
      for (const timer of this.patchTimers.values()) clearTimeout(timer);
      this.patchTimers.clear();
      // clearChat 已把 extension_prompts 清空：重新挂上小纸条；上一轮的“已带上”标记作废
      this.whisperArmed = false;
      this.applyWhisperPromptToST();
      if (this.chatChangeTimer) clearTimeout(this.chatChangeTimer);
      this.chatChangeTimer = setTimeout(() => {
        this.chatChangeTimer = null;
        if (!this.active) return;
        this.rev += 1;
        this.refreshShadowSigs();
        this.emitState();
        if (this.getConnectedGuestCount() > 0) {
          this.sendFullSync("all");
        }
      }, CHAT_CHANGE_SETTLE_MS);
    });
  }

  unbindSillyTavernEvents() {
    const ctx = this.getContext?.();
    const eventSource = ctx?.eventSource;
    if (eventSource) {
      const remover =
        typeof eventSource.removeListener === "function"
          ? eventSource.removeListener.bind(eventSource)
          : typeof eventSource.off === "function"
            ? eventSource.off.bind(eventSource)
            : null;
      if (remover) {
        for (const [eventName, handler] of this.boundListeners) {
          try {
            remover(eventName, handler);
          } catch {
            // ignore
          }
        }
      }
    }
    this.boundListeners = [];
  }

  resolveMessageIndex(messageId) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) return -1;
    // ST 1.12.6–1.13.2 的 MESSAGE_EDITED / MESSAGE_UPDATED 传的是 DOM 属性里的字符串下标（如 "3"）
    const id = typeof messageId === "string" && messageId.trim() !== "" ? Number(messageId) : messageId;
    if (typeof id === "number" && Number.isInteger(id) && id >= 0 && id < ctx.chat.length) {
      return id;
    }
    return ctx.chat.length - 1;
  }

  setBusy(nextBusy) {
    if (this.busy === nextBusy) return;
    this.busy = nextBusy;
    this.emitState();
    if (this.getConnectedGuestCount() > 0) {
      this.sendToApproved(makePayload(MSG_KIND.HOST_BUSY, { busy: nextBusy }, this.rev));
    }
  }

  // 看门狗：未连 API、ping 失败等情况下 ST 会在显示停止键之前直接 return，也不发 GENERATION_ENDED。
  // 几秒后若停止键仍不可见（真正的生成会一直显示它）而 busy 还挂着，就解除 busy。
  armBusyWatchdog() {
    if (this.busyWatchdogTimer) clearTimeout(this.busyWatchdogTimer);
    this.busyWatchdogTimer = setTimeout(() => {
      this.busyWatchdogTimer = null;
      if (this.active && this.busy && isStStopButtonVisible() === false) {
        this.setBusy(false);
      }
    }, BUSY_WATCHDOG_MS);
  }

  scheduleStreamChunk(text) {
    if (this.getConnectedGuestCount() === 0) return;
    this.pendingStreamText = text;
    const elapsed = Date.now() - this.lastStreamSentAt;

    if (elapsed >= STREAM_THROTTLE_MS) {
      this.flushStreamNow();
      return;
    }

    if (!this.streamThrottleTimer) {
      this.streamThrottleTimer = setTimeout(() => {
        this.streamThrottleTimer = null;
        this.flushStreamNow();
      }, STREAM_THROTTLE_MS - elapsed);
    }
  }

  flushStreamNow() {
    if (this.streamThrottleTimer) {
      clearTimeout(this.streamThrottleTimer);
      this.streamThrottleTimer = null;
    }
    if (!this.active || this.pendingStreamText === null) return;
    if (this.pendingStreamText === this.lastSentStreamText) return;
    if (this.getConnectedGuestCount() === 0) return;

    const ctx = this.getContext?.();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const lastMsg = chat[chat.length - 1];
    const msgIdx = lastMsg && !lastMsg.is_user ? chat.length - 1 : chat.length;

    const textToSend = this.pendingStreamText;
    this.lastSentStreamText = textToSend;
    this.lastStreamSentAt = Date.now();

    this.sendToApproved(
      makePayload(
        MSG_KIND.STREAM_CHUNK,
        {
          msgIdx,
          characterName: getActiveCharacterName(ctx),
          text: textToSend,
        },
        this.rev
      )
    );
  }

  resetStreamThrottle() {
    if (this.streamThrottleTimer) {
      clearTimeout(this.streamThrottleTimer);
      this.streamThrottleTimer = null;
    }
    this.pendingStreamText = null;
    this.lastSentStreamText = null;
  }

  scheduleSettledCommit(msgIdx) {
    if (this.commitTimers.has(msgIdx)) {
      clearTimeout(this.commitTimers.get(msgIdx));
    }
    const timer = setTimeout(() => {
      this.commitTimers.delete(msgIdx);
      if (!this.active) return;
      this.broadcastCommit(msgIdx);
    }, COMMIT_SETTLE_MS);
    this.commitTimers.set(msgIdx, timer);
  }

  recordRevEvent(payload) {
    this.revLog.push({ rev: payload.rev, payload });
    if (this.revLog.length > MAX_REV_LOG) {
      this.revLog.splice(0, this.revLog.length - MAX_REV_LOG);
    }
  }

  broadcastCommit(msgIdx) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;
    const rawMsg = ctx.chat[msgIdx];
    if (!rawMsg) return;

    const cloned = cloneChatMessage(rawMsg);
    if (!cloned) return;
    const chatMetadata = extractSafeChatMetadata(ctx);

    const fingerprint = JSON.stringify({ cloned, chatMetadata });
    if (this.committedFingerprints.get(msgIdx) === fingerprint) {
      return;
    }
    this.committedFingerprints.set(msgIdx, fingerprint);

    this.rev += 1;
    this.refreshShadowSigs();

    const commitPayload = makePayload(
      MSG_KIND.MSG_COMMIT,
      {
        msgIdx,
        totalMessages: ctx.chat.length,
        message: cloned,
        chatMetadata,
      },
      this.rev
    );
    this.recordRevEvent(commitPayload);
    this.emitState();

    if (this.getConnectedGuestCount() > 0) {
      this.sendToApproved(commitPayload);
    }
  }

  schedulePatch(op, msgIdx) {
    const key = `${op}:${msgIdx}`;
    if (this.patchTimers.has(key)) {
      clearTimeout(this.patchTimers.get(key));
    }
    const timer = setTimeout(() => {
      this.patchTimers.delete(key);
      if (!this.active) return;
      this.broadcastEditOrSwipePatch(op, msgIdx);
    }, PATCH_SETTLE_MS);
    this.patchTimers.set(key, timer);
  }

  broadcastEditOrSwipePatch(op, msgIdx) {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;
    const rawMsg = ctx.chat[msgIdx];
    if (!rawMsg) return;

    // 先比对整份影子签名：除目标楼外还有别的楼变了（或楼层变少），单楼补丁会错位，改走全量同步
    const prevSigs = this.shadowSigs;
    const nextSigs = ctx.chat.map(messageSummarySig);
    let othersChanged = nextSigs.length < prevSigs.length;
    for (let i = 0; !othersChanged && i < prevSigs.length; i++) {
      if (i !== msgIdx && prevSigs[i] !== nextSigs[i]) othersChanged = true;
    }
    if (othersChanged) {
      this.forceFullResync();
      return;
    }
    // 目标楼还没落盘广播过（影子里没有）：按新增楼层处理
    if (msgIdx >= prevSigs.length) {
      this.broadcastCommit(msgIdx);
      return;
    }

    const cloned = cloneChatMessage(rawMsg);
    if (!cloned) return;
    const chatMetadata = extractSafeChatMetadata(ctx);

    const fingerprint = JSON.stringify({ cloned, chatMetadata });
    if (this.committedFingerprints.get(msgIdx) === fingerprint) {
      return;
    }
    this.committedFingerprints.set(msgIdx, fingerprint);

    this.rev += 1;
    this.refreshShadowSigs();

    const patchPayload = makePayload(
      MSG_KIND.MSG_PATCH,
      {
        op,
        msgIdx,
        swipeId: op === PATCH_OP.SWIPE ? (cloned.swipe_id ?? 0) : undefined,
        totalMessages: ctx.chat.length,
        message: cloned,
        chatMetadata,
      },
      this.rev
    );
    this.recordRevEvent(patchPayload);
    this.emitState();

    if (this.getConnectedGuestCount() > 0) {
      this.sendToApproved(patchPayload);
    }
  }

  /**
   * ST 各版本的 MESSAGE_DELETED 传的都是剩余长度 chat.length（不是被删下标），参数不可用于定位。
   * 只靠比对 shadowSigs 定位被删区间 [msgIdx, msgIdx + deleteCount)；定位不唯一就回退全量同步。
   */
  handleHostMessageDeleted() {
    const ctx = this.getContext?.();
    if (!ctx || !Array.isArray(ctx.chat)) return;

    const prevSigs = this.shadowSigs;
    const nextSigs = ctx.chat.map(messageSummarySig);
    const deleteCount = prevSigs.length - nextSigs.length;

    if (deleteCount <= 0) {
      // 已广播过的楼层都没变（删的是还没落盘广播的新楼）：只刷新影子；否则说不清删了哪楼，走全量
      if (prevSigs.every((sig, i) => sig === nextSigs[i])) {
        this.refreshShadowSigs();
      } else {
        this.forceFullResync();
      }
      return;
    }

    // 定位第一个出现差异的位置，并校验剩余尾部是否完全对齐（连续删除）
    let diffIdx = 0;
    while (diffIdx < nextSigs.length && prevSigs[diffIdx] === nextSigs[diffIdx]) {
      diffIdx += 1;
    }

    let contiguous = true;
    for (let i = diffIdx; i < nextSigs.length; i++) {
      if (prevSigs[i + deleteCount] !== nextSigs[i]) {
        contiguous = false;
        break;
      }
    }

    // 影子签名过期等导致无法唯一定位：不能猜下标（曾把“删第 k 楼”广播成“删最后一楼”），直接全量同步
    if (!contiguous) {
      this.forceFullResync();
      return;
    }

    this.committedFingerprints.clear();
    this.rev += 1;
    this.shadowSigs = nextSigs;

    const patchPayload = makePayload(
      MSG_KIND.MSG_PATCH,
      {
        op: PATCH_OP.DELETE,
        msgIdx: diffIdx,
        deleteCount,
        totalMessages: ctx.chat.length,
        chatMetadata: extractSafeChatMetadata(ctx),
      },
      this.rev
    );
    this.recordRevEvent(patchPayload);
    this.emitState();

    if (this.getConnectedGuestCount() > 0) {
      this.sendToApproved(patchPayload);
    }
  }

  // 删除 / 编辑定位不唯一时：清空增量日志、rev+1、刷新影子签名，并给全员推全量快照
  forceFullResync() {
    this.committedFingerprints.clear();
    this.revLog = [];
    this.rev += 1;
    this.refreshShadowSigs();
    this.emitState();
    if (this.getConnectedGuestCount() > 0) {
      this.sendFullSync("all");
    }
  }

  clearAllTimers() {
    this.resetStreamThrottle();
    if (this.busyWatchdogTimer) {
      clearTimeout(this.busyWatchdogTimer);
      this.busyWatchdogTimer = null;
    }
    for (const timer of this.commitTimers.values()) clearTimeout(timer);
    this.commitTimers.clear();
    for (const timer of this.patchTimers.values()) clearTimeout(timer);
    this.patchTimers.clear();
    if (this.chatChangeTimer) {
      clearTimeout(this.chatChangeTimer);
      this.chatChangeTimer = null;
    }
  }

  /**
   * 权限隔离广播：若房间存在待审批连接，绝不向未审批者泄露任何剧情密文，改向已批准成员逐个单播；
   * 若全体在线成员均已批准，则走单帧 "all" 广播以最大限度节省 Cloudflare 免费额度。
   */
  async sendToApproved(payload) {
    const approvedIds = this.getApprovedGuestIds();
    if (approvedIds.length === 0) return;

    const allGuestPeers = (this.transport?.peers || []).filter((p) => p.role === "guest");
    // 审批关闭时也可能有还没断开的被踢者在房间里，只有全员都算已批准才走 "all"
    if (approvedIds.length === allGuestPeers.length) {
      await this.safeSend(payload, "all");
      return;
    }

    for (const peerId of approvedIds) {
      await this.safeSend(payload, peerId);
    }
  }

  async safeSend(payload, to = "all") {
    try {
      await this.transport.sendEncrypted(payload, to);
    } catch {
      // 断线期间静默忽略，搭档重连后自动通过 HELLO + SYNC_DELTA/SYNC_FULL 补齐
    }
  }
}
