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

const EXTENSION_KEY = "st-coop";
const LOCAL_STORAGE_KEY = "st_coop_settings_v1";
const PEER_SESSION_KEY = "st_coop_peer_ids_v1";

const DEFAULT_SETTINGS = Object.freeze({
  relayUrl: "ws://127.0.0.1:8787",
  cloudRelayUrl: "",
  repoUrl: "https://github.com/fJForever/coop-link",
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
      onOpenTheater: (panel) => this.theater.open(panel),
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
          this.settings = saveSettings({ ...this.settings, ...patch });
          this.ui.syncSettingsToInputs(this.settings);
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

    es.on(et.GENERATION_STARTED, () => {
      this.theater.updateState({ busy: true });
    });
    es.on(et.GENERATION_ENDED, () => {
      this.theater.clearLiveStream();
      this.theater.updateState({ busy: false });
      setTimeout(() => refresh(true), 120);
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
    es.on(et.MESSAGE_RECEIVED, () => setTimeout(() => refresh(true), 160));
    es.on(et.CHARACTER_MESSAGE_RENDERED, () => setTimeout(() => refresh(false), 160));
    es.on(et.MESSAGE_EDITED, () => refresh(false));
    es.on(et.MESSAGE_DELETED, () => refresh(false));
    es.on(et.MESSAGE_SWIPED, () => setTimeout(() => refresh(false), 160));
    es.on(et.CHAT_CHANGED, () => setTimeout(() => refresh(true), 180));

    window.addEventListener("st-coop:synced", () => refresh(true));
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
          night: "link-night",
          dark: "link-night",
          milk: "link-milk",
          light: "link-milk",
          pink: "link-milk",
          impasto: "impasto",
          atelier: "impasto",
          oil: "impasto",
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
          notifyUser("warning", "可用主题：night / milk / impasto / rose / amber / day / of");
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
            helpString: "开关 COOP LINK 小手机或剧场（可选参数：theater / open / close / orb / settings / reset / theme night|milk|impasto|rose|amber|day|of）",
          })
        );
        this.slashRegistered = true;
        return;
      }
      if (typeof ctx.registerSlashCommand === "function") {
        ctx.registerSlashCommand("coop", handleCoopSlash, [], "开关 COOP LINK 小手机或全游玩剧场", true, true);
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
          };
          this.ui.updateState(patch);
          this.theater.updateState({ ...patch, inviteCode });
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
        if (this.role === "guest" && payload?.kind === "STREAM_CHUNK" && typeof payload.text === "string") {
          this.theater.updateLiveStream(payload.text, payload.characterName || "");
        } else if (this.role === "guest" && (payload?.kind === "MSG_COMMIT" || payload?.kind === "SYNC_FULL")) {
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
      notifyUser("success", "隐藏小纸条已注入房主 Prompt，下一轮自动生效。");
    } else if (this.role === "guest" && this.engine) {
      await this.engine.sendWhisperNote(text, sticky);
    }
  }

  async clearWhispers(id) {
    if (this.role === "host" && this.engine) {
      await this.engine.clearWhispers(id);
    }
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
    const ctx = getSTContext();
    if (typeof ctx?.generate === "function") {
      ctx.generate("regenerate");
      return;
    }
    document.getElementById("option_regenerate")?.click();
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

  async handleTheaterEdit(idx, nextText) {
    if (this.role === "guest") return;
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat) || !ctx.chat[idx]) return;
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
      whispers: [],
      whisperSummary: [],
      rev: 0,
    };
    this.ui.updateState(resetPatch);
    this.theater.clearLiveStream();
    this.theater.updateState(resetPatch);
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
