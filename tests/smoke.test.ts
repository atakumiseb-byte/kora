import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KoraDatabase } from "../src/db.ts";
import { MemoryEngine } from "../src/brain/memory.ts";
import { assessInstructionRisk, SnapshotManager } from "../src/security.ts";
import { extractInboundContent, splitWechatText } from "../src/channels/weixin-ilink.ts";
import { parseDeliverableOutput, stripMarkdownNoise } from "../src/brain/agent.ts";
import { SkillRegistry } from "../src/brain/skills.ts";

test("KoraDatabase persists messages, memories, tasks, and approvals", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-test-"));
  try {
    const db = new KoraDatabase(join(dir, "kora.db"));
    db.addMessage("weixin-ilink", "u1", "user", "记住以后叫我小明");
    assert.equal(db.getRecentMessages("u1").length, 1);

    const mem = new MemoryEngine(db);
    const saved = mem.rememberExplicit("记住：每天早上8点提醒我看日程");
    assert.equal(saved.saved, true);
    const recalled = mem.recall("日程提醒");
    assert.equal(recalled.length, 1);
    assert.match(recalled[0].summary, /日程/);

    // Plain sentence starting with "以后" that is not a nickname/remember command should NOT be hijacked
    assert.equal(mem.rememberExplicit("以后帮我整理一份季度总结").saved, false);
    assert.equal(mem.rememberExplicit("以后叫我Alex").saved, true);

    const taskId = db.createTask("u1", "整理简报", "帮我整理一份简报", "codex-cli");
    db.updateTask(taskId, { status: "done", tokens_used: 1200, duration_ms: 3500 });
    const stats = db.getStats();
    assert.equal(stats.completedTasks, 1);
    assert.equal(stats.totalTokens, 1200);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SnapshotManager captures and reverts file edits cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-snap-"));
  try {
    const db = new KoraDatabase(join(dir, "kora.db"));
    const snaps = new SnapshotManager(db, join(dir, "snaps"));
    const target = join(dir, "demo.txt");
    writeFileSync(target, "original-v1", "utf-8");

    snaps.captureBeforeWrite(1, target);
    writeFileSync(target, "modified-v2", "utf-8");
    assert.equal(readFileSync(target, "utf-8"), "modified-v2");

    const reverted = snaps.revertLatest();
    assert.equal(reverted.ok, true);
    assert.equal(readFileSync(target, "utf-8"), "original-v1");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Risk assessment catches high-risk instructions and passes safe ones", () => {
  assert.equal(assessInstructionRisk("帮我把笔记整理成一份总结").level, "safe");
  assert.equal(assessInstructionRisk("帮我删除全部旧日志文件夹").level, "high");
  assert.equal(assessInstructionRisk("执行 rm -rf ./old").level, "high");
  assert.equal(assessInstructionRisk("Please export key from config").level, "high");
});

test("WeChat iLink helpers parse inbound payloads, split text safely, and preserve code blocks", () => {
  const parsed = extractInboundContent({
    from_user_id: "u1",
    item_list: [{ type: 1, text_item: { text: "  在吗  " } }],
  });
  assert.deepEqual(parsed, { text: "在吗", rawType: "text" });

  const voice = extractInboundContent({
    from_user_id: "u1",
    item_list: [{ type: 3, voice_item: { text: "语音转文字测试" } }],
  });
  assert.deepEqual(voice, { text: "语音转文字测试", rawType: "voice" });

  assert.deepEqual(splitWechatText("   "), []);
  const chunks = splitWechatText("A".repeat(2500), 1000);
  assert.equal(chunks.length, 3);

  // Emoji surrogate pair must never be split down the middle
  const emojiText = "A".repeat(9) + "😀" + "B".repeat(5);
  const emojiChunks = splitWechatText(emojiText, 10);
  assert.equal(emojiChunks.join(""), emojiText);
  assert.ok(emojiChunks.every((c) => !/[\uD800-\uDBFF]$/.test(c)));

  assert.equal(stripMarkdownNoise("### 标题\n**加粗**文本"), "标题\n加粗文本");
  const codeBlock = "```python\n# keep comment\ndef fn(**kwargs):\n    return 2**3 + a**b\n```";
  assert.equal(stripMarkdownNoise(codeBlock), codeBlock);
  assert.equal(stripMarkdownNoise("计算 2**3 + a**b 即可"), "计算 2**3 + a**b 即可");

  const parsedDoc = parseDeliverableOutput(
    '<kora_file name="summary.md">完整正文</kora_file><kora_reply>整理好了。</kora_reply>',
    "fallback.md",
  );
  assert.equal(parsedDoc.fileName, "summary.md");
  assert.equal(parsedDoc.fileContent, "完整正文");
  assert.equal(parsedDoc.replyText, "整理好了。");

  const singleQuoted = parseDeliverableOutput(
    "<kora_file name='notes.md'>hello</kora_file><kora_reply>done</kora_reply>",
    "fallback.md",
  );
  assert.equal(singleQuoted.fileName, "notes.md");
  assert.equal(singleQuoted.fileContent, "hello");
});

test("SkillRegistry discovers local skills, parses multiline YAML, and creates new SKILL.md entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-skills-"));
  try {
    const reg = new SkillRegistry({ customRoots: [{ dir, source: "test" }] });
    reg.createQuickSkill("daily-notes", "每日笔记摘要与待办整理", "按重点整理当日待办清单。", dir);
    const list = reg.listSkills();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "daily-notes");
    const matched = reg.matchSkills("帮我整理每日笔记摘要");
    assert.equal(matched.length, 1);
    assert.match(matched[0].excerpt, /待办清单/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
