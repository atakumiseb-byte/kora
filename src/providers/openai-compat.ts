import { resolveProviderApiKey, SECRETS_PATH, type ProviderConfig } from "../config.ts";
import type { ModelProvider, ProviderRequest, ProviderResult } from "./types.ts";

export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return "https://api.minimax.chat/v1/chat/completions";
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

export function stripReasoningTags(text: string): string {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return stripped || text.trim();
}

/**
 * OpenAI-compatible Coding Plan / API provider.
 * Supports MiniMax, Volcengine Ark, Zhipu GLM, Kimi/Moonshot, Bailian/Qwen, DeepSeek, etc.
 */
export class OpenAICompatProvider implements ModelProvider {
  readonly id: string;
  readonly type = "openai-compat";
  private readonly cfg: ProviderConfig;
  private readonly secretsPath: string;

  constructor(id: string, cfg: ProviderConfig, secretsPath = SECRETS_PATH) {
    this.id = id;
    this.cfg = cfg;
    this.secretsPath = secretsPath;
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const start = Date.now();
    const envName = this.cfg.apiKeyEnv ?? "KORA_CODING_PLAN_KEY";
    const apiKey = resolveProviderApiKey(this.id, envName, this.secretsPath);
    if (!apiKey) {
      throw new Error(`未配置 ${this.id} 的密钥（可在控制台直接填写，或在 .env 中设置 ${envName}）`);
    }
    const endpoint = normalizeChatCompletionsUrl(this.cfg.baseUrl ?? "https://api.minimax.chat/v1");
    const model = this.cfg.model?.trim() || "MiniMax-M2.5";

    const timeoutMs = req.timeoutMs ?? (req.mode === "worker" ? 180_000 : 90_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let resp: Response;
      try {
        resp = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: req.prompt }],
            temperature: req.mode === "worker" ? 0.2 : 0.7,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error(`模型接口请求超时（>${Math.round(timeoutMs / 1000)}s）`);
        }
        throw err;
      }

      const rawText = await resp.text();
      let body: {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
        usage?: { total_tokens?: number };
        error?: { message?: string };
      };
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new Error(`接口返回了非 JSON 内容（HTTP ${resp.status}）：${rawText.slice(0, 200)}`);
      }

      if (!resp.ok) {
        throw new Error(`Provider HTTP ${resp.status}: ${body.error?.message ?? rawText.slice(0, 240)}`);
      }

      const rawContent = body.choices?.[0]?.message?.content;
      const joined = Array.isArray(rawContent)
        ? rawContent
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("")
            .trim()
        : (rawContent ?? "").trim();
      const text = stripReasoningTags(joined);

      return {
        text: text || "（接口返回了空内容）",
        providerId: this.id,
        model,
        durationMs: Date.now() - start,
        tokensUsed: body.usage?.total_tokens ?? 0,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
