// ST-Coop SillyTavern 第三方扩展主入口（Phase 1 MVP）

import {
  deriveRoomKey,
  formatInviteCode,
  generatePassphrase,
  generatePeerId,
  generateRoomId,
  parseInviteInput,
} from "./src/crypto.js";
import {
  CoopTransport,
  TRANSPORT_STATUS,
  isLocalRelayUrl,
  normalizeRelayBaseUrl,
  probeRelayDiagnostics,
  relayToHttpBaseUrl,
} from "./src/transport.js";
import { HostEngine } from "./src/host-engine.js";
import { GuestEngine } from "./src/guest-engine.js";
import { CoopUI, DEFAULT_THEME, THEME_LABELS } from "./src/ui.js";
import { TheaterUI } from "./src/theater-ui.js";
import {
  analyzeCardWithST,
  buildRoleCastPrompt,
  exportCardAnalysisJson,
  extractActiveCharacterPayload,
  getCachedCardAnalysis,
  getCardFingerprint,
  parseImportedCardAnalysisJson,
  quickExtractRolesFromCard,
  rewriteOpeningForRolesWithST,
  saveCachedCardAnalysis,
} from "./src/card-analyzer.js";

const EXTENSION_KEY = "st-coop";
const LOCAL_STORAGE_KEY = "st_coop_settings_v1";
const PEER_SESSION_KEY = "st_coop_peer_ids_v1";
const ROLE_PROMPT_KEY = "st_coop_roles";
// 单人纸条单独一个 key，不和房主引擎的 "st_coop_whisper" 互相覆盖
const SOLO_WHISPER_PROMPT_KEY = "st_coop_whisper_solo";

function isSTActuallyGenerating() {
  if (typeof document === "undefined") return false;
  const stopBtn = document.getElementById("mes_stop");
  if (!stopBtn) return false;
  try {
    const cs = window.getComputedStyle(stopBtn);
    return cs.display !== "none" && cs.visibility !== "hidden";
  } catch {
    return false;
  }
}

const DEFAULT_SETTINGS = Object.freeze({
  relayUrl: "ws://127.0.0.1:8787",
  cloudRelayUrl: "",
  customDomain: "",
  proxyPort: "",
  roleName: "",
  maxSyncMessages: 100,
  prefixTemplate: "【{role}】{text}",
  theme: DEFAULT_THEME,
  coopMode: "batch",
  requireApproval: false,
  alwaysShowOrb: true,
  orbStyle: "ball", // "ball" 球状 | "clapper" 导演卡状
  mountQrBtn: true,
  phoneView: "orb",
});

function getSTContext() {
  return window.SillyTavern?.getContext?.() || null;
}

function notifyUser(level, message) {
  const prefix = "[ST-Coop] ";
  const toast = window.toastr;
  if (toast && typeof toast[level] === "function") {
    toast[level](message, "ST-Coop 联机");
    return;
  }
  if (level === "error") console.error(prefix + message);
  else if (level === "warning") console.warn(prefix + message);
  else console.info(prefix + message);
}

function loadSettings() {
  const ctx = getSTContext();
  if (ctx?.extensionSettings) {
    if (!ctx.extensionSettings[EXTENSION_KEY]) {
      ctx.extensionSettings[EXTENSION_KEY] = { ...DEFAULT_SETTINGS };
    }
    return {
      ...DEFAULT_SETTINGS,
      ...ctx.extensionSettings[EXTENSION_KEY],
    };
  }

  try {
    const saved = JSON.parse(localStorage.getItem(LOCAL_STORAGE_KEY) || "null");
    if (saved && typeof saved === "object") {
      return { ...DEFAULT_SETTINGS, ...saved };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(nextSettings) {
  const merged = { ...DEFAULT_SETTINGS, ...nextSettings };
  const ctx = getSTContext();
  if (ctx?.extensionSettings) {
    ctx.extensionSettings[EXTENSION_KEY] = merged;
    if (typeof ctx.saveSettingsDebounced === "function") {
      ctx.saveSettingsDebounced();
    }
  }
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // ignore
  }
  return merged;
}

function getOrCreateSessionPeerId(role) {
  try {
    const raw = sessionStorage.getItem(PEER_SESSION_KEY);
    const map = raw ? JSON.parse(raw) : {};
    if (typeof map[role] === "string" && map[role].length >= 4) {
      return map[role];
    }
    map[role] = generatePeerId(role);
    sessionStorage.setItem(PEER_SESSION_KEY, JSON.stringify(map));
    return map[role];
  } catch {
    return generatePeerId(role);
  }
}

class STCoopController {
  constructor() {
    this.settings = loadSettings();
    this.role = "idle"; // "idle" | "host" | "guest"
    this.transport = null;
    this.engine = null;
    this.inviteCode = "";
    this.soloWhispers = [];
    this.soloWhisperArmed = false; // 本轮正式生成已带上单人纸条，等回复落地再销毁「仅下轮」纸条
    this.lastGenType = "";
    this.busyWatchdog = null;
    this.lastDecryptErrorAt = 0;
    this.savedRoleBackup = null;
    this.roleBoard = {
      fingerprint: "",
      analyzedBy: "",
      analyzing: false,
      rewritingOpening: false,
      hasSaved: false,
      pendingSave: false,
      canRevert: false,
      roles: [],
      cleanProfile: "",
      cleanScenario: "",
      strippedNotes: "",
      claims: {},
      injectEnabled: true,
      useCleanProfile: false,
    };

    this.ui = new CoopUI({
      onSettingsChanged: (patch) => {
        const next = { ...this.settings, ...patch };
        if (typeof patch.relayUrl === "string" && patch.relayUrl.trim()) {
          try {
            const norm = normalizeRelayBaseUrl(patch.relayUrl);
            next.relayUrl = norm;
            if (!isLocalRelayUrl(norm)) next.cloudRelayUrl = norm;
          } catch {
            // keep user draft until corrected
          }
        }
        this.settings = saveSettings(next);
        this.ui.updateState({
          relayUrl: this.settings.relayUrl,
          cloudRelayUrl: this.settings.cloudRelayUrl,
        });
        if (patch.theme) this.theater.setTheme(patch.theme);
      },
      onOpenTheater: (panel) => {
        this.syncRoleBoardForCurrentCard();
        this.theater.updateState({
          busy: this.role === "guest" ? this.theater.state.busy : isSTActuallyGenerating(),
          ...(this.role === "idle" ? { whispers: this.soloWhispers.slice() } : {}),
        });
        this.theater.open(panel);
      },
      onTestRelay: (url) => this.testRelayHealth(url),
      onCreateRoom: () => this.createRoom(),
      onJoinRoom: (code) => this.joinRoom(code),
      onCopyInvite: (code) => this.copyInviteCode(code),
      onCopyCompanionUrl: (code) => this.copyCompanionUrl(code),
      onCopyText: (txt, msg) => this.copyPlainText(txt, msg),
      onOpenCompanion: (url) => this.openCompanionPage(url),
      onApprovalToggle: (enabled) => this.setHostApproval(enabled),
      onPoke: () => this.sendPoke(),
      onDisconnect: () => this.disconnect("用户主动断开联机"),
    });

    this.theater = new TheaterUI({
      getContext: getSTContext,
      getSettings: () => this.settings,
      actions: {
        onSwitchToPhone: () => this.ui.setPhoneView("open"),
        onSetTheme: (themeId) => this.ui.setTheme(themeId),
        onSettingsChanged: (patch) => {
          const next = { ...this.settings, ...patch };
          if (typeof patch.relayUrl === "string" && patch.relayUrl.trim()) {
            try {
              const norm = normalizeRelayBaseUrl(patch.relayUrl);
              next.relayUrl = norm;
              if (!isLocalRelayUrl(norm)) next.cloudRelayUrl = norm;
            } catch {
              // keep user draft until corrected
            }
          }
          this.settings = saveSettings(next);
          this.ui.syncSettingsToInputs(this.settings);
          this.ui.updateState({
            relayUrl: this.settings.relayUrl,
            cloudRelayUrl: this.settings.cloudRelayUrl,
          });
        },
        onTestRelay: (url) => this.testRelayHealth(url),
        onCreateRoom: () => this.createRoom(),
        onJoinRoom: (code) => this.joinRoom(code),
        onCopyInvite: (code) => this.copyInviteCode(code),
        onCopyText: (txt, msg) => this.copyPlainText(txt, msg),
        onRotateRoom: () => this.rotateRoom(),
        onModeChange: (mode) => this.setHostMode(mode),
        onApproveGuest: (peerId) => this.approveGuest(peerId),
        onRejectGuest: (peerId) => this.rejectGuest(peerId),
        onKickGuest: (peerId) => this.kickGuest(peerId),
        onFlushBatch: () => this.flushHostBatch(),
        onClearBatch: () => this.clearHostBatch(),
        onCancelDraft: () => this.cancelGuestDraft(),
        onPoke: () => this.sendPoke(),
        onResync: () => this.triggerResync(),
        onDisconnect: () => this.disconnect("用户主动断开联机"),
        onSendPrivateChat: (text) => this.sendPrivateChat(text),
        onSendWhisper: (text, sticky) => this.sendWhisper(text, sticky),
        onClearWhispers: (id) => this.clearWhispers(id),
        onAnalyzeCard: (mode) => this.handleAnalyzeCard(mode),
        onSaveRoleBoard: () => this.handleSaveRoleBoard(),
        onRevertRoleBoard: () => this.handleRevertRoleBoard(),
        onExportRoleBoard: () => this.handleExportRoleBoard(),
        onImportRoleBoard: (rawText) => this.handleImportRoleBoard(rawText),
        onClaimRole: (roleId, targetSlot) => this.handleClaimRole(roleId, targetSlot),
        onAddManualRole: (roleObj) => this.handleAddManualRole(roleObj),
        onEditRole: (roleId, patch) => this.handleEditRole(roleId, patch),
        onDeleteRole: (roleId) => this.handleDeleteRole(roleId),
        onRewriteOpening: () => this.handleRewriteOpening(),
        onToggleRoleInject: (field, val) => this.handleToggleRoleInject(field, val),
        onApplyOrbStyle: (style) => this.ui.setOrbStyle(style),
        onTheaterSend: (text) => this.handleTheaterSend(text),
        onStopGeneration: () => this.handleTheaterStop(),
        onRegenerate: () => this.handleTheaterRegenerate(),
        onSwipeFloor: (idx, dir) => this.handleTheaterSwipe(idx, dir),
        onEditFloor: (idx, text) => this.handleTheaterEdit(idx, text),
        onDeleteFloor: (idx) => this.handleTheaterDelete(idx),
        onSelectCharacter: (idx) => this.handleTheaterSelectCharacter(idx),
        onNewChat: () => this.handleTheaterNewChat(),
      },
    });
    this.globalEventsBound = false;
  }

  init() {
    this.settings = loadSettings();
    this.ui.mount(this.settings);
    this.theater.setTheme(this.settings.theme);
    this.registerSlashCommands();
    this.bindTheaterGlobalEvents();

    // SillyTavern 设置抽屉 / QR 栏可能稍后异步挂载，短周期补挂并自愈
    let retries = 0;
    const timer = setInterval(() => {
      retries += 1;
      this.settings = loadSettings();
      this.ui.mount(this.settings);
      this.registerSlashCommands();
      this.bindTheaterGlobalEvents();
      if ((this.ui.hasDrawerMounted() && this.slashRegistered && this.globalEventsBound) || retries >= 30) {
        clearInterval(timer);
      }
    }, 400);

    window.STCoop = this;
  }

  bindTheaterGlobalEvents() {
    if (this.globalEventsBound) return;
    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.event_types;
    if (!es || !et || typeof es.on !== "function") return;
    this.globalEventsBound = true;

    const refresh = (scroll = false) => {
      if (this.theater.isOpen) {
        this.theater.refreshStory(scroll);
      }
    };

    // 记下最近一次生成的类型（quiet = AI 深度提取 / 重拍开场白 / 总结等后台生成，impersonate = 代写玩家台词）
    es.on(et.GENERATION_STARTED, (type, _options, dryRun) => {
      if (dryRun) return;
      this.lastGenType = type || "normal";
    });
    // 斜杠命令被截走、没连 API 时 ST 发了 STARTED 却不会发 ENDED，所以 busy 挂在 AFTER_COMMANDS 上（旧版没有就退回 STARTED）
    es.on(et.GENERATION_AFTER_COMMANDS || et.GENERATION_STARTED, (type, _options, dryRun) => {
      if (dryRun || type === "quiet" || type === "impersonate") return;
      // 编辑 / 删除 / 重拍开场白会 reloadCurrentChat，酒馆的 clearChat 会清空所有扩展提示词：每轮正式生成前补注入
      this.applySoloWhispersToST();
      this.applyRolePromptToST();
      this.soloWhisperArmed = true;
      this.theater.updateState({ busy: true });
      this.startBusyWatchdog();
    });
    es.on(et.GENERATION_ENDED, () => {
      this.theater.clearLiveStream();
      this.theater.updateState({ busy: false });
      this.applyRolePromptToST();
      setTimeout(() => refresh(true), 120);
      setTimeout(() => refresh(false), 550);
    });
    es.on(et.GENERATION_STOPPED, () => {
      this.theater.clearLiveStream();
      this.theater.updateState({ busy: false });
      refresh(false);
    });
    es.on(et.STREAM_TOKEN_RECEIVED, (text) => {
      if (this.role !== "guest" && typeof text === "string") {
        this.theater.updateLiveStream(text, ctx?.name2 || "");
      }
    });
    es.on(et.MESSAGE_SENT, () => refresh(true));
    es.on(et.MESSAGE_RECEIVED, (_mesId, type) => {
      // 「仅下轮」纸条等正式剧情回复落地才销毁：开场白、斜杠命令插入的消息、后台 quiet 生成都不算（旧版 ST 不带 type，按最近一次生成类型判断）
      const genType = type || this.lastGenType;
      if (
        this.soloWhisperArmed &&
        type !== "first_message" &&
        type !== "command" &&
        genType !== "quiet" &&
        genType !== "impersonate"
      ) {
        this.soloWhisperArmed = false;
        this.consumeSoloOnceWhispers();
      }
      this.applyRolePromptToST();
      setTimeout(() => refresh(true), 160);
    });
    es.on(et.CHARACTER_MESSAGE_RENDERED, () => {
      setTimeout(() => refresh(false), 160);
      setTimeout(() => refresh(false), 550);
    });
    es.on(et.MESSAGE_EDITED, () => refresh(false));
    es.on(et.MESSAGE_DELETED, () => refresh(false));
    es.on(et.MESSAGE_SWIPED, () => {
      setTimeout(() => refresh(false), 160);
      setTimeout(() => refresh(false), 550);
    });
    es.on(et.CHAT_CHANGED, () => {
      this.soloWhisperArmed = false;
      this.theater.clearLiveStream();
      this.theater.updateState({ busy: false });
      setTimeout(() => {
        this.syncRoleBoardForCurrentCard();
        refresh(true);
      }, 180);
      setTimeout(() => refresh(false), 620);
    });

    window.addEventListener("st-coop:synced", () => refresh(true));
  }

  // 看门狗：剧场显示「正在生成」时每秒看一眼酒馆停止键，连续 3 秒不在生成就解除 busy（防止漏发 ENDED 卡死发送键）
  startBusyWatchdog() {
    if (this.busyWatchdog) return;
    let idleTicks = 0;
    const stop = () => {
      clearInterval(this.busyWatchdog);
      this.busyWatchdog = null;
    };
    this.busyWatchdog = setInterval(() => {
      // 搭档端的 busy 跟随房主同步，不归这里管；已经不 busy 就收工
      if (this.role === "guest" || !this.theater.state.busy) {
        stop();
        return;
      }
      idleTicks = isSTActuallyGenerating() ? 0 : idleTicks + 1;
      if (idleTicks >= 3) {
        stop();
        this.theater.updateState({ busy: false });
      }
    }, 1000);
  }

  registerSlashCommands() {
    if (this.slashRegistered) return;
    const ctx = getSTContext();
    if (!ctx) return;

    const handleCoopSlash = (_args, value) => {
      const raw = String(value || "").trim().toLowerCase();
      const parts = raw ? raw.split(/\s+/) : [];
      const action = parts[0] || "toggle";

      if (action === "theater" || action === "full" || action === "play") {
        this.ui.setPhoneView("orb");
        if (!this.theater.isOpen) {
          this.syncRoleBoardForCurrentCard();
          this.theater.updateState({
            busy: this.role === "guest" ? this.theater.state.busy : isSTActuallyGenerating(),
            ...(this.role === "idle" ? { whispers: this.soloWhispers.slice() } : {}),
          });
        }
        this.theater.toggle();
      } else if (action === "open" || action === "show") {
        this.ui.setPhoneView("open");
      } else if (action === "close" || action === "hide") {
        this.ui.setPhoneView("hidden");
      } else if (action === "orb" || action === "min") {
        if (parts[1] === "ball" || parts[1] === "clapper") {
          this.ui.setOrbStyle(parts[1]);
        }
        this.ui.setPhoneView("orb");
      } else if (action === "settings" || action === "config") {
        this.ui.openTab("settings");
      } else if (action === "reset") {
        this.ui.resetPositions();
      } else if (action === "theme" && parts[1]) {
        const aliasMap = {
          impasto: "impasto",
          oil: "impasto",
          atelier: "impasto",
          "impasto-night": "impasto-night",
          "oil-night": "impasto-night",
          night: "impasto-night",
          dark: "impasto-night",
          milk: "link-milk",
          "link-milk": "link-milk",
          pink: "link-milk",
          "link-night": "link-night",
          plum: "link-night",
          rose: "rose",
          amber: "amber",
          day: "day",
          of: "of",
        };
        const targetTheme = aliasMap[parts[1]] || parts[1];
        if (THEME_LABELS[targetTheme]) {
          this.ui.setTheme(targetTheme);
          notifyUser("info", `已切换主题：${THEME_LABELS[targetTheme]}`);
        } else {
          notifyUser("warning", "可用主题：impasto / impasto-night / link-milk / link-night / rose / amber / day / of");
        }
      } else {
        this.ui.togglePhone();
      }
      return "";
    };

    try {
      if (ctx.SlashCommandParser && ctx.SlashCommand && typeof ctx.SlashCommand.fromProps === "function") {
        ctx.SlashCommandParser.addCommandObject(
          ctx.SlashCommand.fromProps({
            name: "coop",
            callback: handleCoopSlash,
            helpString: "开关 COOP LINK 场控小窗或剧场（可选参数：theater / open / close / orb / settings / reset / theme impasto|impasto-night|link-milk|link-night|rose|amber|day|of）",
          })
        );
        this.slashRegistered = true;
        return;
      }
      if (typeof ctx.registerSlashCommand === "function") {
        ctx.registerSlashCommand("coop", handleCoopSlash, [], "开关 COOP LINK 场控小窗或全游玩剧场", true, true);
        this.slashRegistered = true;
      }
    } catch {
      // 某些旧版或测试环境未暴露命令注册器时静默忽略
    }
  }

  async testRelayHealth(rawUrl) {
    const urlToTest = rawUrl || this.settings.relayUrl;
    const pendingPatch = {
      healthMessage: "正在四项体检（HTTP / WSS 握手 / 伴侣页 / E2EE）...",
      healthOk: null,
      diagnostics: null,
    };
    this.ui.updateState(pendingPatch);
    this.theater.updateState(pendingPatch);

    const diag = await probeRelayDiagnostics(urlToTest);
    if (diag.wsBase) {
      const savePatch = { relayUrl: diag.wsBase };
      if (!isLocalRelayUrl(diag.wsBase)) {
        savePatch.cloudRelayUrl = diag.wsBase;
      }
      this.settings = saveSettings({ ...this.settings, ...savePatch });
      this.ui.syncSettingsToInputs(this.settings);
    }

    const resultPatch = {
      relayUrl: this.settings.relayUrl,
      cloudRelayUrl: this.settings.cloudRelayUrl,
      healthMessage: diag.diagnosis ? `${diag.summary} — ${diag.diagnosis}` : diag.summary,
      healthOk: diag.ok,
      diagnostics: diag,
    };
    this.ui.updateState(resultPatch);
    this.theater.updateState(resultPatch);
  }

  openCompanionPage(rawUrl) {
    try {
      const httpBase = relayToHttpBaseUrl(rawUrl || this.settings.relayUrl);
      const target = this.inviteCode ? `${httpBase}/#coop=${encodeURIComponent(this.inviteCode)}` : httpBase;
      window.open(target, "_blank", "noopener");
    } catch (err) {
      notifyUser("warning", `无法打开伴侣页：${err?.message || err}`);
    }
  }

  async copyCompanionUrl(code) {
    try {
      const httpBase = relayToHttpBaseUrl(this.settings.relayUrl);
      const url = `${httpBase}/#coop=${encodeURIComponent(code || this.inviteCode)}`;
      await this.copyPlainText(url, "手机免装伴侣页 / 一键直连链接已复制！");
    } catch (err) {
      notifyUser("warning", `生成伴侣页链接失败：${err?.message || err}`);
    }
  }

  async createRoom() {
    if (this.role !== "idle") {
      this.disconnect("切换房间");
    }

    try {
      const roomId = generateRoomId();
      const passphrase = generatePassphrase();
      const inviteCode = formatInviteCode(roomId, passphrase);
      const key = await deriveRoomKey(roomId, passphrase);
      const peerId = getOrCreateSessionPeerId("host");

      this.role = "host";
      this.inviteCode = inviteCode;
      // 房主引擎有自己的纸条注入；单人纸条先撤下，回到单人再恢复（免得单人「仅下轮」纸条在联机里每轮残留）
      this.applySoloWhispersToST();

      const transport = this.buildTransport({
        roomId,
        key,
        peerId,
        role: "host",
      });

      const hostEngine = new HostEngine({
        transport,
        getContext: getSTContext,
        getSettings: () => this.settings,
        notify: notifyUser,
        onPoke: () => this.ui.shakeAttention(),
        onStateChange: (state) => {
          if (state.roleBoard) {
            this.roleBoard = { ...this.roleBoard, ...state.roleBoard, analyzing: this.roleBoard.analyzing };
            this.applyRolePromptToST();
          }
          const patch = {
            role: "host",
            mode: state.mode,
            requireApproval: state.requireApproval,
            busy: state.busy,
            rev: state.rev,
            members: state.members,
            batchQueue: state.batchQueue,
            pendingGuests: state.pendingGuests,
            privateChat: state.privateChat,
            whispers: state.whispers,
            roleBoard: this.roleBoard,
            myPeerId: "host",
          };
          this.ui.updateState(patch);
          this.theater.updateState({ ...patch, inviteCode });
          if (state.busy) this.startBusyWatchdog();
        },
      });

      this.transport = transport;
      this.engine = hostEngine;

      const initHostPatch = {
        role: "host",
        mode: hostEngine.mode,
        requireApproval: hostEngine.requireApproval,
        inviteCode,
        transportStatus: TRANSPORT_STATUS.CONNECTING,
        statusDetail: "正在创建房间并连接中转...",
        members: hostEngine.getMembersSnapshot(),
        batchQueue: [],
        pendingGuests: [],
        privateChat: [],
        whispers: [],
      };
      this.ui.updateState(initHostPatch);
      this.theater.updateState(initHostPatch);

      hostEngine.start();
      this.syncRoleBoardForCurrentCard();
      hostEngine.setRoleBoard(this.roleBoard, false);
      transport.connect();
      notifyUser("success", "加密房间已创建，复制邀请码发给搭档即可联机！");
    } catch (err) {
      this.disconnect();
      notifyUser("error", `创建房间失败：${err?.message || err}`);
    }
  }

  async joinRoom(rawInviteCode) {
    if (this.role !== "idle") {
      this.disconnect("切换房间");
    }

    try {
      const parsed = parseInviteInput(rawInviteCode);
      const { roomId, passphrase } = parsed;
      if (parsed.relayUrl) {
        const relayPatch = { relayUrl: parsed.relayUrl };
        if (!isLocalRelayUrl(parsed.relayUrl)) {
          relayPatch.cloudRelayUrl = parsed.relayUrl;
        }
        this.settings = saveSettings({ ...this.settings, ...relayPatch });
        this.ui.syncSettingsToInputs(this.settings);
        this.ui.updateState(relayPatch);
        notifyUser("info", `已自动从链接识别 Cloudflare 节点：${parsed.relayUrl}`);
      }
      const inviteCode = formatInviteCode(roomId, passphrase);
      const key = await deriveRoomKey(roomId, passphrase);
      const peerId = getOrCreateSessionPeerId("guest");

      this.role = "guest";
      this.inviteCode = inviteCode;
      this.applySoloWhispersToST(); // 联机期间撤下单人纸条注入

      const transport = this.buildTransport({
        roomId,
        key,
        peerId,
        role: "guest",
      });

      const guestEngine = new GuestEngine({
        transport,
        getContext: getSTContext,
        getSettings: () => this.settings,
        notify: notifyUser,
        onPoke: () => this.ui.shakeAttention(),
        onStateChange: (state) => {
          const patch = {
            role: "guest",
            mode: state.mode,
            busy: state.busy,
            approvalPending: state.approvalPending,
            rev: state.rev,
            hostOnline: state.hostOnline,
            hostCharacterName: state.hostCharacterName,
            hostCharacterProfile: state.hostCharacterProfile,
            localCharacterName: state.localCharacterName,
            characterMismatch: state.characterMismatch,
            members: state.members,
            batchQueue: state.batchQueue,
            myDraft: state.myDraft,
            privateChat: state.privateChat,
            whisperSummary: state.whisperSummary,
            roleBoard: state.roleBoard,
            myPeerId: transport.peerId,
          };
          this.ui.updateState(patch);
          this.theater.updateState({ ...patch, inviteCode });
        },
      });

      this.transport = transport;
      this.engine = guestEngine;

      const initGuestPatch = {
        role: "guest",
        mode: "alt",
        approvalPending: false,
        inviteCode,
        transportStatus: TRANSPORT_STATUS.CONNECTING,
        statusDetail: "正在连接房间并校验加密口令...",
        characterMismatch: false,
        members: [],
        batchQueue: [],
        myDraft: null,
        privateChat: [],
        whisperSummary: [],
      };
      this.ui.updateState(initGuestPatch);
      this.theater.updateState(initGuestPatch);

      guestEngine.start();
      transport.connect();
      notifyUser("info", "正在接入加密房间，本地 AI 发送已自动拦截为联机模式。");
    } catch (err) {
      this.disconnect();
      notifyUser("error", `加入房间失败：${err?.message || err}`);
    }
  }

  buildTransport({ roomId, key, peerId, role }) {
    return new CoopTransport({
      relayUrl: this.settings.relayUrl,
      roomId,
      key,
      peerId,
      role,
      onStatus: (status, detail) => {
        const statusPatch = {
          transportStatus: status,
          statusDetail: detail,
        };
        this.ui.updateState(statusPatch);
        this.theater.updateState(statusPatch);
      },
      onJoined: () => {
        if (this.engine && typeof this.engine.handleJoined === "function") {
          this.engine.handleJoined();
        }
      },
      onPeers: (peers) => {
        if (this.engine && typeof this.engine.handlePeersChanged === "function") {
          this.engine.handlePeersChanged(peers);
        }
      },
      onPayload: (payload, from) => {
        // 搭档端只认房主发来的直播预览，别的搭档不能往剧场里塞假文字
        const fromHost = this.role !== "guest" || this.engine?.isFromHost?.(from) === true;
        if (this.role === "guest" && fromHost && payload?.kind === "STREAM_CHUNK" && typeof payload.text === "string") {
          this.theater.updateLiveStream(payload.text, payload.characterName || "");
        } else if (this.role === "guest" && fromHost && (payload?.kind === "MSG_COMMIT" || payload?.kind === "SYNC_FULL")) {
          this.theater.clearLiveStream();
        }
        if (this.engine && typeof this.engine.handleIncomingPayload === "function") {
          this.engine.handleIncomingPayload(payload, from).catch((err) => {
            notifyUser("error", `处理联机消息失败：${err?.message || err}`);
          });
        }
      },
      onError: (code, message) => {
        notifyUser("error", `中转错误 (${code})：${message}`);
      },
      onDecryptError: () => {
        // 节流：10 秒内最多提示一次，坏包连发时不刷屏
        const now = Date.now();
        if (now - this.lastDecryptErrorAt < 10000) return;
        this.lastDecryptErrorAt = now;
        notifyUser("error", "解密失败：房间口令不匹配或数据被损坏，请核对完整邀请码。");
      },
      onKicked: (reason) => {
        notifyUser("error", reason || "你已被房主移出房间。");
        this.disconnect(reason || "已被房主移出房间");
      },
    });
  }

  async rotateRoom() {
    if (this.role !== "host") return;
    notifyUser("info", "正在更换房间号与加密口令，旧房间连接将自动失效...");
    await this.createRoom();
  }

  async setHostMode(mode) {
    this.settings = saveSettings({ ...this.settings, coopMode: mode });
    if (this.role === "host" && this.engine) {
      await this.engine.setMode(mode);
    }
  }

  setHostApproval(enabled) {
    if (this.role === "host" && this.engine) {
      this.engine.setRequireApproval(enabled);
    }
  }

  async approveGuest(peerId) {
    if (this.role === "host" && this.engine) {
      await this.engine.approveGuest(peerId);
    }
  }

  async rejectGuest(peerId) {
    if (this.role === "host" && this.engine) {
      await this.engine.rejectGuest(peerId);
    }
  }

  kickGuest(peerId) {
    if (this.role === "host" && this.engine) {
      this.engine.kickGuest(peerId);
    }
  }

  async flushHostBatch() {
    if (this.role === "host" && this.engine) {
      await this.engine.flushBatchWithoutHost();
    }
  }

  async clearHostBatch() {
    if (this.role === "host" && this.engine) {
      await this.engine.clearBatchQueue();
    }
  }

  async cancelGuestDraft() {
    if (this.role === "guest" && this.engine) {
      await this.engine.cancelMyDraft();
    }
  }

  async sendPoke() {
    if (this.role === "host" && this.engine) {
      await this.engine.pokeGuests();
    } else if (this.role === "guest" && this.engine) {
      await this.engine.pokeHost();
    }
  }

  async sendPrivateChat(text) {
    if (this.engine && typeof this.engine.sendPrivateMessage === "function") {
      await this.engine.sendPrivateMessage(text);
    }
  }

  async sendWhisper(text, sticky) {
    if (this.role === "host" && this.engine) {
      await this.engine.addWhisperNote(text, sticky);
      notifyUser("success", "隐藏指令已注入房主 Prompt，下一轮自动生效。");
    } else if (this.role === "guest" && this.engine) {
      await this.engine.sendWhisperNote(text, sticky);
    } else {
      const ctx = getSTContext();
      const item = {
        id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        fromName: this.settings.roleName || ctx?.name1 || "我",
        text: String(text || "").trim().slice(0, 600),
        sticky: Boolean(sticky),
        ts: Date.now(),
      };
      if (!item.text) return;
      this.soloWhispers.push(item);
      this.applySoloWhispersToST();
      this.theater.updateState({ whispers: this.soloWhispers.slice() });
      notifyUser("success", "已静默注入酒馆下一轮 Prompt！");
    }
  }

  async clearWhispers(id) {
    if (this.role === "host" && this.engine) {
      await this.engine.clearWhispers(id);
    } else if (this.role === "idle") {
      this.soloWhispers = id ? this.soloWhispers.filter((w) => w.id !== id) : [];
      this.applySoloWhispersToST();
      this.theater.updateState({ whispers: this.soloWhispers.slice() });
    }
  }

  applySoloWhispersToST() {
    const ctx = getSTContext();
    if (!ctx || typeof ctx.setExtensionPrompt !== "function") return;
    // 单人纸条只在单人模式注入；联机时清空（房主引擎另有纸条）
    if (this.role !== "idle" || this.soloWhispers.length === 0) {
      try { ctx.setExtensionPrompt(SOLO_WHISPER_PROMPT_KEY, "", 1, 1); } catch {}
      return;
    }
    const lines = this.soloWhispers.map((w) => `- [${w.fromName}的导演指令] ${w.text}`).join("\n");
    const prompt = `[OOC 隐藏导演指令（自然融入接下来的剧情，不要直接复述或点破指令本身）]\n${lines}`;
    try { ctx.setExtensionPrompt(SOLO_WHISPER_PROMPT_KEY, prompt, 1, 1, false, 0); } catch {}
  }

  consumeSoloOnceWhispers() {
    if (this.role !== "idle") return;
    if (!this.soloWhispers.some((w) => !w.sticky)) return;
    this.soloWhispers = this.soloWhispers.filter((w) => w.sticky);
    this.applySoloWhispersToST();
    this.theater.updateState({ whispers: this.soloWhispers.slice() });
  }

  // ───────── 提取人物 + 自由认领 + 静默注入酒馆 AI ─────────

  syncRoleBoardForCurrentCard() {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    const fp = getCardFingerprint(ctx);
    if (!fp) return;
    if (this.roleBoard.fingerprint === fp && this.roleBoard.roles.length > 0) {
      this.theater.updateState({ roleBoard: this.roleBoard, myPeerId: "host" });
      return;
    }
    this.savedRoleBackup = null;
    const cached = getCachedCardAnalysis(fp);
    if (cached) {
      this.roleBoard = {
        fingerprint: fp,
        analyzedBy: cached.analyzedBy || "quick",
        analyzing: false,
        rewritingOpening: false,
        hasSaved: true,
        pendingSave: false,
        canRevert: false,
        roles: cached.roles || [],
        cleanProfile: cached.cleanProfile || "",
        cleanScenario: cached.cleanScenario || "",
        strippedNotes: cached.strippedNotes || "",
        claims: {},
        injectEnabled: this.roleBoard.injectEnabled !== false,
        useCleanProfile: Boolean(this.roleBoard.useCleanProfile),
      };
    } else {
      const card = extractActiveCharacterPayload(ctx);
      const quick = card ? quickExtractRolesFromCard(card) : null;
      this.roleBoard = {
        fingerprint: fp,
        analyzedBy: quick?.roles?.length ? "quick" : "",
        analyzing: false,
        rewritingOpening: false,
        hasSaved: false,
        pendingSave: false,
        canRevert: false,
        roles: quick?.roles || [],
        cleanProfile: quick?.cleanProfile || "",
        cleanScenario: quick?.cleanScenario || "",
        strippedNotes: quick?.strippedNotes || "",
        claims: {},
        injectEnabled: this.roleBoard.injectEnabled !== false,
        useCleanProfile: Boolean(this.roleBoard.useCleanProfile),
      };
    }
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
  }

  applyRolePromptToST() {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    if (!ctx || typeof ctx.setExtensionPrompt !== "function") return;
    const prompt = buildRoleCastPrompt(this.roleBoard, { chat: ctx?.chat || [] });
    try {
      ctx.setExtensionPrompt(ROLE_PROMPT_KEY, prompt, 1, 2, false, 0);
    } catch {
      // ignore
    }
  }

  pushRoleBoardUpdate() {
    this.theater.updateState({ roleBoard: { ...this.roleBoard }, myPeerId: "host" });
    if (this.role === "host" && this.engine) {
      this.engine.setRoleBoard(this.roleBoard, true);
    }
  }

  snapshotBoardForRevert(fp) {
    const cached = getCachedCardAnalysis(fp);
    if (cached && Array.isArray(cached.roles) && cached.roles.length > 0) {
      return {
        analyzedBy: cached.analyzedBy || "saved",
        roles: cached.roles.map((r) => ({ ...r })),
        cleanProfile: cached.cleanProfile || "",
        cleanScenario: cached.cleanScenario || "",
        strippedNotes: cached.strippedNotes || "",
      };
    }
    if (this.roleBoard.fingerprint === fp && Array.isArray(this.roleBoard.roles) && this.roleBoard.roles.length > 0) {
      return {
        analyzedBy: this.roleBoard.analyzedBy || "quick",
        roles: this.roleBoard.roles.map((r) => ({ ...r })),
        cleanProfile: this.roleBoard.cleanProfile || "",
        cleanScenario: this.roleBoard.cleanScenario || "",
        strippedNotes: this.roleBoard.strippedNotes || "",
      };
    }
    return null;
  }

  async handleAnalyzeCard(mode = "ai") {
    if (this.role === "guest") {
      notifyUser("warning", "提取人物由房主端统一执行并自动同步给你。");
      return;
    }
    const ctx = getSTContext();
    const card = extractActiveCharacterPayload(ctx);
    if (!card) {
      notifyUser("warning", "请先在「换卡」里选中一张酒馆角色卡。");
      return;
    }

    const existingSaved = Boolean(getCachedCardAnalysis(card.fingerprint));
    const backup = this.snapshotBoardForRevert(card.fingerprint);

    if (mode === "quick") {
      const quick = quickExtractRolesFromCard(card);
      this.savedRoleBackup = backup;
      this.roleBoard = {
        ...this.roleBoard,
        fingerprint: card.fingerprint,
        ...quick,
        analyzing: false,
        hasSaved: existingSaved,
        pendingSave: true,
        canRevert: Boolean(backup),
        claims: {},
      };
      this.applyRolePromptToST();
      this.pushRoleBoardUpdate();
      notifyUser("success", `已极速提取 ${quick.roles.length} 位人物（预览中，满意可点「覆盖保存到本地」）。`);
      return;
    }

    this.roleBoard = { ...this.roleBoard, analyzing: true };
    this.theater.updateState({ roleBoard: { ...this.roleBoard } });
    notifyUser("info", `正在调用酒馆当前 AI 深度提取「${card.name}」与内置世界书中的人物，请稍候…`);

    try {
      const analyzed = await analyzeCardWithST(ctx);
      this.savedRoleBackup = backup;
      this.roleBoard = {
        ...this.roleBoard,
        fingerprint: card.fingerprint,
        ...analyzed,
        analyzing: false,
        hasSaved: existingSaved,
        pendingSave: true,
        canRevert: Boolean(backup),
        claims: {},
      };
      this.applyRolePromptToST();
      this.pushRoleBoardUpdate();
      notifyUser(
        "success",
        `AI 提取人物完成（共 ${analyzed.roles.length} 位）！旧版缓存仍安全保留，满意请点「💾 保存/覆盖到本地」。`
      );
    } catch (err) {
      this.roleBoard = { ...this.roleBoard, analyzing: false };
      this.theater.updateState({ roleBoard: { ...this.roleBoard } });
      notifyUser("error", `AI 提取人物失败：${err?.message || err}`);
    }
  }

  handleSaveRoleBoard() {
    if (this.role === "guest") return;
    const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
    if (!fp) {
      notifyUser("warning", "请先选中一张角色卡再保存。");
      return;
    }
    const ok = saveCachedCardAnalysis(fp, this.roleBoard);
    if (!ok) {
      notifyUser("error", "本地保存失败（浏览器存储空间可能已满）。");
      return;
    }
    this.savedRoleBackup = null;
    this.roleBoard = {
      ...this.roleBoard,
      fingerprint: fp,
      hasSaved: true,
      pendingSave: false,
      canRevert: false,
    };
    this.pushRoleBoardUpdate();
    notifyUser("success", "💾 人物设定已覆盖保存到本地，下次切回此卡秒载入！");
  }

  handleRevertRoleBoard() {
    if (this.role === "guest") return;
    const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
    const fallback = this.savedRoleBackup || (fp ? getCachedCardAnalysis(fp) : null);
    if (!fallback || !Array.isArray(fallback.roles)) {
      notifyUser("warning", "没有可退回的旧版人物设定。");
      return;
    }
    this.savedRoleBackup = null;
    this.roleBoard = {
      ...this.roleBoard,
      fingerprint: fp,
      analyzedBy: fallback.analyzedBy || "quick",
      roles: fallback.roles.map((r) => ({ ...r })),
      cleanProfile: fallback.cleanProfile || "",
      cleanScenario: fallback.cleanScenario || "",
      strippedNotes: fallback.strippedNotes || "",
      hasSaved: Boolean(fp && getCachedCardAnalysis(fp)),
      pendingSave: false,
      canRevert: false,
      claims: {},
    };
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
    notifyUser("info", "↩️ 已退回至上一版人物设定。");
  }

  handleExportRoleBoard() {
    const ctx = getSTContext();
    const cardName = ctx?.name2 || "角色卡";
    const json = exportCardAnalysisJson(cardName, this.roleBoard);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${cardName.replace(/[\\/:*?"<>|]/g, "_")}_人物库.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notifyUser("success", "📤 已导出本地人物库 JSON 文件。");
  }

  handleImportRoleBoard(rawText) {
    if (this.role === "guest") return;
    try {
      const imported = parseImportedCardAnalysisJson(rawText);
      const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
      const backup = this.snapshotBoardForRevert(fp);
      this.savedRoleBackup = backup;
      this.roleBoard = {
        ...this.roleBoard,
        fingerprint: fp,
        ...imported,
        analyzing: false,
        hasSaved: Boolean(fp && getCachedCardAnalysis(fp)),
        pendingSave: true,
        canRevert: Boolean(backup),
        claims: {},
      };
      this.applyRolePromptToST();
      this.pushRoleBoardUpdate();
      notifyUser("success", `📥 已导入 ${imported.roles.length} 位人物（预览中），满意请点「💾 覆盖保存到本地」。`);
    } catch (err) {
      notifyUser("error", err?.message || "导入 JSON 失败。");
    }
  }

  handleEditRole(roleId, patch) {
    if (this.role === "guest") return;
    const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
    if (!this.savedRoleBackup) {
      this.savedRoleBackup = this.snapshotBoardForRevert(fp);
    }
    const nextRoles = (this.roleBoard.roles || []).map((r) => {
      if (r.id !== roleId) return r;
      return {
        ...r,
        name: String(patch?.name || r.name).trim().slice(0, 60) || r.name,
        summary: String(patch?.summary ?? r.summary).trim().slice(0, 240),
        tone: String(patch?.tone ?? r.tone).trim().slice(0, 140),
        secret: String(patch?.secret ?? r.secret).trim().slice(0, 200),
        goal: String(patch?.goal ?? r.goal).trim().slice(0, 200),
      };
    });
    const claims = { ...(this.roleBoard.claims || {}) };
    const edited = nextRoles.find((r) => r.id === roleId);
    if (edited) {
      for (const [slot, c] of Object.entries(claims)) {
        if (c && c.roleId === roleId) {
          claims[slot] = { ...c, roleName: edited.name };
        }
      }
    }
    this.roleBoard = {
      ...this.roleBoard,
      roles: nextRoles,
      claims,
      pendingSave: true,
      canRevert: Boolean(this.savedRoleBackup),
    };
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
    notifyUser("success", `已更新「${edited?.name || "人物"}」人设（可点顶部「💾 保存/覆盖到本地」持久化）。`);
  }

  handleDeleteRole(roleId) {
    if (this.role === "guest") return;
    const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
    if (!this.savedRoleBackup) {
      this.savedRoleBackup = this.snapshotBoardForRevert(fp);
    }
    const target = (this.roleBoard.roles || []).find((r) => r.id === roleId);
    const nextRoles = (this.roleBoard.roles || []).filter((r) => r.id !== roleId);
    const claims = { ...(this.roleBoard.claims || {}) };
    for (const [slot, c] of Object.entries(claims)) {
      if (c && c.roleId === roleId) delete claims[slot];
    }
    this.roleBoard = {
      ...this.roleBoard,
      roles: nextRoles,
      claims,
      pendingSave: true,
      canRevert: Boolean(this.savedRoleBackup),
    };
    // 删光人物也只是预览，本地存档只在点「保存」时改写
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
    notifyUser("info", `已移除人物「${target?.name || roleId}」。`);
  }

  async handleRewriteOpening() {
    if (this.role === "guest") {
      notifyUser("warning", "重拍开场白由房主端执行并自动同步。");
      return;
    }
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat)) {
      notifyUser("warning", "未检测到当前酒馆对话上下文。");
      return;
    }
    // 重拍会把新开场塞进第 1 楼的候选里：第 1 楼是玩家自己或系统消息时不能动
    if (ctx.chat[0] && (ctx.chat[0].is_user || ctx.chat[0].is_system)) {
      notifyUser("warning", "第 1 楼不是角色开场白，不能重拍。");
      return;
    }
    this.roleBoard = { ...this.roleBoard, rewritingOpening: true };
    this.theater.updateState({ roleBoard: { ...this.roleBoard } });
    notifyUser("info", "🎬 正在调用酒馆 AI 按已选人物重拍开场白（原开场将完整保留在上一页候选）…");

    try {
      const nextOpening = await rewriteOpeningForRolesWithST(ctx, this.roleBoard);
      if (ctx.chat.length === 0) {
        ctx.chat.push({
          name: ctx.name2 || "角色",
          is_user: false,
          is_system: false,
          mes: nextOpening,
          swipes: [nextOpening],
          swipe_id: 0,
          extra: {},
        });
      } else {
        const msg0 = ctx.chat[0];
        const prevSwipes =
          Array.isArray(msg0.swipes) && msg0.swipes.length > 0 ? msg0.swipes.slice() : [String(msg0.mes || "")];
        prevSwipes.push(nextOpening);
        msg0.swipes = prevSwipes;
        if (Array.isArray(msg0.swipe_info)) {
          msg0.swipe_info.push({ send_date: Date.now(), gen_started: Date.now(), gen_finished: Date.now(), extra: {} });
        }
        msg0.swipe_id = prevSwipes.length - 1;
        msg0.mes = nextOpening;
      }

      if (typeof ctx.saveChat === "function") await ctx.saveChat();
      if (typeof ctx.reloadCurrentChat === "function") await ctx.reloadCurrentChat();
      ctx.eventSource?.emit?.(ctx.event_types?.MESSAGE_SWIPED, 0);

      if (this.role === "host" && this.engine) {
        await this.engine.sendFullSync("all");
      }
      this.roleBoard = { ...this.roleBoard, rewritingOpening: false };
      this.applyRolePromptToST();
      this.pushRoleBoardUpdate();
      setTimeout(() => this.theater.refreshStory(false), 180);
      setTimeout(() => this.theater.refreshStory(false), 550);
      notifyUser("success", "✨ 已按已选人物重拍开场白！原开场白保留在第 1 楼 ◀ 上一页候选，随时可切回。");
    } catch (err) {
      this.roleBoard = { ...this.roleBoard, rewritingOpening: false };
      this.theater.updateState({ roleBoard: { ...this.roleBoard } });
      notifyUser("error", `重拍开场白失败：${err?.message || err}`);
    }
  }

  async handleClaimRole(roleId, targetSlot = "me") {
    const board = this.role === "guest" ? this.engine?.roleBoard : this.roleBoard;
    const role = board?.roles?.find((r) => r.id === roleId) || null;

    if (this.role === "guest" && this.engine) {
      await this.engine.claimRole(role ? role.id : "");
      if (role) {
        this.settings = saveSettings({ ...this.settings, roleName: role.name });
        this.ui.syncSettingsToInputs(this.settings);
        notifyUser("success", `已认领「${role.name}」，发台词将自动带角色名前缀！`);
      }
      return;
    }

    const slot = targetSlot === "ai" ? "ai" : "host";
    const claims = { ...(this.roleBoard.claims || {}) };
    if (!role || claims[slot]?.roleId === role.id) {
      delete claims[slot];
    } else {
      const ctx = getSTContext();
      const label = slot === "ai" ? "AI" : (this.settings.nickname || ctx?.name1 || "房主");
      claims[slot] = { roleId: role.id, roleName: role.name, playerLabel: label };
      if (slot === "host") {
        this.settings = saveSettings({ ...this.settings, roleName: role.name });
        this.ui.syncSettingsToInputs(this.settings);
        notifyUser("success", `已认领「${role.name}」，角色秘密与扮演分工已静默注入酒馆 AI！`);
      } else {
        notifyUser("info", `已指定 AI 重点扮演「${role.name}」。`);
      }
    }
    this.roleBoard = { ...this.roleBoard, claims };
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
  }

  handleAddManualRole(roleObj) {
    if (this.role === "guest") return;
    const name = String(roleObj?.name || "").trim().slice(0, 60);
    if (!name) return;
    const fp = this.roleBoard.fingerprint || getCardFingerprint(getSTContext());
    if (!this.savedRoleBackup) {
      this.savedRoleBackup = this.snapshotBoardForRevert(fp);
    }
    const nextRole = {
      id: `rm_${Date.now().toString(36)}`,
      name,
      summary: String(roleObj?.summary || "自定义添加的可扮演人物。").trim().slice(0, 200),
      tone: String(roleObj?.tone || "由扮演者自由发挥").trim().slice(0, 120),
      secret: String(roleObj?.secret || "").trim().slice(0, 160),
      goal: String(roleObj?.goal || "").trim().slice(0, 160),
    };
    const nextRoles = [...(this.roleBoard.roles || []), nextRole];
    this.roleBoard = {
      ...this.roleBoard,
      fingerprint: fp,
      roles: nextRoles,
      pendingSave: true,
      canRevert: Boolean(this.savedRoleBackup),
    };
    this.pushRoleBoardUpdate();
    notifyUser("success", `已新增人物「${name}」（可点顶部「💾 保存/覆盖到本地」持久化）。`);
  }

  handleToggleRoleInject(field, value) {
    if (this.role === "guest") return;
    if (field === "injectEnabled") {
      this.roleBoard = { ...this.roleBoard, injectEnabled: Boolean(value) };
    } else if (field === "useCleanProfile") {
      this.roleBoard = { ...this.roleBoard, useCleanProfile: Boolean(value) };
    }
    this.applyRolePromptToST();
    this.pushRoleBoardUpdate();
  }

  // ───────── 剧场全游玩操控桥接（单人 / 房主 / 搭档统一入口） ─────────

  async handleTheaterSend(text) {
    if (this.role === "guest" && this.engine) {
      await this.engine.sendDraft(text);
      return;
    }
    if (this.role === "host" && this.engine && this.engine.mode === "batch" && this.engine.batchQueue.size > 0) {
      await this.engine.submitHostBatch(text);
      return;
    }
    const textarea = document.getElementById("send_textarea");
    const sendBtn = document.getElementById("send_but");
    if (!textarea || !sendBtn) {
      notifyUser("error", "未找到酒馆底部输入框。");
      return;
    }
    textarea.value = text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    sendBtn.click();
  }

  handleTheaterStop() {
    const ctx = getSTContext();
    if (typeof ctx?.stopGeneration === "function") {
      ctx.stopGeneration();
      return;
    }
    document.getElementById("mes_stop")?.click();
  }

  handleTheaterRegenerate() {
    if (this.role === "guest") return;
    // 优先点酒馆原生「重新生成」菜单项：自带防重入（生成中不会再触发）和群聊分支
    const regenOption = document.getElementById("option_regenerate");
    if (regenOption) {
      regenOption.click();
      return;
    }
    const ctx = getSTContext();
    if (typeof ctx?.generate === "function") {
      ctx.generate("regenerate");
    }
  }

  handleTheaterSwipe(idx, dir) {
    if (this.role === "guest") return;
    const selector = `.mes[mesid="${idx}"] .${dir === "left" ? "swipe_left" : "swipe_right"}`;
    const btn = document.querySelector(selector);
    if (btn) {
      btn.click();
    } else {
      notifyUser("info", "当前楼层不支持切换候选。");
    }
  }

  // 先同步判断能不能改：返回 false 时剧场保留编辑框和草稿
  handleTheaterEdit(idx, nextText) {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat) || !ctx.chat[idx]) return;
    // 生成中改楼会 reloadCurrentChat（先 clearChat），会把正在写入的回复清掉
    if (isSTActuallyGenerating()) {
      notifyUser("warning", "AI 正在生成回复，请等生成结束（或先点停止）再保存修改。");
      return false;
    }
    return this.applyTheaterEdit(ctx, idx, nextText);
  }

  async applyTheaterEdit(ctx, idx, nextText) {
    ctx.chat[idx].mes = nextText;
    if (Array.isArray(ctx.chat[idx].swipes) && Number.isInteger(ctx.chat[idx].swipe_id)) {
      ctx.chat[idx].swipes[ctx.chat[idx].swipe_id] = nextText;
    }
    if (typeof ctx.saveChat === "function") await ctx.saveChat();
    if (typeof ctx.reloadCurrentChat === "function") await ctx.reloadCurrentChat();
    ctx.eventSource?.emit?.(ctx.event_types?.MESSAGE_EDITED, idx);
    this.theater.refreshStory(false);
  }

  async handleTheaterDelete(idx) {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat) || !ctx.chat[idx]) return;
    if (isSTActuallyGenerating()) {
      notifyUser("warning", "AI 正在生成回复，请等生成结束（或先点停止）再删除楼层。");
      return;
    }
    // 优先走酒馆原生删除：自带确认弹窗，同步楼层 DOM 与编号，不用整页重载聊天
    if (typeof ctx.deleteMessage === "function" && document.querySelector(`#chat .mes[mesid="${idx}"]`)) {
      try {
        await ctx.deleteMessage(idx, undefined, true);
      } catch (err) {
        notifyUser("error", `删除楼层失败：${err?.message || err}`);
      }
      this.theater.refreshStory(false);
      return;
    }
    // 旧版酒馆（没有 deleteMessage）或该楼不在酒馆页面里：先确认再删
    const confirmText = `确定删除第 ${idx + 1} 楼吗？删除后无法恢复。`;
    let confirmed = false;
    try {
      confirmed =
        typeof ctx.Popup?.show?.confirm === "function"
          ? await ctx.Popup.show.confirm("删除楼层", confirmText)
          : window.confirm(confirmText);
    } catch {
      confirmed = window.confirm(confirmText);
    }
    if (!confirmed || !ctx.chat[idx] || isSTActuallyGenerating()) return;
    ctx.chat.splice(idx, 1);
    if (typeof ctx.saveChat === "function") await ctx.saveChat();
    if (typeof ctx.reloadCurrentChat === "function") await ctx.reloadCurrentChat();
    ctx.eventSource?.emit?.(ctx.event_types?.MESSAGE_DELETED, ctx.chat.length);
    this.theater.refreshStory(false);
  }

  async handleTheaterSelectCharacter(charIdx) {
    const ctx = getSTContext();
    if (typeof ctx?.selectCharacterById === "function") {
      await ctx.selectCharacterById(charIdx);
      setTimeout(() => this.theater.refreshStory(true), 250);
    } else {
      notifyUser("warning", "当前酒馆版本不支持从扩展直接切卡，请回到原界面选择角色。");
    }
  }

  handleTheaterNewChat() {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    if (typeof ctx?.doNewChat === "function") {
      ctx.doNewChat({ deleteCurrentChat: false });
      return;
    }
    document.getElementById("option_start_new_chat")?.click();
  }

  async copyPlainText(text, successMsg = "已复制到剪贴板。") {
    try {
      await navigator.clipboard.writeText(text);
      notifyUser("success", successMsg);
      return;
    } catch {
      // Fallback for non-HTTPS LAN environments
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(ta);
      if (copied) {
        notifyUser("success", successMsg);
        return;
      }
    } catch {
      // ignore
    }
    notifyUser("info", text);
  }

  async triggerResync() {
    if (this.role === "host" && this.engine) {
      await this.engine.sendFullSync("all");
      notifyUser("info", "已向所有在线搭档推送全量聊天快照。");
    } else if (this.role === "guest" && this.engine) {
      await this.engine.requestResync(true);
      notifyUser("info", "已向房主请求重新同步聊天记录。");
    }
  }

  async copyInviteCode(code) {
    await this.copyPlainText(code, "邀请码已复制到剪贴板。");
  }

  disconnect(reason = "已断开联机") {
    if (this.engine) {
      this.engine.stop();
      this.engine = null;
    }
    if (this.transport) {
      this.transport.disconnect(reason);
      this.transport = null;
    }
    this.role = "idle";
    this.inviteCode = "";
    // 散场 / 被踢 / 换房码：认领只留房主本人和 AI 两个槽位，清掉搭档的，免得 AI 提示词还写着已离场的玩家
    const prevClaims = this.roleBoard.claims || {};
    const keptClaims = {};
    if (prevClaims.host) keptClaims.host = prevClaims.host;
    if (prevClaims.ai) keptClaims.ai = prevClaims.ai;
    this.roleBoard = { ...this.roleBoard, claims: keptClaims };
    this.applyRolePromptToST();
    this.applySoloWhispersToST(); // 回到单人：恢复单人纸条注入
    const resetPatch = {
      role: "idle",
      inviteCode: "",
      transportStatus: TRANSPORT_STATUS.DISCONNECTED,
      statusDetail: reason,
      busy: false,
      approvalPending: false,
      characterMismatch: false,
      members: [],
      batchQueue: [],
      myDraft: null,
      pendingGuests: [],
      privateChat: [],
      whispers: this.soloWhispers.slice(),
      whisperSummary: [],
      rev: 0,
    };
    this.ui.updateState(resetPatch);
    this.theater.clearLiveStream();
    this.theater.updateState({ ...resetPatch, roleBoard: { ...this.roleBoard }, myPeerId: "host" });
  }
}

const controller = new STCoopController();

if (typeof window !== "undefined") {
  if (typeof window.jQuery === "function") {
    window.jQuery(() => controller.init());
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => controller.init());
  } else {
    controller.init();
  }
}
