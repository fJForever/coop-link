// 一键拉起本地 wrangler dev 并执行全链路 E2EE 联机校验，结束后自动关闭进程

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number.parseInt(process.env.ST_COOP_TEST_PORT || "18787", 10);
const baseUrl = `http://127.0.0.1:${port}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

async function waitForHealth(url, timeoutMs = 30_000, getEarlyExit) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exitInfo = getEarlyExit();
    if (exitInfo) {
      throw new Error(`wrangler dev 提前退出 (code=${exitInfo.code}):\n${exitInfo.logs}`);
    }
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // still starting
    }
    await sleep(300);
  }
  throw new Error(`等待本地 wrangler dev (${url}/health) 就绪超时。`);
}

async function main() {
  const wranglerEntry = path.join(rootDir, "node_modules", "wrangler", "bin", "wrangler.js");
  const localConfigDir = path.join(rootDir, ".wrangler", "xdg-config");
  const localLogDir = path.join(rootDir, ".wrangler", "logs");

  let logs = "";
  let earlyExit = null;

  const devProc = spawn(
    process.execPath,
    [
      wranglerEntry,
      "dev",
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--show-interactive-dev-session=false",
      "--inspector-port=0",
    ],
    {
      cwd: rootDir,
      env: {
        ...process.env,
        CI: "1",
        WRANGLER_SEND_METRICS: "false",
        XDG_CONFIG_HOME: localConfigDir,
        WRANGLER_LOG_PATH: localLogDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  devProc.stdout.on("data", (d) => {
    logs += d.toString();
  });
  devProc.stderr.on("data", (d) => {
    logs += d.toString();
  });
  devProc.on("exit", (code) => {
    earlyExit = { code, logs };
  });

  try {
    console.log(`正在启动本地 wrangler dev (${baseUrl})...`);
    await waitForHealth(baseUrl, 30_000, () => earlyExit);
    console.log("本地 wrangler dev 已就绪，开始执行端到端加密联机校验...");

    const testExitCode = await new Promise((resolve) => {
      const testProc = spawn(process.execPath, [path.join(__dirname, "e2e-verify.mjs")], {
        cwd: rootDir,
        env: { ...process.env, LIVE_RELAY_URL: baseUrl },
        stdio: "inherit",
      });
      testProc.on("exit", (code) => resolve(code ?? 1));
    });

    if (testExitCode !== 0) {
      console.error("\n--- wrangler dev 输出 ---\n" + logs);
    }
    return testExitCode;
  } finally {
    killTree(devProc);
  }
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
