import { spawn, type ChildProcess } from "node:child_process";
import { getLocalDateStamp, type KoraConfig } from "../config.ts";
import type { KoraDatabase } from "../db.ts";
import type { WeixinILinkChannel } from "../channels/weixin-ilink.ts";
import type { ProviderRouter } from "../providers/router.ts";
import { assessInstructionRisk } from "../security.ts";
import type { KoraAgent } from "./agent.ts";

/**
 * Cross-platform awake guard (Windows SetThreadExecutionState with parent-PID watchdog / macOS caffeinate)
 * and scheduled nightly reflection + custom daily routines runner.
 */
export class KoraScheduler {
  private config: KoraConfig;
  private db: KoraDatabase;
  private readonly channel: WeixinILinkChannel;
  private readonly router: ProviderRouter;
  private readonly agent: KoraAgent;
  private timer: NodeJS.Timeout | null = null;
  private wakeChild: ChildProcess | null = null;

  constructor(
    config: KoraConfig,
    db: KoraDatabase,
    channel: WeixinILinkChannel,
    router: ProviderRouter,
    agent: KoraAgent,
  ) {
    this.config = config;
    this.db = db;
    this.channel = channel;
    this.router = router;
    this.agent = agent;
  }

  rebind(config: KoraConfig, db: KoraDatabase): void {
    this.config = config;
    this.db = db;
  }

  start(): void {
    if (this.config.schedule.preventWindowsSleep) {
      if (process.platform === "win32") {
        this.startWindowsAwakeGuard();
      } else if (process.platform === "darwin") {
        this.startMacAwakeGuard();
      }
    }
    // Check every 15s so event-loop jitter can never skip a target HH:MM minute
    this.timer = setInterval(() => {
      void this.tick();
    }, 15_000);
    this.timer.unref();
    this.db.logEvent("scheduler_start", "守护与定时引擎启动", `夜间复盘时间：${this.config.schedule.nightlyReviewCron}`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.wakeChild) {
      try {
        this.wakeChild.kill();
      } catch {
        // ignore
      }
      this.wakeChild = null;
    }
  }

  async tick(now = new Date()): Promise<void> {
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const today = getLocalDateStamp(now);
    const currentHm = `${hh}:${mm}`;
    const peerId = this.channel.getLastPeerId();
    if (!peerId || !this.router.isActiveReady()) return;

    const nightlyKey = "scheduler:last_nightly_date";
    if (currentHm === this.config.schedule.nightlyReviewCron && this.db.getKV(nightlyKey) !== today) {
      this.db.setKV(nightlyKey, today);
      void this.agent.runNightlyReview(peerId).catch((err) => {
        this.db.logEvent("nightly_error", "定时夜间复盘失败", String(err));
      });
    }

    for (const routine of this.config.schedule.routines ?? []) {
      if (!routine.enabled || routine.time !== currentHm) continue;
      const routineKey = `scheduler:routine:${routine.id}`;
      if (this.db.getKV(routineKey) === today) continue;
      if (this.config.security.requireApprovalForHighRisk && assessInstructionRisk(routine.prompt).level === "high") {
        this.db.setKV(routineKey, today);
        this.db.logEvent("routine_blocked", `定时任务触发高危规则已跳过：${routine.name}`, routine.time);
        continue;
      }
      this.db.setKV(routineKey, today);
      const taskId = this.db.createTask(peerId, routine.name, routine.prompt, this.router.getActiveId());
      this.db.logEvent("routine_trigger", `定时任务触发：${routine.name}`, routine.time);
      void this.agent.executeWorkerTask(taskId, peerId, routine.prompt, "");
    }
  }

  private startWindowsAwakeGuard(): void {
    const parentPid = process.pid;
    const ps = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class KoraWake { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags); }'
[KoraWake]::SetThreadExecutionState(0x80000001) | Out-Null
while (Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }
`;
    try {
      this.wakeChild = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
        stdio: "ignore",
        windowsHide: true,
      });
      this.wakeChild.on("error", () => {
        this.wakeChild = null;
      });
    } catch {
      // non-fatal
    }
  }

  private startMacAwakeGuard(): void {
    try {
      this.wakeChild = spawn("caffeinate", ["-i", "-w", String(process.pid)], {
        stdio: "ignore",
      });
      this.wakeChild.on("error", () => {
        this.wakeChild = null;
      });
    } catch {
      // non-fatal
    }
  }
}
