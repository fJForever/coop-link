// ST-Coop 剧情富文本与安全沙盒 HTML 状态栏渲染器（Mini-Duo 沙盒块切分 + ResizeObserver）
// 零依赖、零构建，同时支持酒馆剧场模式与离线单测校验

let frameSeq = 0;
let resizeListenerInstalled = false;

export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * 清理模型或变量插件输出的隐藏思维链 / 变量更新标签
 */
export function stripHiddenTags(raw, stripStatusBlocks = false) {
  let out = String(raw ?? "")
    .replace(/<UpdateVariable[\s\S]*?<\/UpdateVariable>/gi, "")
    .replace(/<thinking[\s\S]*?<\/thinking>/gi, "")
    .replace(/<thought[\s\S]*?<\/thought>/gi, "")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, "");
  if (stripStatusBlocks) {
    out = out.replace(/<status[\s\S]*?<\/status>/gi, "");
  }
  return out.trim();
}

/**
 * 深度平衡扫描顶层 HTML 状态栏 / 立绘块，支持任意层嵌套 div/style/table/details
 */
export function splitHtmlBlocks(raw) {
  const text = String(raw ?? "");
  const openRe = /<(style|div|table|section|details|figure|article|img)\b[^>]*>/gi;
  const out = [];
  let pos = 0;

  while (pos < text.length) {
    openRe.lastIndex = pos;
    const m = openRe.exec(text);
    if (!m) {
      out.push({ t: "text", v: text.slice(pos) });
      break;
    }

    const start = m.index;
    if (start > pos) {
      out.push({ t: "text", v: text.slice(pos, start) });
    }

    const tag = m[1].toLowerCase();
    if (tag === "img") {
      out.push({ t: "html", v: m[0] });
      pos = openRe.lastIndex;
      continue;
    }

    let scanPos = openRe.lastIndex;
    let depth = 1;
    const tagRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, "gi");
    tagRe.lastIndex = scanPos;
    let tm;
    while ((tm = tagRe.exec(text)) !== null) {
      if (tm[1] === "/") depth -= 1;
      else depth += 1;
      if (depth === 0) {
        scanPos = tagRe.lastIndex;
        break;
      }
    }

    if (depth > 0) {
      out.push({ t: "text", v: text.slice(start) });
      break;
    }

    if (tag === "style" && out.length > 0 && out[out.length - 1].t === "html") {
      out[out.length - 1].v += text.slice(start, scanPos);
    } else {
      out.push({ t: "html", v: text.slice(start, scanPos), isStyle: tag === "style" });
    }
    pos = scanPos;
  }

  // 把前置 <style> 与紧邻的 HTML 状态栏块合并进同一个沙盒 iframe
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i].isStyle && i + 1 < out.length && out[i + 1].t === "html") {
      out[i + 1].v = out[i].v + out[i + 1].v;
    } else if (
      out[i].isStyle &&
      i + 2 < out.length &&
      out[i + 1].t === "text" &&
      !out[i + 1].v.trim() &&
      out[i + 2].t === "html"
    ) {
      out[i + 2].v = out[i].v + out[i + 2].v;
      i += 1;
    } else if (!out[i].isStyle) {
      merged.push(out[i]);
    }
  }
  return merged;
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

export function buildSandboxIframe(htmlSnippet, options = {}) {
  const fid = `stcf_${++frameSeq}_${Math.random().toString(36).slice(2, 6)}`;
  const inkColor = options.paperInk || "#2b1f1a";
  const doc =
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<style>html,body{margin:0;padding:0;background:transparent;color:${inkColor};font:14px/1.6 "PingFang SC","Microsoft YaHei",system-ui,sans-serif;overflow:hidden}#__root{display:flow-root}img{max-width:100%;height:auto;border-radius:10px}</style>` +
    `</head><body><div id="__root">${htmlSnippet}</div>` +
    `<script>(function(){var r=document.getElementById("__root");function send(){var h=Math.ceil((r?r.getBoundingClientRect().height:document.body.scrollHeight)+6);parent.postMessage({type:"st-coop-frame-h",id:"${fid}",h:h},"*");}window.addEventListener("load",send);if(window.ResizeObserver&&r){new ResizeObserver(send).observe(r);}setTimeout(send,40);setTimeout(send,240);})();<\/script></body></html>`;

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
      const clamped = Math.max(36, Math.min(1400, Number(d.h) || 80));
      frame.style.height = `${clamped}px`;
    }
  });
}

/**
 * 渲染单条酒馆消息正文：
 * - renderHtmlBlocks = true：将 ```html ...``` 与嵌套 HTML 状态栏隔离进自适应沙盒 iframe，正文转 Markdown 段落
 * - renderHtmlBlocks = false：纯净阅读模式，剥离隐藏标签后按纯文本富段落渲染
 */
export function renderStoryMessageHtml(rawMes, options = {}) {
  const renderHtml = options.renderHtmlBlocks !== false;
  const cleaned = stripHiddenTags(rawMes, !renderHtml);
  if (!cleaned) return `<p class="stc-empty-mes">（空消息）</p>`;

  if (!renderHtml) {
    return renderPlainRich(cleaned);
  }

  const parts = [];
  const fencedRe = /```html\s*([\s\S]*?)```/gi;
  let lastIdx = 0;
  let m;
  while ((m = fencedRe.exec(cleaned)) !== null) {
    if (m.index > lastIdx) parts.push({ t: "text", v: cleaned.slice(lastIdx, m.index) });
    parts.push({ t: "html", v: m[1] });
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
