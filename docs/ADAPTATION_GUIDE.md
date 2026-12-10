# 无 Magpie 与多渠道适配手册（原生 Codex CLI / 官方 API / 第三方网关 / 多宿主）

> 适用版本：`magpie-swarm` (`magpie-bridge`) `v2.0.1`  
> 目标：在**不修改本仓库系统代码**的前提下，帮助没有安装 **Magpie 聚合网关**、或希望使用 **原生 Codex CLI / 官方 Claude / OpenAI / 国产大模型 API / 其他 MCP 宿主** 的用户，快速选出最稳妥的落地方式并完成配置。

---

## 一、先看懂系统三层解耦架构（避坑必读）

很多用户看到项目名叫 `magpie-swarm`，会误以为“没装 Magpie 就完全不能用”。其实这套系统内部由 **3 个相对独立的层**组成：

| 层级 | 包含工具 | 实际依赖 | 没有 Magpie 能否直接用？ |
| :--- | :--- | :--- | :--- |
| **1. 调度看板与小狗面板** | `magpie_swarm_board`、`magpie_swarm_plan`、`magpie_swarm_state` | 纯本地 JSON 状态文件 + MCP App | **完全可以**，零外部网关/CLI 依赖 |
| **2. HTTP 直连问答与评审** | `magpie_list_models`、`magpie_ask`、`magpie_review_files` | 任意 OpenAI 兼容或 Anthropic 兼容 HTTP API | **完全可以**，改 `MAGPIE_BASE_URL` 即可 |
| **3. 无头自动编码成员** | `claude_run`、`claude_resume`、`claude_task_status`、`claude_list_sessions` | **Claude Code CLI**（命令协议固定）+ 任意 Anthropic 兼容后端 | **后端可换，但 CLI 必须是 Claude Code** |

> **关键避坑提醒：为什么不能把 `CLAUDE_BIN` 直接改成 `codex`？**  
> 本项目的 `claude_run` / `claude_resume` 底层固定调用 `claude -p --output-format stream-json --verbose --settings ...`，并实时解析 Claude Code 专有的 NDJSON 流式事件（`system/init`、`system/status`、`assistant`、`result`）。  
> 原生 OpenAI **Codex CLI**（`@openai/codex`）的无头语法是 `codex exec --json` / `codex exec resume`，参数名与事件结构完全不同。**直接把 `CLAUDE_BIN` 指向 `codex` 会立即报错失败，请勿这样配置。**

---

## 二、快速选型决策表（对号入座）

先对照你手里已有的账号和工具，直接跳到对应章节：

| 你的现状 | 推荐方案 | 是否需要安装 Claude CLI | 小狗面板实时进度/暂停 | 跳转章节 |
| :--- | :--- | :---: | :---: | :--- |
| 只有 **原生 Codex CLI**（ChatGPT 订阅或 OpenAI Key），不想装额外代理 | **方案 1A**：挂载 `codex mcp-server` 并行协同 + 看板登记 | 否 | 手动/阶段登记入盘 | [场景一·路径 A](#路径-1a最省心原生-codex-mcp-server--汪汪队看板联动) |
| 有 **Codex / OpenAI 账号**，想要完整的自动流式步骤、一键暂停、断点续跑 | **方案 1B**：本地 OpenAI→Anthropic 转换代理 + Claude CLI | 是 | **100% 完整支持** | [场景一·路径 B](#路径-1b保留完整小狗能力本地协议转换代理--claude-cli) |
| 只有 **原生 Codex CLI**，纯轻量试用/脚本控，不想配 MCP | **方案 1C**：总控终端直跑 `codex exec` + 看板登记 | 否 | 手动/阶段登记入盘 | [场景一·路径 C](#路径-1c零额外配置总控终端直跑-codex-exec) |
| 有 **Anthropic 官方 API Key** 或 **Claude Pro/Max 订阅** | **方案 2**：显式指定 `ANTHROPIC_BASE_URL=https://api.anthropic.com` | 是 | **100% 完整支持** | [场景二](#场景二直连-anthropic-官方api-key-或-pro-max-订阅) |
| 有 **国产模型 Anthropic 兼容接口**（DeepSeek / 智谱 GLM / MiniMax / Kimi / 百炼等） | **方案 3**：配置 `MAGPIE_PROTOCOL=anthropic` 直连 | 是 | **100% 完整支持** | [场景三](#场景三对接国产模型或第三方-claude-中转anthropic-协议) |
| 只有 **OpenAI 兼容接口**（One API / New API / OpenRouter / 硅基流动 / Ollama） | **方案 4**：直连问答评审 + 按需拆分 `ANTHROPIC_BASE_URL` | 仅编码成员需要 | 视是否配置 Anthropic 后端 | [场景四](#场景四只有-openai-兼容中转站或本地-ollama) |
| 使用 **Cursor / Claude Code / Codex** 等非 Antigravity 宿主 | **方案 5**：标准 stdio MCP 接入（降级纯文本回显） | 视上述方案 | 仅文本状态（无侧栏 UI） | [场景五](#场景五非-google-antigravity-宿主适配说明) |

---

## 三、分场景详细适配指南

### 场景一：没有 Magpie，想直接用原生 Codex CLI

这是最常见的诉求：手里已经有 `@openai/codex`（走 ChatGPT Plus/Pro OAuth 或 OpenAI API Key），不想部署 Magpie。在不改动本仓库源码的前提下，有 **3 条已验证可行路径**：

#### 路径 1A（最省心）：原生 `codex mcp-server` + 汪汪队看板联动

Codex CLI 官方内置了 MCP Server 模式（`codex mcp-server`），对外暴露 `codex`（开启新会话）和 `codex-reply`（按会话续跑）工具。你可以把它和 `magpie-bridge` **同时挂在同一个宿主**里，由总控按需调度：
- **干活通道**：总控直接调用原生 `codex` / `codex-reply` 工具，100% 原生吃你的 Codex 账号、沙箱与工具链；
- **面板与项目管理**：总控用 `magpie-bridge` 的 `magpie_swarm_board` / `magpie_swarm_plan` 维护总目标、线程和项目分仓，把 Codex 成员画进像素小狗办公室。

**配置步骤**：

1. 确认本机 Codex CLI 已安装并完成登录：
   ```bash
   codex --version
   codex login status
   ```
2. 正常安装本插件（跳过 Magpie 网关自检即可）：
   ```bash
   node scripts/install-plugin.mjs --skip-check
   ```
3. 在宿主（如 Google Antigravity）的 MCP 配置中，**额外新增**一个 `codex` MCP Server（与 `magpie-bridge` 并存）：
   ```json
   {
     "mcpServers": {
       "codex": {
         "command": "codex",
         "args": ["mcp-server"]
       }
     }
   }
   ```
   > Windows 若 `codex` 是 `.cmd` 脚本且宿主无法直接拉起，可改为：`"command": "cmd", "args": ["/c", "codex", "mcp-server"]`，或直接填写 `codex.exe` 绝对路径。
4. 在总控对话中协同调度时，把 Codex 成员登记进看板（无需改源码）：
   - 派活前调用 `magpie_swarm_plan`，传入 `task`：
     ```json
     {
       "cwd": "/path/to/your/project",
       "task": {
         "id": "codex-backend-1",
         "title": "重构登录鉴权接口并补齐单测",
         "role_name": "后端编码",
         "model": "gpt-5.3-codex",
         "harness": "codex-cli",
         "state": "working",
         "summary": "已派发给原生 Codex MCP 执行"
       }
     }
     ```
   - Codex 返回结果后，再用同一 `task.id` 调用 `magpie_swarm_plan` 将 `state` 更新为 `"done"` 并写入结论摘要。

- **优点**：零代理、零魔改、不装 Claude CLI、直接复用原生 Codex 订阅和权限沙箱。
- **边界**：不会自动采集细粒度 20 步流式胶囊，也不能在面板点「暂停」强杀 Codex MCP 进程（暂停/超时由 Codex MCP 自身控制）。

---

#### 路径 1B（保留完整小狗能力）：本地协议转换代理 + Claude CLI

如果你想**完整享受汪汪队的全部特性**（`claude_run` / `claude_resume`、实时步骤清单、一键暂停杀进程树、断点续跑、零 Token 后台哨兵 `wait-tasks.mjs`），又不想用 Magpie，可以用任意支持 **“将 Codex / OpenAI 转为 Anthropic `/v1/messages` 协议”** 的开源本地代理作为替代网关，例如：
- **CLIProxyAPI** / **Claude Code Router (CCR)** / **LiteLLM Proxy** / **New API**（自建或本地 Docker）。

**配置步骤**：

1. 启动本地协议转换代理，确认它提供标准 Anthropic `/v1/messages`（以及可选 OpenAI `/v1/chat/completions`、`/v1/models`）端点，假设监听在 `http://127.0.0.1:8317`。
2. 确保本机已安装 Claude Code CLI（`claude --version` 可用）。
3. 使用安装脚本把网关地址指向你的本地转换代理：
   ```bash
   # 如果代理同时兼容 OpenAI 与 Anthropic（推荐，magpie_ask 和 claude_run 都能用）
   node scripts/install-plugin.mjs \
     --base-url http://127.0.0.1:8317 \
     --protocol openai \
     --api-key "<你的本地代理密钥，若本地免鉴权可省略>" \
     --permission-mode bypassPermissions
   ```
   > 若该代理**仅提供 Anthropic 协议**，把 `--protocol openai` 改为 `--protocol anthropic` 即可。
4. 运行环境自检：
   ```bash
   node scripts/install-plugin.mjs --check --base-url http://127.0.0.1:8317
   ```
5. （重要）如果通过代理传给 `claude_run` 的模型名不含 `/`（例如直接叫 `gpt-5.3-codex`），建议在 `mcp_config.json` 的 `env` 中补充自动压缩窗口，防止长对话爆上下文：
   ```json
   "CLAUDE_AUTOCOMPACT_WINDOW": "200000"
   ```

- **优点**：无需改本仓库任何代码，像素小狗的实时进度、暂停、断点续跑、哨兵休眠**100% 完整生效**。
- **边界**：需要额外安装 `Claude Code CLI` 并维护一个本地转换代理进程。

---

#### 路径 1C（零额外配置）：总控终端直跑 `codex exec`

如果既不想配 `codex mcp-server`，也不想装本地代理和 Claude CLI，可以直接在宿主的命令行里以无头方式调用原生 Codex CLI，再用 `magpie_swarm_plan` 同步看板：

```bash
# 新建无头任务（Linux / macOS / PowerShell 通用思路）
codex exec -C /path/to/your/project --full-auto "你的任务说明"

# 需要结构化日志用于事后排查时，加上 --json
codex exec --json -C /path/to/your/project "你的任务说明"
```

- **优点**：装完 `@openai/codex` 立刻可用，零中间件。
- **边界**：并发多路调度、续跑会话 ID 管理、看板状态同步都需要总控手动串联，适合临时单次任务。

---

### 场景二：直连 Anthropic 官方（API Key 或 Pro/Max 订阅）

本仓库的 `claude-worker.mjs` 在未显式设置 `ANTHROPIC_BASE_URL` 时，**默认会把 Claude CLI 路由到 `MAGPIE_BASE_URL`（`http://127.0.0.1:3425`）并注入本地占位令牌 `magpie-local`**。因此直连官方时，**必须显式指定 `ANTHROPIC_BASE_URL`**，否则会因为连不上 `3425` 端口或被占位令牌覆盖登录态而失败。

#### 2A. 使用 Anthropic 官方 API Key

可直接用安装器一步写入：

```bash
node scripts/install-plugin.mjs \
  --base-url https://api.anthropic.com \
  --protocol anthropic \
  --api-key "sk-ant-你的真实Key"
```

生成的 `mcp_config.json` 关键环境变量效果如下（`magpie_ask` 和 `claude_run` 都会直连官方）：

```json
"env": {
  "MAGPIE_BASE_URL": "https://api.anthropic.com",
  "MAGPIE_PROTOCOL": "anthropic",
  "MAGPIE_API_KEY": "sk-ant-你的真实Key",
  "CLAUDE_DEFAULT_PERMISSION_MODE": "bypassPermissions"
}
```

#### 2B. 使用 Claude Pro / Max 订阅（本机已 `claude login` OAuth 登录，无 API Key）

> **关键细节**：此时不要把 `MAGPIE_BASE_URL` 改成 `https://api.anthropic.com`（否则两处相等会触发占位令牌清理逻辑），而是保持 `MAGPIE_BASE_URL` 默认值或指向你别的 OpenAI 网关，同时**单独显式设置 `ANTHROPIC_BASE_URL`** 且**不设置** `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`：

在已安装的 `mcp_config.json` 中这样配：

```json
"env": {
  "MAGPIE_BASE_URL": "http://127.0.0.1:3425",
  "ANTHROPIC_BASE_URL": "https://api.anthropic.com",
  "CLAUDE_DEFAULT_PERMISSION_MODE": "bypassPermissions"
}
```

这样设置后：
- `claude_run` / `claude_resume` 会跳过 `magpie-local` 占位令牌注入，直接使用你本机 `claude login` 的官方订阅态；
- 注意：此模式下 `magpie_ask` / `magpie_review_files` / `magpie_list_models` 不可用（因为没有填官方 API Key 也没有本机 Magpie），日常全走 `claude_run` 即可；
- 安装时请带 `--skip-check`（避免安装器因为连不上 `3425` 报红）。

---

### 场景三：对接国产模型或第三方 Claude 中转（Anthropic 协议）

目前很多国产模型官方接口（如 DeepSeek、智谱 GLM、MiniMax、Kimi、阿里云百炼 Coding Plan 等）以及绝大多数第三方中转站，都已经原生提供 **Anthropic Messages API 兼容端点**。这类服务**无需任何改动，直接原生适配本系统**！

**配置步骤**：

```bash
node scripts/install-plugin.mjs \
  --base-url https://你的兼容网关域名/anthropic基础路径 \
  --protocol anthropic \
  --api-key "你的API_KEY" \
  --permission-mode bypassPermissions
```

**三个最容易踩的坑（务必核对）**：

1. **URL 末尾绝对不要带 `/v1` 或 `/v1/messages`！**
   - 本系统的 `magpie-client.mjs` 会自动在 `MAGPIE_BASE_URL` 后拼接 `/v1/models` 和 `/v1/messages`，Claude CLI 也会自动在 `ANTHROPIC_BASE_URL` 后拼接 `/v1/messages`。
   - **正确示例**：`https://api.example.com` 或 `https://api.example.com/anthropic`
   - **错误示例**：`https://api.example.com/v1`（会导致实际请求变成 `/v1/v1/messages`，报 `HTTP 404`！）
2. **部分厂商不提供 `/v1/models` 接口**
   - `install-plugin.mjs --check` 会请求 `GET /v1/models`。如果厂商只实现了 `/v1/messages` 没实现 `/v1/models`，自检会报 `404`；这不是配置错了，安装时加 `--skip-check`，平时在 `claude_run` / `magpie_ask` 中直接传厂商文档里的准确模型名即可。
3. **显式配置自动压缩窗口 `CLAUDE_AUTOCOMPACT_WINDOW`**
   - 代码仅对 `codex/*`、`workbuddy/*`、`trae-cn/*` 或含 `/` 的路由模型名自动补齐 `--autocompact`。如果你直连国产端点传的是裸模型名（如 `deepseek-chat`、`glm-5`），建议在 `mcp_config.json` 的 `env` 中按该模型实际上下文上限手动加上：
     ```json
     "CLAUDE_AUTOCOMPACT_WINDOW": "128000"
     ```
     （设为模型真实上下文窗口的 70%~85%，且需 `>= 100000`；填 `"auto"` 则交给 CLI 默认行为，填 `"off"` 关闭注入。）

---

### 场景四：只有 OpenAI 兼容中转站或本地 Ollama

如果你手里只有标准 OpenAI 协议接口（例如 OpenAI 官方、One API、New API、OpenRouter、硅基流动、火山引擎、本地 Ollama / vLLM 等）：

#### 4A. 只用 HTTP 问答/评审 + 调度看板（不装 Claude CLI）

直接配置即可开箱使用 `magpie_list_models`、`magpie_ask`、`magpie_review_files` 和看板工具：

```bash
node scripts/install-plugin.mjs \
  --base-url https://你的OpenAI兼容网关域名 \
  --protocol openai \
  --api-key "sk-你的Key" \
  --skip-check
```
> 再次提醒：`--base-url` 末尾**不要带 `/v1`**（例如本地 Ollama 填 `http://127.0.0.1:11434`，不要填 `http://127.0.0.1:11434/v1`）。

#### 4B. 进阶组合：网关直连与 CLI 成员“双轨分流”

本系统支持让 **`magpie_ask` 走 A 供应商（OpenAI 协议）**，同时让 **`claude_run` 走 B 供应商（Anthropic 协议）**，互不干扰！只需在 `mcp_config.json` 的 `env` 中同时配置两套变量即可：

```json
"env": {
  "MAGPIE_BASE_URL": "https://api.openai-compatible-provider.com",
  "MAGPIE_PROTOCOL": "openai",
  "MAGPIE_API_KEY": "sk-openai-key",

  "ANTHROPIC_BASE_URL": "https://api.anthropic-compatible-provider.com",
  "ANTHROPIC_AUTH_TOKEN": "sk-anthropic-token",

  "CLAUDE_DEFAULT_PERMISSION_MODE": "bypassPermissions",
  "CLAUDE_AUTOCOMPACT_WINDOW": "200000"
}
```

> 原理校验（对应 `src/claude-worker.mjs`）：当 `ANTHROPIC_BASE_URL` 显式配置且与 `MAGPIE_BASE_URL` 不同时，`claude_run` 会自动使用 `ANTHROPIC_BASE_URL` 与 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`，并通过 `--settings` 隔离全局 `~/.claude/settings.json`，绝不会与 `MAGPIE_*` 串台。

---

### 场景五：非 Google Antigravity 宿主适配说明

本仓库的 `src/server.mjs` 是标准 **MCP over stdio（JSON-RPC 2.0）** 服务，零运行时依赖（仅需 Node.js `>= 18`），因此理论上任何支持 stdio MCP 的客户端（Claude Code、Cursor、Windsurf、Codex CLI、Cline 等）都能直接挂载。

#### 通用手动配置模板

直接将以下节点填入对应客户端的 MCP 配置文件（把路径替换为你本机真实绝对路径）：

```json
{
  "mcpServers": {
    "magpie-bridge": {
      "command": "node",
      "args": [
        "/abs/path/to/magpie-swarm/src/server.mjs"
      ],
      "env": {
        "MAGPIE_BASE_URL": "http://127.0.0.1:3425",
        "MAGPIE_PROTOCOL": "openai",
        "MAGPIE_API_KEY": "",
        "MAGPIE_SWARM_STATE_FILE": "/abs/path/to/data/swarm-state.json",
        "MAGPIE_SESSIONS_FILE": "/abs/path/to/data/sessions.json",
        "CLAUDE_DEFAULT_PERMISSION_MODE": "bypassPermissions"
      }
    }
  }
}
```

#### 功能兼容差异对照

| 能力模块 | Google Antigravity | 其他 MCP 客户端（Cursor / Claude Code / Codex 等） |
| :--- | :---: | :---: |
| `magpie_ask` / `magpie_review_files` / `magpie_list_models` | 完整支持 | 完整支持 |
| `claude_run` / `claude_resume` / `claude_task_status` / `claude_list_sessions` | 完整支持 | 完整支持 |
| `scripts/wait-tasks.mjs` 后台哨兵 | 完整支持 | 支持（需宿主具备异步后台命令能力） |
| 像素小狗可视化侧栏面板（`ui://magpie-swarm/app.html`） | 完整支持 | **仅支持文本快照回显**（依赖 MCP App UI 渲染宿主） |
| 主控运行态自动监测（`coordinator-monitor.mjs`） | 自动同步 | 不生效（无 Antigravity 日志目录；不影响派工，可手动通过 `magpie_swarm_plan` 更新状态） |

---

## 四、给进阶开发者的二开路线图（如果想原生内建 `codex_run`）

如果你希望**直接修改本仓库源码**，让 `magpie-swarm` 原生支持不经转换代理直接拉起 `codex exec`，需要改动且仅需改动以下 **4 个模块**：

1. **新增执行器模块**（如 `src/codex-worker.mjs`）：
   - 按 `codex exec --json -C <cwd> [--model <m>] [--full-auto / --sandbox ...]` 启动子进程，通过 `stdin` 传 prompt；
   - 续跑改为 `codex exec resume <thread_id> --json`；
   - 编写事件适配器，把 Codex 的 NDJSON 事件（`thread.started`、`item.started`、`item.completed`、`turn.completed`）映射成与 `claude-worker.mjs` 相同的 `stepIndex / stepTotal / activity / toolActions / checkpoint` 结构。
2. **工具注册与路由**（`src/server.mjs`）：
   - 在 `TOOL_DEFINITIONS` 中新增 `codex_run` / `codex_resume`（或在 `claude_run` 中扩展 `harness: "codex-cli"` 分流），复用同一套异步转后台、`.claude-tasks.json` 任务表与 `wait-tasks.mjs` 哨兵唤醒机制。
3. **进程树终止与状态持久化**（`src/swarm-store.mjs`）：
   - 在 `cancel_task` 路径里允许同时收敛 `harness === 'codex-cli'` 的任务；看板 UI 已经原生兼容任意 `harness` 标签展示，基本无需大改前端。
4. **单测补齐**（`tests/server.test.mjs`）：
   - 参照现有 mock Claude CLI 用例，补充 mock Codex CLI 的流式解析、续跑与暂停用例。

---

## 五、环境变量速查表与排障清单

### 常用适配环境变量

| 环境变量 | 适用范围 | 说明 |
| :--- | :--- | :--- |
| `MAGPIE_BASE_URL` | 网关直连 + CLI 默认值 | 基础地址，**末尾不要带 `/v1`**（默认 `http://127.0.0.1:3425`） |
| `MAGPIE_PROTOCOL` | 网关直连（`magpie_ask` 等） | `openai`（默认）或 `anthropic` |
| `MAGPIE_API_KEY` | 网关直连 + CLI 默认令牌 | 鉴权密钥；自动脱敏不写入日志与报错 |
| `ANTHROPIC_BASE_URL` | 仅 `claude_run` / `claude_resume` | 显式设置后独立覆盖 CLI 目标网关，**末尾不要带 `/v1`** |
| `ANTHROPIC_AUTH_TOKEN` | 仅 `claude_run` / `claude_resume` | 配合独立 `ANTHROPIC_BASE_URL` 使用的 Bearer Token |
| `ANTHROPIC_API_KEY` | 仅 `claude_run` / `claude_resume` | 配合独立 `ANTHROPIC_BASE_URL` 使用的 `x-api-key` |
| `CLAUDE_BIN` | 仅 `claude_run` / `claude_resume` | 显式指定 `claude` / `claude.exe` 路径（**勿填 `codex`**） |
| `CLAUDE_DEFAULT_PERMISSION_MODE` | 仅 `claude_run` / `claude_resume` | 无头默认权限模式；可信工作区推荐 `bypassPermissions`，**切勿设 `acceptEdits`** |
| `CLAUDE_AUTOCOMPACT_WINDOW` | 仅 `claude_run` / `claude_resume` | 覆盖自动压缩窗口（如 `200000` / `200k` / `auto` / `off`） |
| `MAGPIE_TIMEOUT_MS` | 网关直连 | 单次 HTTP 请求超时毫秒数，默认 `600000`（10 分钟） |
| `MAGPIE_SWARM_STATE_FILE` | 看板状态 | 指定分仓状态 JSON 路径 |
| `MAGPIE_SESSIONS_FILE` | CLI 会话托管 | 指定会话索引 JSON 路径（任务表默认放同目录） |

### 常见排障对照

| 报错 / 现象 | 常见根因 | 解决方法 |
| :--- | :--- | :--- |
| `HTTP 404`（接口不存在） | `MAGPIE_BASE_URL` 或 `ANTHROPIC_BASE_URL` 末尾多写了 `/v1` | 去掉末尾的 `/v1`，保留到基础路径即可 |
| `ECONNREFUSED 127.0.0.1:3425` | 没启动 Magpie，也没改 `MAGPIE_BASE_URL` / `ANTHROPIC_BASE_URL` | 按本文场景一～四配置实际网关，或直连官方时显式设 `ANTHROPIC_BASE_URL=https://api.anthropic.com` |
| `CLAUDE_BIN` 改成 `codex` 后报未知选项 `-p` / `--output-format` | Codex CLI 与 Claude CLI 参数不兼容 | 改回 Claude CLI（配合路径 1B 代理），或改用路径 1A 的 `codex mcp-server` |
| 无头小狗疯狂卡住，日志里大量权限拒绝 | 传了或配了 `permission_mode: acceptEdits`（会拦截 Bash/PowerShell） | 改为 `CLAUDE_DEFAULT_PERMISSION_MODE=bypassPermissions`（仅在信任工作区使用），调用时省略 `permission_mode` |
| 接第三方模型后上下文涨到很大不自动压缩 | 裸模型名未命中内置路由正则 | 在 `env` 中显式设置 `CLAUDE_AUTOCOMPACT_WINDOW`（如 `200000`） |
| 改完 `mcp_config.json` 没生效 | MCP Server 仅在宿主启动时读取一次环境变量 | 完全重启宿主客户端（如 Google Antigravity）后再重试 |
