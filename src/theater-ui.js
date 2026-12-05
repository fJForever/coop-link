// ST-Coop 全游玩剧场模式（Theater Mode）：宽屏双栏 / 手机抽屉剧场骨架
// 打开脚本即可完整游玩酒馆核心功能：看剧 + 沙盒状态栏 + 切刷/换一段/编辑/删除 + 提取人物与认领 + 角色卡海报墙 + 联机合交 + 双人私聊 + 导演台

import { renderQrSvg } from "./qrcode.js";
import {
  DIRECTOR_TASTES,
  detectMissingOpeningRoles,
  drawSpiceOffers,
  extractActiveCharacterPayload,
} from "./card-analyzer.js";
import {
  escapeHtml,
  exportChatToMarkdown,
  installSandboxResizeListener,
  mirrorLiveSTFloorDom,
  renderStoryMessageHtml,
} from "./story-renderer.js";
import {
  DEFAULT_THEME,
  OTHER_THEMES,
  THEME_LABELS,
  isDarkTheme,
  toggleDayNightTheme,
} from "./ui.js";
import { isLocalRelayUrl, relayToHealthUrl, relayToHttpBaseUrl } from "./transport.js";

const THEATER_ID = "st-coop-theater";
const RECENT_WINDOW = 30;
const OFFICIAL_CF_DEPLOY_URL =
  "https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FfJForever%2Fcoop-link";

function maskCode(code) {
  if (!code) return "";
  const dot = code.indexOf(".");
  return dot > 0 ? `${code.slice(0, dot)}.${"•".repeat(Math.min(16, code.length - dot - 1))}` : "••••••••";
}

// 列表与小头像用酒馆缩略图（/characters/ 下是原始卡面 PNG，常有几 MB）；旧环境没有 getThumbnailUrl 时退回原图
function avatarThumbUrl(ctx, avatar) {
  if (!avatar) return "";
  try {
    if (typeof ctx?.getThumbnailUrl === "function") return ctx.getThumbnailUrl("avatar", avatar);
  } catch {
    // ignore
  }
  return `/characters/${encodeURIComponent(avatar)}`;
}

// 右栏输入框按这些属性认人（重绘前后同一个 key 视为同一个输入框）
const DRAFT_KEY_ATTRS = ["data-wh", "data-pm", "data-ov", "data-re", "data-st", "data-rm", "data-cp"];

function draftKeyOf(el) {
  for (const attr of DRAFT_KEY_ATTRS) {
    if (el.hasAttribute(attr)) return `${attr}=${el.getAttribute(attr)}`;
  }
  return "";
}

function readDraftField(el) {
  const isCheck = el.type === "checkbox";
  return {
    base: isCheck ? el.defaultChecked : el.defaultValue,
    val: isCheck ? el.checked : el.value,
  };
}

// 重绘前记下用户改过的草稿（和渲染初值不同的才算）以及焦点、选区
function collectPanelDrafts(wrap) {
  const drafts = new Map();
  let focus = null;
  wrap.querySelectorAll('input:not([type="file"]), textarea').forEach((el) => {
    const key = draftKeyOf(el);
    if (!key || el.readOnly) return;
    const field = readDraftField(el);
    if (field.val !== field.base) drafts.set(key, field);
    if (el === document.activeElement) {
      focus = { key, start: el.selectionStart, end: el.selectionEnd };
    }
  });
  return { drafts, focus };
}

// 重绘后把草稿填回去并恢复焦点；渲染初值本身变了（如设置被保存、人物被别人改过）就以新值为准
function restorePanelDrafts(wrap, { drafts, focus }) {
  if (drafts.size === 0 && !focus) return;
  wrap.querySelectorAll('input:not([type="file"]), textarea').forEach((el) => {
    const key = draftKeyOf(el);
    if (!key) return;
    const saved = drafts.get(key);
    if (saved && readDraftField(el).base === saved.base) {
      if (el.type === "checkbox") el.checked = saved.val;
      else el.value = saved.val;
    }
    if (focus && focus.key === key && document.activeElement !== el) {
      try {
        el.focus({ preventScroll: true });
        if (focus.start != null) el.setSelectionRange(focus.start, focus.end);
      } catch {
        // checkbox 等不支持选区
      }
    }
  });
}

// 故事栏签名：楼层内容与渲染开关都没变、酒馆原楼层 DOM 也没变（酒馆助手会稍后把代码块换成状态栏 iframe）时跳过整列重建
function buildStorySignature(chat, startIdx, flags) {
  const parts = [flags.chatId, chat.length, startIdx, flags.editingIdx, flags.renderHtmlBlocks ? 1 : 0, flags.showAllFloors ? 1 : 0, flags.role];
  for (let i = startIdx; i < chat.length; i++) {
    const msg = chat[i] || {};
    const mes = String(msg.mes || "");
    const swipeCount = Array.isArray(msg.swipes) ? msg.swipes.length : 0;
    let domTok = "";
    if (flags.renderHtmlBlocks && typeof document !== "undefined") {
      const orig = document.querySelector(`#chat .mes[mesid="${i}"] .mes_text`);
      domTok = orig
        ? `${orig.childElementCount}.${orig.getElementsByTagName("iframe").length}.${(orig.textContent || "").length}`
        : "-";
    }
    parts.push(
      `${msg.swipe_id ?? ""}/${swipeCount}|${msg.is_user ? 1 : 0}${msg.is_system ? 1 : 0}|${msg.name || ""}|${mes.length}|${mes.slice(-24)}|${domTok}`
    );
  }
  return parts.join("\n");
}

export class TheaterUI {
  constructor(options) {
    this.actions = options.actions;
    this.getContext = options.getContext;
    this.getSettings = options.getSettings;

    this.el = null;
    this.isOpen = false;
    this.rightPanel = "overview"; // overview | cards | room | chat | whisper | settings
    this.renderHtmlBlocks = true;
    this.showAllFloors = false;
    this.editingIdx = -1;
    this.cardSearch = "";
    this.inviteVisible = false;
    this.qrVisible = false;
    this.lastQrText = "";
    this.streamLiveText = "";
    this.streamLiveName = "";
    this.unreadPrivateCount = 0;
    this.lastSeenPrivateCount = 0;
    this.showBigPortrait = false;
    this.showAddRole = false;
    this.editingRoleId = "";
    this.showCleanProfile = false;
    this.spiceOffers = [];
    this.mobileDrawerOpen = false;
    this.storySig = "";
    this.storyRefreshTimer = null;
    this.pendingStoryScroll = false;

    this.state = {
      theme: DEFAULT_THEME,
      role: "idle", // idle | host | guest
      myPeerId: "host",
      mode: "batch",
      busy: false,
      approvalPending: false,
      inviteCode: "",
      statusDetail: "单人游玩中，随时可创建或加入加密联机房间。",
      rev: 0,
      members: [],
      batchQueue: [],
      myDraft: null,
      pendingGuests: [],
      privateChat: [],
      whispers: [],
      whisperSummary: [],
      roleBoard: null,
      characterMismatch: false,
      hostCharacterName: "",
      localCharacterName: "",
      requireApproval: false,
      healthMessage: "",
      healthOk: null,
      diagnostics: null,
    };

    installSandboxResizeListener();
  }

  mount() {
    if (typeof document === "undefined" || !document.body) return;
    if (document.getElementById(THEATER_ID)) {
      this.el = document.getElementById(THEATER_ID);
      return;
    }

    const root = document.createElement("div");
    root.id = THEATER_ID;
    root.className = "st-coop-hidden";
    root.setAttribute("data-st-coop-theme", this.state.theme);
    root.innerHTML = this.buildSkeletonHtml();
    document.body.appendChild(root);
    this.el = root;
    this.bindStaticEvents();
  }

  open(panel = null) {
    this.mount();
    if (panel) {
      this.rightPanel = panel;
      this.mobileDrawerOpen = panel !== "overview";
    } else {
      this.mobileDrawerOpen = false;
    }
    if (this.rightPanel === "chat") {
      this.unreadPrivateCount = 0;
      this.lastSeenPrivateCount = (this.state.privateChat || []).length;
    }
    this.isOpen = true;
    this.el?.classList.remove("st-coop-hidden");
    // 剧场全屏时藏起悬浮球（球的层级比剧场高，会压住手机端输入区）
    document.body?.classList.add("stc-theater-open");
    this.syncMobileDrawer();
    this.renderAll(true);
  }

  syncMobileDrawer() {
    if (!this.el) return;
    const side = this.el.querySelector(".stc-th-side-col");
    if (side) side.setAttribute("data-mobile-sheet", this.mobileDrawerOpen ? "open" : "closed");
    const sheetTitle = this.el.querySelector('[data-th="mobile-sheet-title"]');
    if (sheetTitle) {
      const names = {
        overview: "🃏 提取人物",
        cards: "🎭 切换角色卡",
        room: "🔐 联机房间控制",
        chat: "💬 双人加密私聊",
        whisper: "✉️ 导演台（口味 / 加料 / 纸条）",
        settings: "⚙️ 设置（换肤 / 中转 / 悬浮球）",
      };
      sheetTitle.textContent = names[this.rightPanel] || "场控面板";
    }
  }

  close() {
    this.isOpen = false;
    this.editingIdx = -1;
    this.el?.classList.add("st-coop-hidden");
    document.body?.classList.remove("stc-theater-open");
    // 清空故事栏：镜像出来的状态栏 iframe 不能关了剧场还在隐藏 DOM 里继续跑；下次打开整列重建
    this.el?.querySelector('[data-th="story-list"]')?.replaceChildren();
    this.storySig = "";
    if (this.storyRefreshTimer) {
      clearTimeout(this.storyRefreshTimer);
      this.storyRefreshTimer = null;
    }
    this.pendingStoryScroll = false;
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  setTheme(themeId) {
    this.state.theme = THEME_LABELS[themeId] ? themeId : DEFAULT_THEME;
    if (this.el) this.el.setAttribute("data-st-coop-theme", this.state.theme);
    if (this.isOpen) this.renderRightPanel();
  }

  updateState(patch) {
    const prevPmLen = (this.state.privateChat || []).length;
    this.state = { ...this.state, ...patch };
    const nextPmLen = (this.state.privateChat || []).length;

    if (nextPmLen > prevPmLen) {
      if (this.isOpen && this.rightPanel === "chat") {
        this.unreadPrivateCount = 0;
        this.lastSeenPrivateCount = nextPmLen;
      } else {
        this.unreadPrivateCount += nextPmLen - prevPmLen;
      }
    }

    if (patch.theme && this.el) {
      this.el.setAttribute("data-st-coop-theme", this.state.theme);
    }
    if (!this.state.busy) {
      this.streamLiveText = "";
    }
    if (this.isOpen) {
      this.renderHeader();
      this.renderToolBar();
      this.renderRightPanel();
      this.renderFooter();
      this.renderStreamBubble();
    }
  }

  updateLiveStream(text, characterName = "") {
    this.streamLiveText = String(text || "");
    this.streamLiveName = characterName || this.streamLiveName;
    if (this.isOpen) {
      this.renderStreamBubble();
    }
  }

  clearLiveStream() {
    this.streamLiveText = "";
    if (this.isOpen) {
      this.renderStreamBubble();
    }
  }

  refreshStory(scrollToBottom = false) {
    if (!this.isOpen) return;
    // 一次 AI 回复会连着触发好几次刷新：约 250ms 内合并成一次，滚到底的要求取或
    this.pendingStoryScroll = this.pendingStoryScroll || Boolean(scrollToBottom);
    if (this.storyRefreshTimer) return;
    this.storyRefreshTimer = setTimeout(() => {
      this.storyRefreshTimer = null;
      const scroll = this.pendingStoryScroll;
      this.pendingStoryScroll = false;
      if (!this.isOpen) return;
      this.renderHeader();
      this.renderStoryColumn(scroll);
      if (this.rightPanel === "overview" || this.rightPanel === "cards") {
        this.renderRightPanel();
      }
    }, 250);
  }

  renderAll(scrollStory = false) {
    if (!this.el) return;
    this.el.setAttribute("data-st-coop-theme", this.state.theme);
    this.renderHeader();
    this.renderStoryColumn(scrollStory);
    this.renderToolBar();
    this.renderRightPanel();
    this.renderFooter();
    this.renderStreamBubble();
  }

  buildSkeletonHtml() {
    return `
      <header class="stc-th-top">
        <div class="stc-th-top-l">
          <div class="stc-clap" data-th="clap">
            <div class="stc-clap-arm"></div>
            <div class="stc-clap-bd">LINK</div>
          </div>
          <div class="stc-th-ttl">
            <div class="stc-th-name" data-th="title">COOP<i>·</i>LINK 剧场</div>
            <div class="stc-th-meta">
              <span class="stc-dot" data-th="dot" data-state="disconnected"></span>
              <span data-th="subtitle">单人直连酒馆 · 随时可开房联机</span>
            </div>
          </div>
        </div>
        <div class="stc-th-top-r">
          <button type="button" class="stc-icon-btn" data-th-act="open-settings" title="打开设置页（换肤 / 云端中转 / 悬浮球 / 角色名）">⚙</button>
          <button type="button" class="stc-icon-btn" data-th-act="toggle-dn" title="快切 ☀ 日间 / ☾ 黑夜">☾</button>
          <button type="button" class="stc-btn soft xs" data-th-act="to-phone" title="缩回可拖拽场控小窗">🎛️ 场控小窗</button>
          <button type="button" class="stc-icon-btn" data-th-act="close" title="回到酒馆原界面">×</button>
        </div>
      </header>

      <div class="stc-th-body">
        <section class="stc-th-story-col">
          <div class="stc-th-story-bar">
            <span class="stc-th-floor-stat" data-th="floor-stat">0 楼</span>
            <div class="stc-th-story-ops">
              <button type="button" class="stc-tool-chip" data-th-act="toggle-html">🧩 状态栏渲染：开</button>
              <button type="button" class="stc-tool-chip" data-th-act="toggle-all-floors">展开全部</button>
              <button type="button" class="stc-tool-chip" data-th-act="export-md">📥 导出剧本</button>
            </div>
          </div>
          <div class="stc-th-story-scroll" data-th="story-scroll">
            <div class="stc-th-story-list" data-th="story-list"></div>
            <div class="stc-th-paper stc-th-live st-coop-hidden" data-th="stream-box">
              <div class="stc-th-who">
                <strong data-th="stream-name">AI</strong>
                <span class="stc-th-badge">正在流式写剧…</span>
              </div>
              <div class="stc-th-live-body"><span data-th="stream-text"></span><span class="stc-caret"></span></div>
            </div>
          </div>
        </section>

        <aside class="stc-th-side-col" data-mobile-sheet="closed">
          <div class="stc-th-tools" data-th="tools">
            <button type="button" class="stc-tool-chip" data-th-panel="overview">🃏 提取人物</button>
            <button type="button" class="stc-tool-chip" data-th-panel="cards">🎭 换卡</button>
            <button type="button" class="stc-tool-chip" data-th-panel="room">🔐 联机</button>
            <button type="button" class="stc-tool-chip" data-th-panel="chat">💬 私聊</button>
            <button type="button" class="stc-tool-chip" data-th-panel="whisper">✉️ 导演台</button>
            <button type="button" class="stc-tool-chip" data-th-panel="settings">⚙️ 设置</button>
          </div>

          <div class="stc-th-mobile-sheet-bar">
            <strong data-th="mobile-sheet-title">场控面板</strong>
            <button type="button" class="stc-link-btn" data-th-act="close-sheet">收起看剧 ▼</button>
          </div>

          <div class="stc-th-panel-wrap" data-th="right-panel"></div>

          <div class="stc-th-foot" data-th="footer">
            <div class="stc-th-foot-status" data-th="foot-status"></div>
            <div class="stc-th-batch-mini st-coop-hidden" data-th="foot-batch"></div>
            <textarea id="stc-th-input" class="stc-th-textarea" rows="3" placeholder="写下你的台词或行动…（Enter 发送，Shift+Enter 换行）"></textarea>
            <div class="stc-th-foot-btns">
              <button type="button" class="stc-btn soft" data-th-act="regen" title="重新生成最新一条 AI 回复">↻ 换一段</button>
              <button type="button" class="stc-btn danger st-coop-hidden" data-th-act="stop">■ 停止</button>
              <button type="button" class="stc-btn pri" data-th-act="send" style="flex:1;">发送</button>
            </div>
          </div>
        </aside>
      </div>
    `;
  }

  bindStaticEvents() {
    if (!this.el) return;
    const q = (sel) => this.el.querySelector(sel);

    q('[data-th-act="close"]')?.addEventListener("click", () => this.close());
    q('[data-th-act="to-phone"]')?.addEventListener("click", () => {
      this.close();
      this.actions.onSwitchToPhone?.();
    });
    q('[data-th-act="open-settings"]')?.addEventListener("click", () => {
      this.rightPanel = "settings";
      if (typeof window !== "undefined" && window.innerWidth < 900) {
        this.mobileDrawerOpen = true;
      }
      this.syncMobileDrawer();
      this.renderToolBar();
      this.renderRightPanel();
    });
    q('[data-th-act="toggle-dn"]')?.addEventListener("click", () => {
      this.actions.onSetTheme?.(toggleDayNightTheme(this.state.theme));
    });

    q('[data-th-act="toggle-html"]')?.addEventListener("click", () => {
      this.renderHtmlBlocks = !this.renderHtmlBlocks;
      this.renderStoryColumn(false);
    });

    q('[data-th-act="toggle-all-floors"]')?.addEventListener("click", () => {
      this.showAllFloors = !this.showAllFloors;
      this.renderStoryColumn(false);
    });

    q('[data-th-act="export-md"]')?.addEventListener("click", () => {
      const ctx = this.getContext?.();
      const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
      const title = ctx?.name2 || this.state.hostCharacterName || "ST-Coop 剧本";
      const md = exportChatToMarkdown(chat, title);
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${title.replace(/[\\/:*?"<>|]/g, "_")}_${Date.now()}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    q('[data-th-act="close-sheet"]')?.addEventListener("click", () => {
      this.mobileDrawerOpen = false;
      this.syncMobileDrawer();
    });

    this.el.querySelectorAll("[data-th-panel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextPanel = btn.dataset.thPanel;
        const isMobile = typeof window !== "undefined" && window.innerWidth < 900;
        if (isMobile && this.rightPanel === nextPanel && this.mobileDrawerOpen) {
          this.mobileDrawerOpen = false;
          this.syncMobileDrawer();
          return;
        }
        this.rightPanel = nextPanel;
        if (isMobile) this.mobileDrawerOpen = true;
        if (this.rightPanel === "chat") {
          this.unreadPrivateCount = 0;
          this.lastSeenPrivateCount = (this.state.privateChat || []).length;
        }
        this.syncMobileDrawer();
        this.renderToolBar();
        this.renderRightPanel();
      });
    });

    const inputEl = q("#stc-th-input");
    const submitStory = () => {
      const text = inputEl?.value?.trim() || "";
      if (!text) return;
      inputEl.value = "";
      this.actions.onTheaterSend?.(text);
    };

    q('[data-th-act="send"]')?.addEventListener("click", submitStory);
    inputEl?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitStory();
      }
    });

    q('[data-th-act="stop"]')?.addEventListener("click", () => {
      this.actions.onStopGeneration?.();
    });
    q('[data-th-act="regen"]')?.addEventListener("click", () => {
      this.actions.onRegenerate?.();
    });
  }

  getActiveCharMeta() {
    const ctx = this.getContext?.();
    const name = ctx?.name2 || this.state.hostCharacterName || "未选择角色卡";
    const charId = ctx?.characterId;
    const rawChar = Array.isArray(ctx?.characters) && charId !== undefined ? ctx.characters[charId] : null;
    const avatarUrl = rawChar?.avatar
      ? `/characters/${encodeURIComponent(rawChar.avatar)}`
      : this.state.hostCharacterProfile?.avatarUrl || "";
    // 小头像用缩略图，「看大卡面」仍用原图
    const thumbUrl = rawChar?.avatar ? avatarThumbUrl(ctx, rawChar.avatar) : avatarUrl;
    const description = rawChar?.description || this.state.hostCharacterProfile?.description || "";
    return { name, avatarUrl, thumbUrl, description, chatLen: Array.isArray(ctx?.chat) ? ctx.chat.length : 0 };
  }

  renderHeader() {
    if (!this.el) return;
    const q = (sel) => this.el.querySelector(sel);
    const meta = this.getActiveCharMeta();
    const s = this.state;
    const isActive = s.role === "host" || s.role === "guest";

    q('[data-th="clap"]')?.classList.toggle("stc-busy", Boolean(s.busy));

    const titleEl = q('[data-th="title"]');
    if (titleEl) {
      titleEl.innerHTML = `${escapeHtml(meta.name)} <span class="stc-th-ver">COOP<i>·</i>LINK</span>`;
    }

    const subEl = q('[data-th="subtitle"]');
    if (subEl) {
      const modeTxt = s.mode === "batch" ? "双人合交" : "轮流模式";
      const roleTxt =
        s.role === "host"
          ? `房主权威 · ${Math.max(1, s.members.length)}人 · ${modeTxt}`
          : s.role === "guest"
            ? s.approvalPending
              ? "等待房主审批入房…"
              : `搭档同步 · ${modeTxt}`
            : "单人直连酒馆 · 随时可点「联机」开房";
      subEl.textContent = s.busy ? `正在生成回复… · ${roleTxt}` : `共 ${meta.chatLen} 楼 · ${roleTxt}`;
    }

    const dotEl = q('[data-th="dot"]');
    if (dotEl) {
      dotEl.dataset.state = !isActive
        ? "connected"
        : s.busy || s.approvalPending
          ? "connecting"
          : "connected";
    }

    const dnBtn = q('[data-th-act="toggle-dn"]');
    if (dnBtn) {
      const dark = isDarkTheme(s.theme);
      dnBtn.textContent = dark ? "☀" : "☾";
      dnBtn.title = dark ? "切换到日间模式" : "切换到黑夜模式";
    }
  }

  renderStoryColumn(scrollToBottom) {
    if (!this.el) return;
    const q = (sel) => this.el.querySelector(sel);
    const ctx = this.getContext?.();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const canModify = this.state.role !== "guest";

    const statEl = q('[data-th="floor-stat"]');
    if (statEl) statEl.textContent = `共 ${chat.length} 楼`;

    const htmlBtn = q('[data-th-act="toggle-html"]');
    if (htmlBtn) {
      htmlBtn.textContent = this.renderHtmlBlocks ? "🧩 状态栏渲染：开" : "📖 纯净阅读";
      htmlBtn.classList.toggle("on", this.renderHtmlBlocks);
    }

    const allBtn = q('[data-th-act="toggle-all-floors"]');
    if (allBtn) {
      const hasHidden = chat.length > RECENT_WINDOW;
      allBtn.classList.toggle("st-coop-hidden", !hasHidden);
      allBtn.textContent = this.showAllFloors ? `只看近 ${RECENT_WINDOW} 楼` : `展开全部 (${chat.length})`;
    }

    const listEl = q('[data-th="story-list"]');
    if (!listEl) return;

    if (chat.length === 0) {
      this.storySig = "";
      listEl.innerHTML = `<div class="stc-th-empty">当前对话为空。你可以在右侧「🎭 换卡」挑一张角色卡，或直接发送开场台词。</div>`;
      return;
    }

    const startIdx = this.showAllFloors || chat.length <= RECENT_WINDOW ? 0 : chat.length - RECENT_WINDOW;

    // 签名没变就不整列重建（重建会让所有状态栏 iframe 重新加载、往上翻时阅读位置被拽走），需要时只滚到底
    const sig = buildStorySignature(chat, startIdx, {
      chatId: ctx?.chatId ?? "",
      editingIdx: this.editingIdx,
      renderHtmlBlocks: this.renderHtmlBlocks,
      showAllFloors: this.showAllFloors,
      role: this.state.role,
    });
    if (sig === this.storySig && listEl.childElementCount > 0) {
      if (scrollToBottom) {
        const scroller = q('[data-th="story-scroll"]');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      }
      return;
    }
    this.storySig = sig;

    const computedPaperInk = getComputedStyle(this.el).getPropertyValue("--stc-paper-ink").trim() || "#2b1f1a";
    const activeCardPayload = extractActiveCharacterPayload(ctx);
    const activeRegexScripts = activeCardPayload?.regexScripts || this.state.hostCharacterProfile?.regexScripts || [];
    // 正在编辑的楼层草稿：整列重建时带过去，别把没保存的改动清掉
    const editDraft = this.editingIdx >= 0 ? listEl.querySelector(`[data-edit-area="${this.editingIdx}"]`)?.value : undefined;

    let html = "";
    if (startIdx > 0) {
      html += `<button type="button" class="stc-btn soft" style="width:100%;" data-story-act="expand-all">查看更早的 ${startIdx} 楼对话…</button>`;
    }

    for (let i = startIdx; i < chat.length; i++) {
      const msg = chat[i];
      if (!msg) continue;
      const isUser = Boolean(msg.is_user);
      const speaker = escapeHtml(msg.name || (isUser ? "玩家" : "角色"));

      if (this.editingIdx === i && canModify) {
        html += `
          <article class="stc-th-paper stc-th-editing" data-floor="${i}">
            <div class="stc-th-who"><strong>编辑 #${i + 1} · ${speaker}</strong></div>
            <textarea class="stc-th-edit-area" data-edit-area="${i}" rows="5">${escapeHtml(msg.mes || "")}</textarea>
            <div class="stc-row" style="justify-content:flex-end;margin-top:8px;">
              <button type="button" class="stc-btn xs" data-story-act="cancel-edit">取消</button>
              <button type="button" class="stc-btn pri xs" data-story-act="save-edit" data-idx="${i}">保存修改</button>
            </div>
          </article>`;
        continue;
      }

      const bodyHtml = renderStoryMessageHtml(msg.mes || "", {
        renderHtmlBlocks: this.renderHtmlBlocks,
        paperInk: computedPaperInk,
        regexScripts: activeRegexScripts,
      });

      const swipes = Array.isArray(msg.swipes) ? msg.swipes : [];
      const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
      // ◀▶ 是转发酒馆原生切刷按钮，酒馆只认最后一楼（.last_mes）的切刷，其余楼层点了没反应或切错楼
      const showSwipe = canModify && !isUser && !msg.is_system && i === chat.length - 1;

      const opsHtml = canModify
        ? `<div class="stc-th-msg-ops">
            ${
              showSwipe
                ? `<button type="button" class="stc-mini-op" data-story-act="swipe-left" data-idx="${i}" title="上一候选">◀</button>
                   <span class="stc-swipe-num">${swipes.length > 0 ? `${swipeId + 1}/${swipes.length}` : "1/1"}</span>
                   <button type="button" class="stc-mini-op" data-story-act="swipe-right" data-idx="${i}" title="下一候选/新生成">▶</button>`
                : ""
            }
            <button type="button" class="stc-mini-op" data-story-act="edit" data-idx="${i}" title="编辑本楼">✎</button>
            <button type="button" class="stc-mini-op danger" data-story-act="delete" data-idx="${i}" title="删除本楼">🗑</button>
          </div>`
        : "";

      if (isUser) {
        html += `
          <article class="stc-th-user" data-floor="${i}">
            <div class="stc-th-who">
              <span class="stc-th-user-name">#${i + 1} · ${speaker}</span>
              ${opsHtml}
            </div>
            <div class="stc-th-rich" data-rich-floor="${i}">${bodyHtml}</div>
          </article>`;
      } else {
        html += `
          <article class="stc-th-paper${i === 0 ? " opening" : ""}" data-floor="${i}">
            <div class="stc-th-who">
              <span class="stc-th-who-pill">${speaker} · #${i + 1}</span>
              ${opsHtml}
            </div>
            <div class="stc-th-rich" data-rich-floor="${i}">${bodyHtml}</div>
          </article>`;
      }
    }

    listEl.innerHTML = html;
    if (editDraft !== undefined) {
      const editArea = listEl.querySelector(`[data-edit-area="${this.editingIdx}"]`);
      if (editArea) editArea.value = editDraft;
    }

    // 开启状态栏渲染时，优先活体镜像酒馆原生已渲染 DOM（完整复活全局/卡内正则与酒馆助手/MVU 交互状态栏）
    if (this.renderHtmlBlocks) {
      listEl.querySelectorAll("[data-rich-floor]").forEach((richEl) => {
        const floorIdx = Number.parseInt(richEl.dataset.richFloor ?? "-1", 10);
        if (floorIdx >= 0 && floorIdx !== this.editingIdx) {
          mirrorLiveSTFloorDom(floorIdx, richEl);
        }
      });
    }

    this.bindStoryRowEvents(listEl);

    if (scrollToBottom) {
      const scroller = q('[data-th="story-scroll"]');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    }
  }

  bindStoryRowEvents(listEl) {
    listEl.querySelectorAll("[data-story-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.storyAct;
        const idx = Number.parseInt(btn.dataset.idx ?? "-1", 10);
        if (act === "expand-all") {
          this.showAllFloors = true;
          this.renderStoryColumn(false);
        } else if (act === "edit" && idx >= 0) {
          this.editingIdx = idx;
          this.renderStoryColumn(false);
        } else if (act === "cancel-edit") {
          this.editingIdx = -1;
          this.renderStoryColumn(false);
        } else if (act === "save-edit" && idx >= 0) {
          const ta = listEl.querySelector(`[data-edit-area="${idx}"]`);
          const nextText = ta ? ta.value : "";
          this.editingIdx = -1;
          if (this.actions.onEditFloor?.(idx, nextText) === false) {
            this.editingIdx = idx; // 被拦下（如 AI 正在生成）：保留编辑框和草稿
          }
        } else if (act === "delete" && idx >= 0) {
          this.actions.onDeleteFloor?.(idx);
        } else if (act === "swipe-left" && idx >= 0) {
          this.actions.onSwipeFloor?.(idx, "left");
        } else if (act === "swipe-right" && idx >= 0) {
          this.actions.onSwipeFloor?.(idx, "right");
        }
      });
    });
  }

  renderStreamBubble() {
    if (!this.el) return;
    const box = this.el.querySelector('[data-th="stream-box"]');
    if (!box) return;
    const show = Boolean(this.streamLiveText);
    box.classList.toggle("st-coop-hidden", !show);
    if (!show) return;

    const nameEl = box.querySelector('[data-th="stream-name"]');
    const textEl = box.querySelector('[data-th="stream-text"]');
    if (nameEl) nameEl.textContent = this.streamLiveName || this.getActiveCharMeta().name || "AI";
    if (textEl) textEl.textContent = this.streamLiveText;

    const scroller = this.el.querySelector('[data-th="story-scroll"]');
    if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 220) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  renderToolBar() {
    if (!this.el) return;
    const whisperCount =
      this.state.role === "guest"
        ? (this.state.whisperSummary || []).length
        : (this.state.whispers || []).length;
    const roleCount = Array.isArray(this.state.roleBoard?.roles) ? this.state.roleBoard.roles.length : 0;

    this.el.querySelectorAll("[data-th-panel]").forEach((btn) => {
      const p = btn.dataset.thPanel;
      btn.classList.toggle("on", p === this.rightPanel);
      if (p === "overview") {
        btn.textContent = roleCount > 0 ? `🃏 提取人物 (${roleCount})` : "🃏 提取人物";
      } else if (p === "chat") {
        btn.textContent = this.unreadPrivateCount > 0 ? `💬 私聊 (${this.unreadPrivateCount})` : "💬 私聊";
      } else if (p === "whisper") {
        btn.textContent = whisperCount > 0 ? `✉️ 导演台 (${whisperCount})` : "✉️ 导演台";
      }
    });
  }

  // 右栏会随任何状态更新整块重绘：重绘前后保留正在打的字、焦点和光标位置
  renderRightPanel() {
    const wrap = this.el?.querySelector('[data-th="right-panel"]');
    const drafts = wrap ? collectPanelDrafts(wrap) : null;
    this._renderRightPanelInner();
    if (wrap && drafts) restorePanelDrafts(wrap, drafts);
  }

  _renderRightPanelInner() {
    if (!this.el) return;
    const wrap = this.el.querySelector('[data-th="right-panel"]');
    if (!wrap) return;

    switch (this.rightPanel) {
      case "cards":
        this.renderCardsPanel(wrap);
        return;
      case "room":
        this.renderRoomPanel(wrap);
        return;
      case "chat":
        this.renderPrivateChatPanel(wrap);
        return;
      case "whisper":
        this.renderWhisperPanel(wrap);
        return;
      case "settings":
        this.renderSettingsPanel(wrap);
        return;
      case "overview":
      default:
        this.renderOverviewPanel(wrap);
    }
  }

  renderOverviewPanel(wrap) {
    const meta = this.getActiveCharMeta();
    const s = this.state;
    const isGuest = s.role === "guest";
    const isActive = s.role === "host" || isGuest;
    const board = s.roleBoard || {
      analyzedBy: "",
      analyzing: false,
      roles: [],
      cleanProfile: "",
      cleanScenario: "",
      strippedNotes: "",
      claims: {},
      injectEnabled: true,
      useCleanProfile: false,
    };
    const roles = Array.isArray(board.roles) ? board.roles : [];
    const claims = board.claims && typeof board.claims === "object" ? board.claims : {};
    const mySlot = isGuest ? (s.myPeerId || "") : "host";
    const ctx = this.getContext?.();
    const openingText = Array.isArray(ctx?.chat) && ctx.chat[0] ? String(ctx.chat[0].mes || "") : "";
    // 第 1 楼是玩家自己或系统消息时不提示重拍（重拍只能改角色开场白）
    const firstMsg = Array.isArray(ctx?.chat) ? ctx.chat[0] : null;
    const missingInOpening =
      !isGuest && roles.length > 0 && !firstMsg?.is_user && !firstMsg?.is_system
        ? detectMissingOpeningRoles(board, openingText)
        : [];

    const statusBadge = board.analyzing
      ? "⏳ AI 提取中…"
      : board.pendingSave
        ? `✨ 预览中 · ${roles.length} 位`
        : board.hasSaved
          ? `💾 本地已存 · ${roles.length} 位`
          : board.analyzedBy === "ai"
            ? `🤖 AI 提取 · ${roles.length} 位`
            : roles.length > 0
              ? `⚡ 极速提取 · ${roles.length} 位`
              : "待提取";

    wrap.innerHTML = `
      <div class="stc-card" style="gap:8px;">
        <div class="stc-card-mini-head">
          ${
            meta.avatarUrl
              ? `<img class="stc-card-mini-av" src="${escapeHtml(meta.thumbUrl || meta.avatarUrl)}" alt="${escapeHtml(meta.name)}" onerror="this.style.display='none'"/>`
              : `<div class="stc-card-mini-av stc-card-mini-init">${escapeHtml(String(meta.name || "?").slice(0, 1))}</div>`
          }
          <div class="stc-card-mini-info">
            <strong style="font-family:var(--stc-serif);font-size:14.5px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(meta.name)}</strong>
            <div style="display:flex;gap:8px;align-items:center;margin-top:3px;flex-wrap:wrap;">
              ${meta.avatarUrl ? `<button type="button" class="stc-link-btn" data-ov="toggle-img">${this.showBigPortrait ? "收起大图" : "看大卡面"}</button>` : ""}
              ${!isGuest ? `<button type="button" class="stc-link-btn" data-ov="goto-cards">换角色卡</button>` : ""}
              ${!isGuest ? `<button type="button" class="stc-link-btn" data-ov="new-chat">＋新对话</button>` : ""}
            </div>
          </div>
        </div>
        ${
          this.showBigPortrait && meta.avatarUrl
            ? `<div class="stc-th-portrait"><img src="${escapeHtml(meta.avatarUrl)}" alt="${escapeHtml(meta.name)}" onerror="this.parentElement.style.display='none'"/></div>`
            : ""
        }
      </div>

      <div class="stc-card" style="gap:8px;">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">🃏 提取人物与角色认领</strong>
          <span class="stc-role-stat-pill" data-ai="${board.analyzedBy === "ai" ? "1" : "0"}">${escapeHtml(statusBadge)}</span>
        </div>
        ${
          !isGuest
            ? `<div class="stc-role-actions">
                <button type="button" class="stc-btn pri xs" data-ov="analyze-ai" ${board.analyzing ? "disabled" : ""} style="flex:1.25;">${board.analyzing ? "⏳ AI 正在扫描卡面与世界书…" : "🤖 AI 深度提取人物"}</button>
                <button type="button" class="stc-btn soft xs" data-ov="analyze-quick" ${board.analyzing ? "disabled" : ""}>⚡ 极速</button>
                <button type="button" class="stc-btn xs" data-ov="toggle-add-role">＋ 加人物</button>
              </div>`
            : `<div class="stc-guest-tip">房主提取人物后角色列表会端到端同步给你；点下方任意人物即可认领并查看你的专属秘密。</div>`
        }
        ${
          !isGuest && board.pendingSave
            ? `<div class="stc-save-banner">
                <div class="stc-save-banner-txt">
                  <b>✨ 人物设定已更新（预览中）</b>
                  <span>${board.hasSaved ? "本地旧版人设仍安全保留，满意再覆盖保存；不满意可一键退回。" : "尚未写入本地人物库，满意可一键保存到本地。"}</span>
                </div>
                <div class="stc-role-btns">
                  <button type="button" class="stc-btn pri xs" data-ov="save-board" style="flex:1;">💾 ${board.hasSaved ? "满意，覆盖保存到本地" : "保存到本地"}</button>
                  ${board.canRevert ? `<button type="button" class="stc-btn xs" data-ov="revert-board">↩️ 退回旧版</button>` : ""}
                </div>
              </div>`
            : ""
        }
        ${
          !isGuest && roles.length > 0
            ? `<div class="stc-role-lib-bar">
                <span>${board.hasSaved ? "💾 本地已保存" : "📝 尚未存到本地"}</span>
                <div style="display:flex;gap:8px;align-items:center;">
                  ${!board.pendingSave ? `<button type="button" class="stc-link-btn" data-ov="save-board">${board.hasSaved ? "覆盖保存" : "存到本地"}</button>` : ""}
                  <button type="button" class="stc-link-btn" data-ov="export-board">📤 导出</button>
                  <button type="button" class="stc-link-btn" data-ov="import-board">📥 导入</button>
                  <input type="file" accept=".json,application/json" data-ov="import-file" style="display:none;" />
                </div>
              </div>`
            : ""
        }
        ${
          missingInOpening.length > 0
            ? `<div class="stc-opening-banner">
                <div class="stc-opening-ttl">💡 当前开场白中尚未出现：${escapeHtml(missingInOpening.map((r) => `「${r.name}」`).join("、"))}</div>
                <div class="stc-opening-sub">默认保留原开场，下一轮已自动静默安排 TA 自然入场；也可以一键按已选人物重拍开场白（原开场保留在 ◀ 上一页候选）：</div>
                <button type="button" class="stc-btn soft xs" data-ov="rewrite-opening" ${board.rewritingOpening ? "disabled" : ""}>${board.rewritingOpening ? "⏳ AI 正在按已选人物重拍开场白…" : "🎬 按已选人物重拍开场白（保留原开场）"}</button>
              </div>`
            : ""
        }
        ${
          this.showAddRole && !isGuest
            ? `<div class="stc-role-add-form">
                <input class="stc-input" data-ov="add-name" type="text" placeholder="人物名（必填）" maxlength="60" />
                <input class="stc-input" data-ov="add-summary" type="text" placeholder="一句话身份人设摘要" maxlength="200" />
                <input class="stc-input" data-ov="add-tone" type="text" placeholder="性格与说话口吻（可选）" maxlength="120" />
                <input class="stc-input" data-ov="add-secret" type="text" placeholder="隐藏心事 / 秘密（可选）" maxlength="160" />
                <input class="stc-input" data-ov="add-goal" type="text" placeholder="本场互动目标（可选）" maxlength="160" />
                <div class="stc-grid2">
                  <button type="button" class="stc-btn pri xs" data-ov="save-role">添加人物</button>
                  <button type="button" class="stc-btn xs" data-ov="cancel-add-role">取消</button>
                </div>
              </div>`
            : ""
        }
        ${
          board.strippedNotes
            ? `<div class="stc-role-strip-bar">
                <span>🧹 ${escapeHtml(board.strippedNotes)}</span>
                ${
                  board.cleanProfile
                    ? `<button type="button" class="stc-link-btn" data-ov="toggle-clean">${this.showCleanProfile ? "收起提纯人设" : "看提纯人设"}</button>`
                    : ""
                }
              </div>`
            : ""
        }
        ${
          this.showCleanProfile && board.cleanProfile
            ? `<div class="stc-clean-profile">${escapeHtml(board.cleanProfile.slice(0, 1200))}${board.cleanProfile.length > 1200 ? "…" : ""}</div>`
            : ""
        }

        <div class="stc-role-list">
          ${
            roles.length === 0
              ? `<div class="stc-lead" style="text-align:center;padding:12px 4px;">点上方「🤖 AI 深度提取人物」自动扫描角色卡与内置世界书，提取所有可扮演人物、性格口吻与隐藏秘密。</div>`
              : roles
                  .map((r) => {
                    const claimEntries = Object.entries(claims).filter(([, c]) => c && c.roleId === r.id);
                    const mine = Boolean(mySlot && claims[mySlot]?.roleId === r.id);
                    const aiClaimed = Boolean(claims.ai?.roleId === r.id);
                    const otherClaimers = claimEntries.filter(([slot]) => slot !== mySlot && slot !== "ai");
                    const cardCls = `stc-role-card${mine ? " is-mine" : ""}${!mine && otherClaimers.length ? " is-other" : ""}`;
                    if (!isGuest && this.editingRoleId === r.id) {
                      return `
                        <div class="${cardCls}">
                          <div class="stc-role-add-form" style="padding:0;border:0;background:transparent;">
                            <input class="stc-input" data-re="name" type="text" value="${escapeHtml(r.name)}" placeholder="人物名" maxlength="60" />
                            <input class="stc-input" data-re="summary" type="text" value="${escapeHtml(r.summary || "")}" placeholder="身份人设摘要" maxlength="240" />
                            <input class="stc-input" data-re="tone" type="text" value="${escapeHtml(r.tone || "")}" placeholder="性格与口吻" maxlength="140" />
                            <input class="stc-input" data-re="secret" type="text" value="${escapeHtml(r.secret || "")}" placeholder="隐藏秘密" maxlength="200" />
                            <input class="stc-input" data-re="goal" type="text" value="${escapeHtml(r.goal || "")}" placeholder="本场目标" maxlength="200" />
                            <div class="stc-grid2">
                              <button type="button" class="stc-btn pri xs" data-role-edit-save="${escapeHtml(r.id)}">保存修改</button>
                              <button type="button" class="stc-btn xs" data-role-edit-cancel>取消</button>
                            </div>
                          </div>
                        </div>`;
                    }
                    return `
                      <div class="${cardCls}">
                        <div class="stc-role-head">
                          <strong class="stc-role-name">${escapeHtml(r.name)}</strong>
                          <div class="stc-role-badges">
                            ${mine ? `<span class="stc-role-badge mine">我演这个</span>` : ""}
                            ${otherClaimers.map(([, c]) => `<span class="stc-role-badge other">TA · ${escapeHtml(c.playerLabel || "搭档")}</span>`).join("")}
                            ${aiClaimed ? `<span class="stc-role-badge ai">🤖 AI 主演</span>` : ""}
                            ${
                              !isGuest
                                ? `<button type="button" class="stc-mini-op" data-role-edit="${escapeHtml(r.id)}" title="编辑人设" style="height:20px;min-width:20px;font-size:10px;">✎</button>
                                   <button type="button" class="stc-mini-op danger" data-role-del="${escapeHtml(r.id)}" title="移除人物" style="height:20px;min-width:20px;font-size:10px;">🗑</button>`
                                : ""
                            }
                          </div>
                        </div>
                        ${r.summary ? `<div class="stc-role-summary">${escapeHtml(r.summary)}</div>` : ""}
                        ${r.tone ? `<div class="stc-role-tone">口吻：${escapeHtml(r.tone)}</div>` : ""}
                        <div class="stc-role-btns">
                          <button type="button" class="stc-btn ${mine ? "soft" : "pri"} xs" data-role-claim="${escapeHtml(r.id)}">${mine ? "取消认领" : "✓ 我演这个"}</button>
                          ${
                            !isGuest
                              ? `<button type="button" class="stc-btn ${aiClaimed ? "soft" : ""} xs" data-role-ai="${escapeHtml(r.id)}">${aiClaimed ? "取消 AI 主演" : "🤖 让 AI 演"}</button>`
                              : ""
                          }
                        </div>
                        ${
                          mine && (r.secret || r.goal)
                            ? `<div class="stc-role-secret">
                                <div class="stc-role-secret-ttl">🔒 你的专属信封（仅你可见）</div>
                                ${r.secret ? `<div><b>秘密：</b>${escapeHtml(r.secret)}</div>` : ""}
                                ${r.goal ? `<div><b>目标：</b>${escapeHtml(r.goal)}</div>` : ""}
                              </div>`
                            : ""
                        }
                      </div>`;
                  })
                  .join("")
          }
        </div>

        ${
          !isGuest && roles.length > 0
            ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:2px;">
                <button type="button" class="stc-tick" data-ov-tick="injectEnabled" aria-pressed="${board.injectEnabled !== false}">
                  <span class="stc-tick-box"></span>
                  <span>将选角分工与角色秘密静默注入酒馆 AI</span>
                </button>
                ${
                  board.cleanProfile
                    ? `<button type="button" class="stc-tick" data-ov-tick="useCleanProfile" aria-pressed="${Boolean(board.useCleanProfile)}">
                        <span class="stc-tick-box"></span>
                        <span>附带去代码提纯人设（减少前端噪声）</span>
                      </button>`
                    : ""
                }
              </div>`
            : ""
        }
      </div>

      ${
        isActive
          ? `<div class="stc-card" style="gap:6px;">
              <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--stc-sub);">
                <span>在场成员（${s.mode === "batch" ? "双人合交" : "轮流"}）</span>
                <button type="button" class="stc-link-btn" data-ov="goto-room">管理房间 →</button>
              </div>
              <div class="stc-members">
                ${(s.members || [])
                  .map(
                    (m) =>
                      `<span class="stc-member-chip" data-role="${escapeHtml(m.role)}"><span class="stc-dot" data-state="connected" style="width:6px;height:6px;"></span>[${m.role === "host" ? "房主" : "搭档"}] ${escapeHtml(m.roleName || m.nickname)}</span>`
                  )
                  .join("")}
              </div>
            </div>`
          : `<div class="stc-card" style="gap:6px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <strong style="font-size:12.5px;">🔐 双人实时加密联机</strong>
                <button type="button" class="stc-link-btn" data-ov="goto-room">去开房 / 入房 →</button>
              </div>
              <p class="stc-lead">开房后搭档扫二维码免装酒馆即可直接加入，一起认领上面提取的人物分演同一幕！</p>
            </div>`
      }
    `;

    wrap.querySelector('[data-ov="toggle-img"]')?.addEventListener("click", () => {
      this.showBigPortrait = !this.showBigPortrait;
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="goto-cards"]')?.addEventListener("click", () => {
      this.rightPanel = "cards";
      this.syncMobileDrawer();
      this.renderToolBar();
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="goto-room"]')?.addEventListener("click", () => {
      this.rightPanel = "room";
      this.syncMobileDrawer();
      this.renderToolBar();
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="new-chat"]')?.addEventListener("click", () => {
      this.actions.onNewChat?.();
    });
    wrap.querySelector('[data-ov="analyze-ai"]')?.addEventListener("click", () => {
      this.actions.onAnalyzeCard?.("ai");
    });
    wrap.querySelector('[data-ov="analyze-quick"]')?.addEventListener("click", () => {
      this.actions.onAnalyzeCard?.("quick");
    });
    wrap.querySelector('[data-ov="toggle-add-role"]')?.addEventListener("click", () => {
      this.showAddRole = !this.showAddRole;
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="cancel-add-role"]')?.addEventListener("click", () => {
      this.showAddRole = false;
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="save-role"]')?.addEventListener("click", () => {
      const name = wrap.querySelector('[data-ov="add-name"]')?.value?.trim() || "";
      if (!name) return;
      this.showAddRole = false;
      this.actions.onAddManualRole?.({
        name,
        summary: wrap.querySelector('[data-ov="add-summary"]')?.value?.trim() || "",
        tone: wrap.querySelector('[data-ov="add-tone"]')?.value?.trim() || "",
        secret: wrap.querySelector('[data-ov="add-secret"]')?.value?.trim() || "",
        goal: wrap.querySelector('[data-ov="add-goal"]')?.value?.trim() || "",
      });
    });
    wrap.querySelectorAll('[data-ov="save-board"]').forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onSaveRoleBoard?.());
    });
    wrap.querySelector('[data-ov="revert-board"]')?.addEventListener("click", () => {
      this.editingRoleId = "";
      this.actions.onRevertRoleBoard?.();
    });
    wrap.querySelector('[data-ov="export-board"]')?.addEventListener("click", () => {
      this.actions.onExportRoleBoard?.();
    });
    const importFileInput = wrap.querySelector('[data-ov="import-file"]');
    wrap.querySelector('[data-ov="import-board"]')?.addEventListener("click", () => {
      importFileInput?.click();
    });
    importFileInput?.addEventListener("change", async (ev) => {
      const file = ev.target?.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        this.actions.onImportRoleBoard?.(text);
      } finally {
        importFileInput.value = "";
      }
    });
    wrap.querySelector('[data-ov="rewrite-opening"]')?.addEventListener("click", () => {
      this.actions.onRewriteOpening?.();
    });
    wrap.querySelector('[data-ov="toggle-clean"]')?.addEventListener("click", () => {
      this.showCleanProfile = !this.showCleanProfile;
      this.renderRightPanel();
    });
    wrap.querySelectorAll("[data-role-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.editingRoleId = btn.dataset.roleEdit;
        this.renderOverviewPanel(wrap);
      });
    });
    wrap.querySelectorAll("[data-role-edit-cancel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.editingRoleId = "";
        this.renderOverviewPanel(wrap);
      });
    });
    wrap.querySelectorAll("[data-role-edit-save]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = btn.dataset.roleEditSave;
        const cardEl = btn.closest(".stc-role-card");
        if (!cardEl) return;
        this.editingRoleId = "";
        this.actions.onEditRole?.(rid, {
          name: cardEl.querySelector('[data-re="name"]')?.value?.trim() || "",
          summary: cardEl.querySelector('[data-re="summary"]')?.value?.trim() || "",
          tone: cardEl.querySelector('[data-re="tone"]')?.value?.trim() || "",
          secret: cardEl.querySelector('[data-re="secret"]')?.value?.trim() || "",
          goal: cardEl.querySelector('[data-re="goal"]')?.value?.trim() || "",
        });
      });
    });
    wrap.querySelectorAll("[data-role-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.editingRoleId === btn.dataset.roleDel) this.editingRoleId = "";
        this.actions.onDeleteRole?.(btn.dataset.roleDel);
      });
    });
    wrap.querySelectorAll("[data-role-claim]").forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onClaimRole?.(btn.dataset.roleClaim, "me"));
    });
    wrap.querySelectorAll("[data-role-ai]").forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onClaimRole?.(btn.dataset.roleAi, "ai"));
    });
    wrap.querySelectorAll("[data-ov-tick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const field = btn.dataset.ovTick;
        const nextVal = btn.getAttribute("aria-pressed") !== "true";
        this.actions.onToggleRoleInject?.(field, nextVal);
      });
    });
  }

  renderCardsPanel(wrap) {
    const ctx = this.getContext?.();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const currentId = ctx?.characterId;
    const isGuest = this.state.role === "guest";
    const kw = this.cardSearch.trim().toLowerCase();

    const filtered = chars
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c && (!kw || String(c.name || "").toLowerCase().includes(kw)))
      .slice(0, 60);

    wrap.innerHTML = `
      <div class="stc-card">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">🎭 酒馆角色卡海报墙 (${chars.length})</strong>
          ${!isGuest ? `<button type="button" class="stc-link-btn" data-cp="new-chat">＋ 新对话</button>` : ""}
        </div>
        ${isGuest ? `<div class="stc-guest-tip">当前为搭档同步态：切卡由房主端统一控制（若角色卡不一致可在此切换到房主同名卡）。</div>` : ""}
        <input class="stc-input" data-cp="search" type="text" value="${escapeHtml(this.cardSearch)}" placeholder="按角色卡名快速筛选…" />
        <div class="stc-poster-wall">
          ${
            filtered.length === 0
              ? `<div class="stc-lead" style="grid-column:1/-1;text-align:center;padding:18px 0;">未找到匹配的角色卡。</div>`
              : filtered
                  .map(({ c, idx }) => {
                    const av = avatarThumbUrl(ctx, c.avatar);
                    const activeCls = idx === currentId ? " is-cur" : "";
                    return `
                      <button type="button" class="stc-poster-card${activeCls}" data-pick-char="${idx}">
                        <div class="stc-poster-media">
                          ${av ? `<img src="${escapeHtml(av)}" alt="${escapeHtml(c.name)}" loading="lazy" onerror="this.style.display='none'"/>` : ""}
                          <span class="stc-poster-init">${escapeHtml(String(c.name || "?").slice(0, 1))}</span>
                        </div>
                        <div class="stc-poster-title">${escapeHtml(c.name || "未命名")}</div>
                      </button>`;
                  })
                  .join("")
          }
        </div>
      </div>
    `;

    wrap.querySelector('[data-cp="search"]')?.addEventListener("input", (ev) => {
      this.cardSearch = ev.target.value;
      this.renderCardsPanel(wrap);
      const nextInput = wrap.querySelector('[data-cp="search"]');
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(this.cardSearch.length, this.cardSearch.length);
      }
    });
    wrap.querySelector('[data-cp="new-chat"]')?.addEventListener("click", () => {
      this.actions.onNewChat?.();
    });
    wrap.querySelectorAll("[data-pick-char]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number.parseInt(btn.dataset.pickChar, 10);
        this.actions.onSelectCharacter?.(idx);
      });
    });
  }

  getCompanionShareUrl() {
    if (!this.state.inviteCode) return "";
    const settings = this.getSettings?.() || {};
    try {
      const healthUrl = relayToHealthUrl(settings.relayUrl || "ws://127.0.0.1:8787");
      const base = healthUrl.replace(/\/health$/, "");
      // 安全铁律：密钥只放 #hash 锚点中，浏览器绝不发送给 Cloudflare 服务器
      return `${base}/#coop=${encodeURIComponent(this.state.inviteCode)}`;
    } catch {
      return "";
    }
  }

  renderRoomPanel(wrap) {
    const s = this.state;
    const isActive = s.role === "host" || s.role === "guest";
    const isHost = s.role === "host";
    const companionUrl = this.getCompanionShareUrl();

    if (!isActive) {
      wrap.innerHTML = `
        <div class="stc-card">
          <div style="font-weight:800;font-size:13.5px;">🔐 加密联机房间</div>
          <p class="stc-lead">开房后生成端到端加密邀请码，口令永不离开本地；也支持生成手机伴侣页直连链接（口令走 #hash 锚点）。</p>
          <button type="button" class="stc-btn pri lg" data-rm="create">
            开一间加密房间（我是房主）
            <span class="stc-why">AES-256-GCM 零知识盲中转</span>
          </button>
          <div class="stc-sep">或凭邀请码加入</div>
          <div class="stc-row">
            <input class="stc-input stc-mono" data-rm="join-input" type="text" placeholder="粘贴 roomId.passphrase" />
            <button type="button" class="stc-btn soft" data-rm="join-btn">进房</button>
          </div>
        </div>
      `;
      wrap.querySelector('[data-rm="create"]')?.addEventListener("click", () => this.actions.onCreateRoom?.());
      const ji = wrap.querySelector('[data-rm="join-input"]');
      wrap.querySelector('[data-rm="join-btn"]')?.addEventListener("click", () => this.actions.onJoinRoom?.(ji?.value?.trim() || ""));
      return;
    }

    const pending = isHost && Array.isArray(s.pendingGuests) ? s.pendingGuests : [];
    wrap.innerHTML = `
      ${
        pending.length > 0
          ? `<div class="stc-approval-card">
              <div class="stc-batch-head"><span>🔐 新搭档申请入房 (${pending.length})</span></div>
              ${pending
                .map(
                  (p) => `
                  <div class="stc-approval-row">
                    <span><b>${escapeHtml(p.roleName || p.nickname)}</b></span>
                    <div class="stc-approval-btns">
                      <button type="button" class="stc-btn pri xs" data-rm-approve="${escapeHtml(p.peerId)}">同意</button>
                      <button type="button" class="stc-btn danger xs" data-rm-reject="${escapeHtml(p.peerId)}">拒绝</button>
                    </div>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }

      <div class="stc-card" style="gap:7px;">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:var(--stc-sub);">
          <span>联机模式</span>
          <button type="button" class="stc-link-btn" data-rm="poke">👋 催一下对方</button>
        </div>
        <div class="stc-tp-mode">
          <button type="button" class="stc-tp-seg ${s.mode === "batch" ? "on" : ""}" data-rm="mode-batch" ${!isHost ? "disabled" : ""}>双人合交</button>
          <button type="button" class="stc-tp-seg ${s.mode !== "batch" ? "on" : ""}" data-rm="mode-alt" ${!isHost ? "disabled" : ""}>轮流触发</button>
        </div>
      </div>

      <div class="stc-env">
        <div class="stc-env-head">
          <span class="stc-seal">密</span>
          <div>
            <div class="stc-env-title">加密邀请函</div>
            <div class="stc-env-sub">双酒馆填邀请码 · 手机扫伴侣页二维码</div>
          </div>
          <div class="stc-env-links">
            <button type="button" class="stc-link-btn" data-rm="mask">${this.inviteVisible ? "隐藏" : "显示"}</button>
            <button type="button" class="stc-link-btn" data-rm="qr">二维码</button>
            ${isHost ? `<button type="button" class="stc-link-btn" data-rm="rotate">换房码</button>` : ""}
          </div>
        </div>
        <div class="stc-row">
          <input class="stc-input stc-mono" type="text" readonly value="${escapeHtml(this.inviteVisible ? s.inviteCode : maskCode(s.inviteCode))}" />
          <button type="button" class="stc-btn pri" data-rm="copy-code">复制码</button>
        </div>
        ${
          companionUrl
            ? `<button type="button" class="stc-btn soft xs" data-rm="copy-companion">📱 复制手机免装伴侣页直连链接（#hash 加密）</button>`
            : ""
        }
        <div class="stc-paper-qr ${this.qrVisible ? "" : "st-coop-hidden"}" data-rm="qr-box">
          <div data-rm="qr-svg"></div>
          <span>手机扫一扫直接打开免装伴侣页</span>
        </div>
      </div>

      <div class="stc-card" style="gap:6px;">
        <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--stc-sub);">
          <span>在场成员</span>
          <span>${Math.max(1, (s.members || []).length)} 人</span>
        </div>
        <div class="stc-members">
          ${(s.members || [])
            .map(
              (m) => `
              <span class="stc-member-chip" data-role="${escapeHtml(m.role)}">
                <span class="stc-dot" data-state="connected" style="width:6px;height:6px;"></span>
                [${m.role === "host" ? "房主" : "搭档"}] ${escapeHtml(m.roleName || m.nickname)}
                ${isHost && m.role === "guest" ? `<button type="button" class="stc-kick-btn" data-rm-kick="${escapeHtml(m.peerId)}" title="移出房间">×</button>` : ""}
              </span>`
            )
            .join("")}
        </div>
      </div>

      <div class="stc-grid2">
        <button type="button" class="stc-btn soft" data-rm="resync">${isHost ? "推送全量同步" : "重新同步"}</button>
        <button type="button" class="stc-btn danger" data-rm="disconnect">散场断开</button>
      </div>
    `;

    if (this.qrVisible) {
      const qrTarget = companionUrl || s.inviteCode;
      const qrEl = wrap.querySelector('[data-rm="qr-svg"]');
      if (qrEl && qrTarget) {
        try {
          qrEl.innerHTML = renderQrSvg(qrTarget);
        } catch {
          try {
            qrEl.innerHTML = renderQrSvg(s.inviteCode);
          } catch {
            qrEl.textContent = "链接较长，请直接复制上方按钮";
          }
        }
      }
    }

    wrap.querySelector('[data-rm="poke"]')?.addEventListener("click", () => this.actions.onPoke?.());
    wrap.querySelector('[data-rm="mode-batch"]')?.addEventListener("click", () => this.actions.onModeChange?.("batch"));
    wrap.querySelector('[data-rm="mode-alt"]')?.addEventListener("click", () => this.actions.onModeChange?.("alt"));
    wrap.querySelector('[data-rm="mask"]')?.addEventListener("click", () => {
      this.inviteVisible = !this.inviteVisible;
      this.renderRoomPanel(wrap);
    });
    wrap.querySelector('[data-rm="qr"]')?.addEventListener("click", () => {
      this.qrVisible = !this.qrVisible;
      this.renderRoomPanel(wrap);
    });
    wrap.querySelector('[data-rm="rotate"]')?.addEventListener("click", () => this.actions.onRotateRoom?.());
    wrap.querySelector('[data-rm="copy-code"]')?.addEventListener("click", () => this.actions.onCopyInvite?.(s.inviteCode));
    wrap.querySelector('[data-rm="copy-companion"]')?.addEventListener("click", () => {
      this.actions.onCopyText?.(companionUrl, "手机伴侣页直连链接已复制（口令仅在 #hash 中，不经过服务器）。");
    });
    wrap.querySelector('[data-rm="resync"]')?.addEventListener("click", () => this.actions.onResync?.());
    wrap.querySelector('[data-rm="disconnect"]')?.addEventListener("click", () => this.actions.onDisconnect?.());

    wrap.querySelectorAll("[data-rm-approve]").forEach((b) => {
      b.addEventListener("click", () => this.actions.onApproveGuest?.(b.dataset.rmApprove));
    });
    wrap.querySelectorAll("[data-rm-reject]").forEach((b) => {
      b.addEventListener("click", () => this.actions.onRejectGuest?.(b.dataset.rmReject));
    });
    wrap.querySelectorAll("[data-rm-kick]").forEach((b) => {
      b.addEventListener("click", () => this.actions.onKickGuest?.(b.dataset.rmKick));
    });
  }

  renderPrivateChatPanel(wrap) {
    const s = this.state;
    const isActive = s.role === "host" || s.role === "guest";
    const list = Array.isArray(s.privateChat) ? s.privateChat : [];
    const myRole = s.role;

    wrap.innerHTML = `
      <div class="stc-card stc-pm-card">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">💬 双方加密私聊（不进剧情 / 不给 AI）</strong>
          <span style="font-size:11px;color:var(--stc-sub);">阅后随房间销毁</span>
        </div>
        ${
          !isActive
            ? `<p class="stc-lead">联机接入房间后，即可在这里与搭档端到端加密场外沟通。</p>`
            : `<div class="stc-pm-list" data-pm="list">
                ${
                  list.length === 0
                    ? `<div class="stc-lead" style="text-align:center;padding:18px 0;">暂无场外私聊，发句悄悄话商量剧情走向吧～</div>`
                    : list
                        .map((m) => {
                          const mine = m.fromRole === myRole;
                          return `<div class="stc-bubble ${mine ? "me" : "them"}"><span class="who">${escapeHtml(m.fromName)}</span>${escapeHtml(m.text)}</div>`;
                        })
                        .join("")
                }
              </div>
              <div class="stc-row">
                <input class="stc-input" data-pm="input" type="text" placeholder="场外私聊（不会进剧情）…" maxlength="1500" />
                <button type="button" class="stc-btn pri" data-pm="send">发送</button>
              </div>`
        }
      </div>
    `;

    const pmList = wrap.querySelector('[data-pm="list"]');
    if (pmList) pmList.scrollTop = pmList.scrollHeight;

    const pmInput = wrap.querySelector('[data-pm="input"]');
    const sendPm = () => {
      const txt = pmInput?.value?.trim() || "";
      if (!txt) return;
      pmInput.value = "";
      this.actions.onSendPrivateChat?.(txt);
    };
    wrap.querySelector('[data-pm="send"]')?.addEventListener("click", sendPm);
    pmInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        sendPm();
      }
    });
  }

  renderWhisperPanel(wrap) {
    const s = this.state;
    const isGuest = s.role === "guest";
    const canManage = !isGuest;
    const items = canManage ? s.whispers || [] : s.whisperSummary || [];

    wrap.innerHTML = `
      <div class="stc-card" style="gap:8px;">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">🎯 下一段口味（单轮微调）</strong>
          <span style="font-size:10.5px;color:var(--stc-sub);">点即塞进下轮 Prompt</span>
        </div>
        <div class="stc-taste-chips">
          ${DIRECTOR_TASTES.map(
            (t) => `<button type="button" class="stc-taste-btn" data-wh-taste="${escapeHtml(t.id)}">${escapeHtml(t.label)}</button>`
          ).join("")}
        </div>
      </div>

      <div class="stc-card" style="gap:8px;">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">🌶️ 私密加料抽卡（3 选 1）</strong>
          <button type="button" class="stc-btn soft xs" data-wh="draw-spice">${this.spiceOffers.length > 0 ? "🔄 换 3 张" : "🎲 抽 3 张加料卡"}</button>
        </div>
        ${
          this.spiceOffers.length === 0
            ? `<p class="stc-lead">给下一幕悄悄加点意外、玩法或反转；单人与联机均可用，选中后不进聊天记录、直接暗中交给 AI 演绎。</p>`
            : `<div class="stc-spice-list">
                ${this.spiceOffers
                  .map(
                    (c, idx) => `
                    <button type="button" class="stc-spice-card" data-wh-spice="${idx}">
                      <span class="stc-spice-kind">${escapeHtml(c.kind)}</span>
                      <span class="stc-spice-txt">${escapeHtml(c.text)}</span>
                    </button>`
                  )
                  .join("")}
              </div>`
        }
      </div>

      <div class="stc-card" style="gap:8px;">
        <strong style="font-size:13px;">✉️ 自定义给 AI 递隐藏纸条</strong>
        <p class="stc-lead">静默注入下一轮 AI Prompt（不出现在正文）。默认「仅下轮」，AI 回复完自动销毁。</p>
        <textarea class="stc-input" data-wh="input" rows="2" maxlength="600" placeholder="例如：让 NPC 突然发现门外有人偷听，但先不动声色…"></textarea>
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--stc-sub);cursor:pointer;">
            <input type="checkbox" data-wh="sticky" /> 持续生效
          </label>
          <button type="button" class="stc-btn pri xs" data-wh="send">${isGuest ? "加密递给房主 AI" : "静默注入 AI"}</button>
        </div>
        <div class="stc-sep">当前待注入指令 (${items.length})</div>
        ${
          items.length === 0
            ? `<div class="stc-lead">暂无待注入的导演指令。</div>`
            : `<div style="display:flex;flex-direction:column;gap:6px;">
                ${items
                  .map(
                    (w) => `
                    <div class="stc-batch-item" style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">
                      <div>
                        <b>${escapeHtml(w.fromName)}</b> · <span>${w.sticky ? "持续" : "仅下轮"}</span>
                        ${canManage && w.text ? `<div style="margin-top:2px;">${escapeHtml(w.text)}</div>` : `<div style="color:var(--stc-sub);">（已加密送达房主，下一轮 AI 静默生效）</div>`}
                      </div>
                      ${canManage ? `<button type="button" class="stc-kick-btn" data-wh-del="${escapeHtml(w.id)}" title="移除">×</button>` : ""}
                    </div>`
                  )
                  .join("")}
                ${canManage ? `<button type="button" class="stc-btn danger xs" data-wh="clear-all">清空全部指令</button>` : ""}
              </div>`
        }
      </div>
    `;

    wrap.querySelectorAll("[data-wh-taste]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = DIRECTOR_TASTES.find((item) => item.id === btn.dataset.whTaste);
        if (!t) return;
        this.actions.onSendWhisper?.(`[下一段口味·${t.label}] ${t.prompt}`, false);
      });
    });
    wrap.querySelector('[data-wh="draw-spice"]')?.addEventListener("click", () => {
      this.spiceOffers = drawSpiceOffers(3);
      this.renderRightPanel();
    });
    wrap.querySelectorAll("[data-wh-spice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number.parseInt(btn.dataset.whSpice, 10);
        const picked = this.spiceOffers[idx];
        if (!picked) return;
        this.spiceOffers = [];
        this.actions.onSendWhisper?.(`[私密加料·${picked.kind}] ${picked.text}`, false);
        this.renderRightPanel();
      });
    });

    const whInput = wrap.querySelector('[data-wh="input"]');
    const whSticky = wrap.querySelector('[data-wh="sticky"]');
    wrap.querySelector('[data-wh="send"]')?.addEventListener("click", () => {
      const txt = whInput?.value?.trim() || "";
      if (!txt) return;
      const sticky = Boolean(whSticky?.checked);
      // 发送前先清空草稿（含「持续生效」勾选），重绘时就不会再把已发出的内容填回来
      whInput.value = "";
      if (whSticky) whSticky.checked = false;
      this.actions.onSendWhisper?.(txt, sticky);
    });
    wrap.querySelector('[data-wh="clear-all"]')?.addEventListener("click", () => {
      this.actions.onClearWhispers?.(null);
    });
    wrap.querySelectorAll("[data-wh-del]").forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onClearWhispers?.(btn.dataset.whDel));
    });
  }

  renderSettingsPanel(wrap) {
    const s = this.state;
    const settings = this.getSettings?.() || {};
    const isImpastoDay = s.theme === "impasto";
    const isImpastoNight = s.theme === "impasto-night";
    const isLinkMilk = s.theme === "link-milk";
    const isLinkNight = s.theme === "link-night";
    const orbStyle = settings.orbStyle === "clapper" ? "clapper" : "ball";
    const relayUrl = settings.relayUrl || "ws://127.0.0.1:8787";
    const localMode = isLocalRelayUrl(relayUrl);
    let httpPreview = "";
    try {
      httpPreview = relayToHttpBaseUrl(relayUrl);
    } catch {
      httpPreview = "";
    }

    wrap.innerHTML = `
      <div class="stc-card" style="gap:7px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">⚙️ 剧场与酒馆设置</strong>
          <span style="font-size:10.5px;color:var(--stc-sub);">直连当前酒馆 API</span>
        </div>
        <p class="stc-lead">COOP LINK 直接复用 SillyTavern 当前已配好的 API、预设与世界书，无需重复填 Key；如需修改模型/预设可一键回酒馆原界面：</p>
        <button type="button" class="stc-btn soft xs" data-st="back-st">← 返回酒馆原生界面（调 API / 预设 / 世界书）</button>
      </div>

      <div class="stc-card" style="gap:9px;">
        <span class="stc-lbl">🎨 油画主题（默认）</span>
        <div class="stc-tp-group ${isImpastoDay || isImpastoNight ? "on" : ""}">
          <div class="stc-tp-mode">
            <button type="button" class="stc-tp-seg ${isImpastoDay ? "on" : ""}" data-st-theme="impasto">☀ 油画日间</button>
            <button type="button" class="stc-tp-seg ${isImpastoNight ? "on" : ""}" data-st-theme="impasto-night">☾ 油画黑夜</button>
          </div>
        </div>

        <span class="stc-lbl">LINK 奶白家族</span>
        <div class="stc-tp-group ${isLinkMilk || isLinkNight ? "on" : ""}">
          <div class="stc-tp-mode">
            <button type="button" class="stc-tp-seg ${isLinkMilk ? "on" : ""}" data-st-theme="link-milk">☀ 奶白（默认）</button>
            <button type="button" class="stc-tp-seg ${isLinkNight ? "on" : ""}" data-st-theme="link-night">☾ 黑夜（梅紫）</button>
          </div>
        </div>

        <span class="stc-lbl">其他主题</span>
        <div class="stc-themes">
          ${OTHER_THEMES.map(
            ([id, label, colors, isWide]) => `
            <button type="button" class="stc-theme-btn${isWide ? " stc-theme-wide" : ""}" data-st-theme="${id}" aria-pressed="${id === s.theme}">
              <span class="stc-sw">${colors.map((c) => `<i style="background:${c}"></i>`).join("")}</span>
              <span>${escapeHtml(label)}</span>
            </button>`
          ).join("")}
        </div>

        <div>
          <span class="stc-lbl">🫧 悬浮球形态（回到酒馆原界面时）</span>
          <div class="stc-tp-mode">
            <button type="button" class="stc-tp-seg ${orbStyle === "ball" ? "on" : ""}" data-st-orb="ball">⚪ 球状悬浮球</button>
            <button type="button" class="stc-tp-seg ${orbStyle === "clapper" ? "on" : ""}" data-st-orb="clapper">🎬 导演卡</button>
          </div>
        </div>
      </div>

      <div class="stc-cf-card">
        <div class="stc-cf-head">
          <strong>☁️ 公网联机中转（Cloudflare）</strong>
          <span class="stc-cf-pill" data-cloud="${localMode ? "0" : "1"}">${localMode ? "本地调试" : "公网就绪"}</span>
        </div>
        <div class="stc-preset-row">
          <button type="button" class="stc-preset-btn ${localMode ? "on" : ""}" data-st-preset="local">🏠 本地 8787</button>
          <button type="button" class="stc-preset-btn ${!localMode ? "on" : ""}" data-st-preset="cloud">☁️ 公网中转</button>
        </div>
        <div>
          <div class="stc-row">
            <input class="stc-input stc-mono" data-st="relay" type="text" value="${escapeHtml(relayUrl)}" placeholder="https://xxx.workers.dev 或 coop.你的域名.com" />
            <button type="button" class="stc-btn pri xs" data-st="ping">⚡ 体检</button>
          </div>
          ${httpPreview ? `<div class="stc-cf-sub">伴侣页地址：${escapeHtml(httpPreview)}</div>` : ""}
        </div>
        ${
          s.diagnostics
            ? `<div class="stc-diag-grid">
                <span class="stc-diag-pill" data-ok="${s.diagnostics.httpOk ? "1" : "0"}">${s.diagnostics.httpOk ? "✓" : "×"} HTTP${s.diagnostics.latencyMs != null ? ` ${s.diagnostics.latencyMs}ms` : ""}</span>
                <span class="stc-diag-pill" data-ok="${s.diagnostics.wsOk ? "1" : "0"}">${s.diagnostics.wsOk ? "✓" : "×"} WSS${s.diagnostics.wsMs != null ? ` ${s.diagnostics.wsMs}ms` : ""}</span>
                <span class="stc-diag-pill" data-ok="${s.diagnostics.companionOk ? "1" : "0"}">${s.diagnostics.companionOk ? "✓" : "×"} 伴侣页</span>
                <span class="stc-diag-pill" data-ok="${s.diagnostics.e2eeOk ? "1" : "0"}">${s.diagnostics.e2eeOk ? "✓" : "×"} E2EE</span>
              </div>`
            : ""
        }
        ${s.healthMessage ? `<div class="stc-hint" data-ok="${s.healthOk === true ? "1" : s.healthOk === false ? "0" : ""}">${escapeHtml(s.healthMessage)}</div>` : ""}
        <a class="stc-btn soft xs" href="${OFFICIAL_CF_DEPLOY_URL}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">☁️ 免费一键部署我的 Cloudflare 中转</a>
        <div class="stc-lead" style="font-size:11px;">仅房主需要 1 个免费 Cloudflare + 1 个免费 GitHub 账号（不用建仓库），搭档零账号免装直连。</div>
      </div>

      <div class="stc-card" style="gap:8px;">
        <div class="stc-grid2">
          <div>
            <label class="stc-lbl">扮演角色名</label>
            <input class="stc-input" data-st="role" type="text" value="${escapeHtml(settings.roleName || "")}" placeholder="认领角色后自动填" />
          </div>
          <div>
            <label class="stc-lbl">前缀模板</label>
            <input class="stc-input" data-st="tpl" type="text" value="${escapeHtml(settings.prefixTemplate || "【{role}】{text}")}" />
          </div>
        </div>
        <div class="stc-tpl-chips">
          ${["【{role}】{text}", "({role}) {text}", "{role}：{text}", "{text}"]
            .map((tpl) => `<button type="button" class="stc-tpl-chip" data-st-tpl="${escapeHtml(tpl)}">${escapeHtml(tpl)}</button>`)
            .join("")}
        </div>
      </div>
    `;

    wrap.querySelector('[data-st="back-st"]')?.addEventListener("click", () => this.close());
    wrap.querySelectorAll("[data-st-theme]").forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onSetTheme?.(btn.dataset.stTheme));
    });
    wrap.querySelectorAll("[data-st-orb]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.actions.onApplyOrbStyle?.(btn.dataset.stOrb);
        this.renderSettingsPanel(wrap);
      });
    });

    const saveInline = () => {
      this.actions.onSettingsChanged?.({
        relayUrl: wrap.querySelector('[data-st="relay"]')?.value?.trim() || "ws://127.0.0.1:8787",
        roleName: wrap.querySelector('[data-st="role"]')?.value?.trim() || "",
        prefixTemplate: wrap.querySelector('[data-st="tpl"]')?.value || "【{role}】{text}",
      });
    };

    wrap.querySelectorAll("[data-st-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.stPreset;
        const relayInput = wrap.querySelector('[data-st="relay"]');
        if (kind === "local") {
          if (relayInput) relayInput.value = "ws://127.0.0.1:8787";
          saveInline();
          this.renderSettingsPanel(wrap);
        } else {
          const savedCloud = settings.cloudRelayUrl || "";
          if (savedCloud && relayInput) {
            relayInput.value = savedCloud;
            saveInline();
            this.renderSettingsPanel(wrap);
          } else {
            relayInput?.focus();
          }
        }
      });
    });

    wrap.querySelectorAll("[data-st-tpl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tplInput = wrap.querySelector('[data-st="tpl"]');
        if (tplInput) tplInput.value = btn.dataset.stTpl;
        saveInline();
      });
    });

    wrap.querySelector('[data-st="relay"]')?.addEventListener("change", () => {
      saveInline();
      this.renderSettingsPanel(wrap);
    });
    wrap.querySelector('[data-st="role"]')?.addEventListener("change", saveInline);
    wrap.querySelector('[data-st="tpl"]')?.addEventListener("change", saveInline);
    wrap.querySelector('[data-st="ping"]')?.addEventListener("click", () => {
      saveInline();
      this.actions.onTestRelay?.(wrap.querySelector('[data-st="relay"]')?.value?.trim() || "");
    });
  }

  renderFooter() {
    if (!this.el) return;
    const q = (sel) => this.el.querySelector(sel);
    const s = this.state;
    const isActive = s.role === "host" || s.role === "guest";
    const isHost = s.role === "host";
    const isGuest = s.role === "guest";

    const stEl = q('[data-th="foot-status"]');
    if (stEl) {
      const leftText = !isActive
        ? "单人直连模式"
        : isHost
          ? `房主 · ${s.mode === "batch" ? "双人合交" : "轮流"}`
          : `搭档 · ${s.mode === "batch" ? "合交提交" : "轮流转发"}`;
      stEl.innerHTML = `
        <span>${leftText}</span>
        ${isActive ? `<button type="button" class="stc-link-btn" data-ft="poke">👋 催一下</button>` : `<span>支持 Enter 发送</span>`}
      `;
      stEl.querySelector('[data-ft="poke"]')?.addEventListener("click", () => this.actions.onPoke?.());
    }

    const batchEl = q('[data-th="foot-batch"]');
    if (batchEl) {
      const queue = Array.isArray(s.batchQueue) ? s.batchQueue : [];
      const showBatch = isActive && s.mode === "batch" && !s.approvalPending && (isHost ? queue.length > 0 : Boolean(s.myDraft));
      batchEl.classList.toggle("st-coop-hidden", !showBatch);
      if (showBatch) {
        if (isHost) {
          batchEl.innerHTML = `
            <div style="font-size:11.5px;"><b>合交就绪：</b>${queue.map((d) => `【${escapeHtml(d.roleName)}】${escapeHtml(d.text.slice(0, 36))}`).join(" / ")}</div>
            <button type="button" class="stc-link-btn" data-ft="flush">仅发搭档</button>
          `;
          batchEl.querySelector('[data-ft="flush"]')?.addEventListener("click", () => this.actions.onFlushBatch?.());
        } else {
          batchEl.innerHTML = `
            <div style="font-size:11.5px;"><b>✅ 已交稿：</b>${escapeHtml(s.myDraft.text.slice(0, 42))}</div>
            <button type="button" class="stc-link-btn" data-ft="cancel">撤回</button>
          `;
          batchEl.querySelector('[data-ft="cancel"]')?.addEventListener("click", () => this.actions.onCancelDraft?.());
        }
      }
    }

    const sendBtn = q('[data-th-act="send"]');
    const stopBtn = q('[data-th-act="stop"]');
    const regenBtn = q('[data-th-act="regen"]');
    if (stopBtn) stopBtn.classList.toggle("st-coop-hidden", !(s.busy && !isGuest));
    if (regenBtn) regenBtn.classList.toggle("st-coop-hidden", isGuest || Boolean(s.busy));
    if (sendBtn) {
      sendBtn.disabled = Boolean(s.approvalPending || (s.busy && !(isGuest && s.mode === "batch")));
      if (s.approvalPending) sendBtn.textContent = "等待房主审批…";
      else if (isHost && s.mode === "batch" && (s.batchQueue || []).length > 0) sendBtn.textContent = "合交并触发 AI";
      else if (isGuest && s.mode === "batch") sendBtn.textContent = s.myDraft ? "覆盖合交草稿" : "提交合交草稿";
      else sendBtn.textContent = "发送";
    }
  }
}
