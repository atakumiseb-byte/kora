import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, writeFileAtomic } from "../config.ts";

export const DEFAULT_SOUL = `名字：Kora
角色：运行在用户本地电脑上的私人微信 1v1 AI 助手。
沟通原则：
1. 回复自然、简洁、清晰，避免空洞客套和模板腔。
2. 优先直接给出结论和核心信息，再按需补充细节。
3. 遇到高危操作主动暂停等待用户确认；不编造未核实的事实。
4. 严格遵守隐私边界：仅处理当前 1v1 窗口内用户主动发送的内容。
`;

export const DEFAULT_USER_PROFILE = `称呼：（尚未设置，可在微信说“记住：以后叫我……”或在控制台自定义）
个人偏好：
- （尚未设置，聊天中或控制台随时补充）
`;

export interface PersonaFiles {
  soul: string;
  userProfile: string;
}

export function getPersonaPaths(dataDir = DATA_DIR): { soulPath: string; userProfilePath: string } {
  return {
    soulPath: join(dataDir, "soul.md"),
    userProfilePath: join(dataDir, "user.md"),
  };
}

export function loadPersona(dataDir = DATA_DIR, readOnly = false): PersonaFiles {
  const { soulPath, userProfilePath } = getPersonaPaths(dataDir);
  let soul = DEFAULT_SOUL;
  let userProfile = DEFAULT_USER_PROFILE;

  if (existsSync(soulPath)) {
    soul = readFileSync(soulPath, "utf-8");
  } else if (!readOnly) {
    writeFileAtomic(soulPath, DEFAULT_SOUL);
  }

  if (existsSync(userProfilePath)) {
    userProfile = readFileSync(userProfilePath, "utf-8");
  } else if (!readOnly) {
    writeFileAtomic(userProfilePath, DEFAULT_USER_PROFILE);
  }

  return { soul, userProfile };
}

export function savePersona(soul: string, userProfile: string, dataDir = DATA_DIR): void {
  const { soulPath, userProfilePath } = getPersonaPaths(dataDir);
  writeFileAtomic(soulPath, soul.trim() + "\n");
  writeFileAtomic(userProfilePath, userProfile.trim() + "\n");
}

export function appendSoulHabit(rule: string, dataDir = DATA_DIR): void {
  const current = loadPersona(dataDir);
  const clean = rule.trim();
  if (!clean || current.soul.includes(clean)) return;
  const updated = `${current.soul.trim()}\n- [习惯记录] ${clean}\n`;
  const { soulPath } = getPersonaPaths(dataDir);
  writeFileAtomic(soulPath, updated);
}
