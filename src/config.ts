import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export type ProviderType = "codex-cli" | "gemini-cli" | "openai-compat";

export interface ProviderConfig {
  type: ProviderType;
  command?: string;
  model?: string;
  fastReasoning?: "low" | "medium" | "high" | "xhigh" | "ultra";
  deepReasoning?: "low" | "medium" | "high" | "xhigh" | "ultra";
  ephemeral?: boolean;
  baseUrl?: string;
  apiKeyEnv?: string;
}

export interface RoutineTaskConfig {
  id: string;
  name: string;
  time: string; // "HH:MM"
  enabled: boolean;
  prompt: string;
}

export interface KoraConfig {
  name: string;
  port: number;
  workspaceDir: string;
  activeProvider: string;
  providers: Record<string, ProviderConfig>;
  security: {
    allowLocalFileWrite: boolean;
    snapshotBeforeWrite: boolean;
    requireApprovalForHighRisk: boolean;
    protectedPaths: string[];
  };
  skills: {
    allowDesktopSkills: boolean;
  };
  schedule: {
    nightlyReviewCron: string;
    preventWindowsSleep: boolean;
    routines?: RoutineTaskConfig[];
  };
}

export interface CodingPlanPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
}

export const CODING_PLAN_PRESETS: CodingPlanPreset[] = [
  { id: "minimax", label: "MiniMax (OpenAI 兼容)", baseUrl: "https://api.minimax.chat/v1", model: "MiniMax-M2.5" },
  { id: "bailian", label: "阿里云百炼 / 千问 (DashScope)", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { id: "ark", label: "火山方舟 (Volcengine Ark)", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-1-6" },
  { id: "zhipu", label: "智谱 GLM (BigModel)", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5" },
  { id: "kimi", label: "Kimi / Moonshot 开放平台", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-auto" },
  { id: "deepseek", label: "DeepSeek 官方兼容接口", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
];

export const PACKAGE_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT_DIR = process.env.KORA_HOME ? resolve(process.env.KORA_HOME) : PACKAGE_ROOT_DIR;
export const DATA_DIR = join(ROOT_DIR, ".kora");
export const CONFIG_PATH = join(ROOT_DIR, "kora.config.json");
export const SECRETS_PATH = join(DATA_DIR, "secrets.json");

export const DEFAULT_CONFIG: KoraConfig = {
  name: "Kora",
  port: 3890,
  workspaceDir: ".kora/workspace",
  activeProvider: "codex-cli",
  providers: {
    "codex-cli": {
      type: "codex-cli",
      command: "codex",
      fastReasoning: "low",
      deepReasoning: "medium",
      ephemeral: true,
    },
    "gemini-cli": {
      type: "gemini-cli",
      command: "gemini",
    },
    "coding-plan": {
      type: "openai-compat",
      baseUrl: "https://api.minimax.chat/v1",
      apiKeyEnv: "KORA_CODING_PLAN_KEY",
      model: "MiniMax-M2.5",
    },
  },
  security: {
    allowLocalFileWrite: true,
    snapshotBeforeWrite: true,
    requireApprovalForHighRisk: true,
    protectedPaths: [
      "C:\\Windows",
      "C:\\Program Files",
      "/System",
      "/etc",
      "/usr",
      "~/.ssh",
      "~/.gnupg",
      "~/.codex",
      "~/.gemini",
      "~/.claude",
    ],
  },
  skills: {
    allowDesktopSkills: false,
  },
  schedule: {
    nightlyReviewCron: "02:30",
    preventWindowsSleep: true,
    routines: [
      {
        id: "daily-brief",
        name: "每日例行整理",
        time: "09:00",
        enabled: false,
        prompt: "结合我的长期记忆和近期未完成待办，整理一份今日重点清单和简要建议，生成文档发给我。",
      },
    ],
  },
};

export function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, content, "utf-8");
  try {
    renameSync(tmp, filePath);
  } catch {
    try {
      writeFileSync(filePath, content, "utf-8");
    } finally {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
  if (mode !== undefined) {
    try {
      chmodSync(filePath, mode);
    } catch {
      // chmod is best-effort on Windows
    }
  }
}

/**
 * Loads key=value pairs from .env using Node's built-in util.parseEnv.
 * Existing non-empty targetEnv values take precedence.
 */
export function loadDotEnv(envPath = join(ROOT_DIR, ".env"), targetEnv: Record<string, string | undefined> = process.env): number {
  if (!existsSync(envPath)) return 0;
  let loaded = 0;
  try {
    const raw = readFileSync(envPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = parseEnv(raw);
    for (const [key, val] of Object.entries(parsed)) {
      if (val !== undefined && (targetEnv[key] === undefined || targetEnv[key] === "")) {
        targetEnv[key] = val;
        loaded += 1;
      }
    }
  } catch {
    // ignore malformed .env
  }
  return loaded;
}

export function loadLocalSecrets(secretsPath = SECRETS_PATH): Record<string, string> {
  if (!existsSync(secretsPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(secretsPath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLocalSecret(key: string, value: string, secretsPath = SECRETS_PATH): void {
  const current = loadLocalSecrets(secretsPath);
  const trimmed = value.trim();
  if (trimmed) {
    current[key] = trimmed;
  } else {
    delete current[key];
  }
  writeFileAtomic(secretsPath, JSON.stringify(current, null, 2), 0o600);
}

/**
 * Resolves a provider API key.
 * Keys saved explicitly via the Web Console (.kora/secrets.json) take precedence over .env/process.env
 * so updating a key in the UI always takes effect immediately.
 */
export function resolveProviderApiKey(providerId: string, apiKeyEnv = "KORA_CODING_PLAN_KEY", secretsPath = SECRETS_PATH): string {
  const secrets = loadLocalSecrets(secretsPath);
  const fromSecrets = secrets[providerId] || secrets[apiKeyEnv];
  if (fromSecrets) return fromSecrets;
  return process.env[apiKeyEnv]?.trim() || "";
}

export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function getLocalDateStamp(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function ensureDataDirs(config: KoraConfig, dataDir = DATA_DIR, rootDir = ROOT_DIR): void {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, "snapshots"), { recursive: true });
  mkdirSync(join(dataDir, "deliverables"), { recursive: true });
  mkdirSync(join(dataDir, "skills"), { recursive: true });
  mkdirSync(resolve(rootDir, config.workspaceDir), { recursive: true });
}

export interface LoadConfigOptions {
  readOnly?: boolean;
}

export function loadConfig(
  configPath = CONFIG_PATH,
  dataDir = DATA_DIR,
  rootDir = ROOT_DIR,
  options: LoadConfigOptions = {},
): KoraConfig {
  loadDotEnv(join(rootDir, ".env"));
  const readOnly = Boolean(options.readOnly);

  if (!existsSync(configPath)) {
    const fresh = structuredClone(DEFAULT_CONFIG);
    if (!readOnly) {
      writeFileAtomic(configPath, JSON.stringify(fresh, null, 2));
      ensureDataDirs(fresh, dataDir, rootDir);
    }
    return fresh;
  }

  let raw: Partial<KoraConfig> = {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config root must be a JSON object");
    }
    raw = parsed as Partial<KoraConfig>;
  } catch (err) {
    const fresh = structuredClone(DEFAULT_CONFIG);
    if (!readOnly) {
      const backupPath = `${configPath}.corrupt.${Date.now()}.bak`;
      try {
        copyFileSync(configPath, backupPath);
      } catch {
        // ignore
      }
      console.warn(`[Kora] 配置文件格式损坏，已备份至 ${backupPath} 并自动恢复默认配置。(${String(err)})`);
      writeFileAtomic(configPath, JSON.stringify(fresh, null, 2));
      ensureDataDirs(fresh, dataDir, rootDir);
    }
    return fresh;
  }

  const mergedProviders: Record<string, ProviderConfig> = {};
  for (const [k, v] of Object.entries(DEFAULT_CONFIG.providers)) {
    mergedProviders[k] = { ...v, ...(raw.providers?.[k] ?? {}) };
  }
  for (const [k, v] of Object.entries(raw.providers ?? {})) {
    if (!mergedProviders[k] && v && typeof v === "object") {
      mergedProviders[k] = v;
    }
  }

  const merged: KoraConfig = {
    ...DEFAULT_CONFIG,
    ...raw,
    port: typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : DEFAULT_CONFIG.port,
    workspaceDir: typeof raw.workspaceDir === "string" && raw.workspaceDir.trim() ? raw.workspaceDir : DEFAULT_CONFIG.workspaceDir,
    providers: mergedProviders,
    security: { ...DEFAULT_CONFIG.security, ...(raw.security ?? {}) },
    skills: { ...DEFAULT_CONFIG.skills, ...(raw.skills ?? {}) },
    schedule: { ...DEFAULT_CONFIG.schedule, ...(raw.schedule ?? {}) },
  };
  if (!readOnly) {
    ensureDataDirs(merged, dataDir, rootDir);
  }
  return merged;
}

export function saveConfig(config: KoraConfig, configPath = CONFIG_PATH): void {
  writeFileAtomic(configPath, JSON.stringify(config, null, 2));
}
