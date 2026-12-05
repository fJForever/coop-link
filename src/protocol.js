// ST-Coop 内层同步协议定义与安全序列化/分片工具

const TEXT_ENCODER = new TextEncoder();

export const PROTOCOL_VERSION = 3;
export const CHUNK_WRAPPER_KEY = "__stCoopChunk";
// 44KB 原始明文 -> 加密 + Base64 + JSON 包装后每帧稳定落在 <= 64KB 内
export const MAX_CHUNK_PLAIN_BYTES = 44 * 1024;

export const COOP_MODE = Object.freeze({
  ALT: "alt",
  BATCH: "batch",
});

export const PATCH_OP = Object.freeze({
  EDIT: "edit",
  DELETE: "delete",
  SWIPE: "swipe",
});

export const MSG_KIND = Object.freeze({
  HELLO: "HELLO",
  WELCOME: "WELCOME",
  PENDING_APPROVAL: "PENDING_APPROVAL",
  ACCESS_DENIED: "ACCESS_DENIED",
  SYNC_FULL: "SYNC_FULL",
  SYNC_DELTA: "SYNC_DELTA",
  SYNC_UP_TO_DATE: "SYNC_UP_TO_DATE",
  STREAM_CHUNK: "STREAM_CHUNK",
  MSG_COMMIT: "MSG_COMMIT",
  MSG_PATCH: "MSG_PATCH",
  GUEST_DRAFT: "GUEST_DRAFT",
  GUEST_CANCEL_DRAFT: "GUEST_CANCEL_DRAFT",
  BATCH_STATE: "BATCH_STATE",
  MODE_CHANGE: "MODE_CHANGE",
  PRIVATE_CHAT: "PRIVATE_CHAT",
  AI_WHISPER: "AI_WHISPER",
  WHISPER_STATE: "WHISPER_STATE",
  ROLE_BOARD: "ROLE_BOARD",
  ROLE_CLAIM: "ROLE_CLAIM",
  POKE: "POKE",
  HOST_BUSY: "HOST_BUSY",
  ERROR_NOTICE: "ERROR_NOTICE",
});

export function makePayload(kind, fields = {}, rev = 0) {
  return {
    v: PROTOCOL_VERSION,
    kind,
    rev,
    ts: Date.now(),
    ...fields,
  };
}

export function safeJsonClone(value) {
  if (value === null || value === undefined) return value;
  const seen = new WeakSet();
  try {
    const serialized = JSON.stringify(value, (_key, val) => {
      if (typeof val === "function" || typeof val === "symbol") return undefined;
      if (typeof val === "bigint") return val.toString();
      if (val && typeof val === "object") {
        if (seen.has(val)) return undefined;
        seen.add(val);
      }
      return val;
    });
    return serialized === undefined ? undefined : JSON.parse(serialized);
  } catch {
    return undefined;
  }
}

export function cloneChatMessage(msg) {
  if (!msg || typeof msg !== "object") return null;
  const cloned = safeJsonClone(msg);
  if (!cloned || typeof cloned !== "object") return null;
  // 保障核心字段类型稳定
  if (typeof cloned.mes !== "string") {
    cloned.mes = String(cloned.mes ?? "");
  }
  return cloned;
}

// 只外发搭档侧真正用得到的 chat_metadata 键：variables（ST /setvar 与酒馆助手的聊天变量）。
// 绝不能外发 integrity（搭档 saveChat 时 ST 1.12.14+ 会弹“聊天完整性校验失败”并强制刷新），
// 也不外发 world_info / persona / 作者注释等房主私有内容。
export const SHARED_CHAT_METADATA_KEYS = Object.freeze(["variables"]);

export function extractSafeChatMetadata(ctx) {
  const raw = ctx?.chatMetadata ?? ctx?.chat_metadata ?? null;
  if (!raw || typeof raw !== "object") return null;
  const picked = {};
  for (const key of SHARED_CHAT_METADATA_KEYS) {
    if (raw[key] !== undefined) picked[key] = raw[key];
  }
  const cloned = safeJsonClone(picked);
  return cloned && typeof cloned === "object" ? cloned : null;
}

/**
 * 搭档来源的文字进入房主酒馆前先中和（房主自己的文字不走这里）：
 * - 打断 ST 宏 {{...}}（否则 {{setglobalvar::}} / {{getglobalvar::}} / {{persona}} 会在房主端执行或泄露）
 * - 所有 < 换成全角，杜绝真 HTML 标签（酒馆助手会把 <body><script> 渲染成同源 iframe 执行）与 ST-Prompt-Template 的 <% %>
 * - & 后接字母/# 时换成全角，防止用 &lt;body 之类实体绕过
 */
export function neutralizeGuestText(v, maxLen = 4000) {
  return String(v ?? "")
    .slice(0, maxLen)
    .replace(/&(?=[#A-Za-z])/g, "＆")
    .replace(/</g, "＜")
    // 每个后面紧跟 { 的 { 都插入 U+200B（只替换 {{ 的话，"{{{x}}" 会剩下 "{{x}}"）
    .replace(/\{(?=\{)/g, "{​");
}

// 整行以 / 开头会被 ST processCommands 当 STscript 执行；前置 U+200B（trim() 去不掉）让它变回普通文本
export function guardLeadingSlash(s) {
  return /^\s*\//.test(s) ? `​${s}` : s;
}

export function getActiveCharacterName(ctx) {
  if (!ctx) return "";
  if (typeof ctx.name2 === "string" && ctx.name2.trim()) {
    return ctx.name2.trim();
  }
  const charId = ctx.characterId;
  if (Array.isArray(ctx.characters) && charId !== undefined && ctx.characters[charId]?.name) {
    return String(ctx.characters[charId].name).trim();
  }
  return "";
}

export function getActiveCharacterProfile(ctx) {
  const name = getActiveCharacterName(ctx);
  const charId = ctx?.characterId;
  const raw = Array.isArray(ctx?.characters) && charId !== undefined ? ctx.characters[charId] : null;
  const avatarFile = raw && typeof raw.avatar === "string" ? raw.avatar : "";
  const description = raw && typeof raw.description === "string" ? raw.description.slice(0, 600) : "";
  const rawRegex = raw?.data?.extensions?.regex_scripts || raw?.extensions?.regex_scripts || [];
  const regexScripts = Array.isArray(rawRegex)
    ? rawRegex
        .filter((rx) => rx && !rx.disabled && !rx.promptOnly && rx.findRegex)
        .slice(0, 30)
        .map((rx) => ({
          findRegex: String(rx.findRegex || ""),
          replaceString: String(rx.replaceString ?? ""),
          trimStrings: Array.isArray(rx.trimStrings) ? rx.trimStrings.map((t) => String(t)) : [],
          placement: Array.isArray(rx.placement) ? rx.placement : [],
        }))
    : [];
  return {
    name,
    avatarUrl: avatarFile ? `/characters/${encodeURIComponent(avatarFile)}` : "",
    description,
    regexScripts,
  };
}

export function formatDraftLine(template, roleName, text) {
  const safeTemplate = typeof template === "string" && template.includes("{text}")
    ? template
    : "【{role}】{text}";
  const safeRole = (roleName || "搭档").trim();
  // 用函数作替换值，避免台词里的 $& / $` 等被当成替换模式改写
  return safeTemplate
    .replaceAll("{role}", () => safeRole)
    .replaceAll("{text}", () => text);
}

/**
 * 双人合交模式合并多方台词，统一输出为一条结构清晰的 User 消息。
 */
export function formatBatchCombined(entries, template) {
  if (!Array.isArray(entries) || entries.length === 0) return "";
  return entries
    .filter((item) => item && typeof item.text === "string" && item.text.trim())
    .map((item) => formatDraftLine(template, item.roleName || item.nickname || "玩家", item.text.trim()))
    .join("\n");
}

/**
 * 按 UTF-8 字节上限切分字符串，严格保证不切断 UTF-16 代理对（Emoji）与多字节中文字符。
 */
export function splitUtf8Chunks(text, maxBytes = MAX_CHUNK_PLAIN_BYTES) {
  if (typeof text !== "string" || text.length === 0) return [""];
  if (TEXT_ENCODER.encode(text).byteLength <= maxBytes) {
    return [text];
  }

  const chunks = [];
  let start = 0;
  let currentBytes = 0;

  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i);
    const charLen = codePoint > 0xffff ? 2 : 1;
    let charBytes = 1;
    if (codePoint >= 0x10000) charBytes = 4;
    else if (codePoint >= 0x800) charBytes = 3;
    else if (codePoint >= 0x80) charBytes = 2;

    if (currentBytes + charBytes > maxBytes && i > start) {
      chunks.push(text.slice(start, i));
      start = i;
      currentBytes = 0;
    }

    currentBytes += charBytes;
    i += charLen;
  }

  if (start < text.length) {
    chunks.push(text.slice(start));
  }
  return chunks;
}

export function utf8ByteLength(str) {
  return TEXT_ENCODER.encode(str).byteLength;
}
