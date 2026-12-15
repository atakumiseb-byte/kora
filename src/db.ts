import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./config.ts";

export interface MessageRow {
  id: number;
  channel: string;
  peer_id: string;
  role: "user" | "assistant";
  content: string;
  meta_json: string | null;
  created_at: string;
}

export interface MemoryRow {
  id: number;
  layer: "fact" | "habit" | "episode" | "preference";
  summary: string;
  importance: number;
  hits: number;
  source: string;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: number;
  peer_id: string;
  title: string;
  instruction: string;
  status: "queued" | "running" | "waiting_approval" | "done" | "failed" | "cancelled";
  result: string | null;
  deliverable_path: string | null;
  provider_id: string | null;
  tokens_used: number;
  duration_ms: number;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRow {
  id: number;
  task_id: number | null;
  peer_id: string;
  title: string;
  detail: string;
  options_json: string;
  status: "open" | "approved" | "rejected" | "expired";
  choice_index: number | null;
  reply_text: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface SnapshotRow {
  id: number;
  task_id: number | null;
  target_path: string;
  backup_path: string | null;
  action: "create" | "modify";
  reverted: number;
  created_at: string;
}

export interface EventRow {
  id: number;
  kind: string;
  title: string;
  detail: string;
  created_at: string;
}

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export class KoraDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = join(DATA_DIR, "kora.db")) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        layer TEXT NOT NULL,
        summary TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 3,
        hits INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'chat',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        peer_id TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        result TEXT,
        deliverable_path TEXT,
        provider_id TEXT,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER,
        peer_id TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        choice_index INTEGER,
        reply_text TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER,
        target_path TEXT NOT NULL,
        backup_path TEXT,
        action TEXT NOT NULL,
        reverted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_peer_id ON messages(peer_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_id ON tasks(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_approvals_peer_status ON approvals(peer_id, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_reverted ON snapshots(reverted, id DESC);
    `);
  }

  private now(): string {
    return new Date().toISOString();
  }

  addMessage(channel: string, peerId: string, role: "user" | "assistant", content: string, meta?: unknown): number {
    const res = this.db
      .prepare("INSERT INTO messages (channel, peer_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(channel, peerId, role, content, meta ? JSON.stringify(meta) : null, this.now());
    return Number(res.lastInsertRowid);
  }

  getRecentMessages(peerId: string, limit = 14): MessageRow[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE peer_id = ? ORDER BY id DESC LIMIT ?")
      .all(peerId, limit) as unknown as MessageRow[];
    return rows.reverse();
  }

  listAllRecentMessages(limit = 30): MessageRow[] {
    const rows = this.db
      .prepare("SELECT * FROM messages ORDER BY id DESC LIMIT ?")
      .all(limit) as unknown as MessageRow[];
    return rows.reverse();
  }

  upsertMemory(layer: MemoryRow["layer"], summary: string, importance = 3, source = "chat"): number {
    const clean = summary.trim();
    if (!clean) return 0;
    const existing = this.db
      .prepare("SELECT id, hits, importance FROM memories WHERE summary = ? LIMIT 1")
      .get(clean) as { id: number; hits: number; importance: number } | undefined;
    if (existing) {
      this.db
        .prepare("UPDATE memories SET hits = ?, importance = ?, updated_at = ? WHERE id = ?")
        .run(existing.hits + 1, Math.max(existing.importance, importance), this.now(), existing.id);
      return existing.id;
    }
    const ts = this.now();
    const res = this.db
      .prepare(
        "INSERT INTO memories (layer, summary, importance, hits, source, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
      )
      .run(layer, clean, importance, source, ts, ts);
    return Number(res.lastInsertRowid);
  }

  listMemories(limit = 30): MemoryRow[] {
    return this.db
      .prepare("SELECT * FROM memories ORDER BY importance DESC, hits DESC, updated_at DESC LIMIT ?")
      .all(limit) as unknown as MemoryRow[];
  }

  createTask(peerId: string, title: string, instruction: string, providerId: string): number {
    const ts = this.now();
    const res = this.db
      .prepare(
        "INSERT INTO tasks (peer_id, title, instruction, status, provider_id, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(peerId, title, instruction, providerId, ts, ts);
    return Number(res.lastInsertRowid);
  }

  updateTask(
    id: number,
    patch: Partial<Pick<TaskRow, "status" | "result" | "deliverable_path" | "tokens_used" | "duration_ms">>,
  ): void {
    const sets: string[] = ["updated_at = ?"];
    const params: (string | number | null)[] = [this.now()];
    if (patch.status !== undefined) { sets.push("status = ?"); params.push(patch.status); }
    if (patch.result !== undefined) { sets.push("result = ?"); params.push(patch.result); }
    if (patch.deliverable_path !== undefined) { sets.push("deliverable_path = ?"); params.push(patch.deliverable_path); }
    if (patch.tokens_used !== undefined) { sets.push("tokens_used = ?"); params.push(patch.tokens_used); }
    if (patch.duration_ms !== undefined) { sets.push("duration_ms = ?"); params.push(patch.duration_ms); }
    params.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  getTask(id: number): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
  }

  listTasks(limit = 20): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(limit) as unknown as TaskRow[];
  }

  createApproval(taskId: number | null, peerId: string, title: string, detail: string, options: string[]): number {
    // Expire any previous open approvals for this peer so stale requests can never trigger unexpectedly later
    this.expireOpenApprovalsForPeer(peerId, "被新审批取代");
    const res = this.db
      .prepare(
        "INSERT INTO approvals (task_id, peer_id, title, detail, options_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
      )
      .run(taskId, peerId, title, detail, JSON.stringify(options), this.now());
    return Number(res.lastInsertRowid);
  }

  expireOpenApprovalsForPeer(peerId: string, reason = "已超时自动取消"): void {
    const openRows = this.db
      .prepare("SELECT id, task_id FROM approvals WHERE peer_id = ? AND status = 'open'")
      .all(peerId) as Array<{ id: number; task_id: number | null }>;
    const ts = this.now();
    for (const row of openRows) {
      this.db
        .prepare("UPDATE approvals SET status = 'expired', reply_text = ?, resolved_at = ? WHERE id = ?")
        .run(reason, ts, row.id);
      if (row.task_id) {
        this.db
          .prepare("UPDATE tasks SET status = 'cancelled', result = ?, updated_at = ? WHERE id = ? AND status = 'waiting_approval'")
          .run(reason, ts, row.task_id);
      }
    }
  }

  getOpenApprovalForPeer(peerId: string, ttlMs = APPROVAL_TTL_MS): ApprovalRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE peer_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
      .get(peerId) as unknown as ApprovalRow | undefined;
    if (!row) return undefined;
    const age = Date.now() - Date.parse(row.created_at);
    if (Number.isFinite(age) && age > ttlMs) {
      this.expireOpenApprovalsForPeer(peerId, "审批超过 24 小时已自动过期");
      return undefined;
    }
    return row;
  }

  resolveApproval(id: number, status: "approved" | "rejected" | "expired", choiceIndex: number | null, replyText: string): void {
    this.db
      .prepare("UPDATE approvals SET status = ?, choice_index = ?, reply_text = ?, resolved_at = ? WHERE id = ?")
      .run(status, choiceIndex, replyText, this.now(), id);
  }

  addSnapshot(taskId: number | null, targetPath: string, backupPath: string | null, action: SnapshotRow["action"]): number {
    const res = this.db
      .prepare(
        "INSERT INTO snapshots (task_id, target_path, backup_path, action, reverted, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run(taskId, targetPath, backupPath, action, this.now());
    return Number(res.lastInsertRowid);
  }

  getLatestActiveSnapshot(): SnapshotRow | undefined {
    return this.db
      .prepare("SELECT * FROM snapshots WHERE reverted = 0 ORDER BY id DESC LIMIT 1")
      .get() as unknown as SnapshotRow | undefined;
  }

  markSnapshotReverted(id: number): void {
    this.db.prepare("UPDATE snapshots SET reverted = 1 WHERE id = ?").run(id);
  }

  listSnapshots(limit = 20): SnapshotRow[] {
    return this.db.prepare("SELECT * FROM snapshots ORDER BY id DESC LIMIT ?").all(limit) as unknown as SnapshotRow[];
  }

  logEvent(kind: string, title: string, detail: string): void {
    this.db
      .prepare("INSERT INTO events (kind, title, detail, created_at) VALUES (?, ?, ?, ?)")
      .run(kind, title, detail, this.now());
  }

  listEvents(limit = 40): EventRow[] {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as unknown as EventRow[];
  }

  setKV(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(key, value, this.now());
  }

  getKV(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  addTokens(delta: number): void {
    if (!delta || delta <= 0) return;
    const prev = Number(this.getKV("extra_tokens") ?? "0") || 0;
    this.setKV("extra_tokens", String(prev + delta));
  }

  getStats(): {
    totalMessages: number;
    totalMemories: number;
    totalTasks: number;
    completedTasks: number;
    openApprovals: number;
    totalSnapshots: number;
    totalTokens: number;
  } {
    const count = (sql: string): number => {
      const r = this.db.prepare(sql).get() as { c: number } | undefined;
      return r?.c ?? 0;
    };
    return {
      totalMessages: count("SELECT COUNT(*) AS c FROM messages"),
      totalMemories: count("SELECT COUNT(*) AS c FROM memories"),
      totalTasks: count("SELECT COUNT(*) AS c FROM tasks"),
      completedTasks: count("SELECT COUNT(*) AS c FROM tasks WHERE status = 'done'"),
      openApprovals: count("SELECT COUNT(*) AS c FROM approvals WHERE status = 'open'"),
      totalSnapshots: count("SELECT COUNT(*) AS c FROM snapshots"),
      totalTokens:
        count("SELECT COALESCE(SUM(tokens_used), 0) AS c FROM tasks") +
        (Number(this.getKV("extra_tokens") ?? "0") || 0),
    };
  }

  close(): void {
    this.db.close();
  }
}
