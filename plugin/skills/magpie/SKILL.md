---
name: magpie
description: 启用或关闭 Magpie 跨 Harness 多模型协同模式。仅在用户显式调用 /magpie 或当前项目 CURRENT.md 顶部短摘要明确标明处于 Magpie 协同模式时使用。
---

# `/magpie` 跨 Harness 多模型协同规范

本规范让 **Google Antigravity 主会话**作为「项目总控协调者」，统筹调度本机 **Magpie 网关**与 **无头 Claude Code CLI** 下的多模型成员协作，并通过内置「Magpie Swarm」像素小狗面板实时呈现全队进度。

## 1. 手动开关与双模式（显式触发，不擅自启用）

- **平时绝不擅自启用**：未输入 `/magpie` 且项目 `CURRENT.md` 顶部短摘要未标明处于 Magpie 模式时，不调用任何 `magpie_*` / `claude_*` 工具。
- **开与关**：
  - `/magpie`：调用 `magpie_swarm_plan({ cwd, active: true, mode: "default", ... })` 激活当前项目，成功后**紧接调用 `magpie_swarm_board({ cwd })` 打开面板**。确认右侧出现「汪汪队办公室」后再派工。
  - `/magpie heavy`：开启 **重型协同模式**（仅在需要多轮密集辩论时切换，配合原生 `/swarm` 消息板）；
  - `/magpie off`：关闭当前项目协同模式（`magpie_swarm_plan(cwd, active: false)`），保留当轮看板供复盘，不写业务目录归档。
- **新轮清空与项目专属总控名**：
  - 同项目开启全新一轮 `/magpie` 协同任务时，调用 `magpie_swarm_plan` 传 `reset_board: true` 一键清空旧一轮历史成员、任务、连线与消息流水（保留项目激活态）；
  - 总控为当前项目起一个简短专属中文名（3~5 字，如 `织梦总控`、`前端总控`），通过 `leader_name` 写入本项目分仓（各项目独立不串台），并顺手传入当前会话 `conversation_id` 供状态监测实时同步。

## 2. 主会话职责边界与模型分工

- **主会话定位（重协调、轻执行，但绝不盲派）**：
  - 负责听取需求、快速浏览小篇幅材料摸清背景、拆单边界、向用户报批新增成员、调度成员、按实测证据把关并向用户汇报；
  - 不亲自下场写改业务代码、全仓翻代码、长构建调试或大文档吞吐。
- **灵活选用本机 Magpie 模型**：
  - 开工前可先调用 `magpie_list_models` 查看当前本机 Magpie 网关可用模型，按各模型擅长领域分工，例如：
    - **核心编码 / 复杂调试 / 架构联调**：选用网关中强推理编码模型（如 Codex / GPT 系列或高配 Claude 模型）；
    - **独立只读验收（严守写验分离）**：统一采用**独立 `session_id` 的只读高严谨模型会话**执行 diff 审查、边界探测与实测命令，绝不与编码成员共用同一会话自写自验；
    - **重前端 / 多端界面 / 大仓重构**：选用擅长前端与大仓迭代的模型（如 GLM / Claude / Gemini 等）；
    - **大上下文吞吐 / 长文档提炼 / 前期只读侦察**：选用大窗口高吞吐快速模型（如 DeepSeek Flash 等）。
  - 推理档位 `effort` 按目标服务商实际支持的档位传参（不同供应商支持范围不同，可先查 `magpie_list_models`）。

## 3. 硬调度纪律

### 控员精简与新增成员前置审批
- **默认 1~3 名核心成员**：充分利用长上下文承担连续职责，优先通过 `claude_resume(session_id)` 复用已有成员，不为一个小步骤冷启一堆新成员。
- **新增成员必须先报批**：拟新增任何成员前，先向用户说清：① 成员角色名；② 职责边界；③ 拟用模型与推理档位；④ 为何不复用现有成员；获用户同意后再派工。
- **单一写入者原则**：同一批文件同时只能有唯一写入者，避免并发写冲突。

### 职能命名、按需建工位与看板精简拆轮
- 调用 `magpie_swarm_plan` 时，只创建本轮立即要开工的 `threads`（避免预开空工位）。
- **看板更新与派工拆轮 + 增量传参（防长会话流式 400）**：
  - 项目已激活后，`magpie_swarm_plan` 原生支持增量更新——后续只传 `cwd` 与实际变动的 `threads` / `goal` / `task`，**切勿每轮重复传** `active`、`mode`、`leader_name`、`conversation_id`、`activation_note`；
  - **禁止把 `magpie_swarm_plan` 与 `claude_run` / `claude_resume` 放在同一轮并行调用**，先独立更新看板，下一轮再派工；
  - 大阶段收尾时优先通过 `/project-handoff` 落盘 `CURRENT.md` 后换新会话，避免总控单会话堆到上千步反复压缩。
- 每次调用 `claude_run`、`claude_resume`、`magpie_ask`、`magpie_review_files` 时，务必传入清晰的中文 `role_name`（如 `核心研发`、`前端开发`、`只读验收`、`文档侦察`，不带供应商前缀）与匹配的 `thread_id`。

### 事件驱动零 Token 真休眠 + 谁先完谁唤醒（禁止循环干等）
- **单次上限 60 分钟**：`claude_run` / `claude_resume` 默认超时与上限为 `3600000 ms`（60 分钟），无需随意压低。
- **零 Token 真休眠流程**：
  - 单路轻任务（预计 2 分钟内完）可直接用默认 `wait_ms: 150000` 同步拿结果；
  - **多路并行或预计超过 2 分钟的中长任务，一律传 `async: true` 瞬间拿 `task_id`**（超期自动转后台时也会返回 `task_id` 与可直接复制的哨兵命令）；
  - 拿到全部运行中 `task_id` 后，通过 `run_command`（`WaitMsBeforeAsync: 500`）启动本地哨兵脚本：
    ```bash
    node "{{WAIT_TASKS_SCRIPT}}" <task_id1> [task_id2 ...]{{TASKS_STORE_FLAG}}
    ```
  - **挂完哨兵立即结束本轮回合进入真正休眠**（期间 0 模型调用、0 Token 消耗，面板中主控如实显示待命，干活的成员显示工作中）；
  - 哨兵默认**任一任务完成 / 报错 / 暂停即 2 秒内自动唤醒**（失败快速止损、先完工成员可立即接下一棒），并在末尾自动印出剔除已完工 ID 后的下一轮续等命令防死循环；
  - 醒来后固定节奏：
    1. 用 `claude_task_status({ task_id, wait_ms: 0 })` 秒取已就绪任务的完整未截断回复、退出码、耗时与费用；
    2. 若有独立后续任务可派（且不触碰在跑成员独占文件），立刻 `async: true` 派发；
    3. 照哨兵印出的剩余运行中 `task_id`（加上新派 `task_id`）重挂哨兵并立即结束回合继续休眠。
  - **严禁反复循环调用 `claude_task_status(wait_ms=90000/120000)` 干等消耗主控额度**。

### 可暂停与断点续跑
- 在面板点「暂停 / 全部暂停」，或调用 `claude_task_status({ action: "cancel", task_id })`。确认 `paused` 后，用 `claude_task_status({ task_id, wait_ms: 0 })` 读取断点，再传原 `session_id`、`cwd`、`role_name` 和接续提示调用 `claude_resume`。未确认退出时先查任务状态。

### 文件指针交接与跨会话防遗忘
- **项目 Git 忽略**：首次写交接文件前，把 `.magpie-handoff/` 加入目标项目的 `.gitignore`。
- **禁止大段中转粘贴**：成员间传递长文档/接口契约/详版评审报告时，由上游写入项目内 `.magpie-handoff/<主题>.md`（不纳入 Git，收口后清理），仅向主会话返回 3~5 行结论与路径。
- **跨会话锚点**：处于激活态的项目在 `CURRENT.md` 顶部保留一行：
  `- **协同模式**：Magpie <默认/重型>模式（角色与 session_id 映射；关闭请用 /magpie off 或删除此行）`

## 4. MCP 工具速查（共 10 个）

- **状态、规划与面板**：`magpie_swarm_plan`、`magpie_swarm_board`、`magpie_swarm_state`（前端隐藏）
- **无头 CLI 委派与后台控制**：
  - `claude_run` / `claude_resume`（支持 `effort`、`role_name`、`thread_id`、`wait_ms`、`async`）
  - `claude_task_status`（`wait_ms: 0` 秒取完整结果与断点；`action: "cancel"` 安全暂停进程树）
  - `claude_list_sessions`（按 `cwd` / `session_id` 查托管会话与末次完整回复）
- **轻量网关直连**：`magpie_list_models`、`magpie_ask`、`magpie_review_files`（默认 10 分钟网关 HTTP 超时，内置推理模型小 `max_tokens` 自动保护）

## 5. 安全红线

- 严禁在 `prompt`、`file_paths` 或 `.magpie-handoff/` 中传入 API Key、Token、密码、私钥、`.env` 或未脱敏敏感原件。
- 未经用户明确授权，严禁执行 `git push`、删除非临时项目文件或对外发送数据。
