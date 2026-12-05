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

  await runHostHardeningTests();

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
    // 搭档只处理服务器 peer_list 里 role=host 的那个 peerId 发来的包
    transport: { peers: [{ peerId: "h_unit", role: "host" }], async sendEncrypted() {} },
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

  await runGuestHardeningTests();
}

// 房主引擎加固：搭档文字中和 / busy 不被斜杠命令卡死 / 小纸条挂对事件 / 删楼定位 / 踢人 / 角色秘密裁剪 / chat_metadata 白名单
async function runHostHardeningTests() {
  console.log("  -> 校验房主引擎加固（搭档文字中和、busy、小纸条、删楼、踢人、角色秘密、chat_metadata 白名单）...");
  const { extractSafeChatMetadata } = await import("../src/protocol.js");

  const et = {
    GENERATION_STARTED: "generation_started",
    GENERATION_AFTER_COMMANDS: "GENERATION_AFTER_COMMANDS",
    GENERATION_ENDED: "generation_ended",
    GENERATION_STOPPED: "generation_stopped",
    STREAM_TOKEN_RECEIVED: "stream_token_received",
    MESSAGE_SENT: "message_sent",
    MESSAGE_RECEIVED: "message_received",
    CHARACTER_MESSAGE_RENDERED: "character_message_rendered",
    MESSAGE_EDITED: "message_edited",
    MESSAGE_UPDATED: "message_updated",
    MESSAGE_SWIPED: "message_swiped",
    MESSAGE_SWIPE_DELETED: "message_swipe_deleted",
    MESSAGE_DELETED: "message_deleted",
    CHAT_CHANGED: "chat_id_changed",
  };
  const events = new EventEmitter();
  const extPrompts = {};
  const makeChat = (n, tag = "m") =>
    Array.from({ length: n }, (_, i) => ({ name: i % 2 ? "房主" : "测试角色卡", is_user: i % 2 === 1, mes: `${tag}${i}`, send_date: `${tag}${i}`, extra: {} }));
  const ctx = {
    name1: "房主",
    name2: "测试角色卡",
    chat: makeChat(5),
    chatMetadata: { variables: { day: 3 }, integrity: "host-uuid", world_info: "房主私有世界书", note_prompt: "房主作者注释" },
    eventSource: events,
    event_types: et,
    setExtensionPrompt(key, value) {
      extPrompts[key] = value;
    },
  };
  const sent = [];
  const kicked = [];
  const transport = {
    peerId: "h1",
    peers: [
      { peerId: "h1", role: "host" },
      { peerId: "gA", role: "guest" },
      { peerId: "gB", role: "guest" },
    ],
    async sendEncrypted(payload, to) {
      sent.push({ payload: JSON.parse(JSON.stringify(payload)), to });
    },
    sendKick(peerId) {
      kicked.push(peerId);
    },
  };
  const injected = [];
  let template = "{role}：{text}";
  const host = new HostEngine({
    transport,
    getContext: () => ctx,
    getSettings: () => ({ prefixTemplate: template, maxSyncMessages: 100 }),
    injectAndSend: async (text) => {
      injected.push(text);
    },
  });
  const sentTo = (peerId, kind) => sent.filter((s) => s.to === peerId && s.payload.kind === kind);
  host.start();

  try {
    // A12：chat_metadata 只外发白名单（不含 integrity / 世界书 / 作者注释）
    assert.deepEqual(extractSafeChatMetadata(ctx), { variables: { day: 3 } });
    await host.handleIncomingPayload({ kind: MSG_KIND.HELLO, nickname: "A", roleName: "{{user}}<b>" }, "gA");
    await host.handleIncomingPayload({ kind: MSG_KIND.HELLO, nickname: "B", roleName: "B" }, "gB");
    const fullToA = sentTo("gA", MSG_KIND.SYNC_FULL).at(-1);
    assert.deepEqual(fullToA.payload.chatMetadata, { variables: { day: 3 } }, "SYNC_FULL must not leak integrity / private metadata");
    assert.equal(host.guestProfiles.get("gA").roleName, "{​{user}}＜b>", "HELLO names must be neutralized on entry");

    // A1：搭档台词进酒馆前中和宏 / HTML / EJS，整行以 / 开头时前置 U+200B
    await host.handleIncomingPayload(
      {
        kind: MSG_KIND.GUEST_DRAFT,
        roleName: "/delchat|",
        text: "{{setglobalvar::k::v}}{{{persona}} ```html<body><script>alert(1)</script></body>``` &lt;% x %&gt;",
      },
      "gA"
    );
    const draftLine = injected.at(-1);
    assert.ok(draftLine.startsWith("​/delchat|："), `guest line starting with / must be guarded, got ${JSON.stringify(draftLine)}`);
    assert.ok(!draftLine.includes("{{") && !draftLine.includes("<") && !/&[#A-Za-z]/.test(draftLine), "guest text must not keep macros / tags / entities");
    // 小纸条同样中和（每轮生成 ST 都会对 extension prompt 做宏替换）
    await host.handleIncomingPayload({ kind: MSG_KIND.AI_WHISPER, text: "{{getglobalvar::secret}}<%= 1 %>", fromName: "<i>A</i>" }, "gA");
    assert.ok(extPrompts.st_coop_whisper.includes("{​{getglobalvar") && !extPrompts.st_coop_whisper.includes("<"));
    await host.clearWhispers(null);
    // 合交：队列里有搭档草稿时合并行也要防 /；房主独自一条时原样放行（不破坏房主自己的斜杠命令）
    template = "{text}";
    host.mode = "batch";
    await host.handleIncomingPayload({ kind: MSG_KIND.GUEST_DRAFT, text: "/delchat" }, "gB");
    assert.equal(await host.flushBatchWithoutHost(), true);
    assert.equal(injected.at(-1), "​/delchat");
    assert.equal(await host.submitHostBatch("/echo 房主自己的命令"), true);
    assert.equal(injected.at(-1), "/echo 房主自己的命令");
    host.mode = "alt";
    template = "{role}：{text}";

    // A2：ST 拦截斜杠命令时只发 GENERATION_STARTED、不发 AFTER_COMMANDS / ENDED → busy 不能被锁住
    events.emit(et.GENERATION_STARTED, "normal", {}, false);
    assert.equal(host.busy, false, "GENERATION_STARTED alone (slash command) must NOT lock busy");
    const injectedBefore = injected.length;
    await host.handleIncomingPayload({ kind: MSG_KIND.GUEST_DRAFT, text: "继续前进" }, "gB");
    assert.equal(injected.length, injectedBefore + 1, "guest draft must be accepted after a slash command");
    events.emit(et.GENERATION_AFTER_COMMANDS, "quiet", {}, false);
    assert.equal(host.busy, false, "quiet AFTER_COMMANDS must NOT lock busy");
    events.emit(et.GENERATION_AFTER_COMMANDS, "normal", {}, false);
    assert.equal(host.busy, true, "real generation (AFTER_COMMANDS) locks busy");
    events.emit(et.GENERATION_ENDED, ctx.chat.length);
    assert.equal(host.busy, false);

    // A10：代拟的流式 token 不推给搭档
    sent.length = 0;
    events.emit(et.GENERATION_STARTED, "impersonate", {}, false);
    events.emit(et.STREAM_TOKEN_RECEIVED, "代拟的房主台词");
    await sleep(20);
    assert.equal(sent.filter((s) => s.payload.kind === MSG_KIND.STREAM_CHUNK).length, 0, "impersonate stream must not be forwarded");

    // A3：静默生成 / API 报错触发的 GENERATION_ENDED 不能销毁单轮小纸条；clearChat 后 CHAT_CHANGED 要重新挂上
    await host.handleIncomingPayload({ kind: MSG_KIND.AI_WHISPER, text: "让雨停下", sticky: false }, "gA");
    events.emit(et.GENERATION_STARTED, "quiet", {}, false);
    events.emit(et.GENERATION_AFTER_COMMANDS, "quiet", {}, false);
    events.emit(et.GENERATION_ENDED, ctx.chat.length);
    events.emit(et.GENERATION_ENDED, ctx.chat.length);
    assert.equal(host.whispers.length, 1, "quiet generation / bare GENERATION_ENDED must NOT consume once-whisper");
    delete extPrompts.st_coop_whisper; // clearChat(): extension_prompts = {}
    events.emit(et.CHAT_CHANGED, "chat-2");
    assert.ok((extPrompts.st_coop_whisper || "").includes("让雨停下"), "whisper must be re-applied after CHAT_CHANGED");
    await sleep(260);
    events.emit(et.GENERATION_STARTED, "normal", {}, false);
    events.emit(et.GENERATION_AFTER_COMMANDS, "normal", {}, false);
    events.emit(et.MESSAGE_RECEIVED, 0, "first_message");
    assert.equal(host.whispers.length, 1, "first_message must NOT consume once-whisper");
    events.emit(et.MESSAGE_RECEIVED, ctx.chat.length - 1, "normal");
    assert.equal(host.whispers.length, 0, "AI reply after armed generation consumes once-whisper");
    assert.equal(extPrompts.st_coop_whisper, "");
    events.emit(et.GENERATION_ENDED, ctx.chat.length);

    // A4：CHAT_CHANGED 清掉旧聊天的待发落盘计时器（不能拿旧下标读新聊天的楼层）
    await sleep(200);
    sent.length = 0;
    events.emit(et.MESSAGE_RECEIVED, 4, "normal");
    events.emit(et.CHAT_CHANGED, "chat-3");
    ctx.chat = makeChat(6, "n");
    await sleep(300);
    assert.equal(sent.filter((s) => s.payload.kind === MSG_KIND.MSG_COMMIT).length, 0, "stale commit timer must be cleared on CHAT_CHANGED");

    // A6：删楼只靠影子签名定位；影子过期时走全量同步而不是猜成“删最后一楼”
    host.refreshShadowSigs();
    sent.length = 0;
    ctx.chat.splice(2, 1);
    events.emit(et.MESSAGE_DELETED, ctx.chat.length);
    const delPatch = sent.find((s) => s.payload.kind === MSG_KIND.MSG_PATCH && s.payload.op === "delete");
    assert.ok(delPatch && delPatch.payload.msgIdx === 2 && delPatch.payload.deleteCount === 1, "fresh shadow: DELETE patch at idx 2");
    sent.length = 0;
    ctx.chat[0] = { ...ctx.chat[0], mes: "影子里没记录的改动" };
    ctx.chat.splice(2, 1);
    events.emit(et.MESSAGE_DELETED, ctx.chat.length);
    assert.ok(!sent.some((s) => s.payload.kind === MSG_KIND.MSG_PATCH), "stale shadow must NOT guess a delete index");
    assert.ok(sent.some((s) => s.payload.kind === MSG_KIND.SYNC_FULL), "stale shadow falls back to SYNC_FULL");
    assert.equal(host.revLog.length, 0);
    // A5：旧版 ST 的 MESSAGE_EDITED 传字符串下标
    sent.length = 0;
    ctx.chat[1] = { ...ctx.chat[1], mes: "编辑过的第 1 楼" };
    events.emit(et.MESSAGE_EDITED, "1");
    await sleep(200);
    const editPatch = sent.find((s) => s.payload.kind === MSG_KIND.MSG_PATCH);
    assert.ok(editPatch && editPatch.payload.op === "edit" && editPatch.payload.msgIdx === 1, "string mesid edit must patch floor 1");
    // 编辑时别的楼也变了 → 全量同步；删候选（MESSAGE_SWIPE_DELETED）按切刷补丁同步
    sent.length = 0;
    ctx.chat[0] = { ...ctx.chat[0], mes: "又一处影子外改动" };
    ctx.chat[2] = { ...ctx.chat[2], mes: "第 2 楼编辑" };
    events.emit(et.MESSAGE_UPDATED, 2);
    await sleep(200);
    assert.ok(!sent.some((s) => s.payload.kind === MSG_KIND.MSG_PATCH) && sent.some((s) => s.payload.kind === MSG_KIND.SYNC_FULL));
    sent.length = 0;
    ctx.chat[1] = { ...ctx.chat[1], mes: "删掉一个候选后", swipes: ["删掉一个候选后"], swipe_id: 0 };
    events.emit(et.MESSAGE_SWIPE_DELETED, { messageId: 1, swipeId: 1, newSwipeId: 0 });
    await sleep(200);
    assert.ok(sent.some((s) => s.payload.kind === MSG_KIND.MSG_PATCH && s.payload.op === "swipe" && s.payload.msgIdx === 1));

    // A11：角色秘密 / 目标只发给认领者本人
    sent.length = 0;
    await host.setRoleBoard({
      roles: [
        { id: "r1", name: "船长", secret: "密令", goal: "查清内鬼" },
        { id: "r2", name: "大副", secret: "见过暗门", goal: "试探船长" },
      ],
      claims: { host: { roleId: "r1", roleName: "船长", playerLabel: "房主" }, gA: { roleId: "r2", roleName: "大副", playerLabel: "A" } },
    });
    const boardA = sentTo("gA", MSG_KIND.ROLE_BOARD).at(-1)?.payload.roleBoard;
    const boardB = sentTo("gB", MSG_KIND.ROLE_BOARD).at(-1)?.payload.roleBoard;
    assert.equal(sent.filter((s) => s.to === "all" && s.payload.kind === MSG_KIND.ROLE_BOARD).length, 0, "ROLE_BOARD must not be broadcast whole");
    assert.equal(boardA.roles[1].secret, "见过暗门");
    assert.equal(boardA.roles[0].secret, "", "host's role secret must not reach guests");
    assert.ok(boardB.roles.every((r) => r.secret === "" && r.goal === ""), "unclaimed guest sees no secrets");
    assert.equal(host.roleBoard.roles[0].secret, "密令", "host keeps the full board");
    await host.handleIncomingPayload({ kind: MSG_KIND.HELLO, nickname: "B", roleName: "B" }, "gB");
    assert.equal(sentTo("gB", MSG_KIND.WELCOME).at(-1).payload.roleBoard.roles[1].secret, "", "WELCOME board is trimmed too");

    // A8：踢人后同一 peerId 重连被拒；审批原本关闭时自动打开，其他在场搭档保持已批准；释放被踢者认领的角色
    assert.equal(host.requireApproval, false);
    sent.length = 0;
    host.kickGuest("gA");
    assert.deepEqual(kicked, ["gA"]);
    assert.equal(host.requireApproval, true, "kick must turn approval on");
    assert.equal(host.isPeerApproved("gA"), false);
    assert.equal(host.isPeerApproved("gB"), true, "other present guests stay approved");
    assert.equal(host.roleBoard.claims.gA, undefined, "kicked guest's role claim released");
    await sleep(20);
    assert.equal(sentTo("gA", MSG_KIND.ROLE_BOARD).length, 0);
    await host.handleIncomingPayload({ kind: MSG_KIND.HELLO, nickname: "A", roleName: "A" }, "gA");
    assert.equal(sentTo("gA", MSG_KIND.ACCESS_DENIED).length, 1, "kicked peer re-HELLO must be denied");
    assert.equal(sentTo("gA", MSG_KIND.SYNC_FULL).length + sentTo("gA", MSG_KIND.WELCOME).length, 0, "kicked peer gets no sync");
    assert.equal(host.pendingGuests.has("gA"), false);

    // A7：ST 停止键可见（后台静默生成）时不注入、不丢合交草稿
    const stopEl = { style: { display: "flex" } };
    globalThis.document = {
      getElementById: (id) => (id === "mes_stop" ? stopEl : null),
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      sent.length = 0;
      const before = injected.length;
      await host.handleIncomingPayload({ kind: MSG_KIND.GUEST_DRAFT, text: "趁静默生成插话" }, "gB");
      assert.equal(injected.length, before, "must not inject while #mes_stop is visible");
      assert.equal(sentTo("gB", MSG_KIND.ERROR_NOTICE).at(-1)?.payload.code, "INJECT_FAILED");
      host.mode = "batch";
      await host.handleIncomingPayload({ kind: MSG_KIND.GUEST_DRAFT, text: "合交草稿" }, "gB");
      assert.equal(await host.submitHostBatch("房主台词"), false);
      assert.equal(host.batchQueue.size, 1, "refused batch submit must keep guest drafts");
      stopEl.style.display = "none";
      assert.equal(await host.submitHostBatch("房主台词"), true);
      assert.equal(host.batchQueue.size, 0);
    } finally {
      delete globalThis.document;
    }
  } finally {
    host.stop();
  }
}

// 模拟 ST 的多份聊天文件：getContext() 每次返回新对象（chatMetadata 是当时的快照，和 ST 一样），
// /newchat 换新 chat_metadata 对象，saveChat 校验 integrity，reloadCurrentChat 重新读文件并触发 CHAT_CHANGED
function makeFakeSillyTavern(name2) {
  const eventSource = new EventEmitter();
  const event_types = { CHAT_CHANGED: "CHAT_CHANGED" };
  const st = { currentId: "mine", name2, newChatCount: 0 };
  const files = {
    mine: {
      meta: { integrity: "mine-uuid", world_info: "我的世界书" },
      messages: ["我自己的长篇旧档 #1", "#2", "#3"].map((mes) => ({ name: name2, is_user: false, mes })),
    },
  };
  const chat = files.mine.messages.map((m) => ({ ...m }));
  let chatMetadata = { ...files.mine.meta };
  const loadChat = (id) => {
    st.currentId = id;
    chat.splice(0, chat.length, ...files[id].messages.map((m) => ({ ...m })));
    chatMetadata = { ...files[id].meta };
    eventSource.emit(event_types.CHAT_CHANGED, id);
  };
  const getContext = () => ({
    name2: st.name2,
    chat,
    chatMetadata,
    eventSource,
    event_types,
    getCurrentChatId: () => st.currentId,
    async executeSlashCommandsWithOptions(text) {
      assert.equal(text, "/newchat");
      st.newChatCount += 1;
      const id = `coop-${st.newChatCount}`;
      files[id] = { meta: { integrity: `${id}-uuid` }, messages: [{ name: st.name2, is_user: false, mes: "开场白" }] };
      loadChat(id);
      return {};
    },
    async saveChat() {
      const file = files[st.currentId];
      assert.equal(chatMetadata.integrity, file.meta.integrity, "guest must never overwrite chat_metadata.integrity");
      file.meta = { ...chatMetadata };
      file.messages = chat.map((m) => ({ ...m }));
    },
    async reloadCurrentChat() {
      loadChat(st.currentId);
    },
  });
  return { st, files, loadChat, getContext };
}

// 搭档引擎加固：chat_metadata 白名单 / 联机专用聊天 / 只认房主 / 收包串行 / 本地生成拦截 / 分片上限
async function runGuestHardeningTests() {
  console.log("  -> 校验搭档引擎加固（chat_metadata 白名单、联机专用聊天、只认房主、收包串行、本地生成拦截、分片上限）...");
  const fullSync = (rev, characterName, texts, chatMetadata = {}) => ({
    kind: MSG_KIND.SYNC_FULL,
    rev,
    characterName,
    startIdx: 0,
    messages: texts.map((mes, i) => ({ name: i % 2 ? "房主" : characterName, is_user: i % 2 === 1, mes })),
    chatMetadata,
  });

  // B1：只合并 variables；integrity / world_info 不动；__proto__ 不污染原型
  {
    const ctx = {
      name2: "卡A",
      chat: [],
      chatMetadata: { integrity: "GUEST-uuid", world_info: "我的世界书" },
      async saveChat() {},
      async reloadCurrentChat() {},
    };
    const engine = new GuestEngine({
      transport: { peers: [{ peerId: "h1", role: "host" }], async sendEncrypted() {} },
      getContext: () => ctx,
      getSettings: () => ({}),
    });
    engine.start();
    const evilMeta = JSON.parse(
      '{"integrity":"HOST-uuid","world_info":"房主世界书","persona":"x","variables":{"hp":1,"__proto__":{"polluted":1}},"__proto__":{"polluted":true}}'
    );
    await engine.handleIncomingPayload(fullSync(1, "卡A", ["开场"], evilMeta), "h1");
    assert.equal(ctx.chatMetadata.integrity, "GUEST-uuid", "B1: integrity must stay guest's own");
    assert.equal(ctx.chatMetadata.world_info, "我的世界书", "B1: world_info must not be overwritten");
    assert.equal(ctx.chatMetadata.persona, undefined);
    assert.deepEqual(ctx.chatMetadata.variables, { hp: 1 });
    assert.equal(Object.getPrototypeOf(ctx.chatMetadata), Object.prototype, "B1: prototype must not be replaced");
    assert.equal(Object.getPrototypeOf(ctx.chatMetadata.variables), Object.prototype);
    assert.equal({}.polluted, undefined);
    engine.stop();
  }

  // B3：多人房里别的搭档发 WELCOME / SYNC_FULL 一律丢弃，hostPeerId 只认 peer_list
  {
    const sent = [];
    const ctx = { name2: "卡A", chat: [], chatMetadata: {}, async saveChat() {}, async reloadCurrentChat() {} };
    const transport = {
      peerId: "g_me",
      peers: [
        { peerId: "h_real", role: "host" },
        { peerId: "g_me", role: "guest" },
        { peerId: "g_evil", role: "guest" },
      ],
      async sendEncrypted(payload, to) {
        sent.push({ kind: payload.kind, to });
      },
    };
    const engine = new GuestEngine({ transport, getContext: () => ctx, getSettings: () => ({}) });
    engine.start();
    engine.handlePeersChanged(transport.peers);
    await engine.handleIncomingPayload({ kind: MSG_KIND.WELCOME, hostName: "冒充者", mode: "alt" }, "g_evil");
    await engine.handleIncomingPayload(fullSync(9, "卡A", ["伪造剧情"]), "g_evil");
    assert.equal(engine.hostPeerId, "h_real", "B3: WELCOME from another guest must not hijack hostPeerId");
    assert.notEqual(engine.hostName, "冒充者");
    assert.equal(ctx.chat.length, 0, "B3: SYNC_FULL from another guest must be ignored");
    sent.length = 0;
    await engine.sendDraft("我的台词");
    assert.deepEqual(sent, [{ kind: MSG_KIND.GUEST_DRAFT, to: "h_real" }]);
    await engine.handleIncomingPayload(fullSync(9, "卡A", ["真剧情"]), "h_real");
    assert.equal(ctx.chat[0]?.mes, "真剧情");
    engine.stop();
  }

  // B2：搭档自己的聊天绝不被覆盖——首次同步新开专用聊天；切走暂停写入；切回自动要全量；卡不一致不写；刷新可复用
  const sessionStore = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
    setItem: (k, v) => sessionStore.set(k, String(v)),
    removeItem: (k) => sessionStore.delete(k),
  };
  try {
    const fake = makeFakeSillyTavern("测试角色卡");
    const sent = [];
    const transport = {
      roomId: "room-A",
      peerId: "g_me",
      peers: [{ peerId: "h_real", role: "host" }, { peerId: "g_me", role: "guest" }],
      async sendEncrypted(payload, to) {
        sent.push({ payload, to });
      },
    };
    const engine = new GuestEngine({ transport, getContext: fake.getContext, getSettings: () => ({}) });
    engine.start();
    engine.handlePeersChanged(transport.peers);

    await engine.handleIncomingPayload(
      fullSync(3, "测试角色卡", ["h1", "h2"], { integrity: "HOST-uuid", variables: { day: 7 } }),
      "h_real"
    );
    assert.equal(fake.st.newChatCount, 1, "B2: first SYNC_FULL must open a dedicated chat via /newchat");
    assert.equal(fake.st.currentId, "coop-1");
    assert.equal(engine.boundChatId, "coop-1");
    assert.equal(fake.files.mine.messages.length, 3, "B2: guest's own chat must stay untouched");
    assert.deepEqual(fake.files["coop-1"].messages.map((m) => m.mes), ["h1", "h2"]);
    assert.deepEqual(fake.files["coop-1"].meta.variables, { day: 7 }, "variables must land in the NEW chat's metadata");
    assert.equal(fake.files["coop-1"].meta.integrity, "coop-1-uuid");
    assert.equal(engine.lastRev, 3);

    // 搭档切去看自己的旧档：暂停写入，MSG_COMMIT / MSG_PATCH 都不能落到旧档
    fake.loadChat("mine");
    assert.equal(engine.chatPaused, true);
    await engine.handleIncomingPayload(
      { kind: MSG_KIND.MSG_COMMIT, rev: 4, msgIdx: 2, message: { name: "测试角色卡", is_user: false, mes: "h3" } },
      "h_real"
    );
    await engine.handleIncomingPayload(
      { kind: MSG_KIND.MSG_PATCH, op: "edit", rev: 5, msgIdx: 0, message: { name: "测试角色卡", is_user: false, mes: "改写" } },
      "h_real"
    );
    assert.deepEqual(fake.files.mine.messages.map((m) => m.mes), ["我自己的长篇旧档 #1", "#2", "#3"], "B2: paused writes must not touch other chats");
    assert.equal(engine.lastRev, 3, "skipped packets must not advance lastRev");

    // 切回专用聊天：自动发 forceFull 的 HELLO
    sent.length = 0;
    fake.loadChat("coop-1");
    assert.equal(engine.chatPaused, false);
    const hello = sent.find((s) => s.payload.kind === MSG_KIND.HELLO);
    assert.ok(hello && hello.to === "h_real" && hello.payload.forceFull === true && hello.payload.localRev === 0, "B2: switching back must request a full resync");
    await engine.handleIncomingPayload(fullSync(5, "测试角色卡", ["h1", "h2", "h3"], { variables: { day: 8 } }), "h_real");
    assert.equal(fake.st.newChatCount, 1);
    assert.deepEqual(fake.files["coop-1"].messages.map((m) => m.mes), ["h1", "h2", "h3"]);
    engine.stop();

    // 刷新页面后重进同一房间：当前开着的就是上次的专用聊天 → 复用，不再 /newchat
    const engine2 = new GuestEngine({ transport, getContext: fake.getContext, getSettings: () => ({}) });
    engine2.start();
    engine2.handlePeersChanged(transport.peers);
    await engine2.handleIncomingPayload(fullSync(6, "测试角色卡", ["h1", "h2", "h3", "h4"]), "h_real");
    assert.equal(fake.st.newChatCount, 1, "B2: same room after refresh must reuse the dedicated chat");
    assert.equal(fake.files["coop-1"].messages.length, 4);

    // 房主中途换卡：新卡剧情不能写进旧卡的专用聊天
    await engine2.handleIncomingPayload(fullSync(7, "另一张卡", ["新卡开场"]), "h_real");
    assert.equal(fake.files["coop-1"].messages.length, 4, "B2: host switching card must not write into old card's chat");
    assert.equal(engine2.boundChatId, null);
    engine2.stop();

    // 搭档开着别的卡进房：不写入；切到同一张卡后自动要全量，再新开专用聊天
    const fakeB = makeFakeSillyTavern("别的卡");
    const sentB = [];
    const transportB = { ...transport, roomId: "room-B", async sendEncrypted(payload, to) { sentB.push({ payload, to }); } };
    const engine3 = new GuestEngine({ transport: transportB, getContext: fakeB.getContext, getSettings: () => ({}) });
    engine3.start();
    engine3.handlePeersChanged(transportB.peers);
    await engine3.handleIncomingPayload(fullSync(2, "测试角色卡", ["h1"]), "h_real");
    assert.equal(fakeB.st.newChatCount, 0, "B2: character mismatch must not open/write any chat");
    assert.equal(fakeB.files.mine.messages.length, 3);
    assert.equal(engine3.characterMismatch, true);
    sentB.length = 0;
    fakeB.st.name2 = "测试角色卡";
    fakeB.loadChat("mine");
    assert.ok(sentB.some((s) => s.payload.kind === MSG_KIND.HELLO && s.payload.forceFull === true), "B2: switching to the right card must auto-request a full resync");
    await engine3.handleIncomingPayload(fullSync(2, "测试角色卡", ["h1"]), "h_real");
    assert.equal(fakeB.st.newChatCount, 1);
    assert.equal(fakeB.files.mine.messages.length, 3);
    assert.deepEqual(fakeB.files["coop-1"].messages.map((m) => m.mes), ["h1"]);
    engine3.stop();
    assert.equal(fakeB.getContext().eventSource.listenerCount("CHAT_CHANGED"), 0, "stop() must remove CHAT_CHANGED listener");
  } finally {
    delete globalThis.sessionStorage;
  }

  // B4：两个同步包相隔 10ms 到达（不 await，和 index.js 一样），ST reloadCurrentChat 忙时直接返回
  {
    const file = { messages: [] };
    let isChatSaving = false;
    let mutexBusy = false;
    const chat = [];
    const ctx = {
      name2: "C",
      chat,
      chatMetadata: {},
      async saveChat() {
        while (isChatSaving) await sleep(100);
        isChatSaving = true;
        const snap = chat.map((m) => ({ ...m }));
        await sleep(30);
        file.messages = snap;
        isChatSaving = false;
      },
      async reloadCurrentChat() {
        if (mutexBusy) return;
        mutexBusy = true;
        try {
          chat.length = 0;
          await sleep(95);
          chat.splice(0, chat.length, ...file.messages.map((m) => ({ ...m })));
        } finally {
          mutexBusy = false;
        }
      },
    };
    let resyncRequested = 0;
    const engine = new GuestEngine({
      transport: { peers: [{ peerId: "h1", role: "host" }], async sendEncrypted(p) { if (p.kind === MSG_KIND.HELLO) resyncRequested += 1; } },
      getContext: () => ctx,
      getSettings: () => ({}),
    });
    engine.start();
    const base = [0, 1, 2, 3].map((i) => ({ name: "C", is_user: false, mes: `m${i}`, swipes: [`m${i}`], swipe_id: 0 }));
    await engine.handleIncomingPayload({ kind: MSG_KIND.SYNC_FULL, rev: 1, characterName: "C", startIdx: 0, messages: base, chatMetadata: {} }, "h1");
    const sw = (id) => ({ name: "C", is_user: false, mes: `m3-s${id}`, swipes: ["m3", "m3-s1", "m3-s2"], swipe_id: id });
    const p1 = engine.handleIncomingPayload({ kind: MSG_KIND.MSG_PATCH, op: "swipe", msgIdx: 3, rev: 2, message: sw(1), chatMetadata: {} }, "h1");
    await sleep(10);
    const p2 = engine.handleIncomingPayload({ kind: MSG_KIND.MSG_PATCH, op: "swipe", msgIdx: 3, rev: 3, message: sw(2), chatMetadata: {} }, "h1");
    await Promise.all([p1, p2]);
    assert.equal(chat.length, 4, "B4: in-memory chat must not be emptied by overlapping syncs");
    assert.equal(file.messages.length, 4, "B4: saved chat must not be emptied by overlapping syncs");
    assert.equal(chat[3].mes, "m3-s2");
    assert.equal(file.messages[3].mes, "m3-s2");
    assert.equal(engine.lastRev, 3);
    assert.equal(resyncRequested, 0);
    // rev 只增不减
    await engine.handleIncomingPayload({ kind: MSG_KIND.SYNC_UP_TO_DATE, rev: 2, characterName: "C" }, "h1");
    assert.equal(engine.lastRev, 3, "B4: lastRev must never go backwards");
    engine.stop();
  }

  // B5 / B6：回车发送设置、重新生成 / 继续 / overswipe 拦截
  {
    const ctx = {
      name2: "C",
      chat: [{ name: "C", is_user: false, mes: "a", swipes: ["a", "b"], swipe_id: 0 }],
      chatMetadata: {},
      sendOnEnter: false,
      shouldSendOnEnter() {
        return this.sendOnEnter;
      },
    };
    const engine = new GuestEngine({
      transport: { peers: [{ peerId: "h1", role: "host" }], async sendEncrypted() {} },
      getContext: () => ctx,
      getSettings: () => ({}),
    });
    engine.start();
    const fakeEvent = (fields) => {
      const ev = { prevented: false, stopped: false, ...fields };
      ev.preventDefault = () => { ev.prevented = true; };
      ev.stopPropagation = () => { ev.stopped = true; };
      ev.stopImmediatePropagation = () => { ev.stopped = true; };
      return ev;
    };
    const enter = fakeEvent({ key: "Enter", target: { id: "send_textarea" } });
    engine.handleDocumentKeydownCapture(enter);
    assert.equal(enter.prevented, false, "B6: Enter must insert a newline when ST send-on-enter is off");
    ctx.sendOnEnter = true;
    const enter2 = fakeEvent({ key: "Enter", target: { id: "send_textarea" } });
    engine.handleDocumentKeydownCapture(enter2);
    assert.equal(enter2.prevented, true, "Enter must be intercepted when ST send-on-enter is on");

    const regen = fakeEvent({ type: "click", target: { closest: (sel) => (sel.includes("#option_regenerate") ? {} : null) } });
    engine.handleDocumentClickCapture(regen);
    assert.equal(regen.prevented && regen.stopped, true, "B5: regenerate must be blocked for guests");

    const swipeEl = { closest: (sel) => (sel === ".swipe_right" ? swipeEl : null) };
    const browse = fakeEvent({ type: "click", target: swipeEl });
    engine.handleDocumentClickCapture(browse);
    assert.equal(browse.prevented, false, "B5: browsing an existing swipe must be allowed");
    ctx.chat[0].swipe_id = 1;
    const overswipe = fakeEvent({ type: "click", target: swipeEl });
    engine.handleDocumentClickCapture(overswipe);
    assert.equal(overswipe.prevented, true, "B5: overswipe on the last message must be blocked");
    engine.stop();
  }

  // B7：分片重组上限
  {
    const tr = new CoopTransport({ relayUrl: "ws://127.0.0.1:1", roomId: "x".repeat(8), key: null, peerId: "h", role: "host" });
    assert.equal(tr.receiveChunk("g", { id: "big", idx: 0, total: 2, data: "x".repeat(44 * 1024 + 1) }), null);
    assert.equal(tr.chunkBuffers.size, 0, "B7: oversized piece must be dropped without buffering");
    tr.receiveChunk("g", { id: "c1", idx: 0, total: 2, data: '{"a":' });
    assert.equal(tr.receiveChunk("g", { id: "c1", idx: 200, total: 256, data: "1}" }), null);
    assert.equal(tr.chunkBuffers.get("g:c1").received, 1, "B7: total mismatching the first piece must be dropped");
    for (let i = 0; i < 40; i++) tr.receiveChunk("g", { id: `leak${i}`, idx: 0, total: 256, data: "y".repeat(1024) });
    assert.ok(tr.chunkBuffers.size <= 8, `B7: at most 8 chunk buffers, got ${tr.chunkBuffers.size}`);
    tr.receiveChunk("h2", { id: "ok", idx: 1, total: 2, data: '"b"}' });
    assert.deepEqual(tr.receiveChunk("h2", { id: "ok", idx: 0, total: 2, data: '{"a":' }), { a: "b" });
  }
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
    // 只有 variables 会外发；integrity / 世界书等房主私有键不能到搭档那边
    chatMetadata: { variables: { chapter: 3, mood: "tense" }, integrity: "host-integrity-uuid", world_info: "房主私有世界书" },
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
    assert.deepEqual(guestCtx.chatMetadata, { variables: { chapter: 3, mood: "tense" } });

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

    // 单独的 GENERATION_ENDED（静默生成 / API 报错也会发）不能销毁小纸条
    hostEvents.emit(eventTypes.GENERATION_ENDED);
    assert.equal(hostEngine.whispers.length, 2, "bare GENERATION_ENDED must NOT consume once-whisper");
    // 真正的生成开始后、AI 回复落地（MESSAGE_RECEIVED）：仅下轮生效的小纸条自动销毁，持续小纸条保留
    hostEvents.emit(eventTypes.GENERATION_STARTED, "normal", {}, false);
    hostEvents.emit(eventTypes.MESSAGE_RECEIVED, hostCtx.chat.length - 1, "normal");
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
    // 角色秘密只发给认领者本人：搭档看得到自己认领的大副，看不到房主船长的
    await waitFor(() => guestEngine.roleBoard?.roles?.[1]?.secret === "见过暗门", 5000, "Guest received own role secret");
    assert.equal(guestEngine.roleBoard.roles[0].secret, "", "Host role secret must not reach guest");
    assert.equal(guestEngine.roleBoard.roles[0].goal, "");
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
