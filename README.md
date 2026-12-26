<p align="center">
  <img src="docs/assets/banner-v2.svg?v=2" alt="Kora — 住在你微信里的私人 AI 搭档" width="100%" />
</p>

<h1 align="center">Kora</h1>

<p align="center"><b>住在你微信里的私人 AI 搭档</b><br/>本地优先 · 官方 1v1 · 零 API 费</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.5-339933" alt="Node >= 22.5" />
  <img src="https://img.shields.io/badge/WeChat-%E5%AE%98%E6%96%B9%201v1-07C160" alt="WeChat 官方 1v1" />
  <img src="https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E4%BC%98%E5%85%88-zero%20API%20fee-blue" alt="本地优先，零 API 费" />
</p>

<p align="center"><a href="./README.zh-CN.md">中文说明</a> · <a href="./CHANGELOG.md">更新日志</a></p>

---

## 它解决什么问题？

你已经付了 AI 订阅，却还要在微信、浏览器和各种 App 之间来回切换；想让 AI 帮你盯事、记事、查资料、整理文件，又不想再买一堆 API 额度，更不想把私人聊天交给来路不明的机器人。

Kora 把你的 AI 搭档直接放进微信 1v1 对话里：你像发微信一样发一句话，它在你自己的电脑上干活，再把结果发回来。用你已有的本地订阅，零 API 费，数据留在本地。

## 封号与隐私底线

- **官方 1v1 通道**：扫码绑定一个专属 1v1 机器人会话，走官方 iLink 通道，不碰你的微信桌面目录。
- **严格隔离**：不读取联系人、不读取私人聊天记录、不进群聊；入站消息会校验绑定主人的用户 ID。
- **本地优先**：记忆、任务和文件都存在你自己的电脑上，不上传到 Kora 的服务器——因为根本没有 Kora 服务器。
- **只读沙盒**：默认以只读、隔离的方式运行模型 CLI，危险操作需要你确认。

## 六大功能

| 功能 | 说明 |
| --- | --- |
| 💬 微信 1v1 搭档 | 在微信里直接聊天、派活、收结果，不用打开新 App |
| 🧠 长期记忆 | 记住你的偏好与重要事项，越用越懂你，记忆存在本地 |
| ⏰ 定时任务 | 提醒、日报、定时检查，后台自动跑，到点微信通知你 |
| 🔍 联网搜索 | 需要最新信息时联网查证，并给出处 |
| 🖼️ 图片与文件 | 看图、读文件、整理资料，支持语音消息转文字 |
| 🛠️ 本地工具 | 在你的电脑上执行任务、生成文档，危险操作先经你批准 |

## 快速开始

环境要求：Node.js >= 22.5。

```bash
git clone https://github.com/atakumiseb-byte/kora.git && cd kora && npm install && npm run build && npm start
```

启动后打开控制台，按提示用微信扫码绑定 1v1 会话，即可在微信里和 Kora 对话。

模型引擎二选一：

- **本地 CLI 订阅**：支持 `codex` CLI 与 `gemini` CLI（Windows / macOS / Linux），用你已有的订阅，零 API 费。
- **OpenAI 兼容套餐 / API**：控制台内置 MiniMax、阿里云百炼（Qwen）、火山引擎 Ark、智谱 GLM、DeepSeek、Kimi 等一键预设。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 查看可用命令 |
| `/status` | 查看运行状态与当前模型 |
| `/model` | 切换模型引擎 |
| `/memory` | 查看或管理长期记忆 |
| `/tasks` | 查看定时任务 |
| `/remind` | 新建提醒 |
| `/search` | 联网搜索 |
| `/reset` | 清空当前对话上下文 |

> 命令以实际版本为准，在微信里发送 `/help` 可查看完整列表。

## 和其他方案对比

| 对比项 | Kora | 云端聊天机器人 | 群聊机器人 |
| --- | --- | --- | --- |
| 使用入口 | 微信官方 1v1 | 独立 App / 网页 | 微信群 |
| API 费用 | 用已有订阅，零 API 费 | 按量付费 | 视方案而定 |
| 数据位置 | 本地优先，存在你的电脑 | 云端服务器 | 云端 / 第三方 |
| 隐私隔离 | 不读联系人、不读私人聊天、不进群 | 依赖服务商政策 | 群成员可见 |
| 后台任务 | 定时任务 + 微信通知 | 通常不支持 | 通常不支持 |
| 部署负担 | 纯 TypeScript + 原生 SQLite，无 Docker | 无需部署 | 需维护机器人账号 |

## 隐私与安全

- 记忆、任务、文件默认只保存在本地；只有你主动让它联网搜索或调用模型时，相关内容才会离开本机。
- 模型 CLI 以只读、隔离模式运行；涉及写入、删除、发送等敏感操作，会先征得你的确认。
- 绑定关系只认主人账号，他人消息不会被当作指令执行。
- 开源可审计：代码就在这个仓库里，欢迎逐行检查。

## 开源协议

本项目采用 [MIT](./LICENSE) 协议开源。

---

<p align="center">由公众号 <b>AI漫视界</b> 出品 · 关注 AI 工具与个人效率</p>
