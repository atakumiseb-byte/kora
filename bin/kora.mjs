#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);

if (major < 22 || (major === 22 && minor < 18)) {
  console.error("");
  console.error("============================================================");
  console.error(`Kora 需要 Node.js 22.18+（推荐 Node.js 24 LTS），当前版本：v${process.versions.node}`);
  console.error(`Kora requires Node.js 22.18+ (Node 24 LTS recommended). Current: v${process.versions.node}`);
  console.error("请前往 https://nodejs.org 下载安装最新 LTS 版本后再运行 npm start");
  console.error("============================================================");
  console.error("");
  process.exit(1);
}

await import("../src/index.ts");
