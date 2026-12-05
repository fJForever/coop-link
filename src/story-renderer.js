// ST-Coop 剧情富文本与状态栏双引擎渲染器：
// 1. 酒馆本机剧场：优先活体镜像 #chat .mes[mesid] .mes_text（含全局/卡内正则与酒馆助手/MVU交互状态栏 iframe）
// 2. 兜底与伴侣页：自动执行角色卡 regex_scripts + 完整 HTML/Style/Script/SVG 沙盒 iframe 自适应渲染

let frameSeq = 0;
let mirrorSeq = 0;
let resizeListenerInstalled = false;

export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseStRegex(raw) {
  const s = String(raw || "");
  if (!s) return null;
  try {
    if (s.startsWith("/") && s.lastIndexOf("/") > 0) {
      const last = s.lastIndexOf("/");
      return new RegExp(s.slice(1, last), s.slice(last + 1) || "g");
    }
    return new RegExp(s, "g");
  } catch {
    return null;
  }
}

/**
 * 执行 SillyTavern 角色卡内置的显示层正则脚本（兼容 {{match}} 与 trimStrings）
 */
export function applyCardRegexScripts(rawText, regexScripts) {
  const list = Array.isArray(regexScripts) ? regexScripts : [];
  if (list.length === 0) return String(rawText ?? "");

  let out = String(rawText ?? "");
  for (const rx of list) {
    if (!rx || rx.disabled || rx.promptOnly) continue;
    if (Array.isArray(rx.placement) && rx.placement.length > 0 && !rx.placement.includes(2)) continue;
    const re = parseStRegex(rx.findRegex);
    if (!re) continue;

    const replaceTpl = String(rx.replaceString ?? "");
    const trims = Array.isArray(rx.trimStrings) ? rx.trimStrings.filter(Boolean) : [];
    try {
      out = out.replace(re, (...args) => {
        let match = args[0] || "";
        for (const t of trims) {
          match = match.replaceAll(String(t), "");
        }
        return replaceTpl
          .replace(/\{\{match\}\}/gi, () => match)
          .replace(/\$(\d+)/g, (_, idxStr) => {
            const idx = Number.parseInt(idxStr, 10);
            return idx > 0 && idx < args.length - 2 ? String(args[idx] ?? "") : "";
          });
      });
    } catch {
      // ignore malformed third-party regex
    }
  }
  return out;
}

/**
 * 清理模型或变量插件输出的隐藏思维链 / 变量更新标签
 */
export function stripHiddenTags(raw, stripStatusBlocks = false) {
  let out = String(raw ?? "")
    .replace(/<UpdateVariable[\s\S]*?<\/UpdateVariable>/gi, "")
    .replace(/<(thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, "");
  if (stripStatusBlocks) {
    out = out.replace(/<status\b[^>]*>[\s\S]*?<\/status>/gi, "");
  }
  return out.trim();
}

const HTML_BLOCK_OPEN_RE =
  /<!doctype\s+html\b[^>]*>|<(html|style|script|div|table|section|details|figure|article|main|header|footer|aside|nav|fieldset|form|svg|canvas|img)\b[^>]*>/gi;

const FULL_HTML_DOC_RE = /<!doctype\s+html\b|<html\b/i;
const FENCED_HTML_START_RE =
  /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<(?:html|style|script|div|table|section|details|figure|article|main|header|footer|aside|nav|fieldset|form|svg|canvas)\b)/i;

function isIgnorableBridge(text) {
  const stripped = String(text || "").replace(/<!--[\s\S]*?-->/g, "").trim();
  return stripped.length === 0;
}

/**
 * 深度平衡扫描顶层 HTML 状态栏 / 立绘 / 交互脚本块：
 * - 支持完整 <!DOCTYPE html> ... </html> 文档
 * - 支持任意层嵌套 div/table/section/details/svg/main/aside/fieldset
 * - 自动将相邻的 <style> / HTML 块 / <script>（含空白或注释间隔）合并进同一个沙盒 iframe
 */
export function splitHtmlBlocks(raw) {
  const text = String(raw ?? "");
  const out = [];
  let pos = 0;

  while (pos < text.length) {
    HTML_BLOCK_OPEN_RE.lastIndex = pos;
    const m = HTML_BLOCK_OPEN_RE.exec(text);
    if (!m) {
      out.push({ t: "text", v: text.slice(pos) });
      break;
    }

    const start = m.index;
    if (start > pos) {
      out.push({ t: "text", v: text.slice(pos, start) });
    }

    const rawOpen = m[0];
    if (/^<!doctype\s+html/i.test(rawOpen)) {
      const closeHtmlIdx = text.search(/<\/html\s*>/i);
      if (closeHtmlIdx >= start) {
        const end = text.indexOf(">", closeHtmlIdx) + 1;
        out.push({ t: "html", v: text.slice(start, end), kind: "doc" });
        pos = end;
        continue;
      }
      // 无 </html> 闭合时，把 doctype 当作起始碎片，让后面 HTML 合并或按文本回退
      pos = HTML_BLOCK_OPEN_RE.lastIndex;
      continue;
    }

    const tag = String(m[1] || "").toLowerCase();
    if (tag === "img") {
      out.push({ t: "html", v: rawOpen, kind: "block" });
      pos = HTML_BLOCK_OPEN_RE.lastIndex;
      continue;
    }

    let scanPos = HTML_BLOCK_OPEN_RE.lastIndex;
    if (tag === "style" || tag === "script") {
      const closeRe = new RegExp(`<\\/${tag}\\s*>`, "gi");
      closeRe.lastIndex = scanPos;
      const cm = closeRe.exec(text);
      if (!cm) {
        out.push({ t: "text", v: text.slice(start) });
        break;
      }
      scanPos = closeRe.lastIndex;
      out.push({ t: "html", v: text.slice(start, scanPos), kind: tag });
      pos = scanPos;
      continue;
    }

    let depth = 1;
    const tagRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, "gi");
    tagRe.lastIndex = scanPos;
    let tm;
    while ((tm = tagRe.exec(text)) !== null) {
      const fullTag = tm[0];
      if (tm[1] === "/") depth -= 1;
      else if (!/\/\s*>$/.test(fullTag)) depth += 1;
      if (depth === 0) {
        scanPos = tagRe.lastIndex;
        break;
      }
    }

    if (depth > 0) {
      out.push({ t: "text", v: text.slice(start) });
      break;
    }

    out.push({ t: "html", v: text.slice(start, scanPos), kind: "block" });
    pos = scanPos;
  }

  // 把连续的 <style> / HTML 块 / <script>（中间只隔空白或注释）合并进同一个沙盒块
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    const cur = out[i];
    if (cur.t === "text" && isIgnorableBridge(cur.v)) {
      const prev = merged[merged.length - 1];
      const next = out[i + 1];
      if (prev && prev.t === "html" && next && next.t === "html") {
        prev.v += cur.v;
        continue;
      }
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

  // 过滤完全孤立且无任何可见 HTML 的纯 <style>/<script> 碎片
  return merged.filter((item) => !(item.t === "html" && (item.kind === "style" || item.kind === "script")));
}

export function renderPlainRich(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "";

  const escaped = escapeHtml(trimmed);
  const inlineFormatted = escaped
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

  const blocks = inlineFormatted.split(/\n{2,}/);
  return blocks
    .map((block) => {
      if (/^&gt;\s?/.test(block)) {
        const inner = block.replace(/^&gt;\s?/gm, "").replace(/\n/g, "<br>");
        return `<blockquote>${inner}</blockquote>`;
      }
      return `<p>${block.replace(/\n/g, "<br>")}</p>`;
    })
    .join("");
}

function buildResizeBridgeScript(fid) {
  return `<script>(function(){function send(){var r=document.getElementById("__root")||document.body;var h=Math.ceil(Math.max(r?r.getBoundingClientRect().height:0,document.body?document.body.scrollHeight:0,document.documentElement?document.documentElement.scrollHeight:0)+6);if(h>0){parent.postMessage({type:"st-coop-frame-h",id:"${fid}",h:h},"*");}}window.addEventListener("load",send);if(window.ResizeObserver){var target=document.getElementById("__root")||document.body;if(target)new ResizeObserver(send).observe(target);}setTimeout(send,40);setTimeout(send,240);setTimeout(send,700);})();<\/script>`;
}

export function buildSandboxIframe(htmlSnippet, options = {}) {
  const fid = `stcf_${++frameSeq}_${Math.random().toString(36).slice(2, 6)}`;
  const inkColor = options.paperInk || "#2b1f1a";
  const raw = String(htmlSnippet || "");
  const bridge = buildResizeBridgeScript(fid);

  let doc;
  if (FULL_HTML_DOC_RE.test(raw)) {
    const baseStyle = `<style>html,body{margin:0;background:transparent;overflow-x:hidden;}</style>`;
    doc = raw;
    if (/<\/head>/i.test(doc)) {
      doc = doc.replace(/<\/head>/i, `${baseStyle}</head>`);
    }
    if (/<\/body>/i.test(doc)) {
      doc = doc.replace(/<\/body>/i, `${bridge}</body>`);
    } else {
      doc += bridge;
    }
  } else {
    doc =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<style>html,body{margin:0;padding:0;background:transparent;color:${inkColor};font:14px/1.6 "PingFang SC","Microsoft YaHei",system-ui,sans-serif;overflow:hidden}#__root{display:flow-root}img{max-width:100%;height:auto;border-radius:10px}</style>` +
      `</head><body><div id="__root">${raw}</div>${bridge}</body></html>`;
  }

  return `<iframe class="stc-sandbox-frame" data-fid="${fid}" sandbox="allow-scripts" scrolling="no" style="height:80px" srcdoc="${escapeHtml(doc)}"></iframe>`;
}

export function installSandboxResizeListener() {
  if (resizeListenerInstalled || typeof window === "undefined") return;
  resizeListenerInstalled = true;
  window.addEventListener("message", (ev) => {
    const d = ev?.data;
    if (!d || d.type !== "st-coop-frame-h" || !d.id) return;
    const selector = `iframe.stc-sandbox-frame[data-fid="${String(d.id).replace(/[^A-Za-z0-9_-]/g, "")}"]`;
    const frame = document.querySelector(selector);
    if (frame) {
      const clamped = Math.max(36, Math.min(2400, Number(d.h) || 80));
      frame.style.height = `${clamped}px`;
    }
  });
}

/**
 * 渲染单条酒馆消息正文：
 * - renderHtmlBlocks = true：先执行角色卡 display 正则，再将 HTML 代码围栏与嵌套 HTML/Style/Script/SVG 状态栏隔离进自适应沙盒 iframe
 * - renderHtmlBlocks = false：纯净阅读模式，剥离隐藏标签后按纯文本富段落渲染
 */
export function renderStoryMessageHtml(rawMes, options = {}) {
  const renderHtml = options.renderHtmlBlocks !== false;
  if (!renderHtml) {
    const cleaned = stripHiddenTags(rawMes, true);
    if (!cleaned) return `<p class="stc-empty-mes">（空消息）</p>`;
    return renderPlainRich(cleaned);
  }

  const withRegex = applyCardRegexScripts(rawMes, options.regexScripts);
  const cleaned = stripHiddenTags(withRegex, false);
  if (!cleaned) return `<p class="stc-empty-mes">（空消息）</p>`;

  const parts = [];
  const fencedRe = /```([a-zA-Z0-9_-]*)\s*\n?([\s\S]*?)```/gi;
  let lastIdx = 0;
  let m;
  while ((m = fencedRe.exec(cleaned)) !== null) {
    const lang = String(m[1] || "").toLowerCase();
    const body = m[2] || "";
    const isHtmlFence = lang === "html" || lang === "htm" || lang === "svg" || (!lang && FENCED_HTML_START_RE.test(body));
    if (!isHtmlFence) continue;

    if (m.index > lastIdx) parts.push({ t: "text", v: cleaned.slice(lastIdx, m.index) });
    parts.push({ t: "html", v: body });
    lastIdx = fencedRe.lastIndex;
  }
  if (lastIdx < cleaned.length) {
    parts.push({ t: "text", v: cleaned.slice(lastIdx) });
  }

  return parts
    .map((p) => {
      if (p.t === "html") return buildSandboxIframe(p.v, options);
      return splitHtmlBlocks(p.v)
        .map((seg) => (seg.t === "html" ? buildSandboxIframe(seg.v, options) : renderPlainRich(seg.v)))
        .join("");
    })
    .join("");
}

/**
 * 剧场本机活体镜像：直接承接 SillyTavern 原生 #chat .mes[mesid] .mes_text 已渲染结果
 * （完整保留酒馆全局正则、卡内正则以及酒馆助手 / MVU 动态交互 iframe 状态栏）。
 * 若原生 DOM 节点不可用，返回 false 自动回退到 renderStoryMessageHtml。
 */
export function mirrorLiveSTFloorDom(floorIdx, targetEl) {
  if (typeof document === "undefined" || !targetEl) return false;
  const orig = document.querySelector(`#chat .mes[mesid="${floorIdx}"] .mes_text`);
  if (!orig) return false;

  const hasRichChild = Boolean(
    orig.querySelector("iframe, style, div, table, details, section, svg, canvas, img, button, fieldset, form")
  );
  const hasText = Boolean(orig.textContent && orig.textContent.trim());
  if (!hasRichChild && !hasText) return false;

  const origIframes = Array.from(orig.querySelectorAll("iframe"));
  const clone = orig.cloneNode(true);

  // 清除重复 id 避免与底层 #chat DOM 冲突，同时把限定 #chat 的样式选择器重定向到剧场容器
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"));
  clone.querySelectorAll("style").forEach((st) => {
    if (st.textContent && /#chat\b/.test(st.textContent)) {
      st.textContent = st.textContent.replace(/#chat\b/g, "#st-coop-theater");
    }
  });

  const clonedIframes = Array.from(clone.querySelectorAll("iframe"));
  const attachAutoHeight = (iframeEl) => {
    const syncH = () => {
      try {
        const doc = iframeEl.contentDocument;
        if (!doc) return;
        const h = Math.ceil(
          Math.max(
            doc.body ? doc.body.scrollHeight : 0,
            doc.documentElement ? doc.documentElement.scrollHeight : 0
          ) + 6
        );
        if (h >= 30) {
          iframeEl.style.height = `${Math.min(2600, h)}px`;
        }
      } catch {
        // cross-origin iframe: keep inherited height
      }
    };
    iframeEl.addEventListener("load", () => {
      syncH();
      try {
        const target = iframeEl.contentDocument?.body || iframeEl.contentDocument?.documentElement;
        if (target && typeof ResizeObserver === "function") {
          new ResizeObserver(syncH).observe(target);
        }
      } catch {
        // ignore cross-origin
      }
      setTimeout(syncH, 120);
      setTimeout(syncH, 500);
    });
  };

  clonedIframes.forEach((cFrame, idx) => {
    const oFrame = origIframes[idx];
    // 酒馆助手 iframe 的 id/name 都是 TH-message--楼层--序号，监听表按这个名字分组，iframe 卸载时会把同名监听整组清掉。
    // 克隆体若沿用原 name，剧场每次重绘都会顺手清掉原楼层状态栏的监听 → 改成带后缀的独立名字
    // （酒馆助手解析楼层号的正则允许 _数字 后缀），其余 name 直接去掉。
    const origName = cFrame.getAttribute("name") || "";
    if (/^TH-message--\d+--\d+$/.test(origName)) {
      cFrame.setAttribute("name", `${origName}_${++mirrorSeq}`);
    } else if (origName) {
      cFrame.removeAttribute("name");
    }
    cFrame.classList.add("stc-mirror-iframe");
    cFrame.style.width = "100%";
    cFrame.style.maxWidth = "100%";
    cFrame.style.border = "0";

    if (oFrame) {
      const rectH = Math.ceil(oFrame.getBoundingClientRect().height || oFrame.offsetHeight || 0);
      if (rectH >= 30) {
        cFrame.style.height = `${Math.min(2600, rectH)}px`;
      } else if (!cFrame.style.height) {
        cFrame.style.height = "160px";
      }

      const hasSrcdoc = Boolean(oFrame.getAttribute("srcdoc"));
      const srcVal = oFrame.getAttribute("src") || "";
      const hasRealSrc = Boolean(srcVal && srcVal !== "about:blank");
      if (!hasSrcdoc && !hasRealSrc) {
        try {
          const snap = oFrame.contentDocument?.documentElement?.outerHTML || "";
          if (snap.length > 40) {
            cFrame.setAttribute("srcdoc", `<!doctype html>${snap}`);
          }
        } catch {
          // ignore cross-origin
        }
      }
    }
    attachAutoHeight(cFrame);
  });

  targetEl.innerHTML = "";
  targetEl.classList.add("mes_text", "stc-st-mirror");
  while (clone.firstChild) {
    targetEl.appendChild(clone.firstChild);
  }
  return true;
}

/**
 * 导出当前酒馆聊天为干净的 Markdown 剧本
 */
export function exportChatToMarkdown(chat, title = "ST-Coop 剧本") {
  const safeTitle = String(title || "ST-Coop 剧本").trim();
  const lines = [`# ${safeTitle}`, "", `> 导出时间：${new Date().toLocaleString()}`, ""];
  for (let i = 0; i < (chat || []).length; i++) {
    const msg = chat[i];
    if (!msg) continue;
    const speaker = msg.name || (msg.is_user ? "玩家" : "角色");
    const body = stripHiddenTags(msg.mes || "", true);
    lines.push(`## #${i + 1} ${speaker}`, "", body || "（空）", "");
  }
  return lines.join("\n");
}
