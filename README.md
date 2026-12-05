# ST-Coop 酒馆联机插件（Phase 1 + Phase 2 + Phase 3 全完工）

面向原版 **SillyTavern（酒馆）** 的全游玩剧场 + 双人/多人实时加密联机扩展，基于 **Cloudflare Workers + SQLite Durable Objects（WebSocket Hibernation + Static Assets）** 实现零服务器成本、端到端加密（E2EE）的房主权威同步与免装手机伴侣页。

## 已实现功能一览

- **Phase 1（MVP 闭环）**：SQLite DO 盲中转、WebSocket Hibernation + 裸 `ping`/`pong` 零唤醒心跳、PBKDF2 + AES-256-GCM 端到端加密、`>44KB` UTF-8 安全自动分片、300ms 流式节流与 150ms 扩展变量落盘同步。
- **Phase 2（实战进阶）**：
  - **双人合交模式（`batch`）+ 轮流模式（`alt`）**：合交模式下搭档草稿进入缓冲区，房主发消息自动合并多人台词触发一次 AI，支持单独放行/清空、撤回草稿与双向 **👋 催一下（`POKE`）**。
  - **编辑 / 删除 / 切刷增量同步（`MSG_PATCH`）与断线增量补齐（`SYNC_DELTA`）**：完整同步 `MESSAGE_EDITED` / `MESSAGE_DELETED` / `MESSAGE_SWIPED` 与扩展 `extra`/`variables`/`chatMetadata`。
  - **房主入房审批 / 一键踢人 / 一键换房码 / 前缀快选**。
- **Phase 3（悬浮球启动 → 简洁场控小窗 → 全游玩剧场 + 手机免装伴侣页 + 私密通道）**：
  - **三段式轻量启动流（`ui.js`）**：插件导入启动后默认仅浮现可拖拽的 **「COOP LINK」悬浮球**（同时在 QR 栏与扩展菜单挂载快捷开关）；点击悬浮球打开简洁 **COOP LINK 场控小窗**（只保留一键启动 COOP LINK 游玩界面 + 2×2 快捷直达 + 简单设置），绝不臃肿。
  - **酒馆内全游玩剧场模式（`theater-ui.js`）**：从场控小窗主按钮或输入 `/coop theater` 一键展开宽屏两列（手机底部抽屉单列）剧场——单人或联机都能直接在脚本内完成看剧、原生状态栏与沙盒渲染、切刷/换一段/编辑/删除、**AI 深度提取人物（本地保存/覆盖/导出）与缺失人物重拍开场白**、角色卡海报墙切卡、联机房间管理、导演台（口味/私密加料抽卡/小纸条）与导出 Markdown 剧本。
  - **双方加密私聊（`PRIVATE_CHAT`）与给 AI 递隐藏小纸条（`AI_WHISPER`）**：私聊绝不进剧情；小纸条通过酒馆原生 `setExtensionPrompt` 静默注入下一轮 AI Prompt（单轮纸条在回复结束后自动销毁）。
  - **Worker 同源托管手机免装伴侣页（`companion/`）**：同一 Worker 静态托管，房主一键复制 `#coop=<roomId>.<passphrase>` 链接或二维码（密钥只走 `#hash` 绝不发往服务器），搭档手机浏览器秒进。
- **8 套主题体系**：默认 **🎨 油画主题（☀ 日间 / ☾ 黑夜）**，保留 **LINK 奶白家族（☀ 奶白默认 / ☾ 黑夜）**，以及 4 套 **其他主题**（夜场玫瑰 / 炭黑琥珀 / 日站风 / OnlyFans 风）。

## 目录结构（标准 SillyTavern 原生扩展 + Cloudflare 一键部署合一仓库）

```text
st-coop/                           # 整个文件夹直接导入酒馆即可使用！
├── manifest.json                  # SillyTavern 根目录扩展清单（js: index.js, css: style.css）
├── index.js                       # 扩展主控制器与设置持久化
├── style.css                      # 悬浮球（球状/导演卡）、场控小窗、全游玩剧场与 8 套主题
├── src/                           # 扩展纯原生 ES 模块（零构建依赖）
│   ├── crypto.js                  # Web Crypto PBKDF2(100k) + AES-256-GCM(12B IV) + 伴侣页链接直解析
│   ├── protocol.js                # 协议消息体、安全深拷贝、UTF-8 边界分片
│   ├── transport.js               # 自动重连 WSS 客户端、裸 ping/pong、四维联机体检
│   ├── host-engine.js             # 房主引擎：300ms 流式节流、150ms 落盘捕获、合交/轮流、审批与踢人
│   ├── guest-engine.js            # 搭档引擎：捕获拦截本地发送、isSyncing 锁、纸张流式预览
│   ├── qrcode.js                  # 零依赖离线真二维码 SVG 编码器（ISO/IEC 18004）
│   ├── story-renderer.js          # 剧情富文本、安全沙盒 HTML 状态栏渲染与剧本导出
│   ├── card-analyzer.js           # AI 深度提取人物、内置世界书扫描、去前端代码与导演口味/加料池
│   ├── theater-ui.js              # 全游玩剧场（PC 双栏 / 手机底部抽屉 / 提取人物 / 导演台 / 完整设置）
│   └── ui.js                      # 悬浮球双形态 + 简洁场控小窗启动器 + Cloudflare 公网联机中心
├── wrangler.toml                  # Cloudflare Workers 根目录部署清单（免费版 SQLite DO + 伴侣页）
├── package.json                   # 本地 dev / deploy / typecheck / test 脚本
├── tsconfig.json                  # Worker TypeScript 检查配置
├── worker/src/
│   ├── index.ts                   # /health、/ws/:roomId 与 ASSETS 伴侣页路由
│   └── room-do.ts                 # WebSocket Hibernation + 裸 ping/pong + 盲广播
├── companion/                     # Worker 同源免费托管的手机免装伴侣页
│   ├── index.html
│   ├── companion.css
│   └── companion.js
├── preview/
│   └── ui-preview.html            # 零依赖纯本地离线全景交互预览页
└── tests/
    ├── e2e-verify.mjs             # 核心单测 + 实时 Worker 加密联机校验脚本
    └── run-live-e2e.mjs           # 一键拉起本地 wrangler dev 并运行全链路校验
```

### 一键自动化验收（本地）

```powershell
cd st-coop
npm.cmd test
```

## 导入到 SillyTavern（仅需一步，零服务端插件、零改 config.yaml）

### 方式 A：通过酒馆界面从 GitHub 一键安装（推荐）
打开 SillyTavern 右上角 **「扩展 → 安装扩展（Install Extension）」**，直接粘贴本仓库链接即可一键导入与自动更新：

```text
https://github.com/fJForever/coop-link
```

### 方式 B：本地直接导入测试
将整个 `st-coop\` 文件夹复制到（或用 `mklink /J` 联接到）酒馆第三方扩展目录：

```text
<SillyTavern根目录>\public\scripts\extensions\third-party\st-coop\
```

刷新酒馆页面后：
- 右下角浮现可拖拽 **「COOP LINK」悬浮球**（可在场控小窗「设置」随时切换 **🫧 球状** / **🎬 导演卡**），QR 栏同步挂载快捷开关；
- 点开悬浮球弹出简洁 **COOP LINK 场控小窗**，点 **「🎬 进入 COOP LINK 游玩界面」** 或 2×2 磁贴直接进入 PC 双栏 / 手机抽屉全游玩剧场；
- 单人测试无需任何后端；如需本地双开联机，在 `st-coop\` 目录运行 `npm.cmd run dev` 启动 `ws://127.0.0.1:8787` 即可。

## 在场控小窗里完成 Cloudflare 公网联机（仅房主需点一次，搭档免部署！）

> **房主准备**：只需 **1 个免费的 Cloudflare 账号 + 1 个免费的 GitHub 账号**（仅用于授权一键部署，**不需要自己建仓库、不需要写代码**；Cloudflare 会自动克隆一份私有副本到房主自己账号下并消耗房主自己的免费额度，互不干扰）。  
> **搭档准备**：**什么都不用注册、不用部署**，点房主发来的伴侣页链接即可直接联机！

1. 房主打开场控小窗 **「设置」→「☁️ Cloudflare 公网联机中心」→ 展开「🚀 还没中转？点这里 30 秒免费部署」**；
2. 点击 **「☁️ 一键免费部署到 Cloudflare」**（或直接点：[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/fJForever/coop-link)）；
3. 在 Cloudflare 官方页面只需 3 步：① 点 **「新建 GitHub 连接」** 授权（保持默认 `All repositories` 点绿色 `Install & Authorize`）→ ② 勾选 **「创建专用 Git 存储库」** → ③ 其余参数全保持默认，直接点蓝色 **「部署」**，等待约 30 秒即可上线！
4. 把生成的 `https://st-coop-relay.xxxx.workers.dev` 粘回场控小窗地址框，点 **「⚡ 体检」** 确认 HTTP / WSS 握手 / 伴侣页 / E2EE 四项全绿（国内裸连建议在 Cloudflare 后台绑定个人自定义域名，再粘进场控小窗「设为中转」）；
5. 切回场控小窗 **「主页」** → 点 **「⚡ 一键创建加密房间」** → 点 **「📱 复制手机伴侣页 / 一键直连链接」** 发给搭档，手机浏览器点开即玩，电脑酒馆粘进「入房」框也能自动识别节点秒进！

### 备用：本机 CLI 手动部署

```powershell
cd coop-link
npx.cmd wrangler login
npm.cmd run deploy
```

## 使用许可

Copyright (c) 2026 **fJForever** — **可读可学可自用，不许卖、不许搬。**

完整条款见 [LICENSE.md](./LICENSE.md) 与 [LICENSE](./LICENSE)。
