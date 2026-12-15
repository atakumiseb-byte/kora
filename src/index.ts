import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { CONFIG_PATH, DATA_DIR, ensureDataDirs, loadConfig, ROOT_DIR } from "./config.ts";
import { KoraDatabase } from "./db.ts";
import { WeixinILinkChannel } from "./channels/weixin-ilink.ts";
import { resolveExecutable } from "./providers/cli-exec.ts";
import { ProviderRouter } from "./providers/router.ts";
import { SnapshotManager } from "./security.ts";
import { KoraAgent } from "./brain/agent.ts";
import { KoraScheduler } from "./brain/scheduler.ts";
import { SkillRegistry } from "./brain/skills.ts";
import { KoraConsoleServer } from "./web/server.ts";

const cmd = process.argv[2] || "start";
const LOCK_PATH = join(DATA_DIR, "kora.lock");

process.on("unhandledRejection", (reason) => {
  console.error("[Kora] Unhandled rejection:", reason);
});

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readRunningPid(): number | null {
  if (!existsSync(LOCK_PATH)) return null;
  try {
    const parsed = JSON.parse(readFileSync(LOCK_PATH, "utf-8")) as { pid?: number };
    if (typeof parsed.pid === "number" && isProcessAlive(parsed.pid)) {
      return parsed.pid;
    }
  } catch {
    // stale or malformed lock
  }
  return null;
}

function acquireInstanceLock(): void {
  const existing = readRunningPid();
  if (existing && existing !== process.pid) {
    console.error(`[Kora] 检测到另一个 Kora 实例正在运行（PID ${existing}）。为防止微信轮询冲突与数据损坏，请勿重复启动。`);
    process.exit(1);
  }
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), "utf-8");
}

function releaseInstanceLock(): void {
  try {
    if (existsSync(LOCK_PATH)) {
      const parsed = JSON.parse(readFileSync(LOCK_PATH, "utf-8")) as { pid?: number };
      if (parsed.pid === process.pid) {
        rmSync(LOCK_PATH, { force: true });
      }
    }
  } catch {
    // ignore
  }
}

function wipeLocalStateKeepLock(): void {
  if (existsSync(DATA_DIR)) {
    for (const entry of readdirSync(DATA_DIR)) {
      if (entry === "kora.lock") continue;
      rmSync(join(DATA_DIR, entry), { recursive: true, force: true });
    }
  }
  if (existsSync(CONFIG_PATH)) {
    rmSync(CONFIG_PATH, { force: true });
  }
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const srv = createServer();
    srv.once("error", () => resolvePromise(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolvePromise(true));
    });
  });
}

async function runDoctor(): Promise<void> {
  const config = loadConfig(CONFIG_PATH, DATA_DIR, ROOT_DIR, { readOnly: true });
  const router = new ProviderRouter(config);
  const statuses = router.detectStatuses();
  const skills = new SkillRegistry({ dataDir: DATA_DIR, allowDesktopSkills: config.skills.allowDesktopSkills }).listSkills(120);
  const gitBin = resolveExecutable("git");
  const portFree = await isPortFree(config.port || 3890);

  let ilinkReachable = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch("https://ilinkai.weixin.qq.com", { method: "HEAD", signal: controller.signal }).catch(() => null);
    clearTimeout(timer);
    ilinkReachable = Boolean(resp);
  } catch {
    ilinkReachable = false;
  }

  console.log("=== Kora 环境自检报告 ===");
  console.log(`系统平台：${process.platform} (${process.arch})`);
  console.log(`Node.js：v${process.versions.node} (已支持原生 TypeScript 与 node:sqlite)`);
  console.log(`本地端口 ${config.port || 3890}：${portFree ? "空闲可用" : "已被占用（启动时将自动顺延可用端口）"}`);
  console.log(`微信 iLink 网关：${ilinkReachable ? "网络可达" : "暂未联通（请检查网络或代理设置）"}`);
  console.log(`Git 工具：${gitBin.found ? "可用" : "未安装（仅影响微信发链接拉取技能，其余功能不受影响）"}`);
  console.log(`当前已挂载技能数：${skills.length} 个（桌面端目录复用：${config.skills.allowDesktopSkills ? "已开启" : "默认关闭"}）`);
  console.log("模型引擎状态：");
  for (const s of statuses) {
    const mark = s.ready ? "[就绪]" : "[未就绪]";
    const active = s.id === router.getActiveId() ? " <-- 当前选用" : "";
    console.log(`  ${mark} ${s.id}: ${s.reason}${active}`);
  }
  if (!statuses.some((s) => s.ready)) {
    console.log("\n提示：尚未检测到任何已就绪引擎。运行 npm start 后在浏览器控制台填写兼容接口 Key，或安装 Codex / Gemini CLI 即可开始使用。");
  }
}

function openBrowserBestEffort(url: string): void {
  if (process.env.KORA_NO_OPEN === "1" || process.env.CI === "true") return;
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], { stdio: "ignore", windowsHide: true, detached: true });
      child.on("error", () => {});
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      const child = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    }
  } catch {
    // non-fatal
  }
}

async function main(): Promise<void> {
  if (cmd === "reset") {
    const runningPid = readRunningPid();
    if (runningPid) {
      console.error(`[Kora] 检测到 Kora 正在运行（PID ${runningPid}）。请先停止进程，或直接在浏览器控制台点击「一键清空本地数据」。`);
      process.exit(1);
    }
    if (existsSync(DATA_DIR)) {
      rmSync(DATA_DIR, { recursive: true, force: true });
    }
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    console.log("Kora 本地数据目录 (.kora) 与配置文件已彻底清空。");
    return;
  }

  if (cmd === "doctor") {
    await runDoctor();
    return;
  }

  if (cmd === "status") {
    const config = loadConfig(CONFIG_PATH, DATA_DIR, ROOT_DIR, { readOnly: true });
    const channel = new WeixinILinkChannel();
    const router = new ProviderRouter(config);
    const skills = new SkillRegistry({ dataDir: DATA_DIR, allowDesktopSkills: config.skills.allowDesktopSkills });
    const dbPath = join(DATA_DIR, "kora.db");
    let stats = {
      totalMessages: 0,
      totalMemories: 0,
      totalTasks: 0,
      completedTasks: 0,
      openApprovals: 0,
      totalSnapshots: 0,
      totalTokens: 0,
    };
    if (existsSync(dbPath)) {
      const db = new KoraDatabase(dbPath);
      stats = db.getStats();
      db.close();
    }
    console.log(
      JSON.stringify(
        {
          channel: channel.getStatus(),
          activeProvider: router.getActiveId(),
          activeProviderReady: router.isActiveReady(),
          providers: router.detectStatuses().map(({ resolvedPath: _omit, ...safe }) => safe),
          skillsCount: skills.listSkills(120).length,
          allowDesktopSkills: config.skills.allowDesktopSkills,
          stats,
        },
        null,
        2,
      ),
    );
    return;
  }

  acquireInstanceLock();
  let config = loadConfig(CONFIG_PATH, DATA_DIR, ROOT_DIR);
  ensureDataDirs(config, DATA_DIR, ROOT_DIR);
  let db = new KoraDatabase();
  const channel = new WeixinILinkChannel();
  const router = new ProviderRouter(config);
  let snapshots = new SnapshotManager(db);

  let consoleUrl = `http://127.0.0.1:${config.port || 3890}`;
  const agent = new KoraAgent(config, db, router, channel, snapshots, {
    dataDir: DATA_DIR,
    rootDir: ROOT_DIR,
    configPath: CONFIG_PATH,
    consoleUrlProvider: () => consoleUrl,
  });
  const scheduler = new KoraScheduler(config, db, channel, router, agent);

  channel.onMessage(async (msg) => {
    console.log(`[WeChat IN] type=${msg.rawType} len=${msg.text.length}`);
    await agent.handleInbound(msg);
  });

  const consoleServer = new KoraConsoleServer({
    config,
    db,
    channel,
    router,
    snapshots,
    agent,
    dataDir: DATA_DIR,
    configPath: CONFIG_PATH,
    onResetAll: async () => {
      await channel.stopPolling();
      scheduler.stop();
      db.close();
      wipeLocalStateKeepLock();

      config = loadConfig(CONFIG_PATH, DATA_DIR, ROOT_DIR);
      ensureDataDirs(config, DATA_DIR, ROOT_DIR);
      db = new KoraDatabase();
      snapshots = new SnapshotManager(db);
      channel.resetState();
      router.reload(config);
      agent.rebind(config, db, snapshots);
      scheduler.rebind(config, db);
      consoleServer.rebind({ config, db, snapshots });
      scheduler.start();
      db.logEvent("system_reset", "本地数据已清空重置", "已恢复为空白初始状态");
    },
  });

  consoleUrl = await consoleServer.start();
  console.log("");
  console.log(`Kora 本地控制台已启动：${consoleUrl}`);
  console.log(`当前推理引擎：${router.getActiveId()}（${router.isActiveReady() ? "已就绪" : "待配置，可在浏览器控制台一键配置"}）`);
  console.log(`隐私边界：仅接收本微信 1v1 机器人对话框消息，绝不读取或同步你的任何私人聊天记录。`);
  console.log("");
  db.logEvent("system_start", "Kora 启动完成", `控制台地址 ${consoleUrl} | 引擎 ${router.getActiveId()}`);

  scheduler.start();

  if (cmd === "login" || !channel.hasCredentials()) {
    console.log("未检测到微信绑定凭据，正在请求官方扫码二维码...");
    consoleServer.triggerLoginFlow();
    openBrowserBestEffort(consoleUrl);
  } else {
    console.log("检测到已有微信绑定凭据，启动长轮询监听...");
    void channel.startPolling();
  }

  const shutdown = async () => {
    console.log("\n正在优雅停止 Kora...");
    scheduler.stop();
    await channel.stopPolling();
    await consoleServer.stop();
    db.close();
    releaseInstanceLock();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.once("exit", releaseInstanceLock);
}

main().catch((err) => {
  releaseInstanceLock();
  console.error("Kora fatal error:", err);
  process.exit(1);
});
