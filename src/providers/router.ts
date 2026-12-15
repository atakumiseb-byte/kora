import { maskSecret, resolveProviderApiKey, SECRETS_PATH, type KoraConfig, type ProviderType } from "../config.ts";
import { resolveExecutable } from "./cli-exec.ts";
import { CodexCliProvider } from "./codex-cli.ts";
import { GeminiCliProvider } from "./gemini-cli.ts";
import { OpenAICompatProvider } from "./openai-compat.ts";
import type { ModelProvider } from "./types.ts";

export interface ProviderStatusInfo {
  id: string;
  type: ProviderType;
  ready: boolean;
  reason: string;
  model: string;
  baseUrl?: string;
  hasKey?: boolean;
  keyMasked?: string;
  resolvedPath?: string;
}

export class ProviderRouter {
  private readonly providers = new Map<string, ModelProvider>();
  private readonly secretsPath: string;
  private config: KoraConfig;
  private activeId: string;

  constructor(config: KoraConfig, secretsPath = SECRETS_PATH) {
    this.config = config;
    this.secretsPath = secretsPath;
    this.activeId = config.activeProvider;
    this.rebuildProviders();
    this.autoSelectReadyProviderIfNeeded();
  }

  private rebuildProviders(): void {
    this.providers.clear();
    for (const [id, pCfg] of Object.entries(this.config.providers)) {
      if (pCfg.type === "codex-cli") {
        this.providers.set(id, new CodexCliProvider(id, pCfg));
      } else if (pCfg.type === "gemini-cli") {
        this.providers.set(id, new GeminiCliProvider(id, pCfg));
      } else if (pCfg.type === "openai-compat") {
        this.providers.set(id, new OpenAICompatProvider(id, pCfg, this.secretsPath));
      }
    }
  }

  reload(config: KoraConfig): void {
    this.config = config;
    this.activeId = config.activeProvider;
    this.rebuildProviders();
    if (!this.providers.has(this.activeId)) {
      this.autoSelectReadyProviderIfNeeded();
    }
  }

  detectStatuses(): ProviderStatusInfo[] {
    const list: ProviderStatusInfo[] = [];
    for (const [id, pCfg] of Object.entries(this.config.providers)) {
      if (pCfg.type === "codex-cli" || pCfg.type === "gemini-cli") {
        const cmd = pCfg.command || (pCfg.type === "codex-cli" ? "codex" : "gemini");
        const found = resolveExecutable(cmd);
        list.push({
          id,
          type: pCfg.type,
          ready: found.found,
          reason: found.found ? `已检测到本机 ${cmd}` : `未检测到本机 ${cmd} 命令行`,
          model: pCfg.model?.trim() || "自动默认模型（订阅）",
          resolvedPath: found.resolvedPath,
        });
      } else {
        const envName = pCfg.apiKeyEnv ?? "KORA_CODING_PLAN_KEY";
        const key = resolveProviderApiKey(id, envName, this.secretsPath);
        list.push({
          id,
          type: pCfg.type,
          ready: Boolean(key),
          reason: key ? "密钥已配置，随时可用" : `尚未填写密钥（环境变量 ${envName} 或控制台填写）`,
          model: pCfg.model?.trim() || "MiniMax-M2.5",
          baseUrl: pCfg.baseUrl,
          hasKey: Boolean(key),
          keyMasked: key ? maskSecret(key) : "",
        });
      }
    }
    return list;
  }

  private autoSelectReadyProviderIfNeeded(): void {
    const statuses = this.detectStatuses();
    const current = statuses.find((s) => s.id === this.activeId);
    if (current?.ready) return;
    const firstReady = statuses.find((s) => s.ready);
    if (firstReady) {
      this.activeId = firstReady.id;
      this.config.activeProvider = firstReady.id;
    } else if (!this.providers.has(this.activeId) && statuses.length > 0) {
      this.activeId = statuses[0].id;
    }
  }

  isActiveReady(): boolean {
    const st = this.detectStatuses().find((s) => s.id === this.activeId);
    return Boolean(st?.ready);
  }

  getActive(): ModelProvider {
    const p = this.providers.get(this.activeId);
    if (!p) {
      throw new Error(`Active provider "${this.activeId}" is not configured.`);
    }
    return p;
  }

  getActiveId(): string {
    return this.activeId;
  }

  listIds(): string[] {
    return [...this.providers.keys()];
  }

  switchTo(id: string): boolean {
    if (!this.providers.has(id)) return false;
    this.activeId = id;
    this.config.activeProvider = id;
    return true;
  }
}
