import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MB per stream

export interface ResolvedExecutable {
  found: boolean;
  command: string;
  resolvedPath?: string;
  isWindowsBatch: boolean;
}

/**
 * Cross-platform executable lookup on PATH.
 * On Windows, skips extensionless files when searching without an explicit extension so npm's POSIX
 * shell shims (e.g. `codex`, `gemini`, `npm`) never shadow executable `.exe`/`.cmd`/`.bat` files.
 */
export function resolveExecutable(command: string): ResolvedExecutable {
  const clean = command.trim();
  if (!clean) {
    return { found: false, command, isWindowsBatch: false };
  }

  const isWin = process.platform === "win32";
  const rawExts = isWin
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim())
        .filter((e) => /^\.(exe|cmd|bat|com)$/i.test(e))
    : [""];
  const pathExts = isWin ? [...new Set(rawExts.map((e) => e.toLowerCase()))] : [""];
  if (isWin && pathExts.length === 0) {
    pathExts.push(".exe", ".cmd", ".bat", ".com");
  }

  const hasPathSep = clean.includes("/") || clean.includes("\\") || isAbsolute(clean);
  const dirs = hasPathSep ? [""] : (process.env.PATH || "").split(delimiter).filter(Boolean);
  const hasExplicitExt = Boolean(extname(clean));

  for (const dir of dirs) {
    const base = hasPathSep ? clean : join(dir, clean);
    const candidates = isWin && !hasExplicitExt ? pathExts.map((ext) => `${base}${ext}`) : [base];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!isWin) {
          accessSync(candidate, constants.X_OK);
        }
        const isBatch = isWin && /\.(cmd|bat)$/i.test(candidate);
        return { found: true, command: clean, resolvedPath: candidate, isWindowsBatch: isBatch };
      } catch {
        // not an executable file, keep searching
      }
    }
  }

  return { found: false, command: clean, isWindowsBatch: false };
}

/**
 * Safely quotes a single short CLI argument for cmd.exe when invoking a Windows .cmd/.bat shim.
 * Never pass untrusted multi-line user prompts through argv — always stream prompts via stdin.
 */
function quoteForCmd(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error("Unsafe newline or null byte in CLI argument");
  }
  if (/^[a-zA-Z0-9_./:=\\-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (process.platform === "win32" && pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => fallbackKill());
      killer.unref();
      return;
    } catch {
      // fall through
    }
  }
  fallbackKill();
}

export interface ExecStdinResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function execSafeWithStdin(
  command: string,
  args: string[],
  stdinText: string,
  cwd: string,
  timeoutMs: number,
  label = command,
): Promise<ExecStdinResult> {
  const resolved = resolveExecutable(command);
  if (!resolved.found || !resolved.resolvedPath) {
    return Promise.reject(new Error(`找不到命令行工具 "${command}"（未安装或未加入 PATH）`));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child = resolved.isWindowsBatch
      ? spawn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"${[quoteForCmd(resolved.resolvedPath!), ...args.map(quoteForCmd)].join(" ")}"`],
          {
            cwd,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : spawn(resolved.resolvedPath!, args, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killProcessTree(child.pid, () => {
          try {
            child.kill("SIGTERM");
            setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }, 1500).unref();
          } catch {
            // ignore
          }
        });
        rejectPromise(new Error(`${label} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) {
        const slice = outBytes + chunk.length > MAX_OUTPUT_BYTES ? chunk.subarray(0, MAX_OUTPUT_BYTES - outBytes) : chunk;
        outChunks.push(slice);
        outBytes += slice.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_OUTPUT_BYTES) {
        const slice = errBytes + chunk.length > MAX_OUTPUT_BYTES ? chunk.subarray(0, MAX_OUTPUT_BYTES - errBytes) : chunk;
        errChunks.push(slice);
        errBytes += slice.length;
      }
    });
    child.stdin.on("error", () => {
      // ignore EPIPE if child exits before consuming all stdin
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          stdout: Buffer.concat(outChunks).toString("utf-8"),
          stderr: Buffer.concat(errChunks).toString("utf-8"),
          code: code ?? 1,
        });
      }
    });

    child.stdin.write(stdinText, "utf-8");
    child.stdin.end();
  });
}
