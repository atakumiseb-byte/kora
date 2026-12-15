import { copyFileSync, existsSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DATA_DIR, type KoraConfig } from "./config.ts";
import type { KoraDatabase } from "./db.ts";

const HIGH_RISK_PATTERNS = [
  /删除|清空|格式化|移除全部|删掉|彻底删/i,
  /\b(rm\s+-[a-z]*r[a-z]*|del\s+\/[sfq]|format\s+[a-z]:|rmdir\s+\/s|remove-item\s+.*-recurse|wipe|drop\s+table)\b/i,
  /转账|付款|发邮件|群发|对外发布|发朋友圈|修改密码|导出密钥|\b(export\s+key|transfer\s+money|send\s+email)\b/i,
];

export interface RiskAssessment {
  level: "safe" | "high";
  reason?: string;
}

export function assessInstructionRisk(instruction: string): RiskAssessment {
  for (const re of HIGH_RISK_PATTERNS) {
    const m = instruction.match(re);
    if (m) {
      return {
        level: "high",
        reason: `命中高危操作红线（${m[0]}），需你在微信中确认后才放行。`,
      };
    }
  }
  return { level: "safe" };
}

function normalizeForMatch(p: string): string {
  const expanded = p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
  const unified = expanded.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

export function isProtectedPath(targetPath: string, config: KoraConfig): boolean {
  const rawNorm = normalizeForMatch(targetPath);
  const absNorm = normalizeForMatch(resolve(targetPath));

  for (const p of config.security.protectedPaths) {
    const protectedRaw = normalizeForMatch(p);
    const protectedAbs = normalizeForMatch(resolve(p.startsWith("~") ? join(homedir(), p.slice(1)) : p));
    for (const candidate of [rawNorm, absNorm]) {
      for (const prot of [protectedRaw, protectedAbs]) {
        if (!prot) continue;
        if (candidate === prot || candidate.startsWith(prot + "/")) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Enforces allowLocalFileWrite and protectedPaths before any local write or workspace initialization.
 */
export function assertWriteAllowed(targetPath: string, config: KoraConfig): void {
  if (!config.security.allowLocalFileWrite) {
    throw new Error("当前配置已关闭本地文件写入权限（security.allowLocalFileWrite = false）。");
  }
  if (isProtectedPath(targetPath, config)) {
    throw new Error(`目标路径位于受保护目录内，已拒绝写入：${basename(targetPath)}`);
  }
}

/**
 * Snapshot ("Regret Pill") manager: captures a lightweight backup copy before Kora modifies or creates a file,
 * enabling instant 1-command rollback directly from WeChat ("撤回").
 */
export class SnapshotManager {
  private readonly db: KoraDatabase;
  private readonly dir: string;

  constructor(db: KoraDatabase, dir = join(DATA_DIR, "snapshots")) {
    this.db = db;
    this.dir = dir;
  }

  captureBeforeWrite(taskId: number | null, targetPath: string): number {
    const abs = resolve(targetPath);
    mkdirSync(this.dir, { recursive: true });
    if (existsSync(abs)) {
      const backupName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${basename(abs)}`;
      const backupPath = join(this.dir, backupName);
      copyFileSync(abs, backupPath);
      return this.db.addSnapshot(taskId, abs, backupPath, "modify");
    }
    return this.db.addSnapshot(taskId, abs, null, "create");
  }

  revertLatest(): { ok: boolean; message: string; targetPath?: string } {
    const snap = this.db.getLatestActiveSnapshot();
    if (!snap) {
      return { ok: false, message: "目前没有可撤回的文件操作快照。" };
    }
    try {
      if (snap.action === "create") {
        if (existsSync(snap.target_path)) {
          unlinkSync(snap.target_path);
        }
        this.db.markSnapshotReverted(snap.id);
        this.db.logEvent("snapshot_revert", "已撤回新建文件", basename(snap.target_path));
        return { ok: true, message: `已撤回刚才新建的文件：${basename(snap.target_path)}`, targetPath: snap.target_path };
      }
      if (snap.backup_path && existsSync(snap.backup_path)) {
        copyFileSync(snap.backup_path, snap.target_path);
        try {
          rmSync(snap.backup_path, { force: true });
        } catch {
          // best-effort cleanup
        }
        this.db.markSnapshotReverted(snap.id);
        this.db.logEvent("snapshot_revert", "已还原文件快照", basename(snap.target_path));
        return { ok: true, message: `已还原文件：${basename(snap.target_path)}`, targetPath: snap.target_path };
      }
      return { ok: false, message: "快照备份文件缺失，无法还原。" };
    } catch (err) {
      return { ok: false, message: `撤回文件失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
}
