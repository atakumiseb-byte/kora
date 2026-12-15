import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { CONFIG_PATH, DATA_DIR, getLocalDateStamp, ROOT_DIR, saveConfig, type KoraConfig } from "../config.ts";
import type { InboundMessage, MessageChannel } from "../channels/types.ts";
import type { KoraDatabase } from "../db.ts";
import type { ProviderRouter } from "../providers/router.ts";
import { assertWriteAllowed, assessInstructionRisk, SnapshotManager } from "../security.ts";
import { MemoryEngine } from "./memory.ts";
import { appendSoulHabit, loadPersona } from "./persona.ts";
import { SkillRegistry } from "./skills.ts";

const BACKGROUND_TASK_HINT =
  /(帮我整理|整理一下|生成一份|写一份|做成文件|发我文件|写个脚本|建一个|调研一下|查一下并|汇总成|对比表|分析报告|后台|定时|每天)/;

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export interface AgentOptions {
  dataDir?: string;
  rootDir?: string;
  configPath?: string;
  deliverableDir?: string;
  skills?: SkillRegistry;
  consoleUrlProvider?: () => string;
}

export class KoraAgent {
  private config: KoraConfig;
  private db: KoraDatabase;
  private readonly router: ProviderRouter;
  private readonly channel: MessageChannel;
  private memory: MemoryEngine;
  private snapshots: SnapshotManager;
  private readonly skills: SkillRegistry;
  private readonly dataDir: string;
  private readonly rootDir: string;
  private readonly configPath: string;
  private readonly deliverableDir: string;
  private readonly consoleUrlProvider: () => string;
  private readonly runningPeers = new Set<string>();
  private nightlyRunning = false;

  constructor(
    config: KoraConfig,
    db: KoraDatabase,
    router: ProviderRouter,
    channel: MessageChannel,
    snapshots: SnapshotManager,
    options: AgentOptions = {},
  ) {
    this.config = config;
    this.db = db;
    this.router = router;
    this.channel = channel;
    this.memory = new MemoryEngine(db);
    this.snapshots = snapshots;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.rootDir = options.rootDir ?? ROOT_DIR;
    this.configPath = options.configPath ?? CONFIG_PATH;
    this.skills = options.skills ?? new SkillRegistry({ dataDir: this.dataDir, allowDesktopSkills: config.skills.allowDesktopSkills });
    this.deliverableDir = options.deliverableDir ?? join(this.dataDir, "deliverables");
    this.consoleUrlProvider = options.consoleUrlProvider ?? (() => `http://127.0.0.1:${this.config.port || 3890}`);
  }

  rebind(config: KoraConfig, db: KoraDatabase, snapshots: SnapshotManager): void {
    this.config = config;
    this.db = db;
    this.memory = new MemoryEngine(db);
    this.snapshots = snapshots;
    this.skills.setAllowDesktopSkills(config.skills.allowDesktopSkills);
  }

  getSkills(): SkillRegistry {
    return this.skills;
  }

  getSkillCount(): number {
    return this.skills.listSkills(120).length;
  }

  private getMissingEngineGuide(): string {
    const url = this.consoleUrlProvider();
    return [
      `我已经在微信就位了，但电脑上还没连上可用的大模型引擎（当前选中：${this.router.getActiveId()}）。`,
      `请在电脑浏览器打开 ${url} ，在「模型引擎与订阅设置」里：`,
      `1. 如果已安装并登录 Codex 或 Gemini CLI，直接一键切换即可；`,
      `2. 如果使用兼容 OpenAI 协议的包月套餐或 API，选好预设填入 Key 点保存就能直接开聊。`,
    ].join("\n");
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    const text = msg.text.trim();
    if (!text) return;

    this.db.addMessage(msg.channel, msg.peerId, "user", text, { rawType: msg.rawType });
    this.db.logEvent("inbound", "收到微信消息", `${msg.rawType} (${text.length} 字)`);

    // 1. Check pending approval reply ("1", "2", "同意", "拒绝")
    const openApproval = this.db.getOpenApprovalForPeer(msg.peerId);
    if (openApproval && /^(1|2|同意|批准|放行|确认|拒绝|取消|算了)$/i.test(text)) {
      await this.handleApprovalReply(openApproval.id, openApproval.task_id, msg.peerId, msg.contextToken, text);
      return;
    }

    // 2. Built-in instant slash/text commands
    if (/^(撤回|回滚|撤销上一步|\/undo)$/i.test(text)) {
      const res = this.snapshots.revertLatest();
      await this.replyText(msg.peerId, res.message, msg.contextToken);
      return;
    }

    if (/^(\/status|状态|账单)$/i.test(text)) {
      const st = this.db.getStats();
      const summary = [
        `Kora 在线待命`,
        `当前引擎：${this.router.getActiveId()}（${this.router.isActiveReady() ? "已就绪" : "未配置，请先在控制台配置"}）`,
        `累计记忆：${st.totalMemories} 条 ｜ 后台任务：${st.completedTasks}/${st.totalTasks} 已完成`,
        `已挂载技能：${this.getSkillCount()} 个 ｜ 文件快照：${st.totalSnapshots} 份 ｜ 累计 Tokens：${st.totalTokens.toLocaleString()}`,
      ].join("\n");
      await this.replyText(msg.peerId, summary, msg.contextToken);
      return;
    }

    if (/^(\/skills|查看技能|技能列表)$/i.test(text)) {
      const list = this.skills.listSkills(20);
      const preview = list.length
        ? list.slice(0, 12).map((s) => `· ${s.name}（${s.source}）`).join("\n")
        : "目前还没有已挂载的本地技能。发送“安装技能 https://github.com/仓库地址”或“新增技能：名称 - 规则”即可添加，也可以在控制台开启复用本机桌面端技能。";
      await this.replyText(msg.peerId, `当前已挂载 ${list.length} 个本地技能：\n${preview}`, msg.contextToken);
      return;
    }

    const installMatch = text.match(/^(?:\/install-skill|安装技能|帮我装个技能|帮我安装这个技能)[：:\s]+(https:\/\/\S+)/i);
    if (installMatch) {
      await this.replyText(msg.peerId, "收到，正在后台拉取并挂载这个技能，稍等一下。", msg.contextToken);
      const res = await this.skills.installFromGitUrl(installMatch[1]);
      this.db.logEvent("skill_install", res.ok ? "技能安装成功" : "技能安装失败", installMatch[1].slice(0, 120));
      await this.replyText(msg.peerId, res.message, msg.contextToken);
      return;
    }

    const createSkillMatch = text.match(/^(?:\/new-skill|新增技能|创建技能)[：:\s]+([^\n：:]+?)(?:\s+-\s+|\s*[：:]\s*)([\s\S]+)$/);
    if (createSkillMatch) {
      const skillName = createSkillMatch[1].trim();
      const instructions = createSkillMatch[2].trim();
      const created = this.skills.createQuickSkill(skillName, instructions.slice(0, 80), instructions);
      this.db.logEvent("skill_create", "已创建本地技能", created.name);
      await this.replyText(msg.peerId, `技能“${created.name}”已经写成 SKILL.md 存进本地技能库了，后续可以直接调用。`, msg.contextToken);
      return;
    }

    if (/^(\/review|夜间复盘|立即复盘)$/i.test(text)) {
      if (!this.router.isActiveReady()) {
        await this.replyText(msg.peerId, this.getMissingEngineGuide(), msg.contextToken);
        return;
      }
      if (this.nightlyRunning) {
        await this.replyText(msg.peerId, "复盘任务已经在后台运行中，完成后会自动发给你。", msg.contextToken);
        return;
      }
      await this.replyText(msg.peerId, "收到，正在后台整理近期对话和待办，完成后会把复盘文件发回给你。", msg.contextToken);
      void this.runNightlyReview(msg.peerId, msg.contextToken).catch(() => {});
      return;
    }

    const useMatch = text.match(/^\/use\s+([a-zA-Z0-9_-]+)$/);
    if (useMatch) {
      const ok = this.router.switchTo(useMatch[1]);
      if (ok) {
        saveConfig(this.config, this.configPath);
        this.db.logEvent("provider_switch", "切换模型引擎", useMatch[1]);
      }
      await this.replyText(
        msg.peerId,
        ok ? `已切换底层引擎到 ${useMatch[1]} 并保存配置。` : `没找到引擎 ${useMatch[1]}，可选：${this.router.listIds().join(", ")}`,
        msg.contextToken,
      );
      return;
    }

    // 3. Risk gate check BEFORE storing explicit memory or running tasks
    const risk = assessInstructionRisk(text);
    if (this.config.security.requireApprovalForHighRisk && risk.level === "high") {
      const taskId = this.db.createTask(msg.peerId, text.slice(0, 40), text, this.router.getActiveId());
      this.db.updateTask(taskId, { status: "waiting_approval" });
      const approvalId = this.db.createApproval(taskId, msg.peerId, "高危操作确认", `${risk.reason}\n指令内容：${text}`, [
        "1. 确认放行执行",
        "2. 拒绝并取消",
      ]);
      this.db.logEvent("approval_open", `等待确认 #${approvalId}`, `任务 #${taskId}`);
      const cardText = [
        `先停一下，这个操作触发了安全红线：`,
        `${risk.reason}`,
        `待执行指令：${text}`,
        ``,
        `1. 确认放行执行`,
        `2. 拒绝并取消`,
        `（直接回复数字 1 或 2，等待期间不消耗模型额度，24 小时未确认自动取消）`,
      ].join("\n");
      await this.replyText(msg.peerId, cardText, msg.contextToken);
      return;
    }

    // 4. Explicit memory / persona habit training
    const explicit = this.memory.rememberExplicit(text);
    if (explicit.saved && explicit.summary) {
      if (/叫我|称呼|说话|风格|别用|口吻/.test(explicit.summary)) {
        appendSoulHabit(explicit.summary, this.dataDir);
      }
    } else {
      this.memory.extractPassiveSignals(text);
    }

    // 5. Async background worker task vs Fast 1v1 chat
    if (!explicit.saved && BACKGROUND_TASK_HINT.test(text)) {
      await this.enqueueWorkerTask(msg.peerId, text, msg.contextToken);
      return;
    }

    await this.runFastChat(msg.peerId, text, msg.contextToken);
  }

  private async handleApprovalReply(
    approvalId: number,
    taskId: number | null,
    peerId: string,
    contextToken: string,
    reply: string,
  ): Promise<void> {
    const approved = /^(1|同意|批准|放行|确认)$/i.test(reply);
    this.db.resolveApproval(approvalId, approved ? "approved" : "rejected", approved ? 0 : 1, reply);
    this.db.logEvent("approval_resolved", `审批 #${approvalId} ${approved ? "已放行" : "已拒绝"}`, reply);

    if (!approved) {
      if (taskId) this.db.updateTask(taskId, { status: "cancelled", result: "用户已拒绝执行" });
      await this.replyText(peerId, "收到，已取消该操作，未对本地文件做任何改动。", contextToken);
      return;
    }

    if (!this.router.isActiveReady()) {
      if (taskId) this.db.updateTask(taskId, { status: "failed", result: "尚未配置可用的大模型引擎" });
      await this.replyText(peerId, this.getMissingEngineGuide(), contextToken);
      return;
    }

    await this.replyText(peerId, "收到确认，开始在后台处理这个任务（写入文件前会自动保存快照）。", contextToken);
    if (taskId) {
      const task = this.db.getTask(taskId);
      if (task) {
        void this.executeWorkerTask(task.id, peerId, task.instruction, contextToken);
      }
    }
  }

  private ensureSafeWorkspace(): string {
    const workspaceDir = resolve(this.rootDir, this.config.workspaceDir);
    assertWriteAllowed(workspaceDir, this.config);
    mkdirSync(workspaceDir, { recursive: true });
    return workspaceDir;
  }

  private async runFastChat(peerId: string, userText: string, contextToken: string): Promise<void> {
    if (!this.router.isActiveReady()) {
      await this.replyText(peerId, this.getMissingEngineGuide(), contextToken);
      return;
    }
    if (this.runningPeers.has(peerId)) {
      await this.replyText(peerId, "上一条还在思考中，稍等几秒就好。", contextToken);
      return;
    }
    this.runningPeers.add(peerId);
    try {
      const persona = loadPersona(this.dataDir);
      const recalled = this.memory.recall(userText, 6);
      const history = this.db.getRecentMessages(peerId, 10);
      const historyText = history
        .map((m) => `${m.role === "user" ? "用户" : "Kora"}: ${m.content}`)
        .join("\n");

      const prompt = [
        `你正在通过微信 1v1 私聊回复用户。请严格遵循下面的人设档案、用户档案与长期记忆，用自然简洁的日常聊天气氛回复。`,
        ``,
        `[人设档案]`,
        persona.soul,
        `[用户档案]`,
        persona.userProfile,
        `[相关长期记忆]`,
        this.memory.formatForPrompt(recalled),
        `[最近对话]`,
        historyText,
        ``,
        `请直接输出发给用户的下一条微信回复（无需输出角色前缀）：`,
      ].join("\n");

      const provider = this.router.getActive();
      const workspaceDir = resolve(this.rootDir, this.config.workspaceDir);
      mkdirSync(workspaceDir, { recursive: true });
      const result = await provider.run({ prompt, mode: "fast", cwd: workspaceDir });
      const cleanReply = stripMarkdownNoise(result.text);

      this.db.addTokens(result.tokensUsed);
      this.db.logEvent("fast_reply", `微信回复 (${result.model})`, `${result.durationMs}ms | ${result.tokensUsed} tokens`);
      await this.replyText(peerId, cleanReply, contextToken);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.db.logEvent("error", "对话生成失败", errMsg.slice(0, 200));
      await this.replyText(peerId, `刚才处理消息时出了点状况：${errMsg.slice(0, 140)}`, contextToken).catch(() => {});
    } finally {
      this.runningPeers.delete(peerId);
    }
  }

  private async enqueueWorkerTask(peerId: string, instruction: string, contextToken: string): Promise<void> {
    if (!this.router.isActiveReady()) {
      await this.replyText(peerId, this.getMissingEngineGuide(), contextToken);
      return;
    }
    const taskId = this.db.createTask(peerId, instruction.slice(0, 42), instruction, this.router.getActiveId());
    this.db.logEvent("task_queued", `新建后台任务 #${taskId}`, instruction.slice(0, 80));
    await this.replyText(
      peerId,
      `收到，任务 #${taskId} 已转入后台处理，完成后会把摘要和成果文件发给你。`,
      contextToken,
    );
    void this.executeWorkerTask(taskId, peerId, instruction, contextToken);
  }

  private async runDeliverableTask(params: {
    taskId: number;
    peerId: string;
    contextToken?: string;
    prompt: string;
    defaultFileName: string;
    alwaysWriteFile: boolean;
    memoryEpisode: string;
    memorySource: string;
    doneEventKind: string;
    doneEventTitle: string;
    failEventKind: string;
    failReplyPrefix: string;
    rethrowOnFail?: boolean;
  }): Promise<{ taskId: number; filePath: string | null; summary: string }> {
    const { taskId, peerId, contextToken, prompt, defaultFileName } = params;
    this.db.updateTask(taskId, { status: "running" });

    try {
      const workspaceDir = this.ensureSafeWorkspace();
      assertWriteAllowed(this.deliverableDir, this.config);
      mkdirSync(this.deliverableDir, { recursive: true });

      const provider = this.router.getActive();
      const res = await provider.run({ prompt, mode: "worker", cwd: workspaceDir });

      const parsed = parseDeliverableOutput(res.text, defaultFileName);
      const deliverableFile = resolveSafeDeliverablePath(this.deliverableDir, parsed.fileName || defaultFileName);
      assertWriteAllowed(deliverableFile, this.config);

      let sentDeliverable: string | null = null;
      const contentToWrite = parsed.fileContent ?? (params.alwaysWriteFile ? res.text.trim() : null);
      if (contentToWrite) {
        if (this.config.security.snapshotBeforeWrite) {
          this.snapshots.captureBeforeWrite(taskId, deliverableFile);
        }
        writeFileSync(deliverableFile, contentToWrite, "utf-8");
        sentDeliverable = deliverableFile;
      } else if (existsSync(deliverableFile)) {
        sentDeliverable = deliverableFile;
      }

      const shortReport = stripMarkdownNoise(parsed.replyText || res.text).slice(0, 600);
      this.db.updateTask(taskId, {
        status: "done",
        result: shortReport,
        deliverable_path: sentDeliverable,
        tokens_used: res.tokensUsed,
        duration_ms: res.durationMs,
      });
      this.db.upsertMemory("episode", params.memoryEpisode, 4, params.memorySource);
      this.db.logEvent(params.doneEventKind, params.doneEventTitle, `${Math.round(res.durationMs / 1000)}s | ${res.tokensUsed} tokens`);

      await this.replyText(peerId, shortReport, contextToken);
      if (sentDeliverable) {
        try {
          await this.channel.sendFile(peerId, sentDeliverable, basename(sentDeliverable), contextToken);
          this.db.logEvent("file_sent", "已向微信回传成果文件", basename(sentDeliverable));
        } catch (fileErr) {
          this.db.logEvent("file_send_warn", "文件直传回退为本地保存提示", String(fileErr).slice(0, 160));
          await this.replyText(peerId, `文件已保存到本地交付目录：.kora/deliverables/${basename(sentDeliverable)}`, contextToken);
        }
      }

      return { taskId, filePath: sentDeliverable, summary: shortReport };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.db.updateTask(taskId, { status: "failed", result: errMsg });
      this.db.logEvent(params.failEventKind, `任务 #${taskId} 失败`, errMsg.slice(0, 200));
      await this.replyText(peerId, `${params.failReplyPrefix}${errMsg.slice(0, 140)}`, contextToken).catch(() => {});
      if (params.rethrowOnFail) throw err;
      return { taskId, filePath: null, summary: errMsg };
    }
  }

  async executeWorkerTask(taskId: number, peerId: string, instruction: string, contextToken: string): Promise<void> {
    this.db.logEvent("task_running", `后台任务 #${taskId} 执行中`, instruction.slice(0, 80));
    const persona = loadPersona(this.dataDir);
    const recalled = this.memory.recall(instruction, 8);
    const matchedSkills = this.skills.matchSkills(instruction, 2);
    const skillsBlock = matchedSkills.length
      ? `[已挂载的本地技能]\n${matchedSkills.map((s) => `技能 ${s.name}：\n${s.excerpt}`).join("\n---\n")}`
      : "";

    const prompt = [
      `你是 Kora 的后台任务引擎。请根据用户档案、长期记忆与指令直接高质量生成最终成果文档。`,
      `[人设档案]`,
      persona.soul,
      `[用户档案]`,
      persona.userProfile,
      `[长期记忆]`,
      this.memory.formatForPrompt(recalled),
      ...(skillsBlock ? [skillsBlock] : []),
      `[用户指令]`,
      instruction,
      ``,
      `请严格按下面两个标签格式输出：`,
      `<kora_file name="task-result.md">`,
      `这里写要发给用户的完整成品文档内容（结构清晰、内容详实）`,
      `</kora_file>`,
      `<kora_reply>`,
      `这里写发给用户的简短微信汇报（严格遵守人设和用户档案里的风格约定，并说明文件已发过去）`,
      `</kora_reply>`,
    ].join("\n");

    await this.runDeliverableTask({
      taskId,
      peerId,
      contextToken,
      prompt,
      defaultFileName: `kora-task-${taskId}.md`,
      alwaysWriteFile: false,
      memoryEpisode: `完成后台任务 #${taskId}：${instruction.slice(0, 80)}`,
      memorySource: "worker",
      doneEventKind: "task_done",
      doneEventTitle: `后台任务 #${taskId} 已完成`,
      failEventKind: "task_failed",
      failReplyPrefix: `任务 #${taskId} 执行遇到问题：`,
    });
  }

  /**
   * Nightly reflection & proactive deliverable drop.
   * Distills recent chat & unfinished todos into a clean report file and pushes it back to WeChat.
   */
  async runNightlyReview(peerId: string, contextToken?: string): Promise<{ taskId: number; filePath: string; summary: string }> {
    if (this.nightlyRunning) {
      throw new Error("Nightly review is already running.");
    }
    this.nightlyRunning = true;
    try {
      const recentMsgs = this.db.getRecentMessages(peerId, 30);
      const memories = this.db.listMemories(20);
      const tasks = this.db.listTasks(10);
      const taskId = this.db.createTask(peerId, "夜间自主复盘与待办整理", "自动复盘近期微信对话与记忆，生成复盘与行动清单并主动交付", this.router.getActiveId());

      const stamp = getLocalDateStamp();
      const defaultName = `Kora-复盘与行动清单-${stamp}.md`;
      const persona = loadPersona(this.dataDir);
      const prompt = [
        `现在是定时复盘时间。请以 Kora 的身份，通读近期的微信聊天记录、长期记忆与后台任务状态，按下面两个标签格式输出：`,
        `<kora_file name="${defaultName}">`,
        `这里写一份条理清晰、贴合用户当前节奏的《复盘与行动清单》`,
        `</kora_file>`,
        `<kora_reply>`,
        `这里写一段 120 字以内的简短微信留言，遵循人设与用户档案里的称呼和沟通风格，简明说明刚整理完什么、最值得提醒的一件事，并告知文件已发送。`,
        `</kora_reply>`,
        ``,
        `[人设档案]`,
        persona.soul,
        `[用户档案]`,
        persona.userProfile,
        `[长期记忆]`,
        this.memory.formatForPrompt(memories),
        `[近期微信对话]`,
        recentMsgs.map((m) => `${m.role === "user" ? "用户" : "Kora"}: ${m.content}`).join("\n") || "（尚无对话记录）",
        `[近期后台任务]`,
        tasks.map((t) => `#${t.id} [${t.status}] ${t.title}`).join("\n") || "（暂无）",
      ].join("\n");

      const out = await this.runDeliverableTask({
        taskId,
        peerId,
        contextToken,
        prompt,
        defaultFileName: defaultName,
        alwaysWriteFile: true,
        memoryEpisode: `${stamp} 完成自主复盘并生成行动清单`,
        memorySource: "nightly",
        doneEventKind: "nightly_review",
        doneEventTitle: "定时复盘完成",
        failEventKind: "nightly_error",
        failReplyPrefix: "复盘执行遇到问题：",
        rethrowOnFail: true,
      });

      return { taskId: out.taskId, filePath: out.filePath || "", summary: out.summary };
    } finally {
      this.nightlyRunning = false;
    }
  }

  private async replyText(peerId: string, text: string, contextToken?: string): Promise<void> {
    if (!text.trim()) return;
    await this.channel.sendText(peerId, text, contextToken);
    this.db.addMessage(this.channel.name, peerId, "assistant", text);
  }
}

export function parseDeliverableOutput(
  raw: string,
  fallbackFileName: string,
): { fileName: string; fileContent: string | null; replyText: string } {
  const openFileMatch = raw.match(/<kora_file(?:\s+name=["']([^"']+)["'])?\s*>/i);
  const closeFileIdx = raw.toLowerCase().lastIndexOf("</kora_file>");
  const replyMatch = raw.match(/<kora_reply>([\s\S]*?)<\/kora_reply>/i);

  if (openFileMatch && openFileMatch.index !== undefined && closeFileIdx > openFileMatch.index) {
    const contentStart = openFileMatch.index + openFileMatch[0].length;
    const fileName = (openFileMatch[1] || fallbackFileName).trim();
    const fileContent = raw.slice(contentStart, closeFileIdx).trim();
    const withoutFile = (raw.slice(0, openFileMatch.index) + raw.slice(closeFileIdx + "</kora_file>".length)).trim();
    const replyText = replyMatch
      ? replyMatch[1].trim()
      : withoutFile || `文件 ${fileName} 已整理完成并发送给你。`;
    return { fileName, fileContent, replyText };
  }

  return {
    fileName: fallbackFileName,
    fileContent: raw.length > 200 ? raw.trim() : null,
    replyText: replyMatch ? replyMatch[1].trim() : raw.trim(),
  };
}

export function sanitizeFileName(name: string): string {
  const base = name.replace(/[\\/]+/g, "_").replace(/\.\.+/g, "_");
  let clean = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^[.\s_]+|[.\s]+$/g, "");

  if (clean.length > 96) {
    const ext = extname(clean);
    if (ext && ext.length <= 12 && ext.length < clean.length) {
      clean = clean.slice(0, 96 - ext.length).replace(/[.\s]+$/g, "") + ext;
    } else {
      clean = clean.slice(0, 96);
    }
  }
  clean = clean.replace(/^[.\s_]+|[.\s]+$/g, "");

  if (!clean || WINDOWS_RESERVED_NAMES.test(clean)) {
    clean = `kora-${clean || "output"}.md`;
  }
  return clean;
}

export function resolveSafeDeliverablePath(deliverableDir: string, requestedName: string): string {
  const root = resolve(deliverableDir);
  const safeName = sanitizeFileName(requestedName);
  const target = resolve(root, safeName);
  if (!target.startsWith(root + sep)) {
    return join(root, "kora-output.md");
  }
  return target;
}

/**
 * Strips bold/heading markdown markers for cleaner WeChat chat bubbles,
 * while preserving fenced code blocks, inline code, and syntax like `**kwargs` or `2**3`.
 */
export function stripMarkdownNoise(input: string): string {
  const segments = input.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // preserve code blocks & inline code verbatim
      return seg
        .replace(/(?<![A-Za-z0-9_])\*\*([^*\n]+?)\*\*(?![A-Za-z0-9_])/g, "$1")
        .replace(/^#{1,6}\s+/gm, "");
    })
    .join("")
    .trim();
}
