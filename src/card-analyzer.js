// COOP LINK 提取人物引擎（AI 深度扫描角色卡与内置世界书 + 离线极速兜底 + 口味与私密加料池）
// 直接复用 SillyTavern 当前已配置的 AI 接口（ctx.generateQuietPrompt），零额外 API 配置

const CACHE_KEY = "st_coop_card_analysis_v1";
const MAX_CACHED_CARDS = 80;

export const DIRECTOR_TASTES = Object.freeze([
  { id: "slow", label: "慢一点", prompt: "这一段放慢节奏，多写环境氛围、眼神停顿与细微动作，不急着推进到结果。" },
  { id: "dialogue", label: "多点对白", prompt: "这一段增加自然生动的角色对话与你来我往的语言交锋，减少大段旁白总结。" },
  { id: "gentle", label: "温柔点", prompt: "这一段整体基调更温柔细腻，放大角色之间的试探、照顾与情绪暗涌。" },
  { id: "naughty", label: "再坏一点", prompt: "这一段拉高张力与掌控欲，让角色更大胆直接、更有压迫感与撩拨感。" },
]);

export const SPICE_POOL = Object.freeze([
  { kind: "意外", text: "门外突然传来急促的敲门声或脚步声，两个人不得不瞬间屏住呼吸。" },
  { kind: "意外", text: "灯光忽然暗了下去或断电，视野收窄，只剩微弱光线与近在咫尺的呼吸。" },
  { kind: "意外", text: "一封没署名的字条或一条只露出前半句的消息突然出现，打破了原本的节奏。" },
  { kind: "意外", text: "窗外骤起暴雨或狂风，原本打算离开的退路被彻底堵死。" },
  { kind: "意外", text: "其中一人手上的物件不慎滑落，弯腰去捡的瞬间距离骤然拉近。" },
  { kind: "意外", text: "门锁或机关突然卡住，这间屋子暂时只剩在场的几个人。" },
  { kind: "玩法", text: "有人立下临时规矩：接下来的三个问题必须说真话，否则要受一点小惩罚。" },
  { kind: "玩法", text: "一场不动声色的试探赌局：谁先移开视线或露出破绽，谁就得听对方一次安排。" },
  { kind: "玩法", text: "对方故意放慢动作、逼着这边亲口说出真正想要的东西才肯继续。" },
  { kind: "玩法", text: "临时互换立场——原本占据主动的一方突然把主导权递到对方手里观察反应。" },
  { kind: "破功", text: "一向克制冷静的角色不小心说漏了一句真心话，耳尖微微发烫却硬撑着装作若无其事。" },
  { kind: "破功", text: "一个藏了很久的小习惯或旧物件意外暴露，瞬间击中对方最在意的心事。" },
  { kind: "破功", text: "表面强势的一方突然露出难得的脆弱或占有欲，反差感拉满。" },
  { kind: "氛围", text: "时间仿佛慢了半拍，把触碰、呼吸声、温度与气味细节放大描写。" },
  { kind: "氛围", text: "周围看似平静，但空气里的暧昧与危险感同时升温，一句话里藏着两层意思。" },
  { kind: "反转", text: "看似偶然的相遇或事件，其实早就被某位角色暗中安排好了。" },
  { kind: "反转", text: "原本站在对立面的两个人，因为一个突如其来的共同秘密被迫站到同一阵线。" },
  { kind: "反转", text: "一直保持沉默的线索突然串起来，让角色立刻重新审视眼前的搭档。" },
]);

export function drawSpiceOffers(count = 3) {
  const pool = SPICE_POOL.slice();
  const out = [];
  while (out.length < count && pool.length > 0) {
    const idx = Math.floor(Math.random() * pool.length);
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

const ANALYZE_SYSTEM_PROMPT = `你是一位专业的互动剧场剧本整理师。你的任务是通读下面的酒馆角色卡（以及附带的内置世界书），完成以下两件事：

1. 提取卡内所有适合玩家扮演的主要角色（单人/双人小卡通常 2～6 位；多人物大世界卡请完整扫描全部内置世界书，列出有独立人设的核心可扮演角色，最多 20 位，包含原卡主角、用户位/搭档位以及其他核心互动角色）：
   - 给出清晰的角色名（name）、25～80 字的身份人设摘要（summary）、15～40 字的性格与说话口吻（tone）、20～60 字的隐藏心事或秘密（secret）、以及 20～60 字的本场互动小目标/任务（goal），方便单人或双人玩家代入扮演。
2. 只去前端代码、严禁阉割人设：
   - 将原卡中专用于前端展示、状态栏 HTML/CSS 排版、MVU 变量更新指令（如 <UpdateVariable>、stat_data、_.set）、酒馆插件/正则脚本说明等非剧情代码指令剥离干净。
   - 铁律：严禁缩水、淡化或删改原卡里的人物性格、外貌细节、说话口癖、背景秘密与世界观设定！

请只输出一个合法的 JSON 对象，不要输出任何额外解释或 Markdown 以外的内容：
{
  "roles": [
    {
      "id": "r1",
      "name": "角色名",
      "summary": "身份、背景与关系摘要",
      "tone": "性格底色与说话口吻",
      "secret": "只有自己知道的隐藏心事或秘密",
      "goal": "本场互动中想达成的私密小目标/任务"
    }
  ],
  "cleanProfile": "去除前端/脚本代码指令后的完整人设与背景（保留原卡性格与设定细节）",
  "cleanScenario": "去除前端指令后的纯净场景背景",
  "strippedNotes": "简短列出剥离了哪些前端/脚本指令（若原卡本来就很干净，填「无前端脚本残留」）"
}`;

export function stripFrontendDirectives(raw) {
  let s = String(raw || "");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi, "");
  s = s.replace(/```(?:html|css|js|javascript|json)[\s\S]*?```/gi, "");
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

export function getCardFingerprint(ctx) {
  const charId = ctx?.characterId;
  const ch = Array.isArray(ctx?.characters) && charId !== undefined ? ctx.characters[charId] : null;
  if (!ch) return "";
  return `${ch.avatar || ch.name || charId}::${String(ch.description || "").length}`;
}

export function extractActiveCharacterPayload(ctx) {
  const charId = ctx?.characterId;
  const ch = Array.isArray(ctx?.characters) && charId !== undefined ? ctx.characters[charId] : null;
  if (!ch) return null;

  const data = ch.data && typeof ch.data === "object" ? ch.data : {};
  const book = data.character_book || ch.character_book || null;
  const rawEntries = book?.entries
    ? Array.isArray(book.entries)
      ? book.entries
      : Object.values(book.entries)
    : [];

  const worldbook = rawEntries
    .filter((e) => e && e.enabled !== false && e.disable !== true && String(e.content || "").trim())
    .map((e) => ({
      title: String(e.comment || e.name || (Array.isArray(e.keys) ? e.keys.join("/") : "") || "未命名条目").trim(),
      keys: Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : [],
      content: String(e.content || "").trim(),
    }));

  const rawRegex = data.extensions?.regex_scripts || ch.extensions?.regex_scripts || [];
  const regexScripts = Array.isArray(rawRegex) ? rawRegex : [];

  return {
    fingerprint: getCardFingerprint(ctx),
    name: String(ch.name || data.name || ctx?.name2 || "未命名角色").trim(),
    description: String(data.description || ch.description || "").trim(),
    personality: String(data.personality || ch.personality || "").trim(),
    scenario: String(data.scenario || ch.scenario || "").trim(),
    first_mes: String(data.first_mes || ch.first_mes || "").trim(),
    system_prompt: String(data.system_prompt || ch.system_prompt || "").trim(),
    worldbook,
    regexScripts,
  };
}

function isFrontendNoiseEntry(entry) {
  const txt = `${entry.title}\n${entry.content}`;
  return /UpdateVariable|stat_data|_\.set|<style|状态栏格式|前端排版|正则脚本|MVU/i.test(txt);
}

/**
 * 极速离线提取人物（不调 AI）：从原卡主角 + {{user}} 搭档位 + 内置世界书人物条目快速提取可扮演人物。
 */
export function quickExtractRolesFromCard(card) {
  if (!card) {
    return {
      analyzedBy: "quick",
      roles: [],
      cleanProfile: "",
      cleanScenario: "",
      strippedNotes: "未选择角色卡",
    };
  }

  const cleanDesc = stripFrontendDirectives(card.description);
  const cleanScen = stripFrontendDirectives(card.scenario);
  const roles = [
    {
      id: "r1",
      name: card.name,
      summary: (cleanDesc || card.personality || "原卡核心主角，性格与设定见原卡。").slice(0, 100),
      tone: (card.personality || "遵循原卡语气与人设细节").slice(0, 60),
      secret: "对眼前搭档暗藏未说出口的心事或试探。",
      goal: "引导这一幕互动走向自己期待的方向。",
    },
    {
      id: "r2",
      name: "搭档 / 来客（{{user}}位）",
      summary: "与原卡主角直接互动的玩家扮演位，可自由代入原设定的旅人、同伴或对手。",
      tone: "由玩家自由发挥，保持与场景一致的代入感。",
      secret: "带着自己的私密动机或未公开的底牌来到这里。",
      goal: "试探对方真实想法，并在互动中争取主动权。",
    },
  ];

  // 从卡内世界书里自动捞取非前端噪声的人物类条目（最多补 8 位）
  const seen = new Set(roles.map((r) => r.name.toLowerCase()));
  for (const entry of card.worldbook || []) {
    if (roles.length >= 10) break;
    if (isFrontendNoiseEntry(entry)) continue;
    const title = entry.title.replace(/^[\[【(（]\s*|\s*[\]】)）]$/g, "").trim();
    if (!title || title.length > 24 || seen.has(title.toLowerCase())) continue;
    if (/规则|系统|世界观|地图|设定|总览|指令|说明|格式|变量/i.test(title)) continue;
    const looksLikePerson = /性格|外貌|年龄|身高|身份|口吻|喜欢|害怕|背景|职业|称呼|性别/.test(entry.content);
    if (!looksLikePerson) continue;
    seen.add(title.toLowerCase());
    roles.push({
      id: `r${roles.length + 1}`,
      name: title,
      summary: stripFrontendDirectives(entry.content).slice(0, 100),
      tone: "见内置世界书角色设定",
      secret: "藏在世界书背景里的私密心事或立场。",
      goal: "在当前剧情里推动属于自己的支线互动。",
    });
  }

  const hadFrontendCode =
    cleanDesc.length < card.description.length ||
    (card.worldbook || []).some((e) => isFrontendNoiseEntry(e));

  return {
    analyzedBy: "quick",
    analyzedAt: Date.now(),
    roles,
    cleanProfile: cleanDesc,
    cleanScenario: cleanScen,
    strippedNotes: hadFrontendCode ? "已自动过滤前端 HTML/CSS/变量指令块" : "原卡较纯净，无明显前端脚本残留",
  };
}

/**
 * 解析 AI 返回的提取人物 JSON（兼容带 ```json 包裹或前后杂字）。
 */
export function parseAnalyzedCardJson(rawText, fallbackCard = null) {
  const text = String(rawText || "")
    .replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error("AI 返回内容中未找到可解析的 JSON，请重试或改用「⚡ 极速提取」。");
  }
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    throw new Error("AI 返回的 JSON 格式有误，请重试一次。");
  }

  const roles = Array.isArray(parsed.roles)
    ? parsed.roles
        .slice(0, 24)
        .map((r, i) => ({
          id: String(r?.id || `r${i + 1}`).slice(0, 24),
          name: String(r?.name || `角色 ${i + 1}`).trim().slice(0, 60),
          summary: String(r?.summary || "").trim().slice(0, 220),
          tone: String(r?.tone || "").trim().slice(0, 120),
          secret: String(r?.secret || "").trim().slice(0, 180),
          goal: String(r?.goal || "").trim().slice(0, 180),
        }))
        .filter((r) => r.name)
    : [];

  const quick = fallbackCard ? quickExtractRolesFromCard(fallbackCard) : null;
  return {
    analyzedBy: "ai",
    analyzedAt: Date.now(),
    roles: roles.length > 0 ? roles : quick?.roles || [],
    cleanProfile: String(parsed.cleanProfile || quick?.cleanProfile || "").trim(),
    cleanScenario: String(parsed.cleanScenario || quick?.cleanScenario || "").trim(),
    strippedNotes: String(parsed.strippedNotes || "无前端脚本残留").trim().slice(0, 220),
  };
}

/**
 * 调用 SillyTavern 原生 AI（generateQuietPrompt）深度提取角色卡与世界书人物。
 */
export async function analyzeCardWithST(ctx) {
  const card = extractActiveCharacterPayload(ctx);
  if (!card) {
    throw new Error("请先在「换卡」里选中一张酒馆角色卡。");
  }
  if (typeof ctx?.generateQuietPrompt !== "function") {
    throw new Error("当前酒馆版本不支持后台静默调用 AI（generateQuietPrompt），已可改用「⚡ 极速提取」。");
  }

  const parts = [`角色卡名：${card.name}`];
  if (card.description) parts.push(`【description】\n${card.description.slice(0, 14000)}`);
  if (card.personality) parts.push(`【personality】\n${card.personality.slice(0, 3000)}`);
  if (card.scenario) parts.push(`【scenario】\n${card.scenario.slice(0, 3000)}`);
  if (card.first_mes) parts.push(`【first_mes】\n${card.first_mes.slice(0, 2000)}`);
  if (card.system_prompt) parts.push(`【system_prompt】\n${card.system_prompt.slice(0, 1500)}`);

  const wbs = card.worldbook.slice(0, 120);
  if (wbs.length > 0) {
    const perLimit = Math.max(160, Math.min(550, Math.floor(28000 / wbs.length)));
    parts.push(
      `【内置世界书（共 ${wbs.length} 条）】\n` +
        wbs.map((w) => `- ${w.title}：${w.content.slice(0, perLimit)}`).join("\n")
    );
  }

  const quietPrompt = `${ANALYZE_SYSTEM_PROMPT}\n\n以下是需要拆解分析的角色卡内容：\n\n${parts.join("\n\n")}`;

  let result;
  try {
    result = await ctx.generateQuietPrompt({
      quietPrompt,
      skipWIAN: true,
      removeReasoning: true,
    });
  } catch (err) {
    // 兼容极少数只接受字符串参数的旧版 SillyTavern
    if (/TypeError|string/i.test(String(err))) {
      result = await ctx.generateQuietPrompt(quietPrompt, false, true);
    } else {
      throw err;
    }
  }

  return parseAnalyzedCardJson(result, card);
}

const GENERIC_USER_ROLE_RE = /\{\{user\}\}|搭档\s*\/\s*来客|玩家位|用户位/i;

function extractRoleNameAliases(roleName) {
  const raw = String(roleName || "").trim();
  if (!raw || GENERIC_USER_ROLE_RE.test(raw)) return [];
  const aliases = new Set();
  const base = raw.replace(/[（(【\[][^）)\]】]*[）)\]】]/g, "").trim();
  if (base.length >= 2) aliases.add(base.toLowerCase());
  raw
    .split(/[/／·・|｜、,，\s]+/)
    .map((seg) => seg.replace(/[（(【\[）)\]】]/g, "").trim())
    .filter((seg) => seg.length >= 2 && !GENERIC_USER_ROLE_RE.test(seg))
    .forEach((seg) => aliases.add(seg.toLowerCase()));
  if (aliases.size === 0 && raw.length >= 1) aliases.add(raw.toLowerCase());
  return [...aliases];
}

/**
 * 检测当前已认领的人物中，哪些在指定剧情文本（默认第 1 楼开场白或近期对话）中尚未出场。
 */
export function detectMissingOpeningRoles(roleBoard, sceneText) {
  if (!roleBoard || !Array.isArray(roleBoard.roles)) return [];
  const claims = roleBoard.claims && typeof roleBoard.claims === "object" ? roleBoard.claims : {};
  const haystack = String(sceneText || "").toLowerCase();
  const seen = new Set();
  const missing = [];

  for (const [ownerKey, claim] of Object.entries(claims)) {
    if (!claim || !claim.roleId || seen.has(claim.roleId)) continue;
    seen.add(claim.roleId);
    const role = roleBoard.roles.find((r) => r.id === claim.roleId);
    if (!role) continue;
    const aliases = extractRoleNameAliases(role.name);
    if (aliases.length === 0) continue;
    const present = aliases.some((alias) => haystack.includes(alias));
    if (!present) {
      missing.push({
        ...role,
        ownerKey,
        playerLabel: claim.playerLabel || (ownerKey === "ai" ? "AI" : "玩家"),
      });
    }
  }
  return missing;
}

/**
 * 调用 SillyTavern 原生 AI，基于原卡人设与当前认领人物重拍一版新开场白（原开场白将保留在上一页 Swipe 候选）。
 */
export async function rewriteOpeningForRolesWithST(ctx, roleBoard) {
  const card = extractActiveCharacterPayload(ctx);
  if (!card) {
    throw new Error("请先在「换卡」里选中一张酒馆角色卡。");
  }
  if (typeof ctx?.generateQuietPrompt !== "function") {
    throw new Error("当前酒馆版本不支持后台静默调用 AI（generateQuietPrompt）。");
  }

  const roles = Array.isArray(roleBoard?.roles) ? roleBoard.roles : [];
  const claims = roleBoard?.claims && typeof roleBoard.claims === "object" ? roleBoard.claims : {};
  const claimedRoles = [];
  for (const [ownerKey, claim] of Object.entries(claims)) {
    if (!claim?.roleId) continue;
    const r = roles.find((item) => item.id === claim.roleId);
    if (!r) continue;
    const actor = ownerKey === "ai" ? "由 AI 主演" : `由玩家（${claim.playerLabel || "玩家"}）扮演`;
    claimedRoles.push(`- 「${r.name}」（${actor}）：${r.summary || ""}${r.tone ? `；口吻：${r.tone}` : ""}`);
  }
  if (claimedRoles.length === 0) {
    throw new Error("请先勾选至少一位想登场的人物再重拍开场白。");
  }

  const profileText =
    roleBoard?.useCleanProfile && roleBoard?.cleanProfile
      ? roleBoard.cleanProfile.slice(0, 8000)
      : stripFrontendDirectives(card.description).slice(0, 8000);

  // 挑出与已选人物名字相关的世界书条目，确保支线人物人设完整
  const pickedAliases = claimedRoles.join(" ").toLowerCase();
  const relatedWb = (card.worldbook || [])
    .filter((w) => {
      const t = w.title.toLowerCase();
      return pickedAliases.includes(t) || (w.keys || []).some((k) => k && pickedAliases.includes(String(k).toLowerCase()));
    })
    .slice(0, 12);

  const parts = [
    `你是一位擅长互动剧场的导演与作家。请基于下方角色卡设定，为本场**已选定的人物阵容**重新拍摄一段沉浸感十足的开场白：`,
    `【核心要求】`,
    `1. 必须让下方所有已选定人物都在这一幕中自然登场或建立直接互动契机，绝对不能漏掉任何一位已选人物；`,
    `2. 严格保留原卡的世界观氛围、文风语言（原卡是什么语言就用什么语言写）与人物性格细节；`,
    `3. 凡标明由玩家扮演的人物，只交代出场处境与眼前情境，严禁替玩家抢写大段心理独白或替玩家做决定，结尾留出自然接戏口；`,
    `4. 不要泄露任何人物的隐藏秘密，不要输出解释说明、标题或 Markdown 代码块，只输出开场正文。`,
    `【本场已选人物阵容】\n${claimedRoles.join("\n")}`,
    `【角色卡名】${card.name}`,
  ];
  if (profileText) parts.push(`【原卡人设与设定】\n${profileText}`);
  if (card.scenario) parts.push(`【场景背景】\n${stripFrontendDirectives(card.scenario).slice(0, 2200)}`);
  if (card.first_mes) {
    parts.push(`【原卡开场白（仅作氛围与文风参考，请围绕已选人物重新构思出场场景）】\n${stripFrontendDirectives(card.first_mes).slice(0, 2200)}`);
  }
  if (relatedWb.length > 0) {
    parts.push(
      `【已选人物相关世界书条目】\n` +
        relatedWb.map((w) => `- ${w.title}：${stripFrontendDirectives(w.content).slice(0, 700)}`).join("\n")
    );
  }

  const quietPrompt = parts.join("\n\n");
  let raw;
  try {
    raw = await ctx.generateQuietPrompt({
      quietPrompt,
      skipWIAN: true,
      removeReasoning: true,
    });
  } catch (err) {
    if (/TypeError|string/i.test(String(err))) {
      raw = await ctx.generateQuietPrompt(quietPrompt, false, true);
    } else {
      throw err;
    }
  }

  const cleaned = String(raw || "")
    .replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .trim();
  if (!cleaned) {
    throw new Error("AI 返回了空白开场白，请重试一次。");
  }
  return cleaned;
}

/**
 * 构建要通过 setExtensionPrompt("st_coop_roles", ...) 静默注入给酒馆 AI 的双人/单人选角扮演规则。
 * 若已勾选人物在当前剧情/开场白中尚未出场，自动追加「下一轮自然入场指引」，待其出场后自动停止注入。
 */
export function buildRoleCastPrompt(roleBoard, options = {}) {
  if (!roleBoard || !roleBoard.injectEnabled) return "";
  const roles = Array.isArray(roleBoard.roles) ? roleBoard.roles : [];
  const claims = roleBoard.claims && typeof roleBoard.claims === "object" ? roleBoard.claims : {};
  const entries = Object.entries(claims).filter(([, c]) => c && c.roleId);
  if (entries.length === 0) return "";

  const playerLines = [];
  const claimedIds = new Set();
  for (const [ownerKey, claim] of entries) {
    const role = roles.find((r) => r.id === claim.roleId);
    if (!role) continue;
    claimedIds.add(role.id);
    const label = ownerKey === "ai" ? "AI 重点扮演" : `玩家（${claim.playerLabel || "玩家"}）扮演`;
    const details = [
      role.summary ? `身份：${role.summary}` : "",
      role.tone ? `口吻：${role.tone}` : "",
      role.secret ? `隐藏秘密（请暗中埋线、勿生硬剧透）：${role.secret}` : "",
      role.goal ? `本场小目标：${role.goal}` : "",
    ]
      .filter(Boolean)
      .join("；");
    playerLines.push(`- ${label}「${role.name}」${details ? `（${details}）` : ""}`);
  }
  if (playerLines.length === 0) return "";

  const aiOthers = roles.filter((r) => !claimedIds.has(r.id)).map((r) => r.name);
  const parts = [
    "[COOP LINK 角色分配指令]",
    "本场互动的扮演分工如下（凡标明由玩家扮演的角色，严禁替玩家抢写大段心理独白与决定，请留白给玩家接戏；其余在场角色由 AI 接管推进）：",
    ...playerLines,
  ];
  if (aiOthers.length > 0) {
    parts.push(`其余可由 AI 自然接管的在场角色：${aiOthers.join("、")}。`);
  }

  // 自动检测已认领人物是否在现有剧情中尚未出场 -> 静默安排下一轮自然入场
  const chatList = Array.isArray(options.chat) ? options.chat : null;
  const sceneText =
    typeof options.sceneText === "string"
      ? options.sceneText
      : chatList
        ? chatList
            .slice(0, 12)
            .map((m) => String(m?.mes || ""))
            .join("\n")
        : "";
  if (sceneText) {
    const missing = detectMissingOpeningRoles(roleBoard, sceneText);
    if (missing.length > 0) {
      const names = missing.map((r) => `「${r.name}」`).join("、");
      parts.push(
        `【未出场人物自然入场指引】已选定的人物 ${names} 在当前开场白与已有剧情中尚未正式出场；请在本轮开头顺着当下环境为其安排合情合理的自然入场契机（例如推门而入、走廊偶遇、通讯介入或从旁现身），切勿生硬瞬移，并自然衔接互动。`
      );
    }
  }

  if (roleBoard.useCleanProfile && roleBoard.cleanProfile) {
    parts.push(`【去代码提纯人设参考】\n${roleBoard.cleanProfile.slice(0, 2600)}`);
  }
  return parts.join("\n");
}

// ───────── 本地按角色卡指纹持久化保存、覆盖、删除与 JSON 备份 ─────────

function loadCacheMap() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getCachedCardAnalysis(fingerprint) {
  if (!fingerprint) return null;
  const map = loadCacheMap();
  const hit = map[fingerprint];
  return hit && Array.isArray(hit.roles) ? hit : null;
}

export function saveCachedCardAnalysis(fingerprint, analysis) {
  if (!fingerprint || !analysis) return false;
  try {
    const map = loadCacheMap();
    map[fingerprint] = {
      analyzedBy: analysis.analyzedBy || "manual",
      analyzedAt: analysis.analyzedAt || Date.now(),
      roles: Array.isArray(analysis.roles) ? analysis.roles : [],
      cleanProfile: String(analysis.cleanProfile || ""),
      cleanScenario: String(analysis.cleanScenario || ""),
      strippedNotes: String(analysis.strippedNotes || ""),
      savedAt: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_CACHED_CARDS) {
      keys
        .sort((a, b) => (map[a]?.savedAt || 0) - (map[b]?.savedAt || 0))
        .slice(0, keys.length - MAX_CACHED_CARDS)
        .forEach((k) => delete map[k]);
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function deleteCachedCardAnalysis(fingerprint) {
  if (!fingerprint) return false;
  try {
    const map = loadCacheMap();
    if (!map[fingerprint]) return false;
    delete map[fingerprint];
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function exportCardAnalysisJson(cardName, roleBoard) {
  return JSON.stringify(
    {
      format: "coop-link-roles-v1",
      cardName: String(cardName || "未命名角色卡"),
      fingerprint: String(roleBoard?.fingerprint || ""),
      exportedAt: new Date().toISOString(),
      analysis: {
        analyzedBy: roleBoard?.analyzedBy || "manual",
        roles: Array.isArray(roleBoard?.roles) ? roleBoard.roles : [],
        cleanProfile: String(roleBoard?.cleanProfile || ""),
        cleanScenario: String(roleBoard?.cleanScenario || ""),
        strippedNotes: String(roleBoard?.strippedNotes || ""),
      },
    },
    null,
    2
  );
}

export function parseImportedCardAnalysisJson(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText || ""));
  } catch {
    throw new Error("导入失败：不是合法的 JSON 文件。");
  }
  const src = parsed?.analysis && typeof parsed.analysis === "object" ? parsed.analysis : parsed;
  if (!src || !Array.isArray(src.roles) || src.roles.length === 0) {
    throw new Error("导入失败：JSON 中缺少有效的人物列表（roles）。");
  }
  const roles = src.roles
    .slice(0, 30)
    .map((r, i) => ({
      id: String(r?.id || `r${i + 1}`).slice(0, 24),
      name: String(r?.name || `人物 ${i + 1}`).trim().slice(0, 60),
      summary: String(r?.summary || "").trim().slice(0, 240),
      tone: String(r?.tone || "").trim().slice(0, 140),
      secret: String(r?.secret || "").trim().slice(0, 200),
      goal: String(r?.goal || "").trim().slice(0, 200),
    }))
    .filter((r) => r.name);
  if (roles.length === 0) {
    throw new Error("导入失败：人物列表为空。");
  }
  return {
    analyzedBy: String(src.analyzedBy || "import"),
    analyzedAt: Date.now(),
    roles,
    cleanProfile: String(src.cleanProfile || "").trim(),
    cleanScenario: String(src.cleanScenario || "").trim(),
    strippedNotes: String(src.strippedNotes || "已从本地 JSON 导入人物设定").trim().slice(0, 220),
  };
}
