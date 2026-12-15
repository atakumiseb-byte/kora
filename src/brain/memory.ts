import type { KoraDatabase, MemoryRow } from "../db.ts";

/**
 * Lightweight local layered memory engine.
 * Extracts durable facts/preferences/episodes from chat and retrieves top-K relevant entries.
 */
export class MemoryEngine {
  private readonly db: KoraDatabase;

  constructor(db: KoraDatabase) {
    this.db = db;
  }

  recall(query: string, limit = 8): MemoryRow[] {
    const all = this.db.listMemories(60);
    if (all.length === 0) return [];
    const tokens = tokenize(query);
    if (tokens.length === 0) return all.slice(0, limit);

    const scored = all.map((m) => {
      let score = m.importance * 2 + Math.min(m.hits, 5);
      const lower = m.summary.toLowerCase();
      for (const tok of tokens) {
        if (lower.includes(tok)) score += 6;
      }
      return { row: m, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.row);
  }

  rememberExplicit(text: string): { saved: boolean; summary?: string } {
    const callMe = text.match(/^以后(叫我.+)$/);
    const explicit = text.match(/^(?:记住|帮我记一下|记一下|从今天起)[：:，,\s]*(.+)$/);
    const summary = (callMe?.[1] ?? explicit?.[1] ?? "").trim();
    if (summary.length < 2) return { saved: false };
    const layer: MemoryRow["layer"] = /叫我|称呼|说话|风格|别用|喜欢|讨厌|习惯/.test(summary) ? "preference" : "fact";
    this.db.upsertMemory(layer, summary, 5, "explicit");
    this.db.logEvent("memory_add", "写入长期记忆", `[${layer}] ${summary.slice(0, 80)}`);
    return { saved: true, summary };
  }

  extractPassiveSignals(userText: string): void {
    const clean = userText.trim();
    if (clean.length < 6) return;
    if (/以后叫我|我喜欢|我不喜欢|别再|习惯/.test(clean)) {
      this.db.upsertMemory("preference", clean.slice(0, 160), 4, "chat");
    } else if (/我最近在做|我在做|我的项目|下周要|明早要|截止|deadline/i.test(clean)) {
      this.db.upsertMemory("episode", clean.slice(0, 160), 4, "chat");
    }
  }

  formatForPrompt(memories: MemoryRow[]): string {
    if (memories.length === 0) return "（暂无长期记忆）";
    return memories.map((m) => `- [${m.layer}|权重${m.importance}] ${m.summary}`).join("\n");
  }
}

export function tokenize(input: string): string[] {
  const lower = input.toLowerCase();
  const tokens = new Set<string>();
  const ascii = lower.match(/[a-z0-9_-]{2,}/g) ?? [];
  for (const w of ascii) tokens.add(w);
  const cjkRuns = lower.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4) tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens].slice(0, 24);
}
