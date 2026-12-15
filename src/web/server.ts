import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CODING_PLAN_PRESETS, DATA_DIR, saveConfig, saveLocalSecret, type KoraConfig } from "../config.ts";
import type { KoraDatabase } from "../db.ts";
import type { WeixinILinkChannel } from "../channels/weixin-ilink.ts";
import type { ProviderRouter } from "../providers/router.ts";
import type { SnapshotManager } from "../security.ts";
import type { KoraAgent } from "../brain/agent.ts";
import { loadPersona, savePersona } from "../brain/persona.ts";

const UI_HTML_PATH = join(dirname(fileURLToPath(import.meta.url)), "ui.html");
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export interface ConsoleServerDeps {
  config: KoraConfig;
  db: KoraDatabase;
  channel: WeixinILinkChannel;
  router: ProviderRouter;
  snapshots: SnapshotManager;
  agent: KoraAgent;
  onResetAll: () => Promise<void>;
  dataDir?: string;
  configPath?: string;
  secretsPath?: string;
}

class HttpRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class KoraConsoleServer {
  private deps: ConsoleServerDeps;
  private server: Server | null = null;
  private boundPort = 0;
  private boundUrl = "";
  private loginAbort: AbortController | null = null;

  constructor(deps: ConsoleServerDeps) {
    this.deps = deps;
  }

  rebind(patch: Partial<Pick<ConsoleServerDeps, "config" | "db" | "snapshots">>): void {
    this.deps = { ...this.deps, ...patch };
  }

  private getDataDir(): string {
    return this.deps.dataDir ?? DATA_DIR;
  }

  async start(): Promise<string> {
    const basePort = this.deps.config.port || 3890;
    const maxAttempts = 16;

    for (let offset = 0; offset < maxAttempts; offset++) {
      const port = basePort + offset;
      const server = createServer((req, res) => {
        void this.handle(req, res);
      });
      try {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          server.once("error", rejectPromise);
          server.listen(port, "127.0.0.1", () => resolvePromise());
        });
        this.server = server;
        this.boundPort = port;
        this.boundUrl = `http://127.0.0.1:${port}`;
        return this.boundUrl;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        try {
          server.close();
        } catch {
          // ignore
        }
        if (code === "EADDRINUSE" && offset < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error(`No available localhost port found starting from ${basePort}`);
  }

  cancelLoginFlow(): void {
    if (this.loginAbort) {
      this.loginAbort.abort();
      this.loginAbort = null;
    }
  }

  async stop(): Promise<void> {
    this.cancelLoginFlow();
    if (!this.server) return;
    await new Promise<void>((resolvePromise) => this.server!.close(() => resolvePromise()));
    this.server = null;
  }

  triggerLoginFlow(): void {
    if (this.loginAbort) return;
    const controller = new AbortController();
    this.loginAbort = controller;
    void (async () => {
      try {
        await this.deps.channel.stopPolling();
        await this.deps.channel.loginWithQr(controller.signal);
        this.deps.db.logEvent("weixin_login", "微信 1v1 通道绑定成功", "仅接收本机器人单聊消息");
        void this.deps.channel.startPolling();
      } catch (err) {
        if (!controller.signal.aborted) {
          this.deps.db.logEvent("weixin_login_error", "微信扫码登录未完成", String(err).slice(0, 180));
        }
      } finally {
        if (this.loginAbort === controller) {
          this.loginAbort = null;
        }
      }
    })();
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const lower = hostHeader.trim().toLowerCase();
    return lower === `127.0.0.1:${this.boundPort}` || lower === `localhost:${this.boundPort}`;
  }

  private isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return false;
    const lower = originHeader.trim().toLowerCase();
    return lower === `http://127.0.0.1:${this.boundPort}` || lower === `http://localhost:${this.boundPort}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. Block DNS rebinding on every request (GET and POST)
    if (!this.isAllowedHost(req.headers.host)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden host header" });
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${this.boundPort || 3890}`);
    const path = url.pathname;
    const method = req.method || "GET";

    // 2. Strict same-origin CSRF protection on all state-changing requests
    if (method !== "GET" && method !== "HEAD") {
      if (!this.isAllowedOrigin(req.headers.origin)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin or missing Origin request" });
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
        return sendJson(res, 403, { ok: false, error: "Forbidden cross-site fetch" });
      }
    }

    try {
      if (method === "GET" && path === "/") {
        const html = readFileSync(UI_HTML_PATH, "utf-8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && path === "/api/state") {
        const persona = loadPersona(this.getDataDir(), true);
        const rawStatuses = this.deps.router.detectStatuses();
        const activeId = this.deps.router.getActiveId();
        const statuses = rawStatuses.map(({ resolvedPath: _omitPath, ...safe }) => safe);
        const activeReady = Boolean(statuses.find((s) => s.id === activeId)?.ready);

        return sendJson(res, 200, {
          platform: process.platform,
          channel: this.deps.channel.getStatus(),
          provider: {
            activeId,
            activeReady,
            statuses,
            presets: CODING_PLAN_PRESETS,
          },
          skills: {
            count: this.deps.agent.getSkillCount(),
            allowDesktopSkills: this.deps.config.skills.allowDesktopSkills,
          },
          stats: this.deps.db.getStats(),
          persona,
          messages: this.deps.db.listAllRecentMessages(30),
          memories: this.deps.db.listMemories(30),
          tasks: this.deps.db.listTasks(20),
          snapshots: this.deps.db.listSnapshots(15).map((s) => ({
            id: s.id,
            action: s.action,
            reverted: s.reverted,
            created_at: s.created_at,
            fileName: s.target_path.split(/[\\/]/).pop() || s.target_path,
          })),
          events: this.deps.db.listEvents(30),
          schedule: this.deps.config.schedule,
        });
      }

      if (method === "POST" && path === "/api/login/start") {
        this.triggerLoginFlow();
        return sendJson(res, 200, { ok: true, message: "正在获取微信官方二维码..." });
      }

      if (method === "POST" && path === "/api/login/verify") {
        const body = await readJsonBody<{ code?: string }>(req);
        if (!body.code || !body.code.trim()) return sendJson(res, 400, { ok: false, error: "请输入配对码" });
        this.deps.channel.submitVerifyCode(body.code);
        return sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && path === "/api/persona") {
        const body = await readJsonBody<{ soul?: string; userProfile?: string }>(req);
        const current = loadPersona(this.getDataDir());
        savePersona(body.soul ?? current.soul, body.userProfile ?? current.userProfile, this.getDataDir());
        this.deps.db.logEvent("persona_update", "人设与用户档案已更新", "将在下一轮微信对话生效");
        return sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && path === "/api/provider/switch") {
        const body = await readJsonBody<{ providerId?: string }>(req);
        if (!body.providerId || !this.deps.router.switchTo(body.providerId)) {
          return sendJson(res, 400, { ok: false, error: "无效的模型引擎 ID" });
        }
        saveConfig(this.deps.config, this.deps.configPath);
        this.deps.db.logEvent("provider_switch", "切换模型引擎", body.providerId);
        return sendJson(res, 200, { ok: true, activeId: body.providerId });
      }

      if (method === "POST" && path === "/api/provider/configure") {
        const body = await readJsonBody<{
          activeProvider?: string;
          baseUrl?: string;
          model?: string;
          apiKey?: string;
        }>(req);

        const cp = this.deps.config.providers["coding-plan"] ?? {
          type: "openai-compat",
          apiKeyEnv: "KORA_CODING_PLAN_KEY",
        };
        const prevOrigin = safeOrigin(cp.baseUrl);
        let originChanged = false;

        if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
          const cleanUrl = body.baseUrl.trim();
          let parsed: URL;
          try {
            parsed = new URL(cleanUrl);
          } catch {
            return sendJson(res, 400, { ok: false, error: "接口地址格式无效" });
          }
          const isHttps = parsed.protocol === "https:";
          const isLocalHttp = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
          if (!isHttps && !isLocalHttp) {
            return sendJson(res, 400, { ok: false, error: "接口地址必须以 https:// 开头（本地调试允许 http://127.0.0.1）" });
          }
          originChanged = Boolean(prevOrigin && parsed.origin !== prevOrigin);
          cp.baseUrl = cleanUrl;
        }
        if (typeof body.model === "string" && body.model.trim()) {
          cp.model = body.model.trim().slice(0, 120);
        }
        this.deps.config.providers["coding-plan"] = cp;

        let secretClearedForOriginChange = false;
        if (typeof body.apiKey === "string" && body.apiKey.trim()) {
          saveLocalSecret("coding-plan", body.apiKey.trim(), this.deps.secretsPath);
        } else if (originChanged) {
          // Never forward a previous provider's API key to a newly changed host origin
          saveLocalSecret("coding-plan", "", this.deps.secretsPath);
          secretClearedForOriginChange = true;
        }

        if (typeof body.activeProvider === "string" && this.deps.config.providers[body.activeProvider]) {
          this.deps.config.activeProvider = body.activeProvider;
        }

        saveConfig(this.deps.config, this.deps.configPath);
        this.deps.router.reload(this.deps.config);
        this.deps.db.logEvent("provider_config", "更新模型引擎配置", `当前引擎：${this.deps.router.getActiveId()}`);
        return sendJson(res, 200, {
          ok: true,
          activeId: this.deps.router.getActiveId(),
          activeReady: this.deps.router.isActiveReady(),
          message: secretClearedForOriginChange
            ? "接口域名已变更，为保护原密钥安全已清空旧 Key，请重新填入新服务商的 API Key。"
            : "模型引擎配置已保存并即时生效。",
        });
      }

      if (method === "POST" && path === "/api/skills/settings") {
        const body = await readJsonBody<{ allowDesktopSkills?: boolean }>(req);
        if (typeof body.allowDesktopSkills !== "boolean") {
          return sendJson(res, 400, { ok: false, error: "参数 allowDesktopSkills 必须为布尔值" });
        }
        this.deps.config.skills.allowDesktopSkills = body.allowDesktopSkills;
        this.deps.agent.getSkills().setAllowDesktopSkills(body.allowDesktopSkills);
        saveConfig(this.deps.config, this.deps.configPath);
        this.deps.db.logEvent(
          "skills_config",
          body.allowDesktopSkills ? "已授权复用本机桌面端技能" : "已关闭本机桌面端技能扫描",
          `当前技能数：${this.deps.agent.getSkillCount()}`,
        );
        return sendJson(res, 200, {
          ok: true,
          allowDesktopSkills: body.allowDesktopSkills,
          skillsCount: this.deps.agent.getSkillCount(),
        });
      }

      if (method === "POST" && path === "/api/schedule/routines") {
        const body = await readJsonBody<{ id?: string; enabled?: boolean }>(req);
        const routine = (this.deps.config.schedule.routines ?? []).find((r) => r.id === body.id);
        if (!routine || typeof body.enabled !== "boolean") {
          return sendJson(res, 400, { ok: false, error: "定时任务不存在或参数无效" });
        }
        routine.enabled = body.enabled;
        saveConfig(this.deps.config, this.deps.configPath);
        this.deps.db.logEvent("schedule_config", `定时任务${body.enabled ? "已开启" : "已关闭"}`, routine.name);
        return sendJson(res, 200, { ok: true, id: routine.id, enabled: routine.enabled });
      }

      if (method === "POST" && path === "/api/snapshot/revert") {
        const result = this.deps.snapshots.revertLatest();
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === "POST" && path === "/api/review/trigger") {
        const peerId = this.deps.channel.getLastPeerId();
        if (!peerId) {
          return sendJson(res, 400, { ok: false, error: "请先在手机微信给 Kora 发至少一条消息以建立活跃会话窗口。" });
        }
        if (!this.deps.router.isActiveReady()) {
          return sendJson(res, 400, { ok: false, error: "请先在「模型引擎与订阅设置」中配置好可用的 AI 引擎。" });
        }
        void this.deps.agent.runNightlyReview(peerId).catch(() => {});
        return sendJson(res, 200, { ok: true, message: "已在后台启动复盘并准备推送到微信。" });
      }

      if (method === "POST" && path === "/api/reset") {
        this.cancelLoginFlow();
        await this.deps.onResetAll();
        return sendJson(res, 200, { ok: true, message: "所有本地记忆、聊天记录、密钥与微信凭据已彻底清空，现已恢复空白初始状态。" });
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        return sendJson(res, err.status, { ok: false, error: err.message });
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function safeOrigin(urlStr: string | undefined): string {
  if (!urlStr) return "";
  try {
    return new URL(urlStr).origin;
  } catch {
    return "";
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        rejectPromise(new HttpRequestError(413, "Request body too large"));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        resolvePromise({} as T);
        return;
      }
      const ct = (req.headers["content-type"] || "").toLowerCase();
      if (ct && !ct.includes("application/json")) {
        rejectPromise(new HttpRequestError(415, "Content-Type must be application/json"));
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          rejectPromise(new HttpRequestError(400, "JSON body must be an object"));
          return;
        }
        resolvePromise(parsed as T);
      } catch {
        rejectPromise(new HttpRequestError(400, "Invalid JSON body"));
      }
    });
    req.on("error", (e) => {
      rejectPromise(e);
    });
  });
}
