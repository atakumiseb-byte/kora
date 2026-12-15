import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { DATA_DIR, writeFileAtomic } from "../config.ts";
import { resolveExecutable } from "../providers/cli-exec.ts";
import { tokenize } from "./memory.ts";

export interface SkillMeta {
  name: string;
  description: string;
  path: string;
  source: string;
}

export interface SkillRegistryOptions {
  dataDir?: string;
  allowDesktopSkills?: boolean;
  customRoots?: Array<{ dir: string; source: string }>;
}

const CACHE_TTL_MS = 10_000;

function desktopSkillRoots(): Array<{ dir: string; source: string }> {
  const home = homedir();
  return [
    { dir: join(home, ".agents", "skills"), source: "agents" },
    { dir: join(home, ".codex", "skills"), source: "codex" },
    { dir: join(home, ".gemini", "skills"), source: "gemini" },
    { dir: join(home, ".claude", "skills"), source: "claude" },
  ];
}

function isSafeNonSymlinkFile(rootDir: string, filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const realRoot = realpathSync(rootDir);
    const realFile = realpathSync(filePath);
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    return process.platform === "win32"
      ? realFile.toLowerCase().startsWith(prefix.toLowerCase())
      : realFile.startsWith(prefix);
  } catch {
    return false;
  }
}

/**
 * Discovers local Agent Skills (SKILL.md) inside Kora's own skills directory,
 * with opt-in support for reusing local desktop Agent skill folders.
 */
export class SkillRegistry {
  private readonly koraSkillsDir: string;
  private readonly customRoots?: Array<{ dir: string; source: string }>;
  private allowDesktopSkills: boolean;
  private cache: { expiresAt: number; limit: number; items: SkillMeta[] } | null = null;

  constructor(optionsOrRoots?: SkillRegistryOptions | Array<{ dir: string; source: string }>) {
    if (Array.isArray(optionsOrRoots)) {
      this.customRoots = optionsOrRoots;
      this.koraSkillsDir = optionsOrRoots[0]?.dir ?? join(DATA_DIR, "skills");
      this.allowDesktopSkills = false;
    } else {
      const opts = optionsOrRoots ?? {};
      this.customRoots = opts.customRoots;
      this.koraSkillsDir = join(opts.dataDir ?? DATA_DIR, "skills");
      this.allowDesktopSkills = Boolean(opts.allowDesktopSkills);
    }
  }

  isDesktopSkillsEnabled(): boolean {
    return this.allowDesktopSkills;
  }

  setAllowDesktopSkills(enabled: boolean): void {
    this.allowDesktopSkills = enabled;
    this.cache = null;
  }

  invalidateCache(): void {
    this.cache = null;
  }

  private getRoots(): Array<{ dir: string; source: string }> {
    if (this.customRoots) return this.customRoots;
    const roots = [{ dir: this.koraSkillsDir, source: "kora" }];
    if (this.allowDesktopSkills) {
      roots.push(...desktopSkillRoots());
    }
    return roots;
  }

  listSkills(limit = 60): SkillMeta[] {
    if (this.cache && Date.now() < this.cache.expiresAt && this.cache.limit >= limit) {
      return this.cache.items.slice(0, limit);
    }

    const found: SkillMeta[] = [];
    const seen = new Set<string>();

    for (const root of this.getRoots()) {
      if (!existsSync(root.dir)) continue;
      let entries;
      try {
        entries = readdirSync(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
        const directFile = join(root.dir, entry.name, "SKILL.md");
        if (existsSync(directFile) && isSafeNonSymlinkFile(root.dir, directFile)) {
          const parsed = parseSkillFrontmatter(directFile, entry.name);
          const key = parsed.name.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            found.push({ ...parsed, path: directFile, source: root.source });
            if (found.length >= limit) {
              this.cache = { expiresAt: Date.now() + CACHE_TTL_MS, limit, items: found };
              return found;
            }
          }
          continue;
        }
        // Discover skills nested one level inside multi-skill repos (repo/<skill>/SKILL.md or repo/skills/<skill>/SKILL.md)
        const nestedBases = [join(root.dir, entry.name), join(root.dir, entry.name, "skills")];
        for (const nestedBase of nestedBases) {
          if (!existsSync(nestedBase)) continue;
          let subEntries;
          try {
            subEntries = readdirSync(nestedBase, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const sub of subEntries) {
            if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith(".")) continue;
            const nestedFile = join(nestedBase, sub.name, "SKILL.md");
            if (!existsSync(nestedFile) || !isSafeNonSymlinkFile(root.dir, nestedFile)) continue;
            const parsed = parseSkillFrontmatter(nestedFile, sub.name);
            const key = parsed.name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            found.push({ ...parsed, path: nestedFile, source: root.source });
            if (found.length >= limit) {
              this.cache = { expiresAt: Date.now() + CACHE_TTL_MS, limit, items: found };
              return found;
            }
          }
        }
      }
    }

    this.cache = { expiresAt: Date.now() + CACHE_TTL_MS, limit, items: found };
    return found;
  }

  matchSkills(query: string, limit = 2): Array<SkillMeta & { excerpt: string }> {
    const skills = this.listSkills(120);
    const lower = query.toLowerCase();
    const scored = skills
      .map((s) => {
        let score = 0;
        const nameLower = s.name.toLowerCase();
        if (nameLower.length >= 2 && lower.includes(nameLower)) score += 10;

        for (const tok of tokenize(s.description)) {
          if (lower.includes(tok)) {
            score += /^[a-z0-9_-]+$/.test(tok) ? 3 : 2;
          }
        }
        return { s, score };
      })
      .filter((x) => x.score >= 4)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const out: Array<SkillMeta & { excerpt: string }> = [];
    for (const { s } of scored) {
      try {
        out.push({ ...s, excerpt: readFileSync(s.path, "utf-8").slice(0, 1200) });
      } catch {
        // skip unreadable skill file
      }
    }
    return out;
  }

  async installFromGitUrl(repoUrl: string, targetDir = this.koraSkillsDir): Promise<{ ok: boolean; message: string; installedDir?: string }> {
    const clean = repoUrl.trim().replace(/[。，,;；)）\]】"'`]+$/, "");
    if (!/^https:\/\/(github\.com|gitee\.com)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/i.test(clean)) {
      return { ok: false, message: "只允许从受信任的 GitHub / Gitee 公开仓库链接安装技能。" };
    }
    const gitBin = resolveExecutable("git");
    if (!gitBin.found || !gitBin.resolvedPath) {
      return { ok: false, message: "本机未检测到 git 命令行工具，无法自动拉取仓库技能。请先安装 Git 后重试。" };
    }
    mkdirSync(targetDir, { recursive: true });
    const repoName = basename(clean.replace(/\.git$/i, "").replace(/\/+$/, "")).replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!repoName || repoName === "." || repoName === "..") {
      return { ok: false, message: "仓库名称无效，已拒绝安装。" };
    }
    const resolvedTarget = resolve(targetDir);
    const dest = resolve(resolvedTarget, repoName);
    if (!dest.startsWith(resolvedTarget + sep)) {
      return { ok: false, message: "目标路径越界，已拒绝安装。" };
    }
    if (existsSync(dest)) {
      return { ok: true, message: `技能 ${repoName} 已经在本地装好了，可以直接用。`, installedDir: dest };
    }

    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolvePromise) => {
      const child = spawn(
        gitBin.resolvedPath!,
        ["clone", "--depth", "1", "-c", "core.symlinks=false", "-c", "core.hooksPath=/dev/null", "--", clean, dest],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
          },
        },
      );
      const errChunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolvePromise({ code: 1, stderr: "git clone timed out" });
        }
      }, 60_000);
      child.stderr.on("data", (d: Buffer) => {
        errChunks.push(d);
      });
      child.on("close", (c) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolvePromise({ code: c ?? 1, stderr: Buffer.concat(errChunks).toString("utf-8") });
        }
      });
      child.on("error", (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolvePromise({ code: 1, stderr: e.message });
        }
      });
    });

    if (code !== 0) {
      try {
        rmSync(dest, { recursive: true, force: true });
      } catch {
        // clean up partial clone on failure
      }
      return { ok: false, message: `拉取技能失败：${stderr.slice(0, 180)}` };
    }
    this.cache = null;
    return {
      ok: true,
      message: `技能 ${repoName} 已经装进本地技能库了，现在发消息就能直接调用。`,
      installedDir: dest,
    };
  }

  createQuickSkill(name: string, description: string, instructions: string, targetDir = this.koraSkillsDir): SkillMeta {
    const safeName =
      name
        .trim()
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "custom-skill";
    const resolvedTarget = resolve(targetDir);
    const dir = resolve(resolvedTarget, safeName);
    if (!dir.startsWith(resolvedTarget + sep)) {
      throw new Error("Invalid skill directory path");
    }
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    const safeDesc = description.replace(/[\r\n]+/g, " ").trim();
    const content = `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${instructions.trim()}\n`;
    writeFileAtomic(file, content);
    this.cache = null;
    return { name: safeName, description: safeDesc, path: file, source: "kora" };
  }
}

export function parseSkillFrontmatter(skillFile: string, fallbackName: string): { name: string; description: string } {
  try {
    const raw = readFileSync(skillFile, "utf-8").slice(0, 2000);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      const block = fm[1];
      const nameMatch = block.match(/^name:\s*["']?(.+?)["']?\s*$/m);
      const desc = extractYamlField(block, "description");
      return {
        name: (nameMatch?.[1] || fallbackName).trim(),
        description: (desc || fallbackName).trim(),
      };
    }
  } catch {
    // fallback
  }
  return { name: fallbackName, description: fallbackName };
}

function extractYamlField(yamlBlock: string, fieldName: string): string {
  const lines = yamlBlock.split(/\r?\n/);
  const prefixRe = new RegExp(`^${fieldName}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(prefixRe);
    if (!m) continue;
    const inline = m[1].trim();
    if (/^[|>][+-]?$/.test(inline)) {
      const collected: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^[ \t]+/.test(lines[j])) {
          collected.push(lines[j].trim());
        } else if (lines[j].trim() === "") {
          continue;
        } else {
          break;
        }
      }
      return collected.join(" ").trim();
    }
    return inline.replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
