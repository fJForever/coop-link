// COOP·LINK 手机免装酒馆轻量伴侣页脚本（完全自包含、零构建、零外部依赖）
// 兼容 ST-Coop Protocol v3：E2EE + 64KB 分片 + 裸 ping/pong + 合交 + 增删改切刷 + 私聊 + AI 小纸条

const CHUNK_KEY = "__stCoopChunk";
const MAX_CHUNK_BYTES = 44 * 1024;
// 分片重组上限（与插件 transport.js 一致）：防持口令者发大量永不完成的分组撑爆手机内存
const MAX_CHUNK_PIECES = 256;
const MAX_CHUNK_BUFFERS = 8;
const MAX_CHUNK_BUFFER_CHARS = 12 * 1024 * 1024;
const MAX_CHUNK_TOTAL_CHARS = 24 * 1024 * 1024;
const CHUNK_TTL_MS = 30_000;
const DECRYPT_TOAST_COOLDOWN_MS = 10_000;
const TEXT_ENC = new TextEncoder();
const TEXT_DEC = new TextDecoder();

const THEMES = [
  ["impasto", "油画主题 · ☀ 日间（默认）", ["#fbe2d0", "#c95424", "#6d9ec0"]],
  ["impasto-night", "油画主题 · ☾ 黑夜", ["#19110e", "#e57a44", "#f0b85a"]],
  ["link-milk", "LINK 奶白 · ☀ 奶白", ["#fff6fa", "#ff83bc", "#e5488f"]],
  ["link-night", "LINK 奶白 · ☾ 黑夜", ["#120a13", "#c06cc2", "#d6bd96"]],
  ["rose", "夜场玫瑰", ["#140d17", "#ff6b9e", "#e9c47e"]],
  ["amber", "炭黑琥珀", ["#161412", "#e2a648", "#e5483d"]],
];

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function bytesToB64(u8) {
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomToken(bytes = 6) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToB64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseInvite(raw) {
  let text = String(raw || "").trim();
  const hashMatch = text.match(/#coop=([^\s]+)/i);
  if (hashMatch) {
    try { text = decodeURIComponent(hashMatch[1]); } catch { text = hashMatch[1]; }
  }
  text = text.replace(/\s+/g, "");
  const dot = text.indexOf(".");
  if (dot <= 0 || dot === text.length - 1 || text.indexOf(".", dot + 1) !== -1) {
    throw new Error("邀请码格式错误，需为 <roomId>.<passphrase>");
  }
  const roomId = text.slice(0, dot);
  const passphrase = text.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) throw new Error("房间号不合法");
  if (passphrase.length < 8) throw new Error("加密口令长度不足");
  return { roomId, passphrase };
}

async function deriveKey(roomId, passphrase) {
  const baseKey = await crypto.subtle.importKey("raw", TEXT_ENC.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: TEXT_ENC.encode(`st-coop:${roomId}`), iterations: 100_000, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptObj(key, obj) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, TEXT_ENC.encode(JSON.stringify(obj)));
  return { iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct)) };
}

async function decryptObj(key, frame) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(frame.iv) }, key, b64ToBytes(frame.ct));
  return JSON.parse(TEXT_DEC.decode(plain));
}

function splitUtf8(str, maxBytes = MAX_CHUNK_BYTES) {
  if (TEXT_ENC.encode(str).byteLength <= maxBytes) return [str];
  const out = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i);
    const len = cp > 0xffff ? 2 : 1;
    const b = cp >= 0x10000 ? 4 : cp >= 0x800 ? 3 : cp >= 0x80 ? 2 : 1;
    if (bytes + b > maxBytes && i > start) {
      out.push(str.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += b;
    i += len;
  }
  if (start < str.length) out.push(str.slice(start));
  return out;
}

// ───────── 安全沙盒 HTML 状态栏渲染（支持卡内 Regex + 完整 HTML/Style/Script/SVG） ─────────
let frameSeq = 0;
window.addEventListener("message", (ev) => {
  const d = ev?.data;
  if (!d || d.type !== "st-coop-comp-h" || !d.id) return;
  const f = document.querySelector(`iframe.sandbox-frame[data-fid="${String(d.id).replace(/[^A-Za-z0-9_-]/g, "")}"]`);
  if (f) f.style.height = `${Math.max(36, Math.min(2400, Number(d.h) || 80))}px`;
});

function applyCardRegex(rawText, regexScripts) {
  const list = Array.isArray(regexScripts) ? regexScripts : [];
  if (!list.length) return String(rawText ?? "");
  let out = String(rawText ?? "");
  for (const rx of list) {
    if (!rx || rx.disabled || rx.promptOnly || !rx.findRegex) continue;
    if (Array.isArray(rx.placement) && rx.placement.length && !rx.placement.includes(2)) continue;
    const s = String(rx.findRegex);
    let re = null;
    try {
      if (s.startsWith("/") && s.lastIndexOf("/") > 0) {
        const last = s.lastIndexOf("/");
        re = new RegExp(s.slice(1, last), s.slice(last + 1) || "g");
      } else {
        re = new RegExp(s, "g");
      }
    } catch { continue; }
    const tpl = String(rx.replaceString ?? "");
    const trims = Array.isArray(rx.trimStrings) ? rx.trimStrings.filter(Boolean) : [];
    try {
      out = out.replace(re, (...args) => {
        let match = args[0] || "";
        for (const t of trims) match = match.replaceAll(String(t), "");
        return tpl
          .replace(/\{\{match\}\}/gi, () => match)
          .replace(/\$(\d+)/g, (_, n) => {
            const i = Number.parseInt(n, 10);
            return i > 0 && i < args.length - 2 ? String(args[i] ?? "") : "";
          });
      });
    } catch {}
  }
  return out;
}

function buildSandboxFrame(snippet, inkColor) {
  const fid = `cf_${++frameSeq}_${Math.random().toString(36).slice(2, 6)}`;
  const raw = String(snippet || "");
  const bridge = `<script>(function(){function s(){var r=document.getElementById("__r")||document.body;var h=Math.ceil(Math.max(r?r.getBoundingClientRect().height:0,document.body?document.body.scrollHeight:0,document.documentElement?document.documentElement.scrollHeight:0)+6);if(h>0)parent.postMessage({type:"st-coop-comp-h",id:"${fid}",h:h},"*");}window.addEventListener("load",s);if(window.ResizeObserver){var t=document.getElementById("__r")||document.body;if(t)new ResizeObserver(s).observe(t);}setTimeout(s,40);setTimeout(s,260);setTimeout(s,700);})();<\/script>`;
  let doc;
  if (/<!doctype\s+html\b|<html\b/i.test(raw)) {
    doc = raw;
    if (/<\/head>/i.test(doc)) doc = doc.replace(/<\/head>/i, `<style>html,body{margin:0;background:transparent;overflow-x:hidden;}</style></head>`);
    doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, `${bridge}</body>`) : `${doc}${bridge}`;
  } else {
    doc =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<style>html,body{margin:0;padding:0;background:transparent;color:${inkColor};font:14px/1.6 "PingFang SC","Microsoft YaHei",sans-serif;overflow:hidden}#__r{display:flow-root}img{max-width:100%;height:auto;border-radius:10px}</style>` +
      `</head><body><div id="__r">${raw}</div>${bridge}</body></html>`;
  }
  return `<iframe class="sandbox-frame" data-fid="${fid}" sandbox="allow-scripts" scrolling="no" style="height:80px" srcdoc="${esc(doc)}"></iframe>`;
}

function splitHtmlBlocks(raw) {
  const openRe = /<!doctype\s+html\b[^>]*>|<(html|style|script|div|table|section|details|figure|article|main|header|footer|aside|nav|fieldset|form|svg|canvas|img)\b[^>]*>/gi;
  const out = [];
  let pos = 0;
  while (pos < raw.length) {
    openRe.lastIndex = pos;
    const m = openRe.exec(raw);
    if (!m) { out.push({ t: "text", v: raw.slice(pos) }); break; }
    if (m.index > pos) out.push({ t: "text", v: raw.slice(pos, m.index) });
    if (/^<!doctype\s+html/i.test(m[0])) {
      const closeIdx = raw.search(/<\/html\s*>/i);
      if (closeIdx >= m.index) {
        const end = raw.indexOf(">", closeIdx) + 1;
        out.push({ t: "html", v: raw.slice(m.index, end), kind: "doc" });
        pos = end;
        continue;
      }
      pos = openRe.lastIndex;
      continue;
    }
    const tag = String(m[1] || "").toLowerCase();
    if (tag === "img") { out.push({ t: "html", v: m[0], kind: "block" }); pos = openRe.lastIndex; continue; }
    let scan = openRe.lastIndex;
    if (tag === "style" || tag === "script") {
      const cre = new RegExp(`<\\/${tag}\\s*>`, "gi");
      cre.lastIndex = scan;
      const cm = cre.exec(raw);
      if (!cm) { out.push({ t: "text", v: raw.slice(m.index) }); break; }
      out.push({ t: "html", v: raw.slice(m.index, cre.lastIndex), kind: tag });
      pos = cre.lastIndex;
      continue;
    }
    let depth = 1;
    const re = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, "gi");
    re.lastIndex = scan;
    let tm;
    while ((tm = re.exec(raw)) !== null) {
      if (tm[1] === "/") depth -= 1;
      else if (!/\/\s*>$/.test(tm[0])) depth += 1;
      if (depth === 0) { scan = re.lastIndex; break; }
    }
    if (depth > 0) { out.push({ t: "text", v: raw.slice(m.index) }); break; }
    out.push({ t: "html", v: raw.slice(m.index, scan), kind: "block" });
    pos = scan;
  }
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    const cur = out[i];
    if (cur.t === "text" && !cur.v.replace(/<!--[\s\S]*?-->/g, "").trim()) {
      const prev = merged[merged.length - 1];
      const next = out[i + 1];
      if (prev && prev.t === "html" && next && next.t === "html") { prev.v += cur.v; continue; }
    }
    if (cur.t === "html") {
      const prev = merged[merged.length - 1];
      if (prev && prev.t === "html" && prev.kind !== "doc" && cur.kind !== "doc") {
        prev.v += cur.v;
        if (cur.kind === "block") prev.kind = "block";
        continue;
      }
    }
    merged.push({ ...cur });
  }
  return merged.filter((item) => !(item.t === "html" && (item.kind === "style" || item.kind === "script")));
}

function renderRichText(raw, renderHtml) {
  const src = renderHtml ? applyCardRegex(raw, S.regexScripts) : String(raw || "");
  let cleaned = src
    .replace(/<UpdateVariable[\s\S]*?<\/UpdateVariable>/gi, "")
    .replace(/<(thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, "");
  if (!renderHtml) cleaned = cleaned.replace(/<status\b[^>]*>[\s\S]*?<\/status>/gi, "");
  cleaned = cleaned.trim();
  if (!cleaned) return "<p>（空）</p>";

  const plain = (txt) => {
    const t = txt.trim();
    if (!t) return "";
    return esc(t)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
      .split(/\n{2,}/)
      .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
      .join("");
  };

  if (!renderHtml) return plain(cleaned);

  const ink = getComputedStyle(document.documentElement).getPropertyValue("--paper-ink").trim() || "#2a1820";
  const parts = [];
  const fencedRe = /```([a-zA-Z0-9_-]*)\s*\n?([\s\S]*?)```/gi;
  const htmlStartRe = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<(?:html|style|script|div|table|section|details|figure|article|main|header|footer|aside|nav|fieldset|form|svg|canvas)\b)/i;
  let last = 0;
  let m;
  while ((m = fencedRe.exec(cleaned)) !== null) {
    const lang = String(m[1] || "").toLowerCase();
    const body = m[2] || "";
    if (!(lang === "html" || lang === "htm" || lang === "svg" || (!lang && htmlStartRe.test(body)))) continue;
    if (m.index > last) parts.push({ t: "text", v: cleaned.slice(last, m.index) });
    parts.push({ t: "html", v: body });
    last = fencedRe.lastIndex;
  }
  if (last < cleaned.length) parts.push({ t: "text", v: cleaned.slice(last) });

  return parts
    .map((p) => (p.t === "html" ? buildSandboxFrame(p.v, ink) : splitHtmlBlocks(p.v).map((s) => (s.t === "html" ? buildSandboxFrame(s.v, ink) : plain(s.v))).join("")))
    .join("");
}

// ───────── 客户端状态 ─────────
const S = {
  theme: "impasto",
  connected: false,
  intentionalClose: false,
  ws: null,
  key: null,
  roomId: "",
  peerId: `g_${randomToken(6)}`,
  roleName: "手机搭档",
  relayBase: "",
  hostPeerId: null,
  characterName: "",
  regexScripts: [],
  mode: "alt",
  busy: false,
  approvalPending: false,
  rev: 0,
  syncStartIdx: 0,
  chat: [],
  members: [],
  batchQueue: [],
  privateChat: [],
  whisperSummary: [],
  unreadPm: 0,
  sideTab: "play",
  renderHtml: true,
  heartbeatTimer: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  chunks: new Map(),
  rxQueue: Promise.resolve(),
  lastDecryptToastAt: 0,
  lastPokeAt: 0,
};

try {
  const savedTheme = localStorage.getItem("st_coop_comp_theme");
  if (THEMES.some((t) => t[0] === savedTheme)) S.theme = savedTheme;
  const savedRole = localStorage.getItem("st_coop_comp_role");
  if (savedRole) S.roleName = savedRole;
} catch {}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  $("toast-box").appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function setTheme(id) {
  S.theme = id;
  document.documentElement.setAttribute("data-theme", id);
  try { localStorage.setItem("st_coop_comp_theme", id); } catch {}
  renderThemePickers();
  if (S.connected) renderStory(false);
}

function renderThemePickers() {
  const html = THEMES.map(
    ([id, label, sw]) => `
      <button type="button" class="theme-btn" data-pick-theme="${id}" aria-pressed="${id === S.theme}">
        <span class="sw">${sw.map((c) => `<i style="background:${c}"></i>`).join("")}</span>
        <span>${esc(label)}</span>
      </button>`
  ).join("");
  for (const boxId of ["join-themes", "room-themes"]) {
    const box = $(boxId);
    if (!box) continue;
    box.innerHTML = html;
    box.querySelectorAll("[data-pick-theme]").forEach((btn) => {
      btn.addEventListener("click", () => setTheme(btn.dataset.pickTheme));
    });
  }
  const dark = S.theme === "impasto-night" || S.theme === "link-night" || S.theme === "rose" || S.theme === "amber";
  $("btn-theme-cycle").textContent = dark ? "☀" : "☾";
}

function normalizeWsBase(raw) {
  let u = String(raw || "").trim();
  if (!u) u = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}`;
  if (!/^[a-z]+:\/\//i.test(u)) u = /^127\.0\.0\.1|^localhost/i.test(u) ? `ws://${u}` : `wss://${u}`;
  const parsed = new URL(u);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/ws\/.*$/, "").replace(/\/+$/, "")}`;
}

async function sendEncrypted(payload, to = "all") {
  if (!S.ws || S.ws.readyState !== 1) throw new Error("尚未连接中转");
  const json = JSON.stringify(payload);
  if (TEXT_ENC.encode(json).byteLength <= MAX_CHUNK_BYTES) {
    const { iv, ct } = await encryptObj(S.key, payload);
    S.ws.send(JSON.stringify({ t: "cipher", from: S.peerId, to, iv, ct }));
    return;
  }
  const pieces = splitUtf8(json);
  const id = randomToken(8);
  for (let i = 0; i < pieces.length; i++) {
    const { iv, ct } = await encryptObj(S.key, { [CHUNK_KEY]: { id, idx: i, total: pieces.length, data: pieces[i] } });
    S.ws.send(JSON.stringify({ t: "cipher", from: S.peerId, to, iv, ct }));
  }
}

function gcChunks() {
  const now = Date.now();
  for (const [k, e] of S.chunks) {
    if (now - e.at > CHUNK_TTL_MS) S.chunks.delete(k);
  }
}

function evictStalestChunk(exceptKey) {
  let key = null;
  let at = Infinity;
  for (const [k, e] of S.chunks) {
    if (k !== exceptKey && e.at < at) { at = e.at; key = k; }
  }
  if (key === null) return false;
  S.chunks.delete(key);
  return true;
}

// 分片重组：校验 idx / total / 单片长度，限制分组数与总量，30 秒没动静的分组丢弃
function receiveChunk(from, c) {
  gcChunks();
  if (
    !c || typeof c.id !== "string" || c.id.length > 64 ||
    !Number.isInteger(c.idx) || !Number.isInteger(c.total) ||
    c.total < 1 || c.total > MAX_CHUNK_PIECES || c.idx < 0 || c.idx >= c.total ||
    // 发送端按 UTF-8 字节 <= 44KB 切片，字符串长度永远 <= UTF-8 字节数
    typeof c.data !== "string" || c.data.length > MAX_CHUNK_BYTES
  ) return null;

  const bk = `${from}:${c.id}`;
  let e = S.chunks.get(bk);
  if (!e) {
    while (S.chunks.size >= MAX_CHUNK_BUFFERS && evictStalestChunk(null)) { /* keep evicting */ }
    e = { total: c.total, got: 0, chars: 0, parts: new Array(c.total), at: Date.now() };
    S.chunks.set(bk, e);
  } else if (e.total !== c.total) {
    return null; // total 必须与首片一致
  }
  if (e.parts[c.idx] === undefined) {
    e.parts[c.idx] = c.data;
    e.got++;
    e.chars += c.data.length;
    if (e.chars > MAX_CHUNK_BUFFER_CHARS) { S.chunks.delete(bk); return null; }
    let sum = 0;
    for (const x of S.chunks.values()) sum += x.chars;
    while (sum > MAX_CHUNK_TOTAL_CHARS && evictStalestChunk(bk)) {
      sum = 0;
      for (const x of S.chunks.values()) sum += x.chars;
    }
  }
  e.at = Date.now();
  if (e.got < e.total) return null;
  S.chunks.delete(bk);
  try {
    return JSON.parse(e.parts.join(""));
  } catch {
    return null;
  }
}

function sendHello(forceFull = false) {
  if (!S.hostPeerId) return;
  sendEncrypted(
    {
      v: 3,
      kind: "HELLO",
      rev: S.rev,
      ts: Date.now(),
      nickname: S.roleName,
      roleName: S.roleName,
      localRev: forceFull ? 0 : S.rev,
      localCount: S.chat.length,
      syncStartIdx: S.syncStartIdx,
      forceFull,
    },
    S.hostPeerId
  ).catch(() => {});
}

function connectSocket(isReconnect = false) {
  clearInterval(S.heartbeatTimer);
  clearTimeout(S.reconnectTimer);
  if (S.ws) { try { S.ws.close(1000); } catch {} }

  updateStatus("wait", isReconnect ? "正在自动重连…" : "正在接入加密房间…");
  const ws = new WebSocket(`${S.relayBase}/ws/${encodeURIComponent(S.roomId)}`);
  S.ws = ws;

  ws.addEventListener("open", () => {
    S.reconnectAttempts = 0;
    ws.send(JSON.stringify({ t: "join", peerId: S.peerId, role: "guest" }));
    S.heartbeatTimer = setInterval(() => {
      if (ws.readyState === 1) ws.send("ping");
    }, 25_000);
  });

  const handleFrame = async (data) => {
    if (typeof data !== "string" || data === "pong") return;
    if (data === "ping") { ws.send("pong"); return; }
    let f;
    try { f = JSON.parse(data); } catch { return; }

    if (f.t === "joined") {
      S.connected = true;
      // 重连后让紧随其后的 peer_list 重新触发 HELLO（房主在搭档掉线时已把它移出名单）
      S.hostPeerId = null;
      $("screen-join").classList.add("hidden");
      $("screen-room").classList.remove("hidden");
      $("btn-leave").classList.remove("hidden");
      updateStatus("ok", "已加密接入房间");
      return;
    }

    if (f.t === "peer_list" && Array.isArray(f.peers)) {
      const host = f.peers.find((p) => p.role === "host");
      if (!host) {
        S.hostPeerId = null;
        S.busy = false;
        updateStatus("wait", "房主暂离，等待重连…");
        renderRoomChrome();
      } else if (host.peerId !== S.hostPeerId) {
        S.hostPeerId = host.peerId;
        sendHello(false);
      }
      return;
    }

    if (f.t === "kicked") {
      S.intentionalClose = true;
      toast(f.reason || "你已被房主移出房间");
      leaveRoom();
      return;
    }

    if (f.t === "error") {
      toast(`中转错误：${f.message || f.code}`);
      return;
    }

    if (f.t === "cipher") {
      // 只认服务器 peer_list 里的房主（中转会强制覆盖 from）：别的搭档冒充房主发的包、分片一律不解密不缓存
      if (!S.hostPeerId || f.from !== S.hostPeerId) return;
      let dec;
      try {
        dec = await decryptObj(S.key, f);
      } catch {
        // 节流：10 秒内最多提示一次，防止被刷屏
        if (Date.now() - S.lastDecryptToastAt >= DECRYPT_TOAST_COOLDOWN_MS) {
          S.lastDecryptToastAt = Date.now();
          toast("解密失败：邀请码口令不匹配！");
        }
        return;
      }
      if (dec?.[CHUNK_KEY]) {
        dec = receiveChunk(f.from, dec[CHUNK_KEY]);
        if (dec === null) return;
      }
      handlePayload(dec, f.from);
    }
  };

  // 每帧解密是异步的：串行处理，保证按中转转发的顺序处理（peer_list 一定先于房主的包）
  ws.addEventListener("message", (ev) => {
    const data = ev.data;
    S.rxQueue = S.rxQueue.then(() => handleFrame(data)).catch(() => {});
  });

  ws.addEventListener("close", () => {
    clearInterval(S.heartbeatTimer);
    if (S.intentionalClose) return;
    S.reconnectAttempts += 1;
    const delay = Math.min(1000 * Math.pow(2, S.reconnectAttempts - 1), 15_000);
    updateStatus("wait", `连接断开，${(delay / 1000).toFixed(0)}s 后重连…`);
    S.reconnectTimer = setTimeout(() => connectSocket(true), delay);
  });
}

function mutateFromEvent(ev) {
  if (ev.kind === "MSG_COMMIT") {
    const idx = ev.msgIdx - S.syncStartIdx;
    if (idx < 0 || idx > S.chat.length) return false;
    if (idx === S.chat.length) S.chat.push(ev.message);
    else S.chat[idx] = ev.message;
    return true;
  }
  if (ev.kind === "MSG_PATCH") {
    const idx = ev.msgIdx - S.syncStartIdx;
    if (idx < 0 || idx >= S.chat.length) return false;
    if (ev.op === "delete") { S.chat.splice(idx, ev.deleteCount || 1); return true; }
    if (ev.op === "edit" || ev.op === "swipe") { S.chat[idx] = ev.message; return true; }
  }
  return false;
}

function handlePayload(p, from) {
  if (!p || !p.kind) return;
  switch (p.kind) {
    case "PENDING_APPROVAL":
      S.approvalPending = true;
      toast(p.message || "等待房主审批…");
      renderRoomChrome();
      return;
    case "ACCESS_DENIED":
      toast(p.reason || "房主拒绝了入房请求");
      leaveRoom();
      return;
    case "WELCOME":
      // hostPeerId 只从服务器 peer_list 取，不再由 WELCOME 改写
      S.approvalPending = false;
      S.mode = p.mode || "alt";
      S.busy = Boolean(p.busy);
      S.characterName = p.characterName || "";
      S.regexScripts = Array.isArray(p.characterProfile?.regexScripts) ? p.characterProfile.regexScripts : [];
      S.members = p.members || [];
      S.batchQueue = p.batchQueue || [];
      if (Array.isArray(p.privateChat)) S.privateChat = p.privateChat;
      if (Array.isArray(p.whisperSummary)) S.whisperSummary = p.whisperSummary;
      renderRoomChrome();
      renderPrivateChat();
      renderWhisperSummary();
      return;
    case "SYNC_FULL":
      S.rev = p.rev ?? S.rev;
      S.syncStartIdx = p.startIdx ?? 0;
      S.characterName = p.characterName || S.characterName;
      S.chat = Array.isArray(p.messages) ? p.messages : [];
      $("stream-box").classList.add("hidden");
      renderRoomChrome();
      renderStory(true);
      return;
    case "SYNC_DELTA":
      for (const ev of p.events || []) {
        if (!mutateFromEvent(ev)) { sendHello(true); return; }
      }
      S.rev = p.toRev ?? S.rev;
      $("stream-box").classList.add("hidden");
      renderStory(true);
      return;
    case "STREAM_CHUNK":
      $("stream-box").classList.remove("hidden");
      $("stream-name").textContent = p.characterName || S.characterName || "AI";
      $("stream-text").textContent = p.text || "";
      $("story-scroll").scrollTop = $("story-scroll").scrollHeight;
      return;
    case "MSG_COMMIT":
    case "MSG_PATCH":
      $("stream-box").classList.add("hidden");
      if (!mutateFromEvent(p)) { sendHello(true); return; }
      S.rev = p.rev ?? S.rev + 1;
      renderStory(p.kind === "MSG_COMMIT");
      return;
    case "HOST_BUSY":
      S.busy = Boolean(p.busy);
      if (!S.busy) $("stream-box").classList.add("hidden");
      renderRoomChrome();
      return;
    case "MODE_CHANGE":
      S.mode = p.mode || "alt";
      if (Array.isArray(p.batchQueue)) S.batchQueue = p.batchQueue;
      toast(S.mode === "batch" ? "房主已切为「双人合交模式」" : "房主已切为「轮流模式」");
      renderRoomChrome();
      return;
    case "BATCH_STATE":
      if (p.mode) S.mode = p.mode;
      S.batchQueue = p.queue || [];
      renderRoomChrome();
      return;
    case "PRIVATE_CHAT":
      if (p.message && !S.privateChat.some((m) => m.id === p.message.id)) {
        S.privateChat.push(p.message);
        if (S.sideTab !== "chat") S.unreadPm += 1;
        renderPrivateChat();
        renderRoomChrome();
      }
      return;
    case "WHISPER_STATE":
      S.whisperSummary = p.items || [];
      renderWhisperSummary();
      renderRoomChrome();
      return;
    case "POKE":
      toast(p.message || "房主戳了戳你！");
      $("app").classList.remove("shake");
      void $("app").offsetWidth;
      $("app").classList.add("shake");
      return;
    case "ERROR_NOTICE":
      toast(p.message || "房主返回错误提示");
      return;
  }
}

function updateStatus(mode, text) {
  const dot = $("status-dot");
  dot.classList.remove("wait", "off");
  if (mode === "wait") dot.classList.add("wait");
  else if (mode === "off") dot.classList.add("off");
  $("status-text").textContent = text;
}

function renderRoomChrome() {
  $("top-title").innerHTML = `${esc(S.characterName || "COOP·LINK")} <span class="small sub">伴侣页</span>`;
  $("clap").classList.toggle("busy", S.busy);
  $("pending-banner").classList.toggle("hidden", !S.approvalPending);
  $("room-mode-label").textContent = `联机模式：${S.mode === "batch" ? "双人合交（写完等房主合发）" : "轮流触发"}`;
  $("tab-chat-btn").textContent = S.unreadPm > 0 ? `💬 私聊 (${S.unreadPm})` : "💬 私聊";
  $("tab-whisper-btn").textContent = S.whisperSummary.length > 0 ? `✉️ 递纸条 (${S.whisperSummary.length})` : "✉️ 递纸条";

  $("members-list").innerHTML = (S.members || [])
    .map((m) => `<span class="member-chip ${m.role === "host" ? "host" : ""}">[${m.role === "host" ? "房主" : "搭档"}] ${esc(m.roleName || m.nickname)}</span>`)
    .join("");

  const myDraft = S.batchQueue.find((d) => d.peerId === S.peerId) || null;
  const bc = $("batch-card");
  const showBatch = S.mode === "batch" && !S.approvalPending;
  bc.classList.toggle("hidden", !showBatch);
  if (showBatch) {
    if (myDraft) {
      bc.innerHTML = `
        <b>✅ 你已提交合交草稿，等房主合发</b>
        <div>${esc(myDraft.text.slice(0, 90))}${myDraft.text.length > 90 ? "…" : ""}</div>
        <div class="row-gap">
          <button type="button" class="btn danger sm" id="btn-cancel-draft">撤回草稿</button>
        </div>`;
      $("btn-cancel-draft")?.addEventListener("click", () => {
        sendEncrypted({ v: 3, kind: "GUEST_CANCEL_DRAFT", rev: S.rev, ts: Date.now() }, S.hostPeerId).catch(() => {});
      });
    } else {
      bc.innerHTML = `<b>双人合交 · 待你提交</b><div class="sub">发送后先暂存房主缓冲区，重发可覆盖。</div>`;
    }
  }

  $("foot-status").innerHTML = `<span>${S.busy ? "房主 AI 正在写剧…" : S.hostPeerId ? "已加密直连房主" : "等待房主上线…"}</span><span>rev #${S.rev}</span>`;
  const btn = $("btn-send-story");
  btn.disabled = Boolean(S.approvalPending || !S.hostPeerId || (S.busy && S.mode === "alt"));
  btn.textContent = S.approvalPending ? "等待审批…" : S.mode === "batch" ? (myDraft ? "覆盖合交草稿" : "提交合交草稿") : "发送给房主触发 AI";
}

function renderStory(scrollBottom) {
  $("floor-stat").textContent = `共 ${S.chat.length} 楼`;
  $("btn-toggle-html").textContent = S.renderHtml ? "🧩 状态栏：开" : "📖 纯净阅读";
  $("btn-toggle-html").classList.toggle("on", S.renderHtml);

  const list = $("story-list");
  if (S.chat.length === 0) {
    list.innerHTML = `<div class="card"><span class="sub">等待房主同步剧情…</span></div>`;
    return;
  }

  list.innerHTML = S.chat
    .map((m, i) => {
      const speaker = esc(m.name || (m.is_user ? "玩家" : "角色"));
      const body = renderRichText(m.mes || "", S.renderHtml);
      if (m.is_user) {
        return `<article class="user-card"><div class="who"><span>#${i + 1} · ${speaker}</span></div><div class="rich">${body}</div></article>`;
      }
      return `<article class="paper${i === 0 ? " opening" : ""}"><div class="who"><strong>${speaker}</strong><span>#${i + 1}</span></div><div class="rich">${body}</div></article>`;
    })
    .join("");

  if (scrollBottom) {
    $("story-scroll").scrollTop = $("story-scroll").scrollHeight;
  }
}

function renderPrivateChat() {
  const box = $("pm-list");
  if (!box) return;
  if (S.privateChat.length === 0) {
    box.innerHTML = `<div class="sub small" style="text-align:center;padding:16px 0;">暂无场外私聊，发句悄悄话吧～</div>`;
    return;
  }
  box.innerHTML = S.privateChat
    .map((m) => {
      const mine = m.fromPeerId === S.peerId;
      return `<div class="bubble ${mine ? "me" : "them"}"><span class="bwho">${esc(m.fromName)}</span>${esc(m.text)}</div>`;
    })
    .join("");
  box.scrollTop = box.scrollHeight;
}

function renderWhisperSummary() {
  const el = $("wh-summary");
  if (!el) return;
  el.textContent = S.whisperSummary.length
    ? `当前房主队列中有 ${S.whisperSummary.length} 条待注入小纸条（由 ${S.whisperSummary.map((w) => w.fromName).join("、")} 递出）`
    : "当前暂无待注入小纸条。";
}

function leaveRoom() {
  S.intentionalClose = true;
  clearInterval(S.heartbeatTimer);
  clearTimeout(S.reconnectTimer);
  if (S.ws) { try { S.ws.close(1000); } catch {} S.ws = null; }
  S.connected = false;
  S.hostPeerId = null;
  S.chunks.clear();
  S.chat = [];
  S.privateChat = [];
  S.batchQueue = [];
  S.approvalPending = false;
  $("screen-room").classList.add("hidden");
  $("screen-join").classList.remove("hidden");
  $("btn-leave").classList.add("hidden");
  updateStatus("off", "已断开联机");
}

async function joinFromInputs() {
  try {
    const { roomId, passphrase } = parseInvite($("join-code").value);
    S.roleName = $("join-role").value.trim() || "手机搭档";
    try { localStorage.setItem("st_coop_comp_role", S.roleName); } catch {}
    S.relayBase = normalizeWsBase($("join-relay").value);
    S.roomId = roomId;
    S.key = await deriveKey(roomId, passphrase);
    S.intentionalClose = false;
    S.rev = 0;
    S.chat = [];
    connectSocket(false);
  } catch (err) {
    toast(err?.message || "加入失败");
  }
}

// ───────── 事件绑定与 #hash 零泄露自动入房 ─────────
function init() {
  document.documentElement.setAttribute("data-theme", S.theme);
  $("join-role").value = S.roleName;
  renderThemePickers();

  $("btn-theme-cycle").addEventListener("click", () => {
    const order = ["impasto", "impasto-night", "link-milk", "link-night"];
    const next = order[(order.indexOf(S.theme) + 1) % order.length];
    setTheme(next);
  });
  $("btn-join").addEventListener("click", joinFromInputs);
  $("btn-leave").addEventListener("click", leaveRoom);
  $("btn-resync").addEventListener("click", () => sendHello(true));
  $("btn-toggle-html").addEventListener("click", () => { S.renderHtml = !S.renderHtml; renderStory(false); });

  $("btn-export").addEventListener("click", () => {
    const lines = [`# ${S.characterName || "ST-Coop 剧本"}`, ""];
    S.chat.forEach((m, i) => lines.push(`## #${i + 1} ${m.name || "角色"}`, "", m.mes || "", ""));
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(S.characterName || "st-coop").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
  });

  document.querySelectorAll("[data-side-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      S.sideTab = btn.dataset.sideTab;
      if (S.sideTab === "chat") S.unreadPm = 0;
      document.querySelectorAll("[data-side-tab]").forEach((b) => b.classList.toggle("on", b.dataset.sideTab === S.sideTab));
      for (const p of ["play", "chat", "whisper", "theme"]) {
        $(`panel-${p}`)?.classList.toggle("hidden", p !== S.sideTab);
      }
      renderRoomChrome();
      if (S.sideTab === "chat") renderPrivateChat();
    });
  });

  const submitStory = () => {
    const input = $("story-input");
    const text = input.value.trim();
    if (!text || !S.hostPeerId) return;
    input.value = "";
    sendEncrypted(
      { v: 3, kind: "GUEST_DRAFT", rev: S.rev, ts: Date.now(), nickname: S.roleName, roleName: S.roleName, text, mode: S.mode },
      S.hostPeerId
    ).then(() => {
      if (S.mode === "batch") toast("合交草稿已送达房主");
    }).catch(() => toast("发送失败"));
  };
  $("btn-send-story").addEventListener("click", submitStory);
  $("story-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); submitStory(); }
  });

  const submitPm = () => {
    const input = $("pm-input");
    const text = input.value.trim();
    if (!text || !S.hostPeerId) return;
    input.value = "";
    const entry = { id: `pm_${Date.now()}_${randomToken(3)}`, fromPeerId: S.peerId, fromRole: "guest", fromName: S.roleName, text, ts: Date.now() };
    S.privateChat.push(entry);
    renderPrivateChat();
    sendEncrypted({ v: 3, kind: "PRIVATE_CHAT", rev: S.rev, ts: Date.now(), message: entry, fromName: S.roleName, text }, S.hostPeerId).catch(() => {});
  };
  $("pm-send").addEventListener("click", submitPm);
  $("pm-input").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); submitPm(); } });

  $("wh-send").addEventListener("click", () => {
    const input = $("wh-input");
    const text = input.value.trim();
    if (!text || !S.hostPeerId) return;
    const sticky = $("wh-sticky").checked;
    input.value = "";
    sendEncrypted({ v: 3, kind: "AI_WHISPER", rev: S.rev, ts: Date.now(), fromName: S.roleName, text, sticky }, S.hostPeerId)
      .then(() => toast("隐藏小纸条已加密递给房主 AI！"))
      .catch(() => toast("递纸条失败"));
  });

  $("btn-poke").addEventListener("click", () => {
    if (Date.now() - S.lastPokeAt < 5000 || !S.hostPeerId) return;
    S.lastPokeAt = Date.now();
    sendEncrypted({ v: 3, kind: "POKE", rev: S.rev, ts: Date.now(), fromName: S.roleName, message: `手机伴侣「${S.roleName}」戳了戳你！` }, S.hostPeerId)
      .then(() => toast("已催一下房主"))
      .catch(() => {});
  });

  // 自动识别 #coop=<roomId>.<passphrase> 锚点并立刻清除地址栏（口令永不上传服务器）
  if (location.hash && /^#coop=/i.test(location.hash)) {
    const rawHash = location.hash;
    try { history.replaceState(null, "", location.pathname + location.search); } catch {}
    $("join-code").value = rawHash;
    joinFromInputs();
  }
}

init();
