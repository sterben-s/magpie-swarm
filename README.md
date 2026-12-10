# Magpie Swarm (`magpie-bridge` v2.0.1)

> Author: **sterben** · License: **MIT**

面向 **Google Antigravity** 的零运行时依赖跨 Harness 多模型协同 MCP Server 与可视化调度台。  
通过本机 **Magpie 网关**（OpenAI / Anthropic 兼容接口）与无头 **Claude Code CLI**，让 Antigravity 化身为「总控协调者」，统一指挥不同模型分工编码、重构前端、吞吐长文档与执行独立只读验收，并在侧边栏以**像素彩色小狗「汪汪队办公室」**实时呈现全队协作动态。

---

## 界面预览

| 概览（可折叠工作线程与团队快览） | 看板（多模型实时消息流） | 成员（原地展开步骤与一键暂停） | 关系图（汪汪队办公室与协同工位） |
| :---: | :---: | :---: | :---: |
| <img src="./docs/screenshots/overview.png" width="210" alt="概览视图" /> | <img src="./docs/screenshots/board.jpg" width="210" alt="看板视图" /> | <img src="./docs/screenshots/members.png" width="210" alt="成员视图" /> | <img src="./docs/screenshots/graph.png" width="210" alt="关系图视图" /> |

---

## 核心特性

- **零运行时依赖 MCP Server**：纯 Node.js ESM（`>= 18`），根目录无需 `npm install` 即可直接作为 stdio MCP 运行。
- **跨 Harness 多模型协同**：
  - 支持直连 Magpie HTTP 网关（`magpie_ask` / `magpie_review_files`，10 分钟长超时 + 推理模型小 `max_tokens` 自动保护）；
  - 支持无头调用 Claude Code CLI（`claude_run` / `claude_resume`，单次最高 60 分钟、Windows 自动探测 `claude.exe`、`effort` 推理档位透传、托管会话持久化）。
- **像素小狗可视化调度面板（MCP App）**：
  - 单文件完全自包含 HTML（`dist/swarm-app.html`，零外链，满足 `default-src 'none'` CSP）；
  - **概览**：总目标、实时任务进度环、可整体收起/展开的工作线程卡片与团队快览；
  - **看板**：支持发送者/接收者/关键词过滤与长文折叠展开的实时消息流；
  - **成员**：点击任意小狗**原地展开工作步骤清单（最多 20 步）**（支持 `[步骤计划]` 预先展示未执行步骤），支持单成员/全队一键**暂停**；
  - **关系图（小狗乐园 + 提及视图）**：1:1 复刻原生 Swarm `hiveCells` 分格与唯一落位机制、中心「**汪汪队办公室**」专属项目总控名、柔和外环选中态与合并轻盈连线、支持历史时间轴回放。
- **事件驱动零 Token 真休眠 + 谁先完谁唤醒**：
  - `claude_run` / `claude_resume` 默认平滑转后台防客户端 3 分钟 MCP 硬超时断线；
  - 配套 `scripts/wait-tasks.mjs` 零 Token 哨兵：挂入宿主后台后总控立刻结束回合进入 0 Token 真休眠，**任一成员完成/报错/暂停 2 秒内自动唤醒**，并自动输出剔除已完成 ID 的下一轮续等命令防死循环；内置 `owner_pid` 存活性探测防服务进程退出死等。
- **可暂停 + 断点续跑**：
  - 支持面板一键「暂停 / 全部暂停」与总控调用 `claude_task_status(action: "cancel")` 立即终止后台进程树止血；
  - 实时流式采集 `session_id`、当前阶段、最近操作与改动文件形成结构化断点，随时通过 `claude_resume` 携带原上下文无缝续跑。
- **多项目分仓隔离与主控真实运行态监测**：
  - 按项目 `cwd` 自动分仓，多项目并行互不串台，每个项目总控可拥有独立专属 `leader_name`；
  - 只读尾读 Antigravity 对话日志自动同步总控真实 `工作中 / 待命` 状态与中文焦点。

---

## 快速开始（3 分钟上手）

### 前置条件

1. **Node.js** `>= 18.0.0`
2. **Google Antigravity**（已安装并启用插件支持）
3. 本机运行中的 **Magpie** 网关（默认监听 `http://127.0.0.1:3425`）
4. 如需使用 `claude_run` / `claude_resume`，本机已安装 `@anthropic-ai/claude-code`（Claude Code CLI）

### 安装步骤

```bash
# 1. 克隆仓库
git clone https://github.com/sterben-s/magpie-swarm.git
cd magpie-swarm

# 2. 一键安装 Antigravity 插件（自动写入本机路径，零手动改配置）
node scripts/install-plugin.mjs
```

安装后会检查 Node、面板文件、Magpie `/v1/models` 和 Claude CLI，并分别列出「已就绪」与「待处理」。覆盖旧安装前，安装器会把原配置备份到同级 `magpie-bridge.bak.<timestamp>` 目录。

```bash
node scripts/install-plugin.mjs --help
node scripts/install-plugin.mjs --dry-run
node scripts/install-plugin.mjs --check --base-url http://127.0.0.1:3425 --claude-bin claude
```

| 选项 | 用途 |
| --- | --- |
| `--base-url <url>` / `--protocol openai\|anthropic` | 选择网关地址与 HTTP 协议 |
| `--api-key <key>` | 为网关写入认证密钥，也可通过 `MAGPIE_API_KEY` 环境变量提供，以免密钥进入 Shell 历史。配置与备份含密钥时请妥善保管 |
| `--claude-bin <path\|command>` | 指定 CLI 路径或 PATH 命令，例如 `claude` |
| `--target <dir>` / `--data-dir <dir>` | 指定插件或运行数据目录 |
| `--check` / `--skip-check` | 单独运行自检或安装后跳过自检。自检可传与安装时相同的网关和 CLI 选项 |
| `--no-backup` | 跳过旧配置备份 |

高级权限选项 `--permission-mode bypassPermissions` 会跳过 CLI 工具审批。仅在明确接受此权限且信任当前工作区时启用。

| 自检现象 | 处理方式 |
| --- | --- |
| `ECONNREFUSED` 或连接被拒绝 | 启动 Magpie，检查 `--base-url`，再运行 `node scripts/install-plugin.mjs --check` |
| `HTTP 401/403` | 在环境变量 `MAGPIE_API_KEY` 中提供网关密钥，使用相同参数重跑自检 |
| Claude CLI 未找到 | 安装 Claude Code，运行 `claude --version` 验证，必要时指定 `--claude-bin` |
| 面板文件缺失或面板空白 | 在仓库执行 `npm install --prefix ui` 和 `npm run build:ui`，重启宿主，再输入 `/magpie` |

### 启动使用

1. 重启 **Google Antigravity** 加载 `magpie-bridge` 插件；
2. 在项目会话输入 **`/magpie`**。看到右侧 **「汪汪队办公室」** 即表示激活与打开面板成功；
3. 输入 **`/magpie off`** 可随时关闭当前项目协同模式。

> **没有 Magpie 网关，或想接入原生 Codex CLI / 官方 Claude / 国产模型 API / 其他 MCP 客户端？**  
> 请参阅 [无 Magpie 与多渠道适配手册](./docs/ADAPTATION_GUIDE.md)（零代码改动覆盖多种接入方案）。

---

## 日常工作流

**同步派工**。轻任务可直接用默认等待时间调用 `claude_run`，例如 `claude_run({ cwd, model, role_name: "文档检查", prompt: "检查 README 中的安装步骤并简要汇报" })`。

**多路异步**。为独立角色发起多次 `claude_run({ cwd, model, role_name, prompt, async: true })`。把各回执中的 `task_id` 放进同一条哨兵命令，沿用回执中实际的脚本和 `--store` 路径。例如 `node scripts/wait-tasks.mjs ctask_a ctask_b --store /path/to/.claude-tasks.json`。通过宿主后台命令启动后结束本轮。唤醒时用 `claude_task_status({ task_id, wait_ms: 0 })` 取结果，再按哨兵给出的剩余任务与预算续等。

**暂停续跑**。在面板点击「暂停」，或调用 `claude_task_status({ action: "cancel", task_id })`。确认状态为 `paused` 后，查询 `session_id`、最后阶段和改动文件，再调用 `claude_resume({ session_id, cwd, role_name, prompt: "从断点继续剩余工作" })`。暂未确认进程退出时先查询任务状态。没有会话 ID 时，可依据已有改动重新派工。

**长文交接**。先将 `.magpie-handoff/` 加入目标项目的 `.gitignore`。上游把设计稿、接口契约或评审详文写到 `.magpie-handoff/<主题>.md`，向总控交付几行结论和路径。下游直接按路径读取。

## 目录结构

```text
magpie-swarm/
├── package.json                 # 项目配置与脚本（服务端零运行时依赖）
├── LICENSE                      # MIT License (sterben)
├── README.md                    # 本文档
├── docs/
│   └── ADAPTATION_GUIDE.md      # 无 Magpie / 原生 Codex CLI / 多渠道适配手册
├── src/
│   ├── server.mjs               # MCP over stdio（JSON-RPC 2.0）、Resource 与 10 个工具
│   ├── claude-worker.mjs        # 无头 Claude CLI 调度、流式步骤/断点采集、暂停与托管存储
│   ├── magpie-client.mjs        # 原生 node:http/https Magpie 网关客户端（10m 超时与脱敏）
│   ├── swarm-store.mjs          # 按 cwd 分仓状态存储、激活态持久化与重启自愈
│   ├── coordinator-monitor.mjs  # Antigravity 主控会话只读运行态监测
│   └── file-context.mjs         # 本地文本文件安全读取与体积限制
├── scripts/
│   ├── wait-tasks.mjs           # 事件驱动零 Token 后台哨兵（默认任一唤醒 + owner_pid 探测）
│   └── install-plugin.mjs       # 跨平台一键安装 Antigravity 插件脚本
├── plugin/                      # 通用纯净 Antigravity 插件模板
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── rules/AGENTS.md
│   └── skills/magpie/SKILL.md
├── ui/                          # MCP App 前端源码（TypeScript + esbuild 单文件打包）
├── dist/
│   └── swarm-app.html           # 自包含单文件前端产物（ui://magpie-swarm/app.html）
└── tests/
    └── server.test.mjs          # 全量端到端与单元测试（21+ 用例）
```

---

## MCP 工具清单（共 10 个）

| 分类 | 工具名 | 说明 |
| :--- | :--- | :--- |
| 面板与状态 | `magpie_swarm_board` | 打开可视化调度面板并回显当前项目激活态与角色 `session_id` |
| 面板与状态 | `magpie_swarm_plan` | 更新总目标、工作线程、任务卡、项目专属 `leader_name`、清退或重置看板 |
| 面板与状态 | `magpie_swarm_state` | 前端 App 专用隐藏工具（刷新、清空、收敛异常、暂停任务） |
| 无头 CLI | `claude_run` | 派发新 Claude CLI 成员任务（支持 `effort`、`role_name`、`thread_id`、`async`、`wait_ms`） |
| 无头 CLI | `claude_resume` | 按 `session_id` 续跑已有成员会话，延续完整上下文 |
| 无头 CLI | `claude_task_status` | 拉取后台任务进度/完整结果与断点；`action: "cancel"` 可安全暂停进程树 |
| 无头 CLI | `claude_list_sessions` | 查询托管会话列表与末次完整回复 |
| 网关直连 | `magpie_list_models` | 列出本机 Magpie 网关可用模型 |
| 网关直连 | `magpie_ask` | 直连网关问答/长文档提炼（支持 `effort`、`file_paths`） |
| 网关直连 | `magpie_review_files` | 直连网关对指定本地文件进行结构化代码/文档评审 |

---

## 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MAGPIE_BASE_URL` | `http://127.0.0.1:3425` | Magpie 网关基础地址 |
| `MAGPIE_API_KEY` | 空 | 可选鉴权密钥（自动脱敏，不泄露至日志/报错） |
| `MAGPIE_PROTOCOL` | `openai` | 网关协议（`openai` / `anthropic`） |
| `MAGPIE_TIMEOUT_MS` | `600000` | 单次网关 HTTP 请求超时（默认 10 分钟） |
| `CLAUDE_BIN` | 自动探测 | 可选显式指定 Claude Code CLI 路径 |
| `CLAUDE_DEFAULT_PERMISSION_MODE` | 空 | 可选无头默认权限模式（如 `acceptEdits` / `bypassPermissions`） |
| `MAGPIE_SWARM_STATE_FILE` | `../.swarm-state.json` | 可选覆写 Swarm 状态落盘路径 |
| `MAGPIE_SESSIONS_FILE` | 仓库根目录 `.sessions.json` | 托管会话索引路径 |
| `MAGPIE_TASKS_FILE` | 会话索引同目录的 `.claude-tasks.json` | 自定义后台任务库，异步回执会附带对应的 `--store` |
| `MAGPIE_SWARM_APP_HTML` | 仓库 `dist/swarm-app.html` | 覆盖 MCP 面板 HTML 路径 |
| `MAGPIE_ANTIGRAVITY_BRAIN_DIR` | 用户目录 `.gemini/antigravity/brain` | 覆盖总控状态监测的对话日志目录 |
| `ANTHROPIC_BASE_URL` | 跟随 `MAGPIE_BASE_URL` | 显式配置为其他地址时，Claude CLI 使用该地址与对应 Anthropic 环境凭据。Magpie 路由使用 `MAGPIE_API_KEY`，本地免鉴权时使用占位令牌 |

---

## 开发与测试

```bash
# 运行后端与协议全量单元测试（零依赖，直接跑）
npm test

# 修改前端 UI 后重新打包单文件产物 dist/swarm-app.html
npm install --prefix ui
npm run build:ui
```

---

## License

[MIT](./LICENSE) © 2026 **sterben**
