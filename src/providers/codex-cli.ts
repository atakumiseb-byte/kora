import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ProviderConfig } from "../config.ts";
import { execSafeWithStdin } from "./cli-exec.ts";
import type { ModelProvider, ProviderRequest, ProviderResult } from "./types.ts";

const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

export class CodexCliProvider implements ModelProvider {
  readonly id: string;
  readonly type = "codex-cli";
  private readonly cfg: ProviderConfig;
  private supportsIsolatedFlags = true;

  constructor(id: string, cfg: ProviderConfig) {
    this.id = id;
    this.cfg = cfg;
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const start = Date.now();
    const tempDir = mkdtempSync(join(tmpdir(), "kora-codex-"));
    const outFile = join(tempDir, "last-message.txt");
    const reasoning = req.mode === "worker" ? (this.cfg.deepReasoning ?? "medium") : (this.cfg.fastReasoning ?? "low");
    const timeoutMs = req.timeoutMs ?? (req.mode === "worker" ? 300_000 : 120_000);

    const buildArgs = (useIsolatedFlags: boolean): string[] => {
      const args = ["exec"];
      if (this.cfg.ephemeral !== false) {
        args.push("--ephemeral");
      }
      if (useIsolatedFlags) {
        args.push("--ignore-user-config", "--ignore-rules");
      }
      const model = this.cfg.model?.trim();
      if (model && model.toLowerCase() !== "auto") {
        if (!SAFE_MODEL_RE.test(model)) {
          throw new Error(`Invalid Codex model name: ${model}`);
        }
        args.push("-m", model);
      }
      args.push("-c", 'approval_policy="never"');
      args.push("-c", `model_reasoning_effort="${reasoning}"`);
      args.push("--skip-git-repo-check");
      args.push("-s", "read-only");
      args.push("-C", req.cwd, "-o", outFile, "-");
      return args;
    };

    try {
      const command = this.cfg.command ?? "codex";
      let result = await execSafeWithStdin(command, buildArgs(this.supportsIsolatedFlags), req.prompt, req.cwd, timeoutMs, "Codex CLI");

      // Graceful compatibility fallback for older Codex CLI releases without --ignore-user-config / --ignore-rules
      if (
        this.supportsIsolatedFlags &&
        result.code !== 0 &&
        /unexpected argument ['"]--ignore-(?:user-config|rules)['"]/i.test(stripVTControlCharacters(result.stderr + "\n" + result.stdout))
      ) {
        this.supportsIsolatedFlags = false;
        result = await execSafeWithStdin(command, buildArgs(false), req.prompt, req.cwd, timeoutMs, "Codex CLI");
      }

      let outText = "";
      try {
        outText = readFileSync(outFile, "utf-8").trim();
      } catch {
        outText = "";
      }

      if (result.code !== 0 && !outText) {
        throw new Error(
          `Codex CLI exited with code ${result.code}: ${stripVTControlCharacters(result.stderr || result.stdout).slice(-400)}`,
        );
      }

      const text = outText || extractFallbackReply(result.stdout);
      const combined = stripVTControlCharacters(result.stdout + "\n" + result.stderr);
      const tokensMatch = combined.match(/tokens used\s*[\r\n]+\s*([\d,]+)/i);
      const tokensUsed = tokensMatch ? Number(tokensMatch[1].replace(/,/g, "")) : 0;
      const modelMatch = combined.match(/^model:\s*(.+)$/im);
      const model = modelMatch ? modelMatch[1].trim() : (this.cfg.model?.trim() || "codex-subscription");

      return {
        text: text || "（已执行完成，但未返回文本摘要）",
        providerId: this.id,
        model,
        durationMs: Date.now() - start,
        tokensUsed,
      };
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}

function extractFallbackReply(stdout: string): string {
  const lines = stripVTControlCharacters(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const idx = lines.lastIndexOf("codex");
  if (idx >= 0 && idx + 1 < lines.length) {
    return lines
      .slice(idx + 1)
      .filter((l) => !l.startsWith("hook:") && !l.startsWith("tokens used"))
      .join("\n")
      .trim();
  }
  return "";
}
