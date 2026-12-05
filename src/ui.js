// ST-Coop 轻量启动器 UI：
// 1. 启动默认显示可拖拽「COOP LINK 悬浮球」+ 酒馆 QR 栏快捷开关
// 2. 点开悬浮球弹出简洁「COOP LINK 场控小窗」：主入口一键打开完整游玩剧场 + 2×2 快捷直达 + 简单设置（主题/中转/角色名/开关）
// 3. 重度联机房间管理、看剧、切刷、换卡、私聊与递纸条全部集中在宽敞的 TheaterUI 游玩界面中

import { TRANSPORT_STATUS, isLocalRelayUrl, normalizeRelayBaseUrl, relayToHttpBaseUrl } from "./transport.js";

export const DEFAULT_THEME = "impasto";

export const OTHER_THEMES = [
  ["rose", "夜场玫瑰", ["#140D17", "#FF6B9E", "#E9C47E"], false],
  ["amber", "炭黑琥珀", ["#161412", "#E2A648", "#E5483D"], false],
  ["day", "日站风", ["#F5F0E8", "#1D1B1A", "#C8174F"], false],
  ["of", "OnlyFans 风", ["#FFFFFF", "#00AFF0", "#0077B5"], false],
];

export const THEME_LABELS = Object.freeze({
  impasto: "油画主题（☀ 日间）",
  "impasto-night": "油画主题（☾ 黑夜）",
  "link-milk": "LINK 奶白（☀ 奶白）",
  "link-night": "LINK 奶白（☾ 黑夜）",
  rose: "夜场玫瑰",
  amber: "炭黑琥珀",
  day: "日站风",
  of: "OnlyFans 风",
});

export function isDarkTheme(themeId) {
  return themeId === "impasto-night" || themeId === "link-night" || themeId === "rose" || themeId === "amber";
}

export function toggleDayNightTheme(themeId) {
  if (themeId === "impasto") return "impasto-night";
  if (themeId === "impasto-night") return "impasto";
  if (themeId === "link-milk") return "link-night";
  if (themeId === "link-night") return "link-milk";
  return isDarkTheme(themeId) ? "impasto" : "impasto-night";
}

const PHONE_ID = "st-coop-phone";
const ORB_ID = "st-coop-orb";
const QR_BTN_ID = "st-coop-qr-btn";
const EXT_MENU_ITEM_ID = "st-coop-ext-menu-item";
const SETTINGS_ROOT_ID = "st-coop-settings-root";
const STREAM_PREVIEW_ID = "st-coop-stream-preview";
const POS_STORAGE_KEY = "st_coop_floating_pos_v1";

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function loadSavedPositions() {
  try {
    const raw = localStorage.getItem(POS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function savePosition(slot, left, top) {
  try {
    const all = loadSavedPositions();
    all[slot] = { left: Math.round(left), top: Math.round(top) };
    localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore
  }
}

function clearSavedPositions() {
  try {
    localStorage.removeItem(POS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

const OFFICIAL_CF_DEPLOY_URL =
  "https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FfJForever%2Fcoop-link";

function buildDeployPowerShellCmd({ proxyPort }) {
  const port = String(proxyPort || "").trim().replace(/[^\d]/g, "");
  const parts = ["cd coop-link"];
  if (port) {
    parts.push(`$env:HTTPS_PROXY="http://127.0.0.1:${port}"`);
    parts.push(`$env:HTTP_PROXY="http://127.0.0.1:${port}"`);
  }
  parts.push("npx.cmd wrangler login");
  parts.push("npm.cmd run deploy");
  return parts.join("; ");
}

export class CoopUI {
  constructor(actions) {
    this.actions = actions;
    this.phoneEl = null;
    this.orbEl = null;
    this.qrBtnEl = null;
    this.drawerEl = null;
    this.qrObserver = null;
    this.qrHealTimer = null;

    this.activeTab = "home"; // "home" | "settings"
    this.phoneView = "orb"; // 默认启动仅显示可拖拽悬浮球："orb" | "open" | "hidden"

    this.currentState = {
      theme: DEFAULT_THEME,
      relayUrl: "ws://127.0.0.1:8787",
      cloudRelayUrl: "",
      alwaysShowOrb: true,
      orbStyle: "ball", // "ball" | "clapper"
      mountQrBtn: true,
      requireApproval: false,
      defaultCoopMode: "batch",
      mode: "batch",
      role: "idle",
      transportStatus: TRANSPORT_STATUS.DISCONNECTED,
      statusDetail: "点下方按钮进入 COOP LINK 全屏游玩界面。",
      inviteCode: "",
      busy: false,
      approvalPending: false,
      characterMismatch: false,
      hostCharacterName: "",
      localCharacterName: "",
      members: [],
      batchQueue: [],
      pendingGuests: [],
      privateChat: [],
      whispers: [],
      whisperSummary: [],
      rev: 0,
      healthMessage: "",
      healthOk: null,
      diagnostics: null,
    };
  }

  mount(settings) {
    if (typeof document === "undefined" || !document.body) return false;

    if (settings) {
      this.currentState.theme = THEME_LABELS[settings.theme] ? settings.theme : DEFAULT_THEME;
      this.currentState.relayUrl = settings.relayUrl || "ws://127.0.0.1:8787";
      this.currentState.cloudRelayUrl = settings.cloudRelayUrl || "";
      this.currentState.alwaysShowOrb = settings.alwaysShowOrb !== false;
      this.currentState.orbStyle = settings.orbStyle === "clapper" ? "clapper" : "ball";
      this.currentState.mountQrBtn = settings.mountQrBtn !== false;
      this.currentState.requireApproval = Boolean(settings.requireApproval);
      this.currentState.defaultCoopMode = settings.coopMode === "alt" ? "alt" : "batch";
      if (settings.phoneView === "open" || settings.phoneView === "orb" || settings.phoneView === "hidden") {
        this.phoneView = settings.phoneView;
      }
    }

    this.mountPhone();
    this.mountOrb();
    // 窗口尺寸变化（旋转屏幕 / 缩放浏览器）时把拖过的悬浮球夹回屏幕内；mount 会被重复调用，只注册一次
    if (!this.resizeBound) {
      this.resizeBound = true;
      window.addEventListener("resize", () => this.clampToViewport(this.orbEl));
    }
    this.mountDrawerLauncher();
    this.mountExtensionMenuItem();
    this.ensureQrShortcutMounted();
    this.startQrObserver();

    if (settings) {
      this.syncSettingsToInputs(settings);
    }
    this.applyThemeToSurfaces(this.currentState.theme);
    this.render();
    return Boolean(this.drawerEl || this.phoneEl);
  }

  hasDrawerMounted() {
    return Boolean(this.drawerEl && document.contains(this.drawerEl));
  }

  mountPhone() {
    if (document.getElementById(PHONE_ID)) {
      this.phoneEl = document.getElementById(PHONE_ID);
      return;
    }

    const el = document.createElement("div");
    el.id = PHONE_ID;
    el.setAttribute("data-st-coop-theme", this.currentState.theme);
    el.innerHTML = this.buildPhoneHtml();
    document.body.appendChild(el);
    this.phoneEl = el;

    this.restorePosition(el, "phone");
    this.makeDraggable(el, el.querySelector("#stc-phone-drag"), "phone");
    this.bindPhoneEvents();
  }

  mountOrb() {
    if (document.getElementById(ORB_ID)) {
      this.orbEl = document.getElementById(ORB_ID);
      return;
    }

    const orb = document.createElement("button");
    orb.id = ORB_ID;
    orb.type = "button";
    orb.setAttribute("data-st-coop-theme", this.currentState.theme);
    orb.setAttribute("data-orb-style", this.currentState.orbStyle);
    orb.title = "点击打开 COOP LINK 场控小窗（可拖拽）";
    orb.innerHTML = `
      <span class="stc-orb-ball-view">
        <span class="stc-orb-seal">联</span>
        <span class="stc-dot stc-orb-ball-dot" data-role="orb-dot" data-state="disconnected"></span>
        <span class="stc-orb-count st-coop-hidden" data-role="orb-count"></span>
      </span>
      <span class="stc-orb-clapper-view">
        <span class="stc-clap stc-orb-clap" data-role="orb-clap">
          <span class="stc-clap-arm"></span>
          <span class="stc-clap-bd">LINK</span>
        </span>
        <span class="stc-orb-clapper-meta">
          <span class="stc-orb-clapper-title">COOP<i>·</i>LINK</span>
          <span class="stc-orb-clapper-sub">
            <span class="stc-dot" data-role="orb-clap-dot" data-state="disconnected"></span>
            <span data-role="orb-label">就绪</span>
          </span>
        </span>
      </span>
    `;
    document.body.appendChild(orb);
    this.orbEl = orb;

    this.restorePosition(orb, "orb");
    this.makeDraggable(orb, orb, "orb", () => {
      this.setPhoneView("open");
    });
  }

  mountDrawerLauncher() {
    const container =
      document.getElementById("extensions_settings2") ||
      document.getElementById("extensions_settings");
    if (!container) return;

    const existing = document.getElementById(SETTINGS_ROOT_ID);
    if (existing) {
      this.drawerEl = existing;
      return;
    }

    const wrapper = document.createElement("div");
    wrapper.id = SETTINGS_ROOT_ID;
    wrapper.setAttribute("data-st-coop-theme", this.currentState.theme);
    wrapper.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>COOP LINK 酒馆联机</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="stc-drawer-card">
            <div class="stc-drawer-row">
              <span class="stc-dot" data-role="drawer-dot" data-state="disconnected"></span>
              <strong data-role="drawer-status">未联机</strong>
              <span class="stc-rev" data-role="drawer-rev" style="margin-left:auto;"></span>
            </div>
            <div class="stc-grid2">
              <button type="button" class="stc-btn pri" data-action="drawer-theater">🎬 游玩界面</button>
              <button type="button" class="stc-btn soft" data-action="drawer-toggle">打开场控小窗</button>
            </div>
            <button type="button" class="stc-btn" data-action="drawer-reset-pos">重置悬浮球 / 场控小窗位置</button>
          </div>
        </div>
      </div>
    `;
    container.appendChild(wrapper);
    this.drawerEl = wrapper;

    wrapper.querySelector('[data-action="drawer-theater"]')?.addEventListener("click", () => {
      this.setPhoneView("orb");
      this.actions.onOpenTheater?.("overview");
    });
    wrapper.querySelector('[data-action="drawer-toggle"]')?.addEventListener("click", () => {
      this.togglePhone();
    });
    wrapper.querySelector('[data-action="drawer-reset-pos"]')?.addEventListener("click", () => {
      this.resetPositions();
    });
  }

  mountExtensionMenuItem() {
    const extMenu = document.getElementById("extensionsMenu");
    if (!extMenu || document.getElementById(EXT_MENU_ITEM_ID)) return;

    const item = document.createElement("div");
    item.id = EXT_MENU_ITEM_ID;
    item.className = "list-group-item flex-container flexGap5 interactable";
    item.tabIndex = 0;
    item.innerHTML = `
      <i class="fa-solid fa-mobile-screen-button"></i>
      <span>COOP LINK 场控小窗</span>
    `;
    item.addEventListener("click", () => this.togglePhone());
    extMenu.appendChild(item);
  }

  ensureQrShortcutMounted() {
    const existing = document.getElementById(QR_BTN_ID);
    if (!this.currentState.mountQrBtn) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      this.qrBtnEl = null;
      return;
    }

    const qrBar = document.getElementById("qr--bar");
    const targetParent = qrBar || document.getElementById("leftSendForm");
    if (!targetParent) return;

    if (existing && existing.parentNode === targetParent) {
      this.qrBtnEl = existing;
      return;
    }
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }

    const btn = document.createElement("button");
    btn.id = QR_BTN_ID;
    btn.type = "button";
    btn.setAttribute("data-st-coop-theme", this.currentState.theme);
    btn.title = "打开 / 收起 COOP LINK 场控小窗（或输入 /coop）";
    btn.innerHTML = `
      <span class="stc-dot" data-role="qr-dot" data-state="disconnected"></span>
      <span data-role="qr-label">COOP LINK</span>
    `;
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.togglePhone();
    });

    if (qrBar) {
      qrBar.insertBefore(btn, qrBar.firstChild);
    } else {
      targetParent.appendChild(btn);
    }
    this.qrBtnEl = btn;
    this.renderQrButton();
  }

  startQrObserver() {
    if (this.qrObserver || typeof MutationObserver === "undefined") return;
    const hostArea = document.getElementById("form_sheld") || document.body;
    this.qrObserver = new MutationObserver(() => {
      if (!this.currentState.mountQrBtn) return;
      const qrBar = document.getElementById("qr--bar");
      const current = document.getElementById(QR_BTN_ID);
      if ((qrBar && (!current || current.parentNode !== qrBar)) || !current) {
        if (this.qrHealTimer) clearTimeout(this.qrHealTimer);
        this.qrHealTimer = setTimeout(() => {
          this.qrHealTimer = null;
          this.ensureQrShortcutMounted();
          this.mountExtensionMenuItem();
        }, 120);
      }
    });
    this.qrObserver.observe(hostArea, { childList: true, subtree: true });
  }

  buildPhoneHtml() {
    return `
      <div id="stc-phone-drag" class="stc-phone-top stc-drag">
        <div class="stc-clap" data-role="phone-clap">
          <div class="stc-clap-arm"></div>
          <div class="stc-clap-bd">LINK</div>
        </div>
        <div class="stc-ttl">
          <div class="stc-name">COOP<i>·</i>LINK</div>
          <div class="stc-meta">
            <span class="stc-dot" data-role="phone-dot" data-state="disconnected"></span>
            <span data-role="phone-sub">单人就绪 · 点击进入游玩界面</span>
          </div>
        </div>
        <div class="stc-top-btns">
          <button type="button" class="stc-icon-btn" id="stc-dn-quick" title="快切 ☀ 日间 / ☾ 黑夜">☾</button>
          <button type="button" class="stc-icon-btn" id="stc-min-btn" title="收起为悬浮球">−</button>
          <button type="button" class="stc-icon-btn" id="stc-close-btn" title="隐藏（点 QR 按钮或 /coop 唤出）">×</button>
        </div>
      </div>

      <div class="stc-screen">
        <!-- 主屏：启动 COOP LINK 游玩界面 + 2x2 快捷直达 -->
        <div data-tab-panel="home" style="display:flex;flex-direction:column;gap:10px;">
          <div class="stc-launch-hero">
            <div class="stc-bar" style="padding:7px 10px;">
              <span class="stc-dot" data-role="bar-dot" data-state="disconnected"></span>
              <span class="stc-bar-grow" data-role="status-detail">单人直连酒馆，或随时进入联机房间。</span>
              <span class="stc-rev" data-role="rev-label"></span>
            </div>

            <div class="stc-err st-coop-hidden" data-role="mismatch-warning"></div>

            <button id="stc-enter-play" class="stc-btn pri lg" type="button">
              🎬 进入 COOP LINK 游玩界面
              <span class="stc-why">全屏双栏 / 手机抽屉剧场 · 完整游玩与联机控制</span>
            </button>
          </div>

          <div class="stc-launch-tiles">
            <button type="button" class="stc-tile" data-launch-panel="overview">
              <div class="stc-tile-top"><span>🃏 提取人物</span></div>
              <span class="stc-tile-sub">AI 提取人物 / 秘密信封</span>
            </button>
            <button type="button" class="stc-tile" data-launch-panel="room">
              <div class="stc-tile-top"><span>🔐 联机房间</span><span class="stc-tile-badge st-coop-hidden" data-badge="room"></span></div>
              <span class="stc-tile-sub" data-tile-sub="room">开房 / 入房 / 伴侣页</span>
            </button>
            <button type="button" class="stc-tile" data-launch-panel="chat">
              <div class="stc-tile-top"><span>💬 双人私聊</span><span class="stc-tile-badge st-coop-hidden" data-badge="chat"></span></div>
              <span class="stc-tile-sub">场外加密悄悄话</span>
            </button>
            <button type="button" class="stc-tile" data-launch-panel="whisper">
              <div class="stc-tile-top"><span>✉️ 导演台</span><span class="stc-tile-badge st-coop-hidden" data-badge="whisper"></span></div>
              <span class="stc-tile-sub">口味 / 私密加料 / 纸条</span>
            </button>
          </div>

          <!-- 未联机时：一站式快速开房 / 粘贴伴侣页或邀请码直入 -->
          <div class="stc-card" data-role="idle-quick-card" style="padding:9px 11px;gap:7px;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:var(--stc-sub);">
              <span data-role="home-relay-badge">🏠 本地 8787</span>
              <button type="button" class="stc-link-btn" id="stc-go-cf-settings">☁️ Cloudflare 配置 →</button>
            </div>
            <div class="stc-row">
              <input id="stc-quick-join-input" class="stc-input stc-mono" type="text" placeholder="贴邀请码或伴侣页链接直入…" />
              <button id="stc-quick-join-btn" class="stc-btn soft xs" type="button">入房</button>
            </div>
            <button id="stc-quick-create-btn" class="stc-btn xs" type="button">⚡ 一键创建加密房间（我是房主）</button>
          </div>

          <!-- 联机中快捷条（含手机伴侣页链接、邀请码、催一下与断开） -->
          <div class="stc-card st-coop-hidden" data-role="active-strip" style="padding:9px 11px;gap:7px;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:var(--stc-sub);">
              <span data-role="strip-summary">房主权威 · 2 人在线</span>
              <button type="button" class="stc-link-btn" id="stc-quick-poke">👋 催一下</button>
            </div>
            <button id="stc-quick-copy-url" class="stc-btn pri xs" type="button">📱 复制手机伴侣页 / 一键直连链接</button>
            <div class="stc-grid2">
              <button id="stc-quick-copy" class="stc-btn soft xs" type="button">复制邀请码</button>
              <button id="stc-quick-disconnect" class="stc-btn danger xs" type="button">散场断开</button>
            </div>
          </div>
        </div>

        <!-- 设置页：☁️ Cloudflare 公网联机中心 + 主题 + 悬浮球 + 基础开关 -->
        <div data-tab-panel="settings" class="st-coop-hidden" style="display:flex;flex-direction:column;gap:10px;">
          <!-- ☁️ Cloudflare 公网联机与一键部署中心 -->
          <div class="stc-cf-card">
            <div class="stc-cf-head">
              <b>☁️ Cloudflare 公网联机中心</b>
              <span class="stc-cf-pill" data-role="cf-mode-pill">本地 8787</span>
            </div>

            <div class="stc-preset-row">
              <button id="stc-preset-local" type="button" class="stc-preset-btn on">🏠 本地 8787</button>
              <button id="stc-preset-cf" type="button" class="stc-preset-btn">☁️ 我的 Cloudflare</button>
            </div>

            <div>
              <label class="stc-lbl" for="stc-relay-url">中转地址（直接贴域名 / https:// / wss:// 自动转换）</label>
              <div class="stc-row">
                <input id="stc-relay-url" class="stc-input stc-mono" type="text" placeholder="coop.你的域名.com 或 wss://..." />
                <button id="stc-test-relay" class="stc-btn pri xs" type="button">⚡ 体检</button>
              </div>
              <div class="stc-cf-sub" data-role="cf-preview-url"></div>
            </div>

            <!-- 四项联机体检状态灯 -->
            <div class="stc-diag-grid st-coop-hidden" data-role="diag-grid">
              <span class="stc-diag-pill" data-diag="http">HTTP</span>
              <span class="stc-diag-pill" data-diag="ws">WSS握手</span>
              <span class="stc-diag-pill" data-diag="companion">伴侣页</span>
              <span class="stc-diag-pill" data-diag="e2ee">E2EE</span>
            </div>
            <div class="stc-hint st-coop-hidden" data-role="health-msg"></div>

            <div class="stc-grid2">
              <button id="stc-open-companion" class="stc-btn soft xs" type="button">📱 打开手机伴侣页</button>
              <button id="stc-share-relay" class="stc-btn xs" type="button">📤 复制节点地址</button>
            </div>

            <!-- 可折叠：纯前端网页一键部署到 Cloudflare（零 .bat / 零建仓 / 小白直出） -->
            <details id="stc-cf-wizard" class="stc-wizard">
              <summary>🚀 还没中转？点这里 30 秒免费部署（仅房主需一次）</summary>
              <div class="stc-wizard-body">
                <div class="stc-wiz-step">
                  <b>① 一键免费部署（仅房主需一次，搭档免注册/免部署）</b>
                  <p class="stc-lead"><b>房主需提前准备：</b>1 个免费 Cloudflare 账号 + 1 个免费 GitHub 账号（仅用于点一下授权，<b>不需要自己建仓库或写代码</b>）。</p>
                  <p class="stc-lead">点下方按钮后照做 3 步：① 点「新建 GitHub 连接」授权（默认全选即可）→ ② 勾「创建专用 Git 存储库」→ ③ 其余全保持默认直接点蓝色「部署」。约 30 秒出现 https://st-coop-relay.xxxx.workers.dev 网址，复制粘回上方点「⚡ 体检」即可！</p>
                  <button id="stc-cf-web-deploy" class="stc-btn pri xs" type="button">☁️ 一键免费部署到 Cloudflare</button>
                </div>

                <div class="stc-wiz-step">
                  <b>② 绑定个人自定义域名（可选，国内裸连防阻断）</b>
                  <p class="stc-lead">如国内裸连 *.workers.dev 不通，可开代理，或在 Cloudflare 进 st-coop-relay → Settings → Domains &amp; Routes → Add Custom Domain 绑定自己域名后粘在下面：</p>
                  <div class="stc-row">
                    <input id="stc-custom-domain" class="stc-input stc-mono" type="text" placeholder="coop.你的域名.com" />
                    <button id="stc-apply-domain" class="stc-btn soft xs" type="button">设为中转</button>
                  </div>
                </div>

                <div class="stc-wiz-step">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <button id="stc-open-cf-dash" class="stc-link-btn" type="button">🌐 Cloudflare 控制台</button>
                    <button id="stc-copy-deploy-cmd" class="stc-link-btn" type="button">📋 备用：复制本机命令</button>
                  </div>
                  <div class="stc-row" style="margin-top:2px;">
                    <input id="stc-proxy-port" class="stc-input stc-mono" type="text" placeholder="本机命令可选代理端口（如 7890）" />
                  </div>
                </div>
              </div>
            </details>
          </div>

          <div>
            <span class="stc-lbl">油画主题（默认）</span>
            <div class="stc-tp-group on" data-role="tp-impasto-group">
              <div class="stc-tp-hd" id="stc-impasto-head" style="cursor:pointer;">
                <i class="stc-tp-dot d-impasto" data-role="tp-impasto-dot"></i>
                <div class="stc-tp-txt">
                  <b>油画主题</b>
                  <small>☀ 日间（默认）/ ☾ 黑夜模式</small>
                </div>
                <span class="stc-tp-chk" data-role="tp-impasto-chk">✓</span>
              </div>
              <div class="stc-tp-mode">
                <button id="stc-seg-impasto-day" class="stc-tp-seg on" type="button">☀ 日间</button>
                <button id="stc-seg-impasto-night" class="stc-tp-seg" type="button">☾ 黑夜</button>
              </div>
            </div>
          </div>

          <div>
            <span class="stc-lbl">LINK 奶白家族</span>
            <div class="stc-tp-group" data-role="tp-link-group">
              <div class="stc-tp-hd" id="stc-link-head" style="cursor:pointer;">
                <i class="stc-tp-dot d-milk" data-role="tp-link-dot"></i>
                <div class="stc-tp-txt">
                  <b>LINK 奶白</b>
                  <small>☀ 奶白（默认）/ ☾ 梅紫黑夜</small>
                </div>
                <span class="stc-tp-chk" data-role="tp-link-chk">✓</span>
              </div>
              <div class="stc-tp-mode">
                <button id="stc-seg-milk" class="stc-tp-seg" type="button">☀ 奶白</button>
                <button id="stc-seg-night" class="stc-tp-seg" type="button">☾ 黑夜</button>
              </div>
            </div>
          </div>

          <div>
            <span class="stc-lbl">其他主题</span>
            <div class="stc-themes" data-role="other-theme-grid"></div>
          </div>

          <div class="stc-grid2">
            <div>
              <label class="stc-lbl" for="stc-role-name">扮演角色名</label>
              <input id="stc-role-name" class="stc-input" type="text" placeholder="留空读酒馆人设" />
            </div>
            <div>
              <label class="stc-lbl" for="stc-max-sync">初始同步楼数</label>
              <input id="stc-max-sync" class="stc-input" type="number" min="0" max="2000" step="10" />
            </div>
          </div>

          <div>
            <label class="stc-lbl" for="stc-prefix-tpl">发言前缀模板</label>
            <input id="stc-prefix-tpl" class="stc-input" type="text" placeholder="【{role}】{text}" />
            <div class="stc-tpl-chips">
              <button type="button" class="stc-tpl-chip" data-tpl="【{role}】{text}">【角色】正文</button>
              <button type="button" class="stc-tpl-chip" data-tpl="{role}：{text}">角色：正文</button>
              <button type="button" class="stc-tpl-chip" data-tpl="({role}) {text}">(角色) 正文</button>
            </div>
          </div>

          <div>
            <span class="stc-lbl">悬浮球样式</span>
            <div class="stc-tp-mode">
              <button id="stc-orb-ball" class="stc-tp-seg on" type="button">🫧 球状悬浮球</button>
              <button id="stc-orb-clapper" class="stc-tp-seg" type="button">🎬 导演卡</button>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:6px;">
            <button id="stc-tick-approval" class="stc-tick" type="button" aria-pressed="false">
              <span class="stc-tick-box"></span>
              <span>新成员入房需房主手动审批</span>
            </button>
            <button id="stc-tick-batch-default" class="stc-tick" type="button" aria-pressed="true">
              <span class="stc-tick-box"></span>
              <span>开房默认使用「双人合交模式」</span>
            </button>
            <button id="stc-tick-orb" class="stc-tick" type="button" aria-pressed="true">
              <span class="stc-tick-box"></span>
              <span>启动后常驻桌面悬浮球</span>
            </button>
            <button id="stc-tick-qr" class="stc-tick" type="button" aria-pressed="true">
              <span class="stc-tick-box"></span>
              <span>在酒馆 QR 栏挂载快捷开关</span>
            </button>
          </div>

          <button id="stc-reset-pos-btn" class="stc-btn xs" type="button">重置悬浮球与场控小窗位置</button>
        </div>
      </div>

      <div class="stc-phone-bottom">
        <div class="stc-tabs">
          <button type="button" class="stc-tab-btn" data-tab-btn="home" aria-pressed="true">主页</button>
          <button type="button" class="stc-tab-btn" data-tab-btn="settings" aria-pressed="false">设置</button>
        </div>
        <div class="stc-home-bar"></div>
      </div>
    `;
  }

  bindPhoneEvents() {
    if (!this.phoneEl) return;
    const $ = (sel) => this.phoneEl.querySelector(sel);

    const relayInput = $("#stc-relay-url");
    const roleNameInput = $("#stc-role-name");
    const maxSyncInput = $("#stc-max-sync");
    const prefixInput = $("#stc-prefix-tpl");
    const proxyPortInput = $("#stc-proxy-port");
    const customDomainInput = $("#stc-custom-domain");
    const quickJoinInput = $("#stc-quick-join-input");

    const emitSettings = (extra = {}) => {
      const parsedMax = Number.parseInt(maxSyncInput?.value ?? "100", 10);
      this.actions.onSettingsChanged({
        relayUrl: relayInput?.value.trim() || "ws://127.0.0.1:8787",
        proxyPort: proxyPortInput?.value.trim() || "",
        customDomain: customDomainInput?.value.trim() || "",
        roleName: roleNameInput?.value.trim() || "",
        maxSyncMessages: Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 100,
        prefixTemplate: prefixInput?.value || "【{role}】{text}",
        theme: this.currentState.theme,
        alwaysShowOrb: this.currentState.alwaysShowOrb,
        orbStyle: this.currentState.orbStyle,
        mountQrBtn: this.currentState.mountQrBtn,
        requireApproval: this.currentState.requireApproval,
        coopMode: this.currentState.defaultCoopMode,
        phoneView: this.phoneView,
        ...extra,
      });
    };

    relayInput?.addEventListener("change", () => emitSettings());
    proxyPortInput?.addEventListener("change", () => emitSettings());
    customDomainInput?.addEventListener("change", () => emitSettings());
    roleNameInput?.addEventListener("change", () => emitSettings());
    maxSyncInput?.addEventListener("change", () => emitSettings());
    prefixInput?.addEventListener("change", () => emitSettings());

    $("#stc-dn-quick")?.addEventListener("click", () => {
      this.setTheme(toggleDayNightTheme(this.currentState.theme));
    });
    $("#stc-impasto-head")?.addEventListener("click", () => this.setTheme("impasto"));
    $("#stc-seg-impasto-day")?.addEventListener("click", () => this.setTheme("impasto"));
    $("#stc-seg-impasto-night")?.addEventListener("click", () => this.setTheme("impasto-night"));
    $("#stc-link-head")?.addEventListener("click", () => this.setTheme("link-milk"));
    $("#stc-seg-milk")?.addEventListener("click", () => this.setTheme("link-milk"));
    $("#stc-seg-night")?.addEventListener("click", () => this.setTheme("link-night"));
    $("#stc-orb-ball")?.addEventListener("click", () => this.setOrbStyle("ball"));
    $("#stc-orb-clapper")?.addEventListener("click", () => this.setOrbStyle("clapper"));
    $("#stc-min-btn")?.addEventListener("click", () => this.setPhoneView("orb"));
    $("#stc-close-btn")?.addEventListener("click", () => this.setPhoneView("hidden"));

    // 主入口与 2x2 快捷直达 -> 收起场控小窗并直接进入对应剧场页面
    $("#stc-enter-play")?.addEventListener("click", () => {
      this.setPhoneView("orb");
      this.actions.onOpenTheater?.("overview");
    });
    this.phoneEl.querySelectorAll("[data-launch-panel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setPhoneView("orb");
        this.actions.onOpenTheater?.(btn.dataset.launchPanel);
      });
    });

    $("#stc-go-cf-settings")?.addEventListener("click", () => {
      this.activeTab = "settings";
      this.render();
    });
    $("#stc-quick-create-btn")?.addEventListener("click", () => {
      this.actions.onCreateRoom?.();
    });
    const triggerQuickJoin = () => {
      const raw = quickJoinInput?.value?.trim() || "";
      if (!raw) return;
      quickJoinInput.value = "";
      this.actions.onJoinRoom?.(raw);
    };
    $("#stc-quick-join-btn")?.addEventListener("click", triggerQuickJoin);
    quickJoinInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") triggerQuickJoin();
    });

    $("#stc-quick-poke")?.addEventListener("click", () => this.actions.onPoke?.());
    $("#stc-quick-copy-url")?.addEventListener("click", async () => {
      if (this.currentState.inviteCode) {
        await this.actions.onCopyCompanionUrl?.(this.currentState.inviteCode);
      }
    });
    $("#stc-quick-copy")?.addEventListener("click", async () => {
      if (this.currentState.inviteCode) {
        await this.actions.onCopyInvite?.(this.currentState.inviteCode);
      }
    });
    $("#stc-quick-disconnect")?.addEventListener("click", () => this.actions.onDisconnect?.());

    this.phoneEl.querySelectorAll("[data-tab-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tabBtn;
        this.render();
      });
    });

    $("#stc-cf-web-deploy")?.addEventListener("click", () => {
      emitSettings();
      window.open(OFFICIAL_CF_DEPLOY_URL, "_blank", "noopener");
    });

    $("#stc-preset-local")?.addEventListener("click", () => {
      if (relayInput) relayInput.value = "ws://127.0.0.1:8787";
      emitSettings({ relayUrl: "ws://127.0.0.1:8787" });
      this.actions.onTestRelay?.("ws://127.0.0.1:8787");
    });
    $("#stc-preset-cf")?.addEventListener("click", () => {
      const savedCf = this.currentState.cloudRelayUrl || customDomainInput?.value?.trim() || "";
      if (savedCf) {
        if (relayInput) relayInput.value = savedCf;
        emitSettings({ relayUrl: savedCf });
        this.actions.onTestRelay?.(savedCf);
      } else {
        const wiz = $("#stc-cf-wizard");
        if (wiz) wiz.open = true;
        relayInput?.focus();
      }
    });

    $("#stc-test-relay")?.addEventListener("click", () => {
      emitSettings();
      this.actions.onTestRelay?.(relayInput?.value.trim() || "");
    });

    $("#stc-open-companion")?.addEventListener("click", () => {
      this.actions.onOpenCompanion?.(relayInput?.value.trim() || this.currentState.relayUrl);
    });
    $("#stc-share-relay")?.addEventListener("click", () => {
      const raw = relayInput?.value.trim() || this.currentState.relayUrl;
      try {
        const norm = normalizeRelayBaseUrl(raw);
        this.actions.onCopyText?.(norm, `中转节点地址已复制：${norm}`);
      } catch {
        this.actions.onCopyText?.(raw, "中转地址已复制。");
      }
    });
    $("#stc-open-cf-dash")?.addEventListener("click", () => {
      window.open("https://dash.cloudflare.com/?to=/:account/workers-and-pages", "_blank", "noopener");
    });
    $("#stc-copy-deploy-cmd")?.addEventListener("click", () => {
      emitSettings();
      const cmd = buildDeployPowerShellCmd({
        proxyPort: proxyPortInput?.value,
      });
      this.actions.onCopyText?.(cmd, "本机 Cloudflare 部署命令已复制到剪贴板！");
    });
    $("#stc-apply-domain")?.addEventListener("click", () => {
      const domain = customDomainInput?.value?.trim() || "";
      if (!domain) return;
      try {
        const norm = normalizeRelayBaseUrl(domain);
        if (relayInput) relayInput.value = norm;
        emitSettings({ relayUrl: norm, customDomain: domain, cloudRelayUrl: norm });
        this.actions.onTestRelay?.(norm);
      } catch (err) {
        this.updateState({ healthMessage: `域名格式无效：${err?.message || err}`, healthOk: false });
      }
    });

    this.phoneEl.querySelectorAll("[data-tpl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (prefixInput) {
          prefixInput.value = btn.dataset.tpl;
          emitSettings({ prefixTemplate: btn.dataset.tpl });
        }
      });
    });

    $("#stc-tick-approval")?.addEventListener("click", () => {
      this.currentState.requireApproval = !this.currentState.requireApproval;
      emitSettings({ requireApproval: this.currentState.requireApproval });
      this.actions.onApprovalToggle?.(this.currentState.requireApproval);
      this.render();
    });

    $("#stc-tick-batch-default")?.addEventListener("click", () => {
      this.currentState.defaultCoopMode =
        this.currentState.defaultCoopMode === "batch" ? "alt" : "batch";
      emitSettings({ coopMode: this.currentState.defaultCoopMode });
      this.render();
    });

    $("#stc-tick-orb")?.addEventListener("click", () => {
      this.currentState.alwaysShowOrb = !this.currentState.alwaysShowOrb;
      emitSettings({ alwaysShowOrb: this.currentState.alwaysShowOrb });
      this.render();
    });

    $("#stc-tick-qr")?.addEventListener("click", () => {
      this.currentState.mountQrBtn = !this.currentState.mountQrBtn;
      emitSettings({ mountQrBtn: this.currentState.mountQrBtn });
      this.ensureQrShortcutMounted();
      this.render();
    });

    $("#stc-reset-pos-btn")?.addEventListener("click", () => this.resetPositions());

    const grid = $('[data-role="other-theme-grid"]');
    if (grid) {
      grid.innerHTML = OTHER_THEMES.map(
        ([id, label, colors, isWide]) => `
        <button type="button" class="stc-theme-btn${isWide ? " stc-theme-wide" : ""}" data-theme-pick="${id}" aria-pressed="false">
          <span class="stc-sw">${colors.map((c) => `<i style="background:${c}"></i>`).join("")}</span>
          <span>${escapeHtml(label)}</span>
        </button>`
      ).join("");
      grid.querySelectorAll("[data-theme-pick]").forEach((btn) => {
        btn.addEventListener("click", () => this.setTheme(btn.dataset.themePick));
      });
    }
  }

  setTheme(themeId) {
    const resolved = THEME_LABELS[themeId] ? themeId : DEFAULT_THEME;
    this.currentState.theme = resolved;
    this.applyThemeToSurfaces(resolved);
    this.actions.onSettingsChanged({ theme: resolved });
    this.render();
  }

  setOrbStyle(style) {
    const resolved = style === "clapper" ? "clapper" : "ball";
    this.currentState.orbStyle = resolved;
    if (this.orbEl) this.orbEl.setAttribute("data-orb-style", resolved);
    this.actions.onSettingsChanged({ orbStyle: resolved });
    this.render();
    this.clampToViewport(this.orbEl);
  }

  clampToViewport(el) {
    if (!el || !el.style.left || el.classList.contains("st-coop-hidden")) return;
    const maxL = Math.max(8, window.innerWidth - (el.offsetWidth || 60) - 8);
    const maxT = Math.max(8, window.innerHeight - (el.offsetHeight || 60) - 8);
    const curL = Number.parseFloat(el.style.left) || 8;
    const curT = Number.parseFloat(el.style.top) || 8;
    el.style.left = `${Math.min(maxL, Math.max(8, curL))}px`;
    el.style.top = `${Math.min(maxT, Math.max(8, curT))}px`;
  }

  applyThemeToSurfaces(themeId) {
    const targets = [
      this.phoneEl,
      this.orbEl,
      this.qrBtnEl,
      this.drawerEl,
      typeof document !== "undefined" ? document.getElementById(STREAM_PREVIEW_ID) : null,
    ];
    for (const el of targets) {
      if (el) el.setAttribute("data-st-coop-theme", themeId);
    }
  }

  setPhoneView(nextView) {
    if (nextView !== "open" && nextView !== "orb" && nextView !== "hidden") return;
    this.phoneView = nextView;
    this.actions.onSettingsChanged({ phoneView: nextView });
    this.render();
  }

  togglePhone() {
    this.setPhoneView(this.phoneView === "open" ? "orb" : "open");
  }

  openTab(tabName) {
    this.activeTab = tabName === "settings" ? "settings" : "home";
    this.setPhoneView("open");
  }

  resetPositions() {
    clearSavedPositions();
    if (this.phoneEl) {
      this.phoneEl.style.left = "";
      this.phoneEl.style.top = "";
      this.phoneEl.style.right = "18px";
      this.phoneEl.style.bottom = "84px";
    }
    if (this.orbEl) {
      this.orbEl.style.left = "";
      this.orbEl.style.top = "";
      this.orbEl.style.right = "18px";
      this.orbEl.style.bottom = "84px";
    }
    this.setPhoneView("orb");
  }

  restorePosition(el, slot) {
    const saved = loadSavedPositions()[slot];
    if (!saved || typeof saved.left !== "number" || typeof saved.top !== "number") return;
    const maxL = Math.max(8, window.innerWidth - (el.offsetWidth || 160) - 8);
    const maxT = Math.max(8, window.innerHeight - (el.offsetHeight || 60) - 8);
    el.style.right = "auto";
    el.style.bottom = "auto";
    el.style.left = `${Math.min(maxL, Math.max(8, saved.left))}px`;
    el.style.top = `${Math.min(maxT, Math.max(8, saved.top))}px`;
  }

  makeDraggable(targetEl, handleEl, slot, onClickNoDrag) {
    if (!targetEl || !handleEl) return;
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    handleEl.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      if (targetEl !== handleEl && ev.target?.closest?.("button")) return;
      ev.preventDefault();
      dragging = true;
      moved = false;
      targetEl.classList.add("stc-dragging");
      const rect = targetEl.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      startX = ev.clientX;
      startY = ev.clientY;
      try {
        handleEl.setPointerCapture?.(ev.pointerId);
      } catch {
        // ignore
      }
    });

    const onMove = (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        moved = true;
        targetEl.style.right = "auto";
        targetEl.style.bottom = "auto";
      }
      if (!moved) return;
      const maxL = Math.max(8, window.innerWidth - targetEl.offsetWidth - 8);
      const maxT = Math.max(8, window.innerHeight - targetEl.offsetHeight - 8);
      targetEl.style.left = `${Math.min(maxL, Math.max(8, origLeft + dx))}px`;
      targetEl.style.top = `${Math.min(maxT, Math.max(8, origTop + dy))}px`;
    };

    const finish = () => {
      if (!dragging) return;
      dragging = false;
      targetEl.classList.remove("stc-dragging");
      if (moved) {
        const rect = targetEl.getBoundingClientRect();
        savePosition(slot, rect.left, rect.top);
      } else if (onClickNoDrag) {
        onClickNoDrag();
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  syncSettingsToInputs(settings) {
    if (!this.phoneEl || !settings) return;
    const setVal = (sel, val) => {
      const el = this.phoneEl.querySelector(sel);
      if (el) el.value = val ?? "";
    };
    setVal("#stc-relay-url", settings.relayUrl);
    setVal("#stc-proxy-port", settings.proxyPort || "");
    setVal("#stc-custom-domain", settings.customDomain || "");
    setVal("#stc-role-name", settings.roleName);
    setVal("#stc-max-sync", String(settings.maxSyncMessages ?? 100));
    setVal("#stc-prefix-tpl", settings.prefixTemplate || "【{role}】{text}");

    this.currentState.theme = THEME_LABELS[settings.theme] ? settings.theme : DEFAULT_THEME;
    this.currentState.relayUrl = settings.relayUrl || "ws://127.0.0.1:8787";
    this.currentState.cloudRelayUrl = settings.cloudRelayUrl || "";
    this.currentState.alwaysShowOrb = settings.alwaysShowOrb !== false;
    this.currentState.orbStyle = settings.orbStyle === "clapper" ? "clapper" : "ball";
    this.currentState.mountQrBtn = settings.mountQrBtn !== false;
    this.currentState.requireApproval = Boolean(settings.requireApproval);
    this.currentState.defaultCoopMode = settings.coopMode === "alt" ? "alt" : "batch";
    this.applyThemeToSurfaces(this.currentState.theme);
  }

  shakeAttention() {
    const targets = [this.phoneEl, this.orbEl];
    for (const el of targets) {
      if (!el || el.classList.contains("st-coop-hidden")) continue;
      el.classList.remove("stc-shake");
      void el.offsetWidth;
      el.classList.add("stc-shake");
    }
  }

  updateState(patch) {
    this.currentState = { ...this.currentState, ...patch };
    if (patch.theme) {
      this.applyThemeToSurfaces(this.currentState.theme);
    }
    this.render();
  }

  render() {
    const s = this.currentState;
    const isActive = s.role === "host" || s.role === "guest";
    const isHost = s.role === "host";
    const dotState = this.mapDotState(s.transportStatus, isActive, s.busy);

    this.applyThemeToSurfaces(s.theme);

    if (this.phoneEl) {
      const $ = (sel) => this.phoneEl.querySelector(sel);
      const isImpastoDay = s.theme === "impasto";
      const isImpastoNight = s.theme === "impasto-night";
      const isImpastoSeries = isImpastoDay || isImpastoNight;
      const isLinkNight = s.theme === "link-night";
      const isLinkMilk = s.theme === "link-milk";
      const isLinkSeries = isLinkNight || isLinkMilk;
      const darkNow = isDarkTheme(s.theme);
      const count = Math.max(1, s.members?.length || 1);

      this.phoneEl.classList.toggle("st-coop-hidden", this.phoneView !== "open");
      this.phoneEl.classList.toggle("stc-glow-live", isActive && s.busy);
      $('[data-role="phone-clap"]')?.classList.toggle("stc-busy", isActive && s.busy);

      const subEl = $('[data-role="phone-sub"]');
      if (subEl) {
        subEl.textContent = !isActive
          ? "单人就绪 · 点击进入游玩界面"
          : s.approvalPending
            ? "等待房主审批入房..."
            : s.busy
              ? "AI 正在写剧…"
              : isHost
                ? `房主 · ${count}人在线`
                : "搭档 · 已加密同步";
      }

      const quickDn = $("#stc-dn-quick");
      if (quickDn) {
        quickDn.textContent = darkNow ? "☀" : "☾";
        quickDn.title = darkNow ? "切换到日间模式" : "切换到黑夜模式";
      }

      const pDot = $('[data-role="phone-dot"]');
      const bDot = $('[data-role="bar-dot"]');
      if (pDot) pDot.dataset.state = dotState;
      if (bDot) bDot.dataset.state = dotState;

      const detailEl = $('[data-role="status-detail"]');
      if (detailEl) {
        detailEl.textContent = isActive
          ? s.statusDetail || (isHost ? `房主在线 (${count}人)` : "已接入房主房间")
          : "点下方大按钮直接打开 COOP LINK 全屏游玩界面";
      }

      const revEl = $('[data-role="rev-label"]');
      if (revEl) revEl.textContent = isActive ? `rev #${s.rev}` : "";

      const mismatchEl = $('[data-role="mismatch-warning"]');
      if (mismatchEl) {
        const showMismatch = s.role === "guest" && s.characterMismatch;
        mismatchEl.classList.toggle("st-coop-hidden", !showMismatch);
        if (showMismatch) {
          mismatchEl.innerHTML = `<b>角色卡不一致：</b>房主是「${escapeHtml(s.hostCharacterName)}」，本地是「${escapeHtml(s.localCharacterName)}」。`;
        }
      }

      // 2x2 磁贴角标
      const roomBadge = $('[data-badge="room"]');
      const pendingN = isHost ? (s.pendingGuests || []).length : 0;
      const batchN = isHost ? (s.batchQueue || []).length : 0;
      if (roomBadge) {
        const num = pendingN || batchN;
        roomBadge.classList.toggle("st-coop-hidden", num === 0);
        roomBadge.textContent = pendingN > 0 ? `审 ${pendingN}` : `稿 ${batchN}`;
      }
      const roomSub = $('[data-tile-sub="room"]');
      if (roomSub) {
        roomSub.textContent = !isActive
          ? "开房 / 入房 / 伴侣页"
          : `${isHost ? "房主" : "搭档"} · ${count}人 · ${s.mode === "batch" ? "合交" : "轮流"}`;
      }

      const chatBadge = $('[data-badge="chat"]');
      const pmCount = (s.privateChat || []).length;
      if (chatBadge) {
        chatBadge.classList.toggle("st-coop-hidden", pmCount === 0);
        chatBadge.textContent = String(pmCount);
      }

      const whBadge = $('[data-badge="whisper"]');
      const whCount = isHost ? (s.whispers || []).length : (s.whisperSummary || []).length;
      if (whBadge) {
        whBadge.classList.toggle("st-coop-hidden", whCount === 0);
        whBadge.textContent = String(whCount);
      }

      // 首页未联机快捷联机条 & 联机中快捷条
      const isLocal = isLocalRelayUrl(s.relayUrl);
      $('[data-role="idle-quick-card"]')?.classList.toggle("st-coop-hidden", isActive);
      const homeBadge = $('[data-role="home-relay-badge"]');
      if (homeBadge) {
        homeBadge.textContent = isLocal
          ? "🏠 当前节点：本地 8787"
          : `☁️ Cloudflare${s.healthOk === true ? " · 已连通" : ""}`;
      }

      $('[data-role="active-strip"]')?.classList.toggle("st-coop-hidden", !isActive);
      const stripSummary = $('[data-role="strip-summary"]');
      if (stripSummary) {
        stripSummary.textContent = `${isHost ? "房主权威" : "搭档同步"} · ${count} 人在线`;
      }

      // ☁️ Cloudflare 节点状态与四维体检灯
      const cfPill = $('[data-role="cf-mode-pill"]');
      if (cfPill) {
        cfPill.textContent = isLocal ? "🏠 本地模式" : "☁️ 公网 WSS";
        cfPill.dataset.cloud = isLocal ? "0" : "1";
      }
      $("#stc-preset-local")?.classList.toggle("on", isLocal);
      $("#stc-preset-cf")?.classList.toggle("on", !isLocal);
      const previewUrlEl = $('[data-role="cf-preview-url"]');
      if (previewUrlEl) {
        try {
          const httpBase = relayToHttpBaseUrl(s.relayUrl);
          previewUrlEl.textContent = `伴侣页：${httpBase}`;
        } catch {
          previewUrlEl.textContent = "";
        }
      }
      const diagGrid = $('[data-role="diag-grid"]');
      if (diagGrid) {
        const d = s.diagnostics;
        diagGrid.classList.toggle("st-coop-hidden", !d);
        if (d) {
          const setPill = (key, ok, label) => {
            const p = diagGrid.querySelector(`[data-diag="${key}"]`);
            if (!p) return;
            p.dataset.ok = ok ? "1" : "0";
            p.textContent = `${ok ? "✓" : "×"} ${label}`;
          };
          setPill("http", d.httpOk, d.latencyMs != null ? `HTTP ${d.latencyMs}ms` : "HTTP");
          setPill("ws", d.wsOk, d.wsMs != null ? `WSS ${d.wsMs}ms` : "WSS");
          setPill("companion", d.companionOk, "伴侣页");
          setPill("e2ee", d.e2eeOk, "E2EE");
        }
      }

      // 主题状态同步：油画主题（默认）+ LINK 奶白家族（默认奶白）+ 其他主题
      $('[data-role="tp-impasto-group"]')?.classList.toggle("on", isImpastoSeries);
      const impChk = $('[data-role="tp-impasto-chk"]');
      if (impChk) impChk.style.opacity = isImpastoSeries ? "1" : "0";
      const impDot = $('[data-role="tp-impasto-dot"]');
      if (impDot) impDot.className = `stc-tp-dot ${isImpastoNight ? "d-impasto-night" : "d-impasto"}`;
      $("#stc-seg-impasto-day")?.classList.toggle("on", isImpastoDay);
      $("#stc-seg-impasto-night")?.classList.toggle("on", isImpastoNight);

      $('[data-role="tp-link-group"]')?.classList.toggle("on", isLinkSeries);
      const chk = $('[data-role="tp-link-chk"]');
      if (chk) chk.style.opacity = isLinkSeries ? "1" : "0";
      const tpDot = $('[data-role="tp-link-dot"]');
      if (tpDot) tpDot.className = `stc-tp-dot ${isLinkNight ? "d-night" : "d-milk"}`;
      $("#stc-seg-milk")?.classList.toggle("on", isLinkMilk);
      $("#stc-seg-night")?.classList.toggle("on", isLinkNight);
      $("#stc-orb-ball")?.classList.toggle("on", s.orbStyle !== "clapper");
      $("#stc-orb-clapper")?.classList.toggle("on", s.orbStyle === "clapper");

      this.phoneEl.querySelectorAll("[data-theme-pick]").forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.dataset.themePick === s.theme));
      });

      const healthEl = $('[data-role="health-msg"]');
      if (healthEl) {
        healthEl.classList.toggle("st-coop-hidden", !s.healthMessage);
        healthEl.textContent = s.healthMessage || "";
        healthEl.dataset.ok = s.healthOk === true ? "1" : s.healthOk === false ? "0" : "";
      }

      $("#stc-tick-approval")?.setAttribute("aria-pressed", String(s.requireApproval));
      $("#stc-tick-batch-default")?.setAttribute("aria-pressed", String(s.defaultCoopMode === "batch"));
      $("#stc-tick-orb")?.setAttribute("aria-pressed", String(s.alwaysShowOrb));
      $("#stc-tick-qr")?.setAttribute("aria-pressed", String(s.mountQrBtn));

      this.phoneEl.querySelectorAll("[data-tab-panel]").forEach((panel) => {
        panel.classList.toggle("st-coop-hidden", panel.dataset.tabPanel !== this.activeTab);
      });
      this.phoneEl.querySelectorAll("[data-tab-btn]").forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.dataset.tabBtn === this.activeTab));
      });
    }

    this.renderOrb(isActive, dotState);
    this.renderQrButton(isActive, dotState);
    this.renderDrawer(isActive, dotState);
  }

  renderOrb(isActive, dotState) {
    if (!this.orbEl) return;
    const s = this.currentState;
    const shouldShow = this.phoneView === "orb" && (s.alwaysShowOrb || isActive);
    const wasHidden = this.orbEl.classList.contains("st-coop-hidden");
    this.orbEl.classList.toggle("st-coop-hidden", !shouldShow);
    this.orbEl.setAttribute("data-orb-style", s.orbStyle === "clapper" ? "clapper" : "ball");
    // 隐藏期间窗口可能变过尺寸：重新显示时夹回屏幕内
    if (shouldShow && wasHidden) this.clampToViewport(this.orbEl);
    this.orbEl.classList.toggle("stc-orb-busy", Boolean(isActive && s.busy));

    const dot = this.orbEl.querySelector('[data-role="orb-dot"]');
    const clapDot = this.orbEl.querySelector('[data-role="orb-clap-dot"]');
    const clapEl = this.orbEl.querySelector('[data-role="orb-clap"]');
    const countEl = this.orbEl.querySelector('[data-role="orb-count"]');
    const label = this.orbEl.querySelector('[data-role="orb-label"]');
    const count = Math.max(1, s.members?.length || 1);

    if (dot) dot.dataset.state = dotState;
    if (clapDot) clapDot.dataset.state = dotState;
    if (clapEl) clapEl.classList.toggle("stc-busy", Boolean(isActive && s.busy));
    if (countEl) {
      countEl.classList.toggle("st-coop-hidden", !isActive);
      countEl.textContent = String(count);
    }
    if (label) {
      label.textContent = !isActive
        ? "单人就绪"
        : s.busy
          ? "写剧中…"
          : s.role === "host"
            ? `房主 · ${count}人`
            : `搭档 · ${count}人`;
    }
  }

  renderQrButton(isActive = false, dotState = "disconnected") {
    if (!this.qrBtnEl) return;
    const s = this.currentState;
    const active = isActive || s.role === "host" || s.role === "guest";
    const computedDot = dotState || this.mapDotState(s.transportStatus, active, s.busy);
    const dot = this.qrBtnEl.querySelector('[data-role="qr-dot"]');
    const label = this.qrBtnEl.querySelector('[data-role="qr-label"]');
    if (dot) dot.dataset.state = computedDot;
    if (label) {
      const count = Math.max(1, s.members?.length || 1);
      label.textContent = !active
        ? "COOP LINK"
        : s.busy
          ? "COOP · 写剧中"
          : s.role === "host"
            ? `COOP · 房主(${count})`
            : `COOP · 搭档(${count})`;
    }
  }

  renderDrawer(isActive, dotState) {
    if (!this.drawerEl) return;
    const s = this.currentState;
    const dot = this.drawerEl.querySelector('[data-role="drawer-dot"]');
    const status = this.drawerEl.querySelector('[data-role="drawer-status"]');
    const rev = this.drawerEl.querySelector('[data-role="drawer-rev"]');
    const toggleBtn = this.drawerEl.querySelector('[data-action="drawer-toggle"]');

    if (dot) dot.dataset.state = dotState;
    if (status) {
      status.textContent = !isActive
        ? "单人就绪"
        : s.role === "host"
          ? "房主权威端 · 已联机"
          : "搭档同步端 · 已联机";
    }
    if (rev) rev.textContent = isActive ? `rev #${s.rev}` : "";
    if (toggleBtn) toggleBtn.textContent = this.phoneView === "open" ? "收起场控小窗" : "打开场控小窗";
  }

  mapDotState(transportStatus, isActive, busy = false) {
    if (!isActive) return "disconnected";
    if (transportStatus === TRANSPORT_STATUS.ERROR) return "error";
    if (
      busy ||
      transportStatus === TRANSPORT_STATUS.CONNECTING ||
      transportStatus === TRANSPORT_STATUS.RECONNECTING
    ) {
      return "connecting";
    }
    if (transportStatus === TRANSPORT_STATUS.CONNECTED) return "connected";
    return "disconnected";
  }
}
