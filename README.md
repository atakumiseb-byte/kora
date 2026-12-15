# Kora

[中文说明](./README.zh-CN.md)

A lightweight, local-first personal AI assistant that lives inside your WeChat 1v1 chat — powered by your existing local CLI subscriptions or OpenAI-compatible plans, with zero heavy frameworks.

## Features

- **Zero Framework Bloat**: Pure TypeScript + native Node.js SQLite (`node:sqlite`), with only one runtime dependency (`qrcode`). No Docker, no external orchestration stack.
- **Official WeChat 1v1 Channel (iLink 2.4.6)**: Scan one QR code to bind a dedicated 1v1 bot thread. Strictly isolated — never accesses your WeChat desktop directory, contacts, personal chat history, or group chats, and verifies the bound owner's user ID on inbound messages.
- **Flexible Model Engines**:
  - **Local CLI subscriptions**: Supports `codex` CLI (`--ephemeral` read-only isolated mode) and `gemini` CLI on Windows, macOS, and Linux.
  - **OpenAI-compatible plans / APIs**: Built-in one-click presets in the Web Console for MiniMax, Aliyun Bailian (Qwen), Volcengine Ark, Zhipu GLM, Kimi/Moonshot, and DeepSeek.
- **Blank-Slate Persona, Memory & Async Deliverables**:
  - Starts completely blank — customize assistant persona (`soul.md`) and your preferences (`user.md`) via the Web Console or directly in WeChat.
  - Local SQLite layered memory, fast 1v1 chat lane, and async background task lane that generates Markdown documents and sends them directly back to WeChat.
  - Safety guardrails: high-risk keywords pause at zero model cost and request `1 / 2` confirmation in WeChat (auto-expiring after 24h); local writes enforce `allowLocalFileWrite` and `protectedPaths`, and automatically capture snapshots (`撤回` / `/undo` rolls back instantly).
  - Scheduled nightly reflection, optional daily routines (disabled by default), and cross-platform awake guard (Windows `SetThreadExecutionState` with parent-PID watchdog / macOS `caffeinate`).
- **Privacy-First Local Skill System**:
  - By default only loads skills inside `.kora/skills` (you can install skills from GitHub/Gitee via `/install-skill <url>` or create your own via `/new-skill`).
  - Opt-in toggle in the Web Console lets you explicitly authorize reusing existing desktop `SKILL.md` directories (`~/.agents/skills`, `~/.codex/skills`, `~/.gemini/skills`, `~/.claude/skills`).

## Quick Start

Requires **Node.js 22.18+** (**Node.js 24 LTS** recommended). Works on **Windows, macOS, and Linux**.

```bash
git clone https://github.com/atakumiseb-byte/kora.git
cd kora
npm install
npm start
```

> Windows PowerShell tip: if your system blocks `npm.ps1`, run `npm.cmd install` and `npm.cmd start` (or run inside Command Prompt / Git Bash).

1. Run `npm start` — Kora starts the local console (`http://127.0.0.1:3890`, auto-shifting if the port is busy), opens it in your browser, and prints a terminal QR code.
2. Scan the QR code with WeChat on your phone to bind your private 1v1 bot thread.
3. If `codex` or `gemini` CLI is already installed and logged in, start chatting in WeChat immediately. Otherwise, pick a preset in the Web Console's **模型引擎与接口设置** panel, paste your API key, and click save — it activates immediately without restarting.
4. Customize `soul.md` and `user.md` in the console (or tell Kora your preferences in WeChat) to make it yours.

## Useful Commands

```bash
npm run doctor     # Read-only environment self-check (Node, engines, port, git, skills, iLink network)
npm run status     # Read-only JSON runtime status
npm test           # Run isolated smoke & security regression test suite
npm run typecheck  # TypeScript strict check
npm run reset      # Wipe all local runtime state (.kora/ and kora.config.json) cleanly
```

> Tip: set `KORA_HOME=/path/to/data-root` to store `.kora/` and `kora.config.json` in a custom directory.

## Privacy & Security

- All runtime state (WeChat bot credentials in `.kora/weixin-state.json`, API keys in `.kora/secrets.json`, SQLite DB, persona files, snapshots, and deliverables) is stored locally inside `.kora/` (gitignored, `0600` on POSIX) and is never sent to any third-party relay.
- The local console binds strictly to `127.0.0.1` with `Host` header validation (DNS rebinding defense) and strict same-origin CSRF enforcement, and never returns raw API keys to the browser.
- Desktop skill directory scanning is disabled by default so private local skills are never sent to external models without your explicit consent.
- Click the reset button in the Web Console (or run `npm run reset` when stopped) anytime to wipe all local data and credentials cleanly back to a blank state.

## License

MIT
