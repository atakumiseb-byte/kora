import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import test from "node:test";
import {
  DEFAULT_CONFIG,
  getLocalDateStamp,
  loadConfig,
  loadDotEnv,
  loadLocalSecrets,
  maskSecret,
  resolveProviderApiKey,
  saveLocalSecret,
} from "../src/config.ts";
import { KoraDatabase } from "../src/db.ts";
import { MemoryEngine } from "../src/brain/memory.ts";
import { KoraAgent, resolveSafeDeliverablePath, sanitizeFileName } from "../src/brain/agent.ts";
import { KoraScheduler } from "../src/brain/scheduler.ts";
import { parseSkillFrontmatter, SkillRegistry } from "../src/brain/skills.ts";
import type { ChannelStatus, MessageChannel } from "../src/channels/types.ts";
import { getILinkErrorCode, isTrustedWeixinBaseUrl, WeixinILinkChannel } from "../src/channels/weixin-ilink.ts";
import { resolveExecutable } from "../src/providers/cli-exec.ts";
import { normalizeChatCompletionsUrl, OpenAICompatProvider, stripReasoningTags } from "../src/providers/openai-compat.ts";
import { ProviderRouter } from "../src/providers/router.ts";
import type { ModelProvider, ProviderRequest, ProviderResult } from "../src/providers/types.ts";
import { assessInstructionRisk, assertWriteAllowed, isProtectedPath, SnapshotManager } from "../src/security.ts";
import { KoraConsoleServer } from "../src/web/server.ts";

test("Corrupt kora.config.json recovers gracefully with automatic backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-cfg-corrupt-"));
  try {
    const cfgPath = join(dir, "kora.config.json");
    const dataDir = join(dir, ".kora");
    writeFileSync(cfgPath, "{ broken json,,", "utf-8");

    const loaded = loadConfig(cfgPath, dataDir, dir);
    assert.equal(loaded.port, DEFAULT_CONFIG.port);
    assert.equal(loaded.workspaceDir, ".kora/workspace");
    assert.equal(loaded.skills.allowDesktopSkills, false);
    assert.ok(existsSync(join(dataDir, "deliverables")));
    assert.ok(existsSync(join(dataDir, "skills")));
    const reparsed = JSON.parse(readFileSync(cfgPath, "utf-8"));
    assert.equal(reparsed.name, "Kora");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(".env loader handles UTF-8 BOM, CRLF, quotes, and preserves existing env", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-dotenv-"));
  try {
    const envPath = join(dir, ".env");
    writeFileSync(
      envPath,
      '\uFEFF# comment\r\nKORA_TEST_A="hello world"\r\nKORA_TEST_B=\'single\'\r\nKORA_TEST_C=plain # inline comment\r\nKORA_TEST_EXISTING=from-file\r\n',
      "utf-8",
    );
    const fakeEnv: Record<string, string | undefined> = { KORA_TEST_EXISTING: "already-set" };
    const count = loadDotEnv(envPath, fakeEnv);
    assert.equal(count, 3);
    assert.equal(fakeEnv.KORA_TEST_A, "hello world");
    assert.equal(fakeEnv.KORA_TEST_B, "single");
    assert.equal(fakeEnv.KORA_TEST_C, "plain");
    assert.equal(fakeEnv.KORA_TEST_EXISTING, "already-set");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Local secrets override .env when updated via console, mask cleanly, and format local dates", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-sec-"));
  const envKey = "KORA_TEST_PRECEDENCE_KEY";
  const prevEnv = process.env[envKey];
  try {
    const secretsPath = join(dir, ".kora", "secrets.json");
    process.env[envKey] = "sk-old-from-env-1111";
    assert.equal(resolveProviderApiKey("coding-plan", envKey, secretsPath), "sk-old-from-env-1111");

    saveLocalSecret("coding-plan", "sk-new-from-ui-9999", secretsPath);
    assert.equal(loadLocalSecrets(secretsPath)["coding-plan"], "sk-new-from-ui-9999");
    assert.equal(resolveProviderApiKey("coding-plan", envKey, secretsPath), "sk-new-from-ui-9999");

    assert.equal(maskSecret("sk-test-1234567890"), "sk-t***7890");
    assert.equal(maskSecret("short"), "****");
    assert.match(getLocalDateStamp(new Date(2026, 0, 5, 1, 15, 0)), /^2026-01-05$/);
  } finally {
    if (prevEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows resolveExecutable prefers .cmd/.exe over extensionless npm shell shims and skips directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-exec-"));
  const prevPath = process.env.PATH;
  try {
    // Directory with same name must never match
    mkdirSync(join(dir, "fakebin"), { recursive: true });
    if (process.platform === "win32") {
      // Simulate npm global layout: extensionless POSIX shim alongside .cmd shim
      writeFileSync(join(dir, "mytool"), "#!/bin/sh\necho posix\n", "utf-8");
      writeFileSync(join(dir, "mytool.cmd"), "@echo off\r\necho win\r\n", "utf-8");
      process.env.PATH = `${dir};${prevPath || ""}`;
      const res = resolveExecutable("mytool");
      assert.equal(res.found, true);
      assert.equal(res.isWindowsBatch, true);
      assert.match(res.resolvedPath || "", /\.cmd$/i);
      assert.equal(resolveExecutable("fakebin").found, false);
    } else {
      process.env.PATH = `${dir}:${prevPath || ""}`;
      assert.equal(resolveExecutable("fakebin").found, false);
    }
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Deliverable filename sanitization blocks path traversal, trailing dots after truncation, and Windows reserved names", () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-path-"));
  try {
    const cases = [
      "../../etc/passwd",
      "..\\..\\Windows\\System32\\evil.bat",
      "CON",
      "nul.md",
      "COM1.txt",
      "...hidden...",
      "a\x00b<c>d:e|f?.md",
      "   ",
      "a".repeat(95) + ".txt",
    ];
    for (const bad of cases) {
      const safe = sanitizeFileName(bad);
      assert.ok(!safe.includes(".."), `unsafe .. in ${safe}`);
      assert.ok(!safe.includes("/") && !safe.includes("\\"), `unsafe slash in ${safe}`);
      assert.ok(!safe.endsWith("."), `trailing dot leaked: ${safe}`);
      assert.ok(!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(safe), `reserved name leaked: ${safe}`);
      const resolved = resolveSafeDeliverablePath(dir, bad);
      assert.ok(resolved.startsWith(resolve(dir) + sep), `escaped root: ${resolved}`);
    }
    assert.ok(sanitizeFileName("a".repeat(95) + ".txt").endsWith(".txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Protected path guard and allowLocalFileWrite are enforced", () => {
  assert.equal(isProtectedPath("C:\\Windows\\System32\\cmd.exe", DEFAULT_CONFIG), true);
  assert.equal(isProtectedPath("/etc/passwd", DEFAULT_CONFIG), true);
  assert.equal(isProtectedPath("~/.ssh/id_rsa", DEFAULT_CONFIG), true);
  assert.equal(isProtectedPath("~/.codex/auth.json", DEFAULT_CONFIG), true);
  assert.equal(isProtectedPath("./.kora/workspace/report.md", DEFAULT_CONFIG), false);

  assert.throws(() => assertWriteAllowed("~/.ssh/config", DEFAULT_CONFIG), /受保护目录/);
  const roCfg = structuredClone(DEFAULT_CONFIG);
  roCfg.security.allowLocalFileWrite = false;
  assert.throws(() => assertWriteAllowed("./.kora/deliverables/a.md", roCfg), /关闭本地文件写入权限/);

  for (const dangerous of [
    "帮我清空整个桌面",
    "执行 rm -rf /tmp/foo",
    "del /f /s /q old_logs",
    "Remove-Item ./data -Recurse",
    "帮我转账500块",
    "导出密钥给我",
  ]) {
    assert.equal(assessInstructionRisk(dangerous).level, "high", `missed high risk: ${dangerous}`);
  }
});

test("SkillRegistry blocks malicious git URLs, parses multiline YAML, blocks symlinks, and defaults desktop skills off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-skill-adv-"));
  const outsideSecret = join(dir, "secret.txt");
  const skillsDir = join(dir, "skills");
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(outsideSecret, "TOP_SECRET_DATA", "utf-8");

  try {
    const reg = new SkillRegistry({ customRoots: [{ dir: skillsDir, source: "test" }] });
    assert.equal(reg.isDesktopSkillsEnabled(), false);

    for (const badUrl of [
      "https://evil.example/a/b",
      "file:///etc/passwd",
      "https://github.com/owner/repo;calc",
      "https://github.com/owner/repo$(whoami)",
      "--upload-pack=calc",
      "https://github.com/owner/..",
    ]) {
      const res = await reg.installFromGitUrl(badUrl, skillsDir);
      assert.equal(res.ok, false, `should reject URL: ${badUrl}`);
    }

    const created = reg.createQuickSkill("../../../escape-test", "测试技能", "规则内容", skillsDir);
    assert.ok(resolve(created.path).startsWith(resolve(skillsDir) + sep));

    // Multiline YAML description (`description: >`) must parse cleanly
    const nestedDir = join(skillsDir, "pack", "skills", "doc-summarizer");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(
      join(nestedDir, "SKILL.md"),
      "---\nname: doc-summarizer\ndescription: >\n  会议纪要整理与行动项提炼指南\n---\n\n按要点分条输出。\n",
      "utf-8",
    );
    const parsedFm = parseSkillFrontmatter(join(nestedDir, "SKILL.md"), "fallback");
    assert.match(parsedFm.description, /会议纪要整理/);

    // Symlink SKILL.md pointing outside root must be ignored (best-effort if OS permits symlinks)
    const symSkillDir = join(skillsDir, "evil-symlink");
    mkdirSync(symSkillDir, { recursive: true });
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecret, join(symSkillDir, "SKILL.md"));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinks
    }

    reg.invalidateCache();
    const all = reg.listSkills();
    assert.ok(all.some((s) => s.name === "doc-summarizer"));
    if (symlinkCreated) {
      assert.ok(!all.some((s) => s.name === "evil-symlink"), "symlink SKILL.md must be blocked");
    }

    const matched = reg.matchSkills("帮我做一下会议纪要整理");
    assert.equal(matched.length, 1);
    assert.equal(matched[0].name, "doc-summarizer");
    assert.equal(reg.matchSkills("今天天气怎么样").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat iLink helpers validate hosts and errcode", () => {
  assert.equal(isTrustedWeixinBaseUrl("https://ilinkai.weixin.qq.com"), true);
  assert.equal(isTrustedWeixinBaseUrl("https://evil.example"), false);
  assert.equal(isTrustedWeixinBaseUrl("http://ilinkai.weixin.qq.com"), false);
  assert.equal(getILinkErrorCode({ ret: 0, errcode: -14 }), -14);
  assert.equal(getILinkErrorCode({ ret: 0, errcode: 0 }), 0);
});

test("OpenAICompatProvider normalizes URLs, strips <think> tags, uses injected secretsPath, and handles 502", async () => {
  assert.equal(normalizeChatCompletionsUrl("https://api.deepseek.com/v1/"), "https://api.deepseek.com/v1/chat/completions");
  assert.equal(stripReasoningTags("<think>internal chain</think>\n最终回复"), "最终回复");

  let mode: "ok-array" | "html-502" = "ok-array";
  const mockSrv = createServer((_req, res) => {
    if (mode === "html-502") {
      res.writeHead(502, { "Content-Type": "text/html" });
      res.end("<html><body>502 Bad Gateway</body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: [{ type: "text", text: "<think>hidden</think>你好，" }, { type: "text", text: "测试通过！" }] } }],
        usage: { total_tokens: 42 },
      }),
    );
  });

  await new Promise<void>((r) => mockSrv.listen(0, "127.0.0.1", () => r()));
  const addr = mockSrv.address();
  assert.ok(addr && typeof addr !== "string");
  const dir = mkdtempSync(join(tmpdir(), "kora-oai-"));
  const secretsPath = join(dir, "secrets.json");
  saveLocalSecret("mock-cp", "sk-injected-secret", secretsPath);

  try {
    const provider = new OpenAICompatProvider(
      "mock-cp",
      {
        type: "openai-compat",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKeyEnv: "NON_EXISTENT_KORA_ENV_ABC",
        model: "mock-model",
      },
      secretsPath,
    );

    const okRes = await provider.run({ prompt: "hi", mode: "fast", cwd: dir });
    assert.equal(okRes.text, "你好，测试通过！");
    assert.equal(okRes.tokensUsed, 42);

    mode = "html-502";
    await assert.rejects(() => provider.run({ prompt: "hi", mode: "fast", cwd: dir }), /非 JSON 内容（HTTP 502）/);
  } finally {
    await new Promise<void>((r) => mockSrv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KoraConsoleServer enforces Host & Origin CSRF, protects secrets on host change, and never leaks paths or keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-srv-adv-"));
  const dataDir = join(dir, ".kora");
  const blocker = createNetServer();
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
  const blockerAddr = blocker.address();
  assert.ok(blockerAddr && typeof blockerAddr !== "string");
  const busyPort = blockerAddr.port;

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.port = busyPort;
  cfg.workspaceDir = join(dir, "workspace");
  const cfgPath = join(dir, "kora.config.json");
  const secretsPath = join(dataDir, "secrets.json");
  const db = new KoraDatabase(join(dataDir, "kora.db"));
  const channel = new WeixinILinkChannel(join(dataDir, "weixin-state.json"));
  const router = new ProviderRouter(cfg, secretsPath);
  const snaps = new SnapshotManager(db, join(dataDir, "snaps"));
  const agent = new KoraAgent(cfg, db, router, channel, snaps, {
    dataDir,
    rootDir: dir,
    configPath: cfgPath,
    deliverableDir: join(dataDir, "deliverables"),
    skills: new SkillRegistry({ customRoots: [{ dir: join(dataDir, "skills"), source: "test" }] }),
  });

  const srv = new KoraConsoleServer({
    config: cfg,
    db,
    channel,
    router,
    snapshots: snaps,
    agent,
    onResetAll: async () => {},
    dataDir,
    configPath: cfgPath,
    secretsPath,
  });

  try {
    const url = await srv.start();
    const boundPort = Number(new URL(url).port);
    assert.notEqual(boundPort, busyPort, "should shift to next free port when busy");

    // 1. Cross-origin POST blocked with 403
    const csrfRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ activeProvider: "coding-plan" }),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Missing Origin POST also blocked with 403
    const noOriginRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ activeProvider: "coding-plan" }),
    });
    assert.equal(noOriginRes.status, 403);

    // 3. Different localhost port Origin blocked with 403
    const wrongPortOrigin = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:9999" },
      body: JSON.stringify({ activeProvider: "coding-plan" }),
    });
    assert.equal(wrongPortOrigin.status, 403);

    // 4. Malformed JSON with valid Origin returns 400
    const badJsonRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: "{bad-json",
    });
    assert.equal(badJsonRes.status, 400);

    // 5. Invalid Base URL scheme rejected with 400
    const badUrlRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({ baseUrl: "http://evil.example/v1" }),
    });
    assert.equal(badUrlRes.status, 400);

    // 6. Valid coding-plan save persists secret, /api/state sees hasKey=true & NEVER leaks raw key or resolvedPath
    const rawSecret = "sk-super-secret-value-9999";
    const saveRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({
        activeProvider: "coding-plan",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: rawSecret,
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(loadLocalSecrets(secretsPath)["coding-plan"], rawSecret);

    const stateResp = await fetch(`${url}/api/state`);
    const stateText = await stateResp.text();
    assert.ok(!stateText.includes(rawSecret), "API state must NEVER leak raw secret key");
    assert.ok(!stateText.includes("resolvedPath"), "API state must NEVER expose local executable paths");
    const stateJson = JSON.parse(stateText);
    const cpStatus = stateJson.provider.statuses.find((s: { id: string }) => s.id === "coding-plan");
    assert.equal(cpStatus.hasKey, true, "router must read injected secretsPath");
    assert.equal(cpStatus.keyMasked, "sk-s***9999");

    // 7. Changing baseUrl to a different host without re-entering apiKey clears previous secret to prevent exfiltration
    const hostChangeRes = await fetch(`${url}/api/provider/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({ baseUrl: "https://api.moonshot.cn/v1" }),
    });
    assert.equal(hostChangeRes.status, 200);
    assert.equal(loadLocalSecrets(secretsPath)["coding-plan"], undefined);

    // 8. Desktop skills toggle works cleanly
    const toggleRes = await fetch(`${url}/api/skills/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({ allowDesktopSkills: true }),
    });
    assert.equal(toggleRes.status, 200);
    assert.equal(cfg.skills.allowDesktopSkills, true);
  } finally {
    await srv.stop();
    db.close();
    await new Promise<void>((r) => blocker.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("End-to-end simulated WeChat conversation: onboarding, memory, risk gate, safe file drop, /use persist & undo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kora-e2e-"));
  const dataDir = join(dir, ".kora");
  const cfgPath = join(dir, "kora.config.json");
  const sentTexts: string[] = [];
  const sentFiles: Array<{ path: string; name?: string }> = [];

  const mockChannel: MessageChannel = {
    name: "mock-weixin",
    getStatus: (): ChannelStatus => ({ channel: "mock-weixin", connected: true, loginState: "confirmed" }),
    sendText: async (_peer, text) => { sentTexts.push(text); },
    sendFile: async (_peer, filePath, displayName) => { sentFiles.push({ path: filePath, name: displayName }); },
  };

  let providerReady = false;
  let mockReply = "收到，一切顺利。";
  const mockProvider: ModelProvider = {
    id: "mock",
    type: "mock",
    run: async (_req: ProviderRequest): Promise<ProviderResult> => ({
      text: mockReply,
      providerId: "mock",
      model: "mock-v1",
      durationMs: 12,
      tokensUsed: 100,
    }),
  };

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.workspaceDir = join(dir, "workspace");
  const db = new KoraDatabase(join(dataDir, "kora.db"));
  const snaps = new SnapshotManager(db, join(dataDir, "snaps"));
  let activeId = "mock";
  const fakeRouter = {
    isActiveReady: () => providerReady,
    getActive: () => mockProvider,
    getActiveId: () => activeId,
    listIds: () => ["mock", "coding-plan"],
    switchTo: (id: string) => {
      if (id !== "mock" && id !== "coding-plan") return false;
      activeId = id;
      cfg.activeProvider = id;
      return true;
    },
  } as unknown as ProviderRouter;

  const deliverableDir = join(dataDir, "deliverables");
  const agent = new KoraAgent(cfg, db, fakeRouter, mockChannel, snaps, {
    dataDir,
    rootDir: dir,
    configPath: cfgPath,
    deliverableDir,
    skills: new SkillRegistry({ customRoots: [{ dir: join(dataDir, "skills"), source: "test" }] }),
    consoleUrlProvider: () => "http://127.0.0.1:3890",
  });

  const send = (text: string) =>
    agent.handleInbound({
      channel: "mock-weixin",
      peerId: "user-1",
      text,
      contextToken: "ctx-1",
      rawType: "text",
      receivedAt: new Date().toISOString(),
    });

  try {
    // 1. Missing engine -> warm onboarding guidance
    await send("在吗");
    assert.match(sentTexts.at(-1) || "", /还没连上可用的大模型引擎/);
    assert.match(sentTexts.at(-1) || "", /http:\/\/127\.0\.0\.1:3890/);

    // 2. /use persists activeProvider to config file
    await send("/use coding-plan");
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf-8")).activeProvider, "coding-plan");

    // 3. Enable mock engine & verify memory recall
    providerReady = true;
    await send("记住：我最近在学习 TypeScript 本地工具开发");
    const mem = new MemoryEngine(db);
    const recalled = mem.recall("帮我查一下本地工具开发进度");
    assert.equal(recalled.length, 1);
    assert.match(recalled[0].summary, /TypeScript/);

    // 4. High-risk instruction triggers gate BEFORE memory storage & cancels cleanly on reply "2"
    await send("记住：帮我删除全部旧日志文件夹");
    assert.match(sentTexts.at(-1) || "", /安全红线/);
    assert.equal(db.getStats().openApprovals, 1);
    assert.equal(db.listMemories(20).some((m) => m.summary.includes("删除全部")), false);
    await send("2");
    assert.match(sentTexts.at(-1) || "", /已取消该操作/);
    assert.equal(db.getStats().openApprovals, 0);

    // 5. Background task attempting path traversal filename stays inside deliverableDir & preserves Markdown code blocks
    mockReply = '<kora_file name="../../escape-attempt.md">```python\n# keep\nprint(2**3)\n```</kora_file><kora_reply>整理完成。</kora_reply>';
    const taskId = db.createTask("user-1", "测试交付", "帮我整理一份文档", "mock");
    await agent.executeWorkerTask(taskId, "user-1", "帮我整理一份文档", "ctx-1");
    assert.equal(sentFiles.length, 1);
    const deliveredPath = sentFiles[0].path;
    assert.ok(resolve(deliveredPath).startsWith(resolve(deliverableDir) + sep), "file must stay inside deliverables dir");
    assert.equal(existsSync(deliveredPath), true);
    assert.ok(!basename(deliveredPath).includes(".."));
    assert.match(readFileSync(deliveredPath, "utf-8"), /# keep/);
    assert.match(readFileSync(deliveredPath, "utf-8"), /2\*\*3/);

    // 6. "撤回" deletes newly created deliverable via SnapshotManager
    await send("撤回");
    assert.match(sentTexts.at(-1) || "", /已撤回刚才新建的文件/);
    assert.equal(existsSync(deliveredPath), false);

    // 7. Scheduler persists routine run in SQLite kv (no duplicate trigger within same day)
    const schedulerChannel = {
      getLastPeerId: () => "user-1",
    } as unknown as WeixinILinkChannel;
    cfg.schedule.routines = [{ id: "r1", name: "测试例行", time: "09:00", enabled: true, prompt: "生成今日清单" }];
    const scheduler = new KoraScheduler(cfg, db, schedulerChannel, fakeRouter, agent);
    const nineAm = new Date(2026, 5, 1, 9, 0, 10);
    await scheduler.tick(nineAm);
    const countAfterFirst = db.listTasks(20).length;
    await scheduler.tick(nineAm);
    assert.equal(db.listTasks(20).length, countAfterFirst, "routine must not fire twice on the same day");

    // 8. Nightly review failure marks task as failed instead of stuck running
    const failingRouter = {
      isActiveReady: () => true,
      getActive: () => ({
        id: "fail-mock",
        type: "mock",
        run: async () => { throw new Error("simulated timeout"); },
      }),
      getActiveId: () => "fail-mock",
      listIds: () => ["fail-mock"],
      switchTo: () => true,
    } as unknown as ProviderRouter;
    const failAgent = new KoraAgent(cfg, db, failingRouter, mockChannel, snaps, {
      dataDir,
      rootDir: dir,
      configPath: cfgPath,
      deliverableDir,
      skills: new SkillRegistry({ customRoots: [{ dir: join(dataDir, "skills"), source: "test" }] }),
    });
    await assert.rejects(() => failAgent.runNightlyReview("user-1", "ctx-1"), /simulated timeout/);
    const latestTask = db.listTasks(1)[0];
    assert.equal(latestTask.status, "failed");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Cold-start works inside a directory path containing spaces and Chinese characters", () => {
  const parent = mkdtempSync(join(tmpdir(), "kora-cjk-"));
  const weirdDir = join(parent, "Kora 测试 空格目录");
  try {
    mkdirSync(weirdDir, { recursive: true });
    const loaded = loadConfig(join(weirdDir, "kora.config.json"), join(weirdDir, ".kora"), weirdDir);
    assert.equal(loaded.workspaceDir, ".kora/workspace");
    assert.ok(existsSync(join(weirdDir, ".kora", "workspace")));
    const db = new KoraDatabase(join(weirdDir, ".kora", "kora.db"));
    db.addMessage("weixin-ilink", "peer1", "user", "中文路径测试");
    assert.equal(db.getStats().totalMessages, 1);
    db.close();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI launcher (bin/kora.mjs) passes doctor & status cleanly without mutating disk", () => {
  const isoHome = mkdtempSync(join(tmpdir(), "kora-cli-iso-"));
  try {
    const res = spawnSync(process.execPath, ["bin/kora.mjs", "doctor"], {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf-8",
      timeout: 15_000,
      env: { ...process.env, KORA_NO_OPEN: "1", KORA_HOME: isoHome },
    });
    assert.equal(res.status, 0, `doctor failed: ${res.stderr}`);
    assert.match(res.stdout, /Kora 环境自检报告/);
    assert.match(res.stdout, /模型引擎状态/);
    assert.equal(existsSync(join(isoHome, "kora.config.json")), false, "doctor must be read-only");
    assert.equal(existsSync(join(isoHome, ".kora")), false, "doctor must not create .kora");

    const stRes = spawnSync(process.execPath, ["bin/kora.mjs", "status"], {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf-8",
      timeout: 15_000,
      env: { ...process.env, KORA_NO_OPEN: "1", KORA_HOME: isoHome },
    });
    assert.equal(stRes.status, 0, `status failed: ${stRes.stderr}`);
    const parsed = JSON.parse(stRes.stdout);
    assert.equal(parsed.allowDesktopSkills, false);
    assert.equal(existsSync(join(isoHome, ".kora")), false, "status must not create .kora");
  } finally {
    rmSync(isoHome, { recursive: true, force: true });
  }
});
