# AI Agent（`cecilia-agent`）

[Cecilia](https://github.com/Wesley-Young/Cecilia) 外部插件：多供应商 AI Agent 工作台与会话 Copilot。

## 功能

- **多供应商与模型切换**：支持 OpenAI Responses、OpenAI Chat Completions、Anthropic Messages 与 Google Generative AI，支持拉取模型列表与全局模型切换。
- **Agent 工作台与会话 Copilot**：提供独立 Agent 工作台与聊天内 Copilot 侧边栏，按账号隔离持久化对话记录；Copilot 会话可转入工作台继续查看。
- **只读聊天工具**：支持读取账号信息、会话列表、近期消息、上下文、全文搜索、好友、群聊与群成员信息，以及聊天图片、轻应用卡片、表情回应与合并转发展开；回复支持原消息跳转引用。
- **可选联网工具**：支持在设置中开启 DeepSeek Web Search / Web Fetch（`api.deepseek.com`），可自动复用官方 DeepSeek 供应商密钥或填写独立密钥，跨任意模型生效。
- **右键菜单与命令**：支持从消息、会话、图片查看器右键菜单及命令面板唤起，仅填入输入框，不自动发送。

## 权限

| 权限            | 用途                                     |
| --------------- | ---------------------------------------- |
| `chat:read`     | 读取会话列表、历史消息、上下文与搜索结果 |
| `contacts:read` | 读取好友、群聊与群成员信息               |
| `media:read`    | 读取聊天图片与表情包以供多模态模型理解   |
| `network`       | 请求已配置的模型服务接口                 |
| `secrets`       | 使用系统密钥库加密保存 API Key           |
| `storage`       | 保存供应商配置、系统提示词与本地对话记录 |

包含主进程代码，用于模型请求、密钥存储、对话持久化与聊天工具调用。

## 安装与更新

1. 在 [Releases](https://github.com/Wesley-Young/cecilia-agent/releases) 下载 `agent-<version>.zip`。
2. 打开 Cecilia **设置 → 插件 → 安装插件**，导入下载的 `.zip` 文件。
3. 本插件已在 `manifest.json` 中声明 GitHub Release 更新源，后续可在 Cecilia 插件页直接检查并更新。

## 开发与构建

```sh
pnpm install
pnpm dev         # 监听构建到 dist/，配合 Cecilia 开发者模式「链接开发目录」热重载
pnpm build       # 构建生产产物并打包 agent-<version>.zip
pnpm typecheck   # TypeScript 类型检查
pnpm lint        # Biome 检查
```

## 发版

1. 同步更新 `manifest.json` 与 `package.json` 中的 `version`。
2. 提交并推送 `v<version>` 标签：

```sh
git tag v1.0.0
git push origin main v1.0.0
```

GitHub Actions 会自动校验版本与更新源声明，运行检查与构建，并将 `agent-<version>.zip` 发布到 GitHub Release。

## 许可

[GPL-3.0-only](./LICENSE)
