import { stripVTControlCharacters } from "node:util";
import type { ProviderConfig } from "../config.ts";
import { execSafeWithStdin } from "./cli-exec.ts";
import type { ModelProvider, ProviderRequest, ProviderResult } from "./types.ts";

const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

export class GeminiCliProvider implements ModelProvider {
  readonly id: string;
  readonly type = "gemini-cli";
  private readonly cfg: ProviderConfig;

  constructor(id: string, cfg: ProviderConfig) {
    this.id = id;
    this.cfg = cfg;
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const start = Date.now();
    const args: string[] = [];
    const model = this.cfg.model?.trim();
    if (model && model.toLowerCase() !== "auto") {
      if (!SAFE_MODEL_RE.test(model)) {
        throw new Error(`Invalid Gemini model name: ${model}`);
      }
      args.push("-m", model);
    }
    // Keep -p pure ASCII to avoid Windows cmd.exe legacy codepage mangling; stream full prompt via stdin.
    args.push("-p", "Follow the instructions provided on stdin and output only the final response.");

    const { stdout, stderr, code } = await execSafeWithStdin(
      this.cfg.command ?? "gemini",
      args,
      req.prompt,
      req.cwd,
      req.timeoutMs ?? (req.mode === "worker" ? 240_000 : 120_000),
      "Gemini CLI",
    );

    const cleanOut = stripVTControlCharacters(stdout).trim();
    if (code !== 0) {
      const detail = stripVTControlCharacters(stderr || stdout).slice(-400);
      throw new Error(`Gemini CLI exited with code ${code}: ${detail}`);
    }

    return {
      text: cleanOut || "（已执行完成，但未返回文本摘要）",
      providerId: this.id,
      model: model || "gemini-cli-subscription",
      durationMs: Date.now() - start,
      tokensUsed: 0,
    };
  }
}
