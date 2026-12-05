// ST-Coop 全游玩剧场模式（Theater Mode）：Mini-Duo 宽屏双栏 / 手机抽屉剧场骨架
// 打开脚本即可完整游玩酒馆核心功能：看剧 + 沙盒状态栏 + 切刷/换一段/编辑/删除 + 角色卡海报墙 + 联机合交 + 双人私聊 + 给 AI 递小纸条

import { renderQrSvg } from "./qrcode.js";
import {
  escapeHtml,
  exportChatToMarkdown,
  installSandboxResizeListener,
  renderStoryMessageHtml,
} from "./story-renderer.js";
import { DEFAULT_THEME, DUO_THEMES, THEME_LABELS } from "./ui.js";
import { relayToHealthUrl } from "./transport.js";

const THEATER_ID = "st-coop-theater";
const RECENT_WINDOW = 30;

function maskCode(code) {
  if (!code) return "";
  const dot = code.indexOf(".");
  return dot > 0 ? `${code.slice(0, dot)}.${"•".repeat(Math.min(16, code.length - dot - 1))}` : "••••••••";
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
    this.portraitCollapsed = false;
    this.mobileDrawerOpen = false;

    this.state = {
      theme: DEFAULT_THEME,
      role: "idle", // idle | host | guest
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
        overview: "🃏 角色卡面",
        cards: "🎭 切换角色卡",
        room: "🔐 联机房间控制",
        chat: "💬 双人加密私聊",
        whisper: "✉️ 给 AI 递小纸条",
        settings: "🎨 换肤与中转设置",
      };
      sheetTitle.textContent = names[this.rightPanel] || "场控面板";
    }
  }

  close() {
    this.isOpen = false;
    this.editingIdx = -1;
    this.el?.classList.add("st-coop-hidden");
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
    this.renderHeader();
    this.renderStoryColumn(scrollToBottom);
    if (this.rightPanel === "overview" || this.rightPanel === "cards") {
      this.renderRightPanel();
    }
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
          <button type="button" class="stc-icon-btn" data-th-act="toggle-dn" title="快切 ☾ 黑夜 / ☀ 奶白">☀</button>
          <button type="button" class="stc-btn soft xs" data-th-act="to-phone" title="缩回可拖拽小手机悬浮窗">📱 小手机</button>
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
            <button type="button" class="stc-tool-chip" data-th-panel="overview">🃏 卡面</button>
            <button type="button" class="stc-tool-chip" data-th-panel="cards">🎭 换卡</button>
            <button type="button" class="stc-tool-chip" data-th-panel="room">🔐 联机</button>
            <button type="button" class="stc-tool-chip" data-th-panel="chat">💬 私聊</button>
            <button type="button" class="stc-tool-chip" data-th-panel="whisper">✉️ 递纸条</button>
            <button type="button" class="stc-tool-chip" data-th-panel="settings">🎨 换肤</button>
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
    q('[data-th-act="toggle-dn"]')?.addEventListener("click", () => {
      const next = this.state.theme === "link-night" ? "link-milk" : "link-night";
      this.actions.onSetTheme?.(next);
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
    const description = rawChar?.description || this.state.hostCharacterProfile?.description || "";
    return { name, avatarUrl, description, chatLen: Array.isArray(ctx?.chat) ? ctx.chat.length : 0 };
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
      dnBtn.textContent = s.theme === "link-night" ? "☀" : "☾";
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
      listEl.innerHTML = `<div class="stc-th-empty">当前对话为空。你可以在右侧「🎭 换卡」挑一张角色卡，或直接发送开场台词。</div>`;
      return;
    }

    const startIdx = this.showAllFloors || chat.length <= RECENT_WINDOW ? 0 : chat.length - RECENT_WINDOW;
    const computedPaperInk = getComputedStyle(this.el).getPropertyValue("--stc-paper-ink").trim() || "#2b1f1a";

    // 找到最后一条 AI 消息，用来挂切刷控件
    let lastAiIdx = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
      if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
        lastAiIdx = i;
        break;
      }
    }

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
      });

      const swipes = Array.isArray(msg.swipes) ? msg.swipes : [];
      const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
      const showSwipe = canModify && !isUser && i === lastAiIdx;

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
            <div class="stc-th-rich">${bodyHtml}</div>
          </article>`;
      } else {
        html += `
          <article class="stc-th-paper${i === 0 ? " opening" : ""}" data-floor="${i}">
            <div class="stc-th-who">
              <span class="stc-th-who-pill">${speaker} · #${i + 1}</span>
              ${opsHtml}
            </div>
            <div class="stc-th-rich">${bodyHtml}</div>
          </article>`;
      }
    }

    listEl.innerHTML = html;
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
          this.actions.onEditFloor?.(idx, nextText);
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
      this.state.role === "host"
        ? (this.state.whispers || []).length
        : (this.state.whisperSummary || []).length;

    this.el.querySelectorAll("[data-th-panel]").forEach((btn) => {
      const p = btn.dataset.thPanel;
      btn.classList.toggle("on", p === this.rightPanel);
      if (p === "chat") {
        btn.textContent = this.unreadPrivateCount > 0 ? `💬 私聊 (${this.unreadPrivateCount})` : "💬 私聊";
      } else if (p === "whisper") {
        btn.textContent = whisperCount > 0 ? `✉️ 递纸条 (${whisperCount})` : "✉️ 递纸条";
      }
    });
  }

  renderRightPanel() {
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
    const isActive = s.role === "host" || s.role === "guest";

    wrap.innerHTML = `
      <div class="stc-card">
        <div class="stc-row" style="justify-content:space-between;align-items:center;">
          <strong style="font-family:var(--stc-serif);font-size:14.5px;">🃏 ${escapeHtml(meta.name)}</strong>
          <button type="button" class="stc-link-btn" data-ov="toggle-img">${this.portraitCollapsed ? "展开卡面" : "收起卡面"}</button>
        </div>
        ${
          !this.portraitCollapsed && meta.avatarUrl
            ? `<div class="stc-th-portrait"><img src="${escapeHtml(meta.avatarUrl)}" alt="${escapeHtml(meta.name)}" onerror="this.parentElement.style.display='none'"/></div>`
            : ""
        }
        ${
          meta.description
            ? `<p class="stc-lead" style="max-height:92px;overflow:auto;">${escapeHtml(meta.description.slice(0, 260))}${meta.description.length > 260 ? "…" : ""}</p>`
            : `<p class="stc-lead">已直接接管当前酒馆对话。点上方「🎭 换卡」可浏览角色海报墙，点「🔐 联机」可邀请搭档一起演。</p>`
        }
        ${
          s.role !== "guest"
            ? `<div class="stc-grid2">
                <button type="button" class="stc-btn soft xs" data-ov="goto-cards">切换角色卡</button>
                <button type="button" class="stc-btn xs" data-ov="new-chat">开启新对话</button>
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
          : `<div class="stc-card">
              <div style="font-weight:800;font-size:13px;">双人 / 多人实时加密联机</div>
              <p class="stc-lead">支持双酒馆满血同步状态栏，也支持发一条手机伴侣页链接让搭档免装酒馆直接加入！</p>
              <button type="button" class="stc-btn pri" data-ov="goto-room">打开联机开房 / 入房 →</button>
            </div>`
      }
    `;

    wrap.querySelector('[data-ov="toggle-img"]')?.addEventListener("click", () => {
      this.portraitCollapsed = !this.portraitCollapsed;
      this.renderOverviewPanel(wrap);
    });
    wrap.querySelector('[data-ov="goto-cards"]')?.addEventListener("click", () => {
      this.rightPanel = "cards";
      this.renderToolBar();
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="goto-room"]')?.addEventListener("click", () => {
      this.rightPanel = "room";
      this.renderToolBar();
      this.renderRightPanel();
    });
    wrap.querySelector('[data-ov="new-chat"]')?.addEventListener("click", () => {
      this.actions.onNewChat?.();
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
                    const av = c.avatar ? `/characters/${encodeURIComponent(c.avatar)}` : "";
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
    const isHost = s.role === "host";
    const isGuest = s.role === "guest";
    const isActive = isHost || isGuest;
    const items = isHost ? s.whispers || [] : s.whisperSummary || [];

    wrap.innerHTML = `
      <div class="stc-card" style="gap:9px;">
        <strong style="font-size:13px;">✉️ 给 AI 递隐藏小纸条（Prompt 静默注入）</strong>
        <p class="stc-lead">悄悄给 AI 塞一条导演暗线指令（不出现在聊天正文里）。勾选「仅下轮」会在 AI 回复完后自动销毁！</p>
        ${
          !isActive
            ? `<p class="stc-lead">进入联机房间后，双方都可以给房主端 AI 递小纸条。</p>`
            : `<textarea class="stc-input" data-wh="input" rows="3" maxlength="600" placeholder="例如：让 NPC 突然发现门外有人偷听，但不要直接点破…"></textarea>
              <div class="stc-row" style="justify-content:space-between;align-items:center;">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--stc-sub);cursor:pointer;">
                  <input type="checkbox" data-wh="sticky" /> 持续生效（不自动清空）
                </label>
                <button type="button" class="stc-btn pri xs" data-wh="send">加密递纸条</button>
              </div>
              <div class="stc-sep">当前待注入纸条 (${items.length})</div>
              ${
                items.length === 0
                  ? `<div class="stc-lead">暂无待注入的隐藏纸条。</div>`
                  : `<div style="display:flex;flex-direction:column;gap:6px;">
                      ${items
                        .map(
                          (w) => `
                          <div class="stc-batch-item" style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">
                            <div>
                              <b>${escapeHtml(w.fromName)}</b> · <span>${w.sticky ? "持续" : "仅下轮"}</span>
                              ${isHost && w.text ? `<div style="margin-top:2px;">${escapeHtml(w.text)}</div>` : `<div style="color:var(--stc-sub);">（已加密送达房主，下一轮 AI 静默生效）</div>`}
                            </div>
                            ${isHost ? `<button type="button" class="stc-kick-btn" data-wh-del="${escapeHtml(w.id)}" title="移除">×</button>` : ""}
                          </div>`
                        )
                        .join("")}
                      ${isHost ? `<button type="button" class="stc-btn danger xs" data-wh="clear-all">清空全部小纸条</button>` : ""}
                    </div>`
              }`
        }
      </div>
    `;

    const whInput = wrap.querySelector('[data-wh="input"]');
    const whSticky = wrap.querySelector('[data-wh="sticky"]');
    wrap.querySelector('[data-wh="send"]')?.addEventListener("click", () => {
      const txt = whInput?.value?.trim() || "";
      if (!txt) return;
      whInput.value = "";
      this.actions.onSendWhisper?.(txt, Boolean(whSticky?.checked));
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
    const isLinkNight = s.theme === "link-night";
    const isLinkMilk = s.theme === "link-milk";

    wrap.innerHTML = `
      <div class="stc-card" style="gap:9px;">
        <span class="stc-lbl">LINK 家族系列主题（默认黑夜）</span>
        <div class="stc-tp-group ${isLinkNight || isLinkMilk ? "on" : ""}">
          <div class="stc-tp-mode">
            <button type="button" class="stc-tp-seg ${isLinkNight ? "on" : ""}" data-st-theme="link-night">☾ 黑夜（梅紫）</button>
            <button type="button" class="stc-tp-seg ${isLinkMilk ? "on" : ""}" data-st-theme="link-milk">☀ 奶白（樱粉）</button>
          </div>
        </div>

        <span class="stc-lbl">Mini-Duo 片场配色</span>
        <div class="stc-themes">
          ${DUO_THEMES.map(
            ([id, label, colors, isWide]) => `
            <button type="button" class="stc-theme-btn${isWide ? " stc-theme-wide" : ""}" data-st-theme="${id}" aria-pressed="${id === s.theme}">
              <span class="stc-sw">${colors.map((c) => `<i style="background:${c}"></i>`).join("")}</span>
              <span>${escapeHtml(label)}</span>
            </button>`
          ).join("")}
        </div>

        <div>
          <label class="stc-lbl">☁️ 中转服务器地址（本地 8787 或 Cloudflare 域名）</label>
          <div class="stc-row">
            <input class="stc-input stc-mono" data-st="relay" type="text" value="${escapeHtml(settings.relayUrl || "ws://127.0.0.1:8787")}" placeholder="coop.你的域名.com 或 wss://..." />
            <button type="button" class="stc-btn pri xs" data-st="ping">⚡ 体检</button>
          </div>
          ${
            s.diagnostics
              ? `<div class="stc-diag-grid" style="margin-top:6px;">
                  <span class="stc-diag-pill" data-ok="${s.diagnostics.httpOk ? "1" : "0"}">${s.diagnostics.httpOk ? "✓" : "×"} HTTP${s.diagnostics.latencyMs != null ? ` ${s.diagnostics.latencyMs}ms` : ""}</span>
                  <span class="stc-diag-pill" data-ok="${s.diagnostics.wsOk ? "1" : "0"}">${s.diagnostics.wsOk ? "✓" : "×"} WSS${s.diagnostics.wsMs != null ? ` ${s.diagnostics.wsMs}ms` : ""}</span>
                  <span class="stc-diag-pill" data-ok="${s.diagnostics.companionOk ? "1" : "0"}">${s.diagnostics.companionOk ? "✓" : "×"} 伴侣页</span>
                  <span class="stc-diag-pill" data-ok="${s.diagnostics.e2eeOk ? "1" : "0"}">${s.diagnostics.e2eeOk ? "✓" : "×"} E2EE</span>
                </div>`
              : ""
          }
          ${s.healthMessage ? `<div class="stc-hint" data-ok="${s.healthOk === true ? "1" : s.healthOk === false ? "0" : ""}">${escapeHtml(s.healthMessage)}</div>` : ""}
        </div>

        <div class="stc-grid2">
          <div>
            <label class="stc-lbl">扮演角色名</label>
            <input class="stc-input" data-st="role" type="text" value="${escapeHtml(settings.roleName || "")}" placeholder="读酒馆人设" />
          </div>
          <div>
            <label class="stc-lbl">前缀模板</label>
            <input class="stc-input" data-st="tpl" type="text" value="${escapeHtml(settings.prefixTemplate || "【{role}】{text}")}" />
          </div>
        </div>
      </div>
    `;

    wrap.querySelectorAll("[data-st-theme]").forEach((btn) => {
      btn.addEventListener("click", () => this.actions.onSetTheme?.(btn.dataset.stTheme));
    });

    const saveInline = () => {
      this.actions.onSettingsChanged?.({
        relayUrl: wrap.querySelector('[data-st="relay"]')?.value?.trim() || "ws://127.0.0.1:8787",
        roleName: wrap.querySelector('[data-st="role"]')?.value?.trim() || "",
        prefixTemplate: wrap.querySelector('[data-st="tpl"]')?.value || "【{role}】{text}",
      });
    };
    wrap.querySelector('[data-st="relay"]')?.addEventListener("change", saveInline);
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
