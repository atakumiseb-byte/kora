# Kora

[English README](./README.md)

Kora 是一个轻量、本地优先（Local-First）的微信 1v1 私人 AI 助手。它运行在你自己的电脑上（支持 Windows / macOS / Linux），不依赖 Docker 或重型框架，可以复用你本机已有的 CLI 订阅工具，或接入任意 OpenAI 兼容协议的模型接口，下载后扫码即可使用。

## 核心特性

- **极简架构，零重型依赖**：纯 TypeScript + Node.js 原生 SQLite（`node:sqlite`），运行时仅 1 个轻量依赖（`qrcode`）。
- **微信官方 1v1 通道（iLink 2.4.6）**：扫码后仅在微信中新增一个独立的 1v1 机器人对话框，不碰微信本地客户端目录，不读取好友聊天、群聊和朋友圈，并在收到消息时校验绑定本人身份。
- **灵活的模型引擎切换**：
  - **本机 CLI 订阅**：支持调用本机已登录的 `codex` CLI（默认 `--ephemeral` 与只读沙箱隔离）和 `gemini` CLI。
  - **OpenAI 兼容接口**：本地网页控制台内置 MiniMax、阿里云百炼（千问）、火山方舟、智谱 GLM、Kimi / Moonshot、DeepSeek 快速预设，填写 API Key 后即时生效，无需重启。
- **空白起步，按个人习惯养成**：
  - 仓库开箱即空白状态，不携带任何预设个人偏好；你可以在控制台随时编辑助手人设（`soul.md`）与个人档案（`user.md`），或在微信聊天中让它记住你的称呼与习惯。
  - 区分快通道（日常 1v1 问答）与后台任务通道（异步生成 Markdown 文档并直接回传微信）。
  - 安全护栏：命中高危指令自动暂停并发送 `1 / 2` 确认卡（等待期间不消耗模型额度，24 小时未确认自动过期）；本地落盘严格校验 `allowLocalFileWrite` 与 `protectedPaths`，并在写入前自动保存快照（发送 `撤回` 或 `/undo` 一键还原）。
  - 支持夜间定时复盘、可选每日例行任务（默认关闭）以及跨平台防休眠守护（Windows 自动跟随主进程退出 / macOS `caffeinate`）。
- **隐私优先的技能扩展**：
  - 默认仅加载 `.kora/skills` 下的技能；支持在微信中通过 `安装技能 <GitHub/Gitee 链接>` 或 `新增技能：名称 - 规则` 添加技能。
  - 如需复用电脑上其他桌面端工具的 `SKILL.md`（`~/.agents/skills`、`~/.codex/skills`、`~/.gemini/skills`、`~/.claude/skills`），可在本地控制台手动授权开启。

## 快速开始

环境要求：**Node.js 22.18+**（推荐 **Node.js 24 LTS**）。支持 Windows、macOS、Linux。

```bash
git clone https://github.com/atakumiseb-byte/kora.git
cd kora
npm install
npm start
```

> Windows PowerShell 提示：如果系统拦截了 `npm.ps1` 脚本执行策略，改用 `npm.cmd install` 和 `npm.cmd start` 即可（或在 CMD / Git Bash 中运行）。

1. 运行 `npm start`：程序会自动启动本地控制台（`http://127.0.0.1:3890`，若端口被占用则自动顺延），在浏览器打开页面并在终端输出字符二维码。
2. 用手机微信扫一扫完成 1v1 机器人绑定。
3. 若本机已安装并登录 `codex` 或 `gemini` CLI，绑定后即可直接聊天；若使用 OpenAI 兼容接口，在控制台右侧「模型引擎与接口设置」选择预设、粘贴 Key 并点击「保存并启用」即可立刻生效。
4. 在控制台的「人设与用户档案」中自由填写你的称呼和偏好，或在微信中直接告知 Kora。

## 微信内常用指令

- 正常对话：直接发消息；说 `记住：……` 或 `以后叫我……` 会自动写入长期记忆与习惯记录
- 派发后台文档任务：例如 `帮我整理一份……做成文件发我`，后台异步生成文档并直接发回微信
- 高危操作确认：收到确认卡时回复 `1` 放行、`2` 取消
- 文件撤回：发送 `撤回` 或 `/undo` 还原上一步文件改动
- 立即复盘：发送 `立即复盘` 或 `/review` 生成近期对话复盘与行动清单文件发回微信
- 技能管理：发送 `查看技能`；发送 `安装技能 https://github.com/仓库地址`；发送 `新增技能：名称 - 执行规则`
- 状态查看：发送 `状态` 或 `/status`
- 切换引擎：发送 `/use codex-cli`、`/use gemini-cli` 或 `/use coding-plan`

## 常用维护命令

```bash
npm run doctor     # 只读环境自检（Node、引擎、端口、Git、技能、微信网关连通性）
npm run status     # 只读输出当前状态 JSON
npm test           # 运行全隔离冒烟测试与安全回归测试
npm run typecheck  # TypeScript 严格类型检查
npm run reset      # 彻底清空本地 .kora 目录与 kora.config.json
```

> 提示：可通过环境变量 `KORA_HOME` 指定自定义的本地数据根目录。

## 隐私与安全说明

- 所有运行数据、SQLite 数据库、微信凭据（`.kora/weixin-state.json`）、本地接口密钥（`.kora/secrets.json`）及交付文档均保存在本地 `.kora/` 目录（已加入 `.gitignore`，在 macOS/Linux 上自动设置 `0600` 权限），不会上传任何第三方中转服务器。
- 本地控制台仅监听 `127.0.0.1`，对所有请求校验 `Host` 头防 DNS 重绑定，并对所有写操作强制同源 CSRF 校验，永不向前端明文返回 API Key。
- 扫描本机其他桌面端技能目录默认关闭，避免在未授权情况下将私人技能内容发送给外部模型。
- 随时可在控制台点击「一键清空本地数据」，或停止程序后运行 `npm run reset` 将所有本地数据与凭据彻底清空恢复为空白状态。

## 开源协议

MIT
