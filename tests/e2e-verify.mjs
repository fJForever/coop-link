// ST-Coop Phase 1 自动化校验脚本（纯 Node 24，零外部测试框架依赖）
// 用法：
//   1. 仅跑单元与引擎逻辑测试：node tests/e2e-verify.mjs
//   2. 含真实本地 wrangler dev 中转集成测试：LIVE_RELAY_URL=http://127.0.0.1:8787 node tests/e2e-verify.mjs

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import {
  deriveRoomKey,
  decryptJson,
  encryptJson,
  formatInviteCode,
  generatePassphrase,
  generatePeerId,
  generateRoomId,
  parseInviteCode,
  parseInviteInput,
} from "../src/crypto.js";
import {
  MSG_KIND,
  formatDraftLine,
  splitUtf8Chunks,
  utf8ByteLength,
} from "../src/protocol.js";
import { CoopTransport, probeRelayDiagnostics } from "../src/transport.js";
import { HostEngine } from "../src/host-engine.js";
import { GuestEngine } from "../src/guest-engine.js";
import { generateQrMatrix, renderQrSvg } from "../src/qrcode.js";
import {
  applyCardRegexScripts,
  exportChatToMarkdown,
  renderStoryMessageHtml,
  splitHtmlBlocks,
} from "../src/story-renderer.js";
import {
  buildRoleCastPrompt,
  detectMissingOpeningRoles,
  drawSpiceOffers,
  exportCardAnalysisJson,
  parseAnalyzedCardJson,
  parseImportedCardAnalysisJson,
  quickExtractRolesFromCard,
} from "../src/card-analyzer.js";
import {
  DEFAULT_THEME,
  OTHER_THEMES,
  THEME_LABELS,
  isDarkTheme,
  toggleDayNightTheme,
} from "../src/ui.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 6000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function runUnitTests() {
  console.log("[1/4] 校验 E2EE 加解密与邀请码解析...");
  const roomId = generateRoomId();
  const passphrase = generatePassphrase();
  const invite = formatInviteCode(roomId, passphrase);
  const parsed = parseInviteCode(`  ${invite}  `);
  assert.equal(parsed.roomId, roomId);
  assert.equal(parsed.passphrase, passphrase);

  assert.throws(() => parseInviteCode("badformat"));
  assert.throws(() => parseInviteCode("short.12345678"));
  assert.throws(() => parseInviteCode("validRoomId1234.123"));

  // 校验一键粘贴完整伴侣页链接（自动提取 Cloudflare wss:// 中转 + 邀请码）
  const fromUrl = parseInviteInput(`https://coop.example.top/#coop=${invite}`);
  assert.equal(fromUrl.roomId, roomId);
  assert.equal(fromUrl.passphrase, passphrase);
  assert.equal(fromUrl.relayUrl, "wss://coop.example.top");
  const fromCode = parseInviteInput(invite);
  assert.equal(fromCode.relayUrl, null);
  assert.equal(fromCode.roomId, roomId);

  const keyA = await deriveRoomKey(roomId, passphrase);
  const keyWrong = await deriveRoomKey(roomId, `${passphrase}_wrong`);

  const sample = {
    text: "测试中文、日文テスト、Emoji 🚀🔥𐐷 与嵌套变量",
    extra: { mvu: { hp: 88, flags: ["a", "b"] } },
  };
  const encrypted = await encryptJson(keyA, sample);
  assert.ok(encrypted.iv && encrypted.ct);
  assert.ok(!encrypted.ct.includes("测试中文"));

  const decrypted = await decryptJson(keyA, encrypted);
  assert.deepEqual(decrypted, sample);

  await assert.rejects(() => decryptJson(keyWrong, encrypted));

  // 篡改密文必须验签失败
  const tamperedCt = `${encrypted.ct.slice(0, -4)}AAAA`;
  await assert.rejects(() => decryptJson(keyA, { iv: encrypted.iv, ct: tamperedCt }));

  console.log("[2/4] 校验 UTF-8 安全分片（防切断多字节中文/Emoji）...");
  const hugeText = "酒馆联机测试故事段落🔥🚀✨".repeat(4500); // > 160 KB UTF-8
  const chunks = splitUtf8Chunks(hugeText, 44 * 1024);
  assert.ok(chunks.length >= 4, `Expected >=4 chunks, got ${chunks.length}`);
  for (const piece of chunks) {
    assert.ok(utf8ByteLength(piece) <= 44 * 1024);
  }
  assert.equal(chunks.join(""), hugeText);
  assert.equal(formatDraftLine("【{role}】{text}", "旅人", "推开木门"), "【旅人】推开木门");

  // 校验离线真二维码编码器（针对真实 37 字节邀请码）
  const qr = generateQrMatrix(invite);
  assert.ok(qr.version >= 2 && qr.version <= 6, `Unexpected QR version ${qr.version}`);
  assert.equal(qr.size, 17 + qr.version * 4);
  // 校验左上角 7x7 定位符中心与边界
  assert.equal(qr.grid[0][0], 1);
  assert.equal(qr.grid[1][1], 0);
  assert.equal(qr.grid[3][3], 1);
  const svgStr = renderQrSvg(invite);
  assert.ok(svgStr.startsWith("<svg ") && svgStr.includes("<path d=\"M"));

  // 校验 Phase 3 剧情渲染器：安全沙盒 HTML 状态栏切分、隐藏标签清理与剧本导出
  const mixedMes = "<thinking>内部思考</thinking>\n剧情第一段。\n<style>.s{color:red}</style><div class=\"s\"><div>HP: 99</div></div>\n<UpdateVariable>hp=99</UpdateVariable>\n剧情结尾。";
  const blocks = splitHtmlBlocks(mixedMes);
  assert.ok(blocks.some((b) => b.t === "html" && b.v.includes("<style>") && b.v.includes("HP: 99")));
  const renderedHtml = renderStoryMessageHtml(mixedMes, { renderHtmlBlocks: true });
  assert.ok(renderedHtml.includes("stc-sandbox-frame") && renderedHtml.includes("sandbox=\"allow-scripts\""));
  assert.ok(!renderedHtml.includes("内部思考") && !renderedHtml.includes("UpdateVariable"));
  const exportedMd = exportChatToMarkdown([{ name: "COOP LINK", mes: mixedMes }], "测试剧场");
  assert.ok(exportedMd.includes("# 测试剧场") && exportedMd.includes("剧情第一段") && !exportedMd.includes("内部思考"));

  // 校验正则驱动状态栏（含 {{match}} + <StatusPlaceHolderImpl/>）、完整 <!DOCTYPE html> 文档与 <style>+<div>+<script> 合并
  const regexRendered = renderStoryMessageHtml("正文。<status>HP:88</status><StatusPlaceHolderImpl/>", {
    renderHtmlBlocks: true,
    regexScripts: [
      { findRegex: "/<status>([\\s\\S]*?)<\\/status>/g", replaceString: "<div class=\"st\">$1</div>", placement: [2] },
      { findRegex: "/<StatusPlaceHolderImpl\\s*\\/?>/g", replaceString: "<section class=\"mvu\">MVU_OK</section>", placement: [2] },
    ],
  });
  assert.ok(regexRendered.includes("stc-sandbox-frame") && regexRendered.includes("HP:88") && regexRendered.includes("MVU_OK"));
  const fullDocRendered = renderStoryMessageHtml("前文\n<!DOCTYPE html><html><head><style>.a{color:red}</style></head><body><div class=\"a\">FULL_DOC</div></body></html>", { renderHtmlBlocks: true });
  assert.ok(fullDocRendered.includes("stc-sandbox-frame") && fullDocRendered.includes("FULL_DOC") && !fullDocRendered.includes("#__root"));
  const mergedScriptBlocks = splitHtmlBlocks("<style>.x{color:red}</style>\n<!-- note -->\n<div id=\"x\">1</div>\n<script>window.ok=1;</script>");
  assert.equal(mergedScriptBlocks.filter((b) => b.t === "html").length, 1);
  assert.ok(mergedScriptBlocks[0].v.includes("<style>") && mergedScriptBlocks[0].v.includes("<script>"));
  assert.equal(applyCardRegexScripts("abc", [{ findRegex: "/b/", replaceString: "[{{match}}]" }]), "a[b]c");

  // 校验 v0.4.1 提取人物 + 去前端代码 + 选角静默注入 + 私密加料抽卡 + 默认油画主题（日/夜）与 LINK 奶白家族
  assert.equal(DEFAULT_THEME, "impasto");
  assert.ok(THEME_LABELS["impasto-night"]);
  assert.equal(OTHER_THEMES.length, 4);
  assert.equal(toggleDayNightTheme("impasto"), "impasto-night");
  assert.equal(toggleDayNightTheme("impasto-night"), "impasto");
  assert.equal(toggleDayNightTheme("link-milk"), "link-night");
  assert.equal(toggleDayNightTheme("link-night"), "link-milk");
  assert.equal(isDarkTheme("impasto-night"), true);
  assert.equal(isDarkTheme("impasto"), false);
  assert.equal(isDarkTheme("link-milk"), false);
  const quickRes = quickExtractRolesFromCard({
    name: "Seraphina",
    description: "<style>.x{}</style>森林守护者，温柔而敏锐。",
    personality: "温和谨慎",
    scenario: "微光木屋",
    worldbook: [
      { title: "状态栏格式", content: "<UpdateVariable>hp=10</UpdateVariable>" },
      { title: "艾琳", content: "外貌：银发红瞳，性格傲娇，身份是边境药剂师。" },
    ],
  });
  assert.equal(quickRes.roles.length, 3);
  assert.equal(quickRes.roles[2].name, "艾琳");
  assert.ok(!quickRes.cleanProfile.includes("<style>"));
  const parsedAi = parseAnalyzedCardJson(
    "<thinking>draft</thinking>\n```json\n{\"roles\":[{\"id\":\"r1\",\"name\":\"Seraphina\",\"summary\":\"森之守望者\",\"tone\":\"轻柔\",\"secret\":\"隐瞒森林诅咒\",\"goal\":\"护送旅人\"}],\"cleanProfile\":\"纯净设定\",\"strippedNotes\":\"移除状态栏\"}\n```"
  );
  assert.equal(parsedAi.analyzedBy, "ai");
  assert.equal(parsedAi.roles[0].secret, "隐瞒森林诅咒");
  const castPrompt = buildRoleCastPrompt(
    {
      injectEnabled: true,
      useCleanProfile: true,
      cleanProfile: "纯净设定",
      roles: [
        ...parsedAi.roles,
        { id: "r2", name: "艾琳（药剂师）", summary: "边境药剂师", tone: "傲娇", secret: "藏着解药", goal: "观察旅人" },
      ],
      claims: {
        host: { roleId: "r1", roleName: "Seraphina", playerLabel: "房主" },
        ai: { roleId: "r2", roleName: "艾琳（药剂师）", playerLabel: "AI" },
      },
    },
    { chat: [{ mes: "Seraphina 微笑着递来一杯热茶。" }] }
  );
  assert.ok(castPrompt.includes("Seraphina") && castPrompt.includes("隐瞒森林诅咒") && castPrompt.includes("纯净设定"));
  assert.ok(castPrompt.includes("未出场人物自然入场指引") && castPrompt.includes("艾琳"));
  // 一旦艾琳出场，自然入场指引自动消失
  const afterEntrance = buildRoleCastPrompt(
    {
      injectEnabled: true,
      roles: [{ id: "r2", name: "艾琳（药剂师）", summary: "药剂师" }],
      claims: { host: { roleId: "r2", roleName: "艾琳（药剂师）", playerLabel: "房主" } },
    },
    { chat: [{ mes: "门吱呀一声推开，艾琳背着药箱走了进来。" }] }
  );
  assert.ok(!afterEntrance.includes("未出场人物自然入场指引"));
  assert.equal(detectMissingOpeningRoles({ roles: [{ id: "r2", name: "艾琳" }], claims: { host: { roleId: "r2" } } }, "空房间").length, 1);

  // 校验本地人物库 JSON 导出与导入闭环
  const exportedJson = exportCardAnalysisJson("Seraphina", { fingerprint: "fp1", analyzedBy: "ai", roles: parsedAi.roles, cleanProfile: "纯净设定" });
  const importedBack = parseImportedCardAnalysisJson(exportedJson);
  assert.equal(importedBack.roles[0].name, "Seraphina");
  assert.equal(importedBack.cleanProfile, "纯净设定");
  assert.equal(drawSpiceOffers(3).length, 3);

  // 校验合一根目录结构（同时满足 SillyTavern 原生扩展导入与 Cloudflare 官方网页一键部署）
  const rootManifest = JSON.parse(fs.readFileSync(path.resolve("manifest.json"), "utf8"));
  assert.equal(rootManifest.js, "index.js");
  assert.equal(rootManifest.css, "style.css");
  assert.ok(fs.existsSync(path.resolve("index.js")) && fs.existsSync(path.resolve("style.css")));
  const rootWrangler = fs.readFileSync(path.resolve("wrangler.toml"), "utf8");
  assert.ok(rootWrangler.includes('main = "worker/src/index.ts"') && rootWrangler.includes('directory = "companion"'));

  console.log("[3/4] 校验 300ms 流式节流、150ms 扩展结算延迟与 Guest saveChat->reload 顺序...");
  const sentPackets = [];
  const mockHostTransport = {
    peerId: "h_unit",
    peers: [
      { peerId: "h_unit", role: "host" },
      { peerId: "g_unit", role: "guest" },
    ],
    async sendEncrypted(payload, to) {
      sentPackets.push({ payload, to, at: Date.now() });
    },
  };

  const hostEvents = new EventEmitter();
  const eventTypes = {
    GENERATION_STARTED: "GENERATION_STARTED",
    GENERATION_ENDED: "GENERATION_ENDED",
    GENERATION_STOPPED: "GENERATION_STOPPED",
    STREAM_TOKEN_RECEIVED: "STREAM_TOKEN_RECEIVED",
    MESSAGE_SENT: "MESSAGE_SENT",
    MESSAGE_RECEIVED: "MESSAGE_RECEIVED",
    CHARACTER_MESSAGE_RENDERED: "CHARACTER_MESSAGE_RENDERED",
    MESSAGE_EDITED: "MESSAGE_EDITED",
    MESSAGE_DELETED: "MESSAGE_DELETED",
    MESSAGE_SWIPED: "MESSAGE_SWIPED",
    CHAT_CHANGED: "CHAT_CHANGED",
  };

  const hostCtx = {
    name1: "房主",
    name2: "测试角色卡",
    chat: [{ name: "测试角色卡", is_user: false, mes: "开场白", extra: {} }],
    chatMetadata: { variables: { day: 1 } },
    eventSource: hostEvents,
    event_types: eventTypes,
  };

  const hostEngine = new HostEngine({
    transport: mockHostTransport,
    getContext: () => hostCtx,
    getSettings: () => ({ maxSyncMessages: 100, prefixTemplate: "【{role}】{text}" }),
  });
  hostEngine.start();

  // 校验 v0.4.0：dryRun / quiet 后台生成绝不能误把 busy 锁成“正在生成回复…”
  hostEvents.emit(eventTypes.GENERATION_STARTED, "normal", {}, true);
  assert.equal(hostEngine.busy, false, "dryRun GENERATION_STARTED must NOT lock busy");
  hostEvents.emit(eventTypes.GENERATION_STARTED, "quiet", {}, false);
  assert.equal(hostEngine.busy, false, "quiet GENERATION_STARTED must NOT lock busy");

  // 模拟 150ms 内连发 25 次流式 token，验证 300ms 节流显著压低帧数
  hostEvents.emit(eventTypes.GENERATION_STARTED);
  for (let i = 1; i <= 25; i++) {
    hostEvents.emit(eventTypes.STREAM_TOKEN_RECEIVED, `流式正文进度_${i}`);
    await sleep(6);
  }
  await sleep(360);
  const streamPackets = sentPackets.filter((p) => p.payload.kind === MSG_KIND.STREAM_CHUNK);
  assert.ok(streamPackets.length >= 1 && streamPackets.length <= 3, `Expected 1..3 throttled stream packets, got ${streamPackets.length}`);
  assert.equal(streamPackets.at(-1).payload.text, "流式正文进度_25");

  // 模拟 AI 落盘后 60ms 第三方插件（如酒馆助手/MVU）写入 extra 变量
  hostCtx.chat.push({ name: "测试角色卡", is_user: false, mes: "完整AI回复", extra: {} });
  hostEvents.emit(eventTypes.MESSAGE_RECEIVED, 1);
  await sleep(60);
  hostCtx.chat[1].extra.status_panel = { mood: "calm", hp: 100 };
  hostEvents.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1);
  await sleep(220);

  const commitPackets = sentPackets.filter((p) => p.payload.kind === MSG_KIND.MSG_COMMIT);
  assert.equal(commitPackets.length, 1, "MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED should debounce to 1 commit");
  assert.deepEqual(commitPackets[0].payload.message.extra.status_panel, { mood: "calm", hp: 100 });
  hostEngine.stop();

  // 校验 GuestEngine 的 isSyncing 锁与 saveChat -> reloadCurrentChat 严格顺序
  const callOrder = [];
  const guestCtx = {
    name1: "搭档",
    name2: "测试角色卡",
    chat: [],
    chatMetadata: {},
    async saveChat() {
      assert.equal(guestEngine.isSyncing, true, "saveChat must run inside isSyncing lock");
      callOrder.push("saveChat");
    },
    async reloadCurrentChat() {
      assert.equal(guestEngine.isSyncing, true, "reloadCurrentChat must run inside isSyncing lock");
      callOrder.push("reloadCurrentChat");
    },
  };
  const guestEngine = new GuestEngine({
    transport: { peers: [], async sendEncrypted() {} },
    getContext: () => guestCtx,
    getSettings: () => ({ roleName: "搭档角色" }),
  });
  guestEngine.start();
  await guestEngine.handleIncomingPayload(
    {
      kind: MSG_KIND.SYNC_FULL,
      rev: 5,
      characterName: "测试角色卡",
      startIdx: 0,
      totalMessages: 2,
      messages: hostCtx.chat,
      chatMetadata: { variables: { day: 2 } },
    },
    "h_unit"
  );
  assert.equal(guestEngine.isSyncing, false, "isSyncing lock must release after SYNC_FULL");
  assert.deepEqual(callOrder, ["saveChat", "reloadCurrentChat"]);
  assert.equal(guestCtx.chat.length, 2);
  assert.deepEqual(guestCtx.chatMetadata, { variables: { day: 2 } });
  guestEngine.stop();
}

async function runLiveRelayTests(baseHttpUrl) {
  console.log(`[4/4] 校验本地真实 Cloudflare Worker + SQLite DO 端到端联机 (${baseHttpUrl})...`);

  // 4.1 健康检查 + Phase 3 Worker Static Assets 手机伴侣页同源托管检查
  const healthRes = await fetch(`${baseHttpUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.companion, true);

  const compHtmlRes = await fetch(`${baseHttpUrl}/`);
  assert.equal(compHtmlRes.status, 200);
  const compHtml = await compHtmlRes.text();
  assert.ok(compHtml.includes("COOP·LINK 手机联机伴侣页"));

  const compJsRes = await fetch(`${baseHttpUrl}/companion.js`);
  assert.equal(compJsRes.status, 200);
  const compJs = await compJsRes.text();
  assert.ok(compJs.includes("PBKDF2"));

  // 4.1.5 校验场控小窗内四维节点体检（HTTP + WSS 握手 + 伴侣页 + E2EE）
  const diag = await probeRelayDiagnostics(baseHttpUrl);
  assert.equal(diag.ok, true, `Diagnostics should pass: ${diag.summary} ${diag.diagnosis}`);
  assert.equal(diag.httpOk, true);
  assert.equal(diag.wsOk, true);
  assert.equal(diag.companionOk, true);
  assert.equal(diag.e2eeOk, true);

  // 4.2 禁止口令放 URL 参数防线
  const leakRes = await fetch(`${baseHttpUrl}/ws/TestRoom12345678?passphrase=secret123`);
  assert.equal(leakRes.status, 400);
  const leakJson = await leakRes.json();
  assert.equal(leakJson.error, "SECRET_IN_URL_FORBIDDEN");

  // 4.3 裸字符串 ping -> pong 休眠自动响应 + 超 512KB 帧拒绝测试
  const wsBase = baseHttpUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  const probeRoom = generateRoomId();
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws/${probeRoom}`);
    let gotPong = false;
    let gotTooLarge = false;
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`Probe timeout: gotPong=${gotPong}, gotTooLarge=${gotTooLarge}`));
    }, 5000);

    ws.addEventListener("open", () => {
      ws.send("ping");
      ws.send("x".repeat(520 * 1024));
    });
    ws.addEventListener("message", (ev) => {
      if (ev.data === "pong") {
        gotPong = true;
      } else {
        try {
          const obj = JSON.parse(String(ev.data));
          if (obj.t === "error" && obj.code === "FRAME_TOO_LARGE") {
            gotTooLarge = true;
          }
        } catch {
          // ignore
        }
      }
      if (gotPong && gotTooLarge) {
        clearTimeout(timeout);
        ws.close();
        resolve();
      }
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });

  // 4.4 双端真机联机闭环（含 >120KB 多片加密 SYNC_FULL、错误口令防窃听、GUEST_DRAFT -> AI 回复落盘同步）
  const roomId = generateRoomId();
  const passphrase = generatePassphrase();
  const validKey = await deriveRoomKey(roomId, passphrase);
  const wrongKey = await deriveRoomKey(roomId, "wrong_passphrase_999");

  const hostEvents = new EventEmitter();
  const eventTypes = {
    GENERATION_STARTED: "GENERATION_STARTED",
    GENERATION_ENDED: "GENERATION_ENDED",
    GENERATION_STOPPED: "GENERATION_STOPPED",
    STREAM_TOKEN_RECEIVED: "STREAM_TOKEN_RECEIVED",
    MESSAGE_SENT: "MESSAGE_SENT",
    MESSAGE_RECEIVED: "MESSAGE_RECEIVED",
    CHARACTER_MESSAGE_RENDERED: "CHARACTER_MESSAGE_RENDERED",
    MESSAGE_EDITED: "MESSAGE_EDITED",
    MESSAGE_DELETED: "MESSAGE_DELETED",
    MESSAGE_SWIPED: "MESSAGE_SWIPED",
    CHAT_CHANGED: "CHAT_CHANGED",
  };

  // 构造 >120KB 的大历史快照，测试 64KB 自动加密分片重组
  const longHistory = [];
  for (let i = 0; i < 16; i++) {
    longHistory.push({
      name: i % 2 === 0 ? "COOP LINK" : "房主",
      is_user: i % 2 === 1,
      mes: `第 ${i + 1} 楼长剧情段落🚀：` + "这是一段用于验证分片端到端加密传输的中文剧情文本。".repeat(120),
      extra: { floor: i, variables: { affinity: i * 5 } },
    });
  }

  const extensionPrompts = new Map();
  const hostCtx = {
    name1: "房主",
    name2: "COOP LINK",
    chat: longHistory,
    chatMetadata: { mvu_state: { chapter: 3, mood: "tense" } },
    eventSource: hostEvents,
    event_types: eventTypes,
    setExtensionPrompt(key, value) {
      extensionPrompts.set(key, value);
    },
  };

  const guestCtx = {
    name1: "小搭档",
    name2: "COOP LINK",
    chat: [],
    chatMetadata: {},
    addedCount: 0,
    reloadedCount: 0,
    async saveChat() {},
    async reloadCurrentChat() {
      this.reloadedCount += 1;
    },
    addOneMessage() {
      this.addedCount += 1;
    },
  };

  const hostInjectedDrafts = [];
  let hostPokeCount = 0;
  let hostEngine;
  let guestEngine;

  const hostTransport = new CoopTransport({
    relayUrl: baseHttpUrl,
    roomId,
    key: validKey,
    peerId: generatePeerId("host"),
    role: "host",
    onPeers: (peers) => hostEngine.handlePeersChanged(peers),
    onPayload: (payload, from) => hostEngine.handleIncomingPayload(payload, from),
  });

  hostEngine = new HostEngine({
    transport: hostTransport,
    getContext: () => hostCtx,
    getSettings: () => ({ roleName: "船长", maxSyncMessages: 100, prefixTemplate: "【{role}】{text}" }),
    onPoke: () => {
      hostPokeCount += 1;
    },
    injectAndSend: async (formattedText) => {
      hostInjectedDrafts.push(formattedText);
      // 模拟 ST 将搭档台词写入 chat 并触发 AI 生成
      hostCtx.chat.push({ name: "房主", is_user: true, mes: formattedText, extra: {} });
      hostEvents.emit(eventTypes.MESSAGE_SENT, hostCtx.chat.length - 1);

      hostEvents.emit(eventTypes.GENERATION_STARTED);
      hostEvents.emit(eventTypes.STREAM_TOKEN_RECEIVED, "COOP LINK抬起眼眸……");
      await sleep(50);
      hostCtx.chat.push({
        name: "COOP LINK",
        is_user: false,
        mes: "COOP LINK抬起眼眸，微笑着记下了你们共同的决定。",
        extra: { panel: { trust: 99 } },
      });
      hostEvents.emit(eventTypes.MESSAGE_RECEIVED, hostCtx.chat.length - 1);
      hostEvents.emit(eventTypes.GENERATION_ENDED);
    },
  });

  const guestTransport = new CoopTransport({
    relayUrl: baseHttpUrl,
    roomId,
    key: validKey,
    peerId: generatePeerId("guest"),
    role: "guest",
    onJoined: () => guestEngine.handleJoined(),
    onPeers: (peers) => guestEngine.handlePeersChanged(peers),
    onPayload: (payload, from) => guestEngine.handleIncomingPayload(payload, from),
  });

  guestEngine = new GuestEngine({
    transport: guestTransport,
    getContext: () => guestCtx,
    getSettings: () => ({ roleName: "大副" }),
  });

  // 第三方错误口令窃听者加入同一房间，验证其完全无法解密且稳定触发 onDecryptError
  let eavesdropDecryptErrors = 0;
  let eavesdropLeaks = 0;
  const badTransport = new CoopTransport({
    relayUrl: baseHttpUrl,
    roomId,
    key: wrongKey,
    peerId: generatePeerId("guest"),
    role: "guest",
    onPayload: () => {
      eavesdropLeaks += 1;
    },
    onDecryptError: () => {
      eavesdropDecryptErrors += 1;
    },
  });

  try {
    hostEngine.start();
    guestEngine.start();
    hostTransport.connect();
    guestTransport.connect();
    badTransport.connect();

    // 等待大快照分片端到端解密并落盘对齐
    await waitFor(() => guestCtx.chat.length === 16 && guestCtx.reloadedCount >= 1, 8000, "SYNC_FULL multi-chunk");
    assert.equal(guestCtx.chat[15].mes, hostCtx.chat[15].mes);
    assert.deepEqual(guestCtx.chatMetadata, { mvu_state: { chapter: 3, mood: "tense" } });

    // 搭档发台词 -> 房主注入并触发 AI -> 搭档落盘同步两条新消息（用户消息 + 带 extra 的 AI 回复）
    const ok = await guestEngine.sendDraft("左满舵，避开前方的星云乱流！");
    assert.equal(ok, true);

    await waitFor(() => guestCtx.chat.length === 18, 8000, "GUEST_DRAFT roundtrip + MSG_COMMIT");
    assert.equal(hostInjectedDrafts[0], "【大副】左满舵，避开前方的星云乱流！");
    assert.equal(guestCtx.chat[16].mes, "【大副】左满舵，避开前方的星云乱流！");
    assert.equal(guestCtx.chat[17].mes, "COOP LINK抬起眼眸，微笑着记下了你们共同的决定。");
    assert.deepEqual(guestCtx.chat[17].extra.panel, { trust: 99 });

    // 确认错误口令客户端只收到无法解密的密文，零明文泄露
    assert.equal(eavesdropLeaks, 0);
    assert.ok(eavesdropDecryptErrors >= 1, `Expected decrypt errors on wrong-key client, got ${eavesdropDecryptErrors}`);

    // 4.5 Phase 2：双人合交 (batch) + 撤回 + 合并触发 + 戳一下 (POKE)
    console.log("  -> 校验 Phase 2：双人合交 (batch)、撤回草稿与催一下 (POKE)...");
    await hostEngine.setMode("batch");
    await waitFor(() => guestEngine.mode === "batch", 5000, "Guest switched to batch mode");

    await guestEngine.sendDraft("我掩护左翼");
    await waitFor(() => hostEngine.batchQueue.size === 1 && guestEngine.getMyDraft()?.text === "我掩护左翼", 5000, "Batch draft queued");
    assert.equal(hostInjectedDrafts.length, 1, "Batch mode must NOT trigger AI immediately");

    await guestEngine.cancelMyDraft();
    await waitFor(() => hostEngine.batchQueue.size === 0 && !guestEngine.getMyDraft(), 5000, "Batch draft cancelled");

    await guestEngine.sendDraft("我负责破门");
    await waitFor(() => hostEngine.batchQueue.size === 1, 5000, "Batch draft re-queued");

    await guestEngine.pokeHost();
    await waitFor(() => hostPokeCount === 1, 5000, "Host received POKE");

    await hostEngine.submitHostBatch("我从正门强攻");
    await waitFor(() => guestCtx.chat.length === 20, 8000, "Batch merged message + AI reply committed");
    assert.equal(hostInjectedDrafts[1], "【船长】我从正门强攻\n【大副】我负责破门");
    assert.equal(guestCtx.chat[18].mes, "【船长】我从正门强攻\n【大副】我负责破门");
    assert.equal(hostEngine.batchQueue.size, 0);

    // 4.6 Phase 2：编辑 (edit) / 切刷 (swipe) / 删除 (delete) 增量同步
    console.log("  -> 校验 Phase 2：MSG_PATCH (edit / swipe / delete) 与扩展状态同步...");
    hostCtx.chat[19].mes = "COOP LINK修改后的剧情台词（已编辑）。";
    hostCtx.chat[19].extra.edited_flag = true;
    hostEvents.emit(eventTypes.MESSAGE_EDITED, 19);
    await waitFor(
      () => guestCtx.chat[19]?.mes === "COOP LINK修改后的剧情台词（已编辑）。" && guestCtx.chat[19]?.extra?.edited_flag === true,
      6000,
      "MSG_PATCH edit synced"
    );

    hostCtx.chat[19].swipe_id = 1;
    hostCtx.chat[19].swipes = ["旧版本", "COOP LINK切刷后的第二条候选回复。"];
    hostCtx.chat[19].mes = "COOP LINK切刷后的第二条候选回复。";
    hostCtx.chat[19].extra.panel = { trust: 120 };
    hostEvents.emit(eventTypes.MESSAGE_SWIPED, 19);
    await waitFor(
      () => guestCtx.chat[19]?.swipe_id === 1 && guestCtx.chat[19]?.extra?.panel?.trust === 120,
      6000,
      "MSG_PATCH swipe synced"
    );

    hostCtx.chat.pop();
    hostEvents.emit(eventTypes.MESSAGE_DELETED, hostCtx.chat.length);
    await waitFor(() => guestCtx.chat.length === 19, 6000, "MSG_PATCH delete synced");

    // 4.7 Phase 2：搭档断线重连 SYNC_DELTA 增量补齐
    console.log("  -> 校验 Phase 2：断线重连 SYNC_DELTA 增量补齐...");
    const reloadsBeforeDelta = guestCtx.reloadedCount;
    guestTransport.disconnect("simulate drop");
    await sleep(200);

    // 搭档离线期间房主产生两条新事件（1 次新增 + 1 次编辑）
    hostCtx.chat.push({ name: "COOP LINK", is_user: false, mes: "搭档离线期间产生的新楼层", extra: { offline_sync: 1 } });
    hostEvents.emit(eventTypes.MESSAGE_RECEIVED, hostCtx.chat.length - 1);
    await sleep(240);
    hostCtx.chat[19].mes = "搭档离线期间新增并被编辑过的楼层";
    hostEvents.emit(eventTypes.MESSAGE_EDITED, 19);
    await sleep(240);

    guestTransport.connect();
    await waitFor(
      () => guestCtx.chat.length === 20 && guestCtx.chat[19]?.mes === "搭档离线期间新增并被编辑过的楼层",
      8000,
      "SYNC_DELTA reconnect catch-up"
    );
    assert.ok(guestCtx.reloadedCount > reloadsBeforeDelta);

    // 4.8 Phase 2：房主入房审批 + 越权踢人拦截 (FORBIDDEN) + 房主一键踢人 (kicked)
    console.log("  -> 校验 Phase 2：房主入房审批、越权拦截与一键踢人...");
    hostEngine.setRequireApproval(true);

    const guest2Ctx = {
      name1: "新人搭档",
      name2: "COOP LINK",
      chat: [],
      chatMetadata: {},
      async saveChat() {},
      async reloadCurrentChat() {},
    };
    let guest2KickedReason = "";
    let guest2ForbiddenError = false;
    let guest2Engine;
    const guest2PeerId = generatePeerId("guest");

    const guest2Transport = new CoopTransport({
      relayUrl: baseHttpUrl,
      roomId,
      key: validKey,
      peerId: guest2PeerId,
      role: "guest",
      onJoined: () => guest2Engine.handleJoined(),
      onPeers: (peers) => guest2Engine.handlePeersChanged(peers),
      onPayload: (payload, from) => guest2Engine.handleIncomingPayload(payload, from),
      onError: (code) => {
        if (code === "FORBIDDEN") guest2ForbiddenError = true;
      },
      onKicked: (reason) => {
        guest2KickedReason = reason;
      },
    });
    guest2Engine = new GuestEngine({
      transport: guest2Transport,
      getContext: () => guest2Ctx,
      getSettings: () => ({ roleName: "机械师" }),
    });

    try {
      guest2Engine.start();
      guest2Transport.connect();

      await waitFor(
        () => guest2Engine.approvalPending === true && hostEngine.pendingGuests.has(guest2PeerId),
        6000,
        "Guest2 waiting for host approval"
      );
      assert.equal(guest2Ctx.chat.length, 0, "Unapproved guest must NOT receive chat history");

      // 测试越权：搭档试图踢房主，Worker 必须直接拦截返回 FORBIDDEN
      guest2Transport.sendKick(hostTransport.peerId, "hijack");
      await waitFor(() => guest2ForbiddenError === true, 4000, "Worker rejected non-host kick with FORBIDDEN");

      // 房主审批同意 -> 新搭档立刻同步全部 20 楼聊天
      await hostEngine.approveGuest(guest2PeerId);
      await waitFor(
        () => guest2Engine.approvalPending === false && guest2Ctx.chat.length === 20,
        8000,
        "Approved guest2 received full sync"
      );

      // 房主一键踢出新人搭档 -> 立刻收到 kicked 并断连
      hostEngine.kickGuest(guest2PeerId, "测试踢人");
      await waitFor(() => guest2KickedReason === "测试踢人", 6000, "Guest2 kicked by host");
    } finally {
      guest2Engine.stop();
      guest2Transport.disconnect("cleanup guest2");
    }

    // 4.9 Phase 3：双方加密私聊（不进剧情）与给 AI 递隐藏小纸条（setExtensionPrompt 注入 + 单轮自动销毁）
    console.log("  -> 校验 Phase 3：双方加密私聊与给 AI 递隐藏小纸条...");
    const chatLenBeforePm = hostCtx.chat.length;
    await guestEngine.sendPrivateMessage("悄悄商量一下，下幕我们直接反水吧？");
    await waitFor(() => hostEngine.privateChat.length === 1, 5000, "Host received private chat");
    assert.equal(hostEngine.privateChat[0].text, "悄悄商量一下，下幕我们直接反水吧？");
    assert.equal(hostCtx.chat.length, chatLenBeforePm, "Private chat must never pollute story chat");

    await hostEngine.sendPrivateMessage("成交，我这就递张纸条给 AI 埋伏笔！");
    await waitFor(() => guestEngine.privateChat.length === 2, 5000, "Guest received host private reply");
    assert.equal(guestEngine.privateChat[1].text, "成交，我这就递张纸条给 AI 埋伏笔！");

    await guestEngine.sendWhisperNote("让 NPC 突然听见门外传来脚步声", false);
    await waitFor(
      () => hostEngine.whispers.length === 1 && (extensionPrompts.get("st_coop_whisper") || "").includes("脚步声"),
      5000,
      "Host injected guest once-whisper into setExtensionPrompt"
    );

    await hostEngine.addWhisperNote("保持冷峻悬疑氛围", true);
    await waitFor(() => guestEngine.whisperSummary.length === 2, 5000, "Guest received whisper summary count");
    assert.equal(guestEngine.whisperSummary[1].text, undefined, "Whisper summary must not leak plaintext to guests");

    // 触发一次 GENERATION_ENDED：仅下轮生效的小纸条必须自动销毁，持续小纸条保留
    hostEvents.emit(eventTypes.GENERATION_ENDED);
    await waitFor(() => hostEngine.whispers.length === 1 && hostEngine.whispers[0].sticky === true, 4000, "Once-whisper auto-consumed");
    assert.ok(!(extensionPrompts.get("st_coop_whisper") || "").includes("脚步声"));
    assert.ok((extensionPrompts.get("st_coop_whisper") || "").includes("悬疑氛围"));

    await hostEngine.clearWhispers(null);
    assert.equal(extensionPrompts.get("st_coop_whisper"), "");

    // 4.10 v0.4.1：提取人物角色板同步与搭档端到端认领角色（ROLE_BOARD / ROLE_CLAIM）
    console.log("  -> 校验 v0.4.1：提取人物角色板与搭档加密认领同步...");
    await hostEngine.setRoleBoard(
      {
        fingerprint: "card_fp_1",
        analyzedBy: "ai",
        roles: [
          { id: "r1", name: "船长", summary: "指挥官", tone: "沉稳", secret: "密令", goal: "查清内鬼" },
          { id: "r2", name: "大副", summary: "操舵手", tone: "机敏", secret: "见过暗门", goal: "试探船长" },
        ],
        claims: { host: { roleId: "r1", roleName: "船长", playerLabel: "船长" } },
        strippedNotes: "无前端脚本残留",
        injectEnabled: true,
        useCleanProfile: false,
      },
      true
    );
    await waitFor(
      () => guestEngine.roleBoard && guestEngine.roleBoard.roles?.length === 2,
      5000,
      "Guest received E2EE ROLE_BOARD"
    );
    await guestEngine.claimRole("r2");
    await waitFor(
      () =>
        hostEngine.roleBoard?.claims?.[guestTransport.peerId]?.roleId === "r2" &&
        guestEngine.roleBoard?.claims?.[guestTransport.peerId]?.roleId === "r2",
      5000,
      "Host & Guest synced ROLE_CLAIM"
    );
  } finally {
    hostEngine.stop();
    guestEngine.stop();
    hostTransport.disconnect("test done");
    guestTransport.disconnect("test done");
    badTransport.disconnect("test done");
  }
}

async function main() {
  await runUnitTests();
  const liveUrl = process.env.LIVE_RELAY_URL;
  if (liveUrl) {
    await runLiveRelayTests(liveUrl.replace(/\/+$/, ""));
  } else {
    console.log("[4/4] 跳过实时 Worker 联调（未设置 LIVE_RELAY_URL）。");
  }
  console.log("✅ 全部校验通过！");
}

main().catch((err) => {
  console.error("❌ 校验失败：", err);
  process.exit(1);
});
