// ST-Coop E2EE 模块：浏览器原生 Web Crypto API (PBKDF2 SHA-256 100k + AES-256-GCM)
// 兼容现代浏览器与 Node.js >= 20（零 DOM 依赖）

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const PBKDF2_ITERATIONS = 100_000;
const IV_LENGTH_BYTES = 12;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle || !c.getRandomValues) {
    throw new Error("当前环境不支持 Web Crypto API（请确保使用 HTTPS 或 localhost 访问酒馆）。");
  }
  return c;
}

export function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < u8.length; i += CHUNK) {
    const slice = u8.subarray(i, i + CHUNK);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomToken(byteLength = 12) {
  const buf = new Uint8Array(byteLength);
  getCrypto().getRandomValues(buf);
  return bytesToBase64Url(buf);
}

export function generateRoomId() {
  // 12 random bytes -> 16 base64url chars (96-bit entropy)
  return randomToken(12);
}

export function generatePassphrase() {
  // 15 random bytes -> 20 base64url chars (120-bit entropy)
  return randomToken(15);
}

export function generatePeerId(role = "guest") {
  const prefix = role === "host" ? "h" : "g";
  return `${prefix}_${randomToken(6)}`;
}

export function formatInviteCode(roomId, passphrase) {
  return `${roomId}.${passphrase}`;
}

export function parseInviteCode(rawInput) {
  if (typeof rawInput !== "string") {
    throw new Error("邀请码不能为空。");
  }
  const cleaned = rawInput.trim().replace(/\s+/g, "");
  const dotIdx = cleaned.indexOf(".");
  if (dotIdx <= 0 || dotIdx === cleaned.length - 1 || cleaned.indexOf(".", dotIdx + 1) !== -1) {
    throw new Error("邀请码格式错误，应为 <roomId>.<passphrase>。");
  }

  const roomId = cleaned.slice(0, dotIdx);
  const passphrase = cleaned.slice(dotIdx + 1);

  if (!ROOM_ID_RE.test(roomId)) {
    throw new Error("房间号无效（需为 8~64 位字母/数字/下划线/连字符）。");
  }
  if (passphrase.length < 8) {
    throw new Error("口令长度不足（至少 8 位）。");
  }

  return { roomId, passphrase };
}

/**
 * 智能解析邀请输入：支持纯 <roomId>.<passphrase> 或完整伴侣页链接 https://host/#coop=<roomId>.<passphrase>
 * 若输入包含公网/本地域名，会一并提取出规范化后的 relayUrl（wss:// 或 ws://）。
 */
export function parseInviteInput(rawInput) {
  const text = String(rawInput || "").trim();
  if (!text) {
    throw new Error("邀请码或联机链接不能为空。");
  }

  const hashMatch = text.match(/(https?:\/\/[^\s#]+|wss?:\/\/[^\s#]+)\/?#(?:coop=)?([A-Za-z0-9_-]{8,64}\.[^\s&#]+)/i);
  if (hashMatch) {
    const rawOrigin = hashMatch[1];
    const codePart = decodeURIComponent(hashMatch[2]);
    const { roomId, passphrase } = parseInviteCode(codePart);
    let relayUrl = null;
    try {
      const u = new URL(rawOrigin);
      const proto = u.protocol === "http:" || u.protocol === "ws:" ? "ws:" : "wss:";
      const pathname = u.pathname.replace(/\/ws\/.*$/, "").replace(/\/+$/, "");
      relayUrl = `${proto}//${u.host}${pathname}`;
    } catch {
      relayUrl = null;
    }
    return { roomId, passphrase, relayUrl };
  }

  const { roomId, passphrase } = parseInviteCode(text);
  return { roomId, passphrase, relayUrl: null };
}

export async function deriveRoomKey(roomId, passphrase) {
  const cryptoObj = getCrypto();
  const baseKey = await cryptoObj.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  const salt = TEXT_ENCODER.encode(`st-coop:${roomId}`);
  return cryptoObj.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptJson(key, data) {
  const cryptoObj = getCrypto();
  const iv = new Uint8Array(IV_LENGTH_BYTES);
  cryptoObj.getRandomValues(iv);

  const plaintext = TEXT_ENCODER.encode(JSON.stringify(data));
  const cipherBuffer = await cryptoObj.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext
  );

  return {
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
}

export async function decryptJson(key, frame) {
  if (!frame || typeof frame.iv !== "string" || typeof frame.ct !== "string") {
    throw new Error("密文帧缺少 iv 或 ct 字段。");
  }
  const cryptoObj = getCrypto();
  const iv = base64ToBytes(frame.iv);
  if (iv.byteLength !== IV_LENGTH_BYTES) {
    throw new Error("AES-GCM IV 长度非法。");
  }
  const ct = base64ToBytes(frame.ct);
  const plainBuffer = await cryptoObj.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ct
  );
  const jsonText = TEXT_DECODER.decode(plainBuffer);
  return JSON.parse(jsonText);
}
