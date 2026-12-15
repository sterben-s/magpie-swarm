#!/usr/bin/env node
/**
 * Magpie MCP Bridge —— 零依赖本地 stdio MCP Server 入口。
 *
 * 协议说明：
 * - 使用标准 MCP over stdio（JSON-RPC 2.0，换行分隔 JSON）。
 * - 所有协议响应仅写入 stdout，诊断日志统一写入 stderr，严禁污染 stdout。
 * - 提供 magpie_list_models、magpie_ask、magpie_review_files、claude_run、claude_resume、claude_task_status、claude_list_sessions、magpie_swarm_board、magpie_swarm_plan、magpie_swarm_state 十个工具，以及 MCP App UI 资源。
 */

import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextFilesForContext } from './file-context.mjs';
import { isPidAlive } from './file-transaction.mjs';
import { VALID_EFFORT_LEVELS, createMagpieClientFromEnv, normalizeEffort, readAuthEnvEntries } from './magpie-client.mjs';
import {
  DEFAULT_WAIT_MS,
  MAX_CLAUDE_TIMEOUT_MS,
  MAX_WAIT_MS,
  createClaudeWorker,
  sanitizeSecrets,
} from './claude-worker.mjs';
import { createCoordinatorMonitor } from './coordinator-monitor.mjs';
import { createSwarmStore, formatSwarmSnapshotText } from './swarm-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SWARM_APP_URI = 'ui://magpie-swarm/app.html';
export const SWARM_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const DEFAULT_SWARM_APP_HTML_PATH = path.resolve(__dirname, '../dist/swarm-app.html');

export const SERVER_INFO = Object.freeze({
  name: 'magpie-mcp-bridge',
  version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
});

export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

/** 四个调用模型工具共用的可选推理档位 Schema 定义 */
const EFFORT_SCHEMA = {
  type: 'string',
  enum: [...VALID_EFFORT_LEVELS],
  description: '可选推理强度档位（low | medium | high | xhigh | max）。',
};

/** MCP tools/list 返回的九个工具定义 */
export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'magpie_list_models',
    description: '查询本机 Magpie 网关当前可用的模型与路由列表。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'magpie_ask',
    description:
      '向 Magpie 网关上的指定模型发送提示词，可选附带本地文本文件内容作为上下文（自动限制单文件与总大小）。',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: '目标模型或路由 ID（可通过 magpie_list_models 查询）。',
        },
        prompt: {
          type: 'string',
          description: '发送给目标模型的用户提示词。',
        },
        system_prompt: {
          type: 'string',
          description: '可选的系统提示词，用于约束角色、输出格式或评审口径。',
        },
        temperature: {
          type: 'number',
          description: '可选采样温度（通常在 0 到 2 之间）。',
        },
        max_tokens: {
          type: 'integer',
          description:
            '可选最大输出 token 数（正整数）。启用 effort 或调用推理模型时建议不传或设为 >= 2048（显式带 effort 且 < 1024 时服务端将自动放宽至 2048 以避免思考链耗尽导致空回复）。',
        },
        file_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '可选本地文本文件路径列表，安全读取后拼入请求上下文。',
        },
        effort: EFFORT_SCHEMA,
        role_name: {
          type: 'string',
          description: '可选成员职能显示名（如"标语创意"、"架构顾问"、"文档提炼"），用于看板主标题展示。',
        },
        thread_id: {
          type: 'string',
          description: '可选工作线 ID，若存在则自动将该任务归入对应 thread。',
        },
        cwd: {
          type: 'string',
          description: '可选项目工作目录路径，用于将该次调用归入对应的项目分仓面板。',
        },
      },
      required: ['model', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'magpie_review_files',
    description:
      '面向代码评审与文档复核的快捷工具：自动读取指定本地文本文件并组装结构化评审提示词发送给目标模型。',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: '执行评审的目标模型或路由 ID（例如 Codex / GPT 或 Workbuddy）。',
        },
        file_paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: '待评审的本地文本文件路径列表（至少提供 1 个文件）。',
        },
        focus: {
          type: 'string',
          description: '可选评审重点（例如安全性、并发边界、协议一致性、文案准确性等）。',
        },
        temperature: {
          type: 'number',
          description: '可选采样温度，默认不传由网关决定。',
        },
        max_tokens: {
          type: 'integer',
          description:
            '可选最大输出 token 数（正整数）。启用 effort 或调用推理模型时建议不传或设为 >= 2048（显式带 effort 且 < 1024 时服务端将自动放宽至 2048 以避免思考链耗尽导致空回复）。',
        },
        effort: EFFORT_SCHEMA,
        role_name: {
          type: 'string',
          description: '可选成员职能显示名（如"代码评审"、"安全审查"），用于看板主标题展示。',
        },
        thread_id: {
          type: 'string',
          description: '可选工作线 ID，若存在则自动将该任务归入对应 thread。',
        },
        cwd: {
          type: 'string',
          description: '可选项目工作目录路径，用于将该次评审归入对应的项目分仓面板（不传时按 file_paths 自动匹配已有项目仓）。',
        },
      },
      required: ['model', 'file_paths'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_run',
    description:
      '以无头模式（claude -p）调用 Claude Code CLI 在指定工作目录执行多步编码、测试或浏览器验证任务，并持久化会话 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '交给 Claude Code CLI 执行的完整任务指令。',
        },
        cwd: {
          type: 'string',
          description: '目标工作目录绝对路径（必须存在）。',
        },
        model: {
          type: 'string',
          description: '可选目标模型名（例如 codex/gpt-6.2-sol、workbuddy/deepseek-v4-pro）。',
        },
        allowed_tools: {
          type: 'array',
          items: { type: 'string' },
          description: '可选允许自动使用的工具列表（传给 --allowedTools）。',
        },
        permission_mode: {
          type: 'string',
          description:
            '可选权限模式。常规任务请省略不传（自动沿用服务端默认权限模式）；无头模式下切勿传 acceptEdits（会拦截 PowerShell/Bash 命令导致反复撞权限墙）。仅需显式收紧时再传入（支持 default、acceptEdits、auto、bypassPermissions、manual、dontAsk、plan）。',
        },
        append_system_prompt: {
          type: 'string',
          description: '可选追加系统提示词（传给 --append-system-prompt）。',
        },
        timeout_ms: {
          type: 'integer',
          description: '可选执行超时时间（毫秒），默认与上限均为 3600000（60 分钟）。',
        },
        wait_ms: {
          type: 'integer',
          description:
            '可选本次调用同步等待时长（毫秒，0~165000，默认 150000 即 2.5 分钟）。超期仍未完成时不会报错也不会杀进程，而是平滑转后台并返回 task_id，避免触发客户端 3 分钟 MCP 超时断线；传 0 表示立即异步返回。',
        },
        async: {
          type: 'boolean',
          description: '可选是否立即异步启动并转后台返回 task_id（等效于 wait_ms: 0）。',
        },
        effort: EFFORT_SCHEMA,
        role_name: {
          type: 'string',
          description: '可选成员职能显示名（如"前端开发"、"后端联调"），用于看板主标题展示。',
        },
        thread_id: {
          type: 'string',
          description: '可选工作线 ID，若存在则自动将该任务归入对应 thread。',
        },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_resume',
    description:
      '按 session_id 续跑已有的无头 Claude Code CLI 会话（--resume），保持同一上下文继续修改或核查。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: '需要续跑的 Claude 会话 ID。',
        },
        prompt: {
          type: 'string',
          description: '本轮追加的指令或反馈。',
        },
        cwd: {
          type: 'string',
          description: '目标工作目录绝对路径（必须存在）。',
        },
        model: {
          type: 'string',
          description: '可选切换的模型名；省略时自动沿用该 session_id 原先使用的模型。',
        },
        allowed_tools: {
          type: 'array',
          items: { type: 'string' },
          description: '可选允许自动使用的工具列表（传给 --allowedTools）。',
        },
        permission_mode: {
          type: 'string',
          description:
            '可选权限模式。常规任务请省略不传（自动沿用服务端默认权限模式）；无头模式下切勿传 acceptEdits（会拦截 PowerShell/Bash 命令导致反复撞权限墙）。仅需显式收紧时再传入（支持 default、acceptEdits、auto、bypassPermissions、manual、dontAsk、plan）。',
        },
        timeout_ms: {
          type: 'integer',
          description: '可选执行超时时间（毫秒），默认与上限均为 3600000（60 分钟）。',
        },
        wait_ms: {
          type: 'integer',
          description:
            '可选本次调用同步等待时长（毫秒，0~165000，默认 150000 即 2.5 分钟）。超期仍未完成时平滑转后台返回 task_id；传 0 立即异步返回。',
        },
        async: {
          type: 'boolean',
          description: '可选是否立即异步启动并转后台返回 task_id（等效于 wait_ms: 0）。',
        },
        effort: EFFORT_SCHEMA,
        role_name: {
          type: 'string',
          description: '可选成员职能显示名（如"前端开发"、"后端联调"），用于看板主标题展示。',
        },
        thread_id: {
          type: 'string',
          description: '可选工作线 ID，若存在则自动将该任务归入对应 thread。',
        },
      },
      required: ['session_id', 'prompt', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_task_status',
    description:
      '查询后台或历史 Claude 任务状态、实时活动、最近工具/改动文件，以及完成后的完整未截断回复、退出码、耗时与费用；也可传 action="cancel" 主动安全暂停（终止进程树）指定或全部运行中任务并保留 session_id 与断点以便随时续跑。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'cancel'],
          description: '可选动作：status（默认，查询状态或拉取结果）或 cancel（主动安全暂停运行中任务并终止进程树止血）。',
        },
        task_id: {
          type: 'string',
          description: '由 claude_run / claude_resume 转后台返回的 task_id（查询时与 session_id 至少填一个）。',
        },
        session_id: {
          type: 'string',
          description: '可选按 Claude session_id 查询或暂停该会话最近一次任务。',
        },
        cwd: {
          type: 'string',
          description: '可选工作目录过滤（与 action="cancel" 配合时可限定只暂停当前项目内的任务）。',
        },
        role_name: {
          type: 'string',
          description: '可选按成员职能名过滤（如"前端开发"），配合 action="cancel" 精准暂停指定成员。',
        },
        all: {
          type: 'boolean',
          description: '当 action="cancel" 时设为 true 可一键暂停所有（或指定 cwd 下全部）运行中后台任务。',
        },
        reason: {
          type: 'string',
          description: '可选暂停说明（如"用户要求先调整需求再继续"），会写入任务断点与看板流水。',
        },
        wait_ms: {
          type: 'integer',
          description:
            '可选等待时长（毫秒，0~150000，默认 0 立即返回）。若任务仍在运行且 wait_ms > 0，最多等待该时长直到完成或返回最新进度。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'claude_list_sessions',
    description:
      '查询本地已托管的 Claude Code CLI 会话记录列表，可选按 cwd 或 session_id 过滤，并支持拉取完整末次回复。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: '可选工作目录过滤路径。',
        },
        session_id: {
          type: 'string',
          description: '可选精确查询指定 session_id 的托管详情及末次完整回复。',
        },
        include_last_result: {
          type: 'boolean',
          description: '可选是否在列表中附带每个会话最后一次执行的完整回复文本（默认 false）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'magpie_swarm_board',
    description:
      '打开并读取 Magpie 跨 Harness 多模型协同 Swarm 调度看板（支持按项目目录 cwd 分仓展示概览、任务看板、成员名册与交互式关系拓扑图）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: '可选项目工作目录路径；传入时展示该项目分仓快照，省略时展示最近活跃的项目分仓。',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: 'ui://magpie-swarm/app.html',
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Magpie Swarm' },
          { type: 'global', title: 'Magpie Swarm' },
        ],
      },
    },
  },
  {
    name: 'magpie_swarm_plan',
    description:
      '由总控协调者更新 Swarm 调度看板的总目标（goal）、工作线程分组（threads）、手动登记/更新任务卡（task），以及管理项目级 Magpie 协同激活态（cwd/active/mode/roles）。【调用纪律】1) 项目已激活后支持增量更新，后续只传 cwd 与实际变动的字段（如 threads/goal/task），切勿每轮重复传 active、mode、leader_name、conversation_id、activation_note；2) 禁止与 claude_run / claude_resume 在同一轮并行调用（先更新看板，下一轮再派工），避免长会话压缩后触发远端模型流式 400 截断。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '总体目标标题。' },
            line: { type: 'string', description: '一句话目标说明。' },
          },
          additionalProperties: false,
        },
        threads: {
          type: 'array',
          description: '工作线程进度分组列表。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              goal: { type: 'string' },
              taskIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'title'],
            additionalProperties: false,
          },
        },
        task: {
          type: 'object',
          description: '可选手动登记或更新单条任务卡（支持登记原生 Antigravity 成员入盘并自动联动成员与连线）。',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            memberId: { type: 'string' },
            role_name: {
              type: 'string',
              description: '可选成员中文职能名（如"UI 设计"、"方案设计"），用于原生或外部成员展示主标题。',
            },
            thread_id: {
              type: 'string',
              description: '可选工作线 ID，若存在则自动将该任务归入对应 thread。',
            },
            model: { type: 'string' },
            harness: { type: 'string' },
            sessionId: { type: 'string', description: '该任务自己的 CLI 会话 ID。' },
            cwd: { type: 'string', description: '该任务的工作目录。' },
            state: {
              type: 'string',
              enum: ['pending', 'working', 'done', 'error', 'blocked', 'paused'],
            },
            summary: { type: 'string' },
          },
          additionalProperties: false,
        },
        cwd: {
          type: 'string',
          description: '可选项目工作目录路径，用于开启或关闭项目级 Magpie 协同激活态。',
        },
        active: {
          type: 'boolean',
          description: '是否激活该项目 Magpie 协同态（true 开启，false 关闭）。',
        },
        mode: {
          type: 'string',
          enum: ['default', 'heavy-swarm'],
          description: '协同模式：default（默认直连模式）或 heavy-swarm（重型 Swarm 协作模式）。',
        },
        activation_note: {
          type: 'string',
          description: '可选激活备注说明。',
        },
        roles: {
          type: 'array',
          description: '可选协同角色列表，记录角色名、目标模型与关联 sessionId。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              model: { type: 'string' },
              sessionId: { type: 'string' },
            },
            required: ['name', 'model'],
            additionalProperties: false,
          },
        },
        leader_name: {
          type: 'string',
          description:
            '可选本项目总控（Leader）的自定义显示名，由每个项目的总控按项目特点自行敲定，避免所有项目都叫默认名 Coordinator。',
        },
        conversation_id: {
          type: 'string',
          description:
            '可选当前主控 Antigravity 会话 ID，用于精准实时监测主控运行状态与中文焦点（不传时服务端也会按项目 cwd 自动发现绑定）。',
        },
        retire_members: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选清退并归档指定成员（传中文角色名或成员 ID 列表，传 ["*"] 清退全部非总控成员；清退后移入底部折叠区，保留看板审计记录）。',
        },
        reset_board: {
          type: 'boolean',
          description:
            '可选是否一键清空面板历史成员、任务、连线与消息流水（保留项目级协同激活态 activations，等效于点面板右上角清空按钮）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'magpie_swarm_state',
    description: '供前端 MCP App 内部调用的 Swarm 状态刷新、成员归档与清空工具（不对模型暴露）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['refresh', 'clear', 'clear_all', 'archive_member', 'archive_errors', 'cancel_task'],
          description:
            'refresh 读取最新快照；clear 清空任务与流水但保留项目激活态；clear_all 连同项目激活态一并清空；archive_member 归档指定成员；archive_errors 一键收敛历史异常成员；cancel_task 安全暂停指定或全部运行中任务并终止后台进程。',
        },
        member_id: {
          type: 'string',
          description: '当 action 为 archive_member 或 cancel_task 时指定的目标成员 ID。',
        },
        role_name: {
          type: 'string',
          description: '当 action 为 cancel_task 时可选指定的成员职能名。',
        },
        task_id: {
          type: 'string',
          description: '当 action 为 cancel_task 时可选指定的后台 task_id。',
        },
        all: {
          type: 'boolean',
          description: '当 action 为 cancel_task 时设为 true 可一键暂停当前项目全部运行中任务。',
        },
        reason: {
          type: 'string',
          description: '当 action 为 cancel_task 时可选的暂停原因说明。',
        },
        project_key: {
          type: 'string',
          description: '可选项目分仓键，用于在多项目并行时指定读取或操作的项目分仓。',
        },
        cwd: {
          type: 'string',
          description: '可选项目工作目录路径，与 project_key 作用相同。',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
]);

/**
 * 构造标准 JSON-RPC 2.0 成功响应对象。
 */
function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

/**
 * 构造标准 JSON-RPC 2.0 错误响应对象。
 */
function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return {
    jsonrpc: '2.0',
    id,
    error,
  };
}

/**
 * 构造 MCP 工具调用文本返回体（支持可选 structuredContent）。
 */
function toolTextResponse(text, isError = false, structuredContent = undefined) {
  const payload = {
    content: [{ type: 'text', text }],
  };
  if (isError) {
    payload.isError = true;
  }
  if (structuredContent !== undefined) {
    payload.structuredContent = structuredContent;
  }
  return payload;
}

/**
 * 收集当前需要统一脱敏的潜在密钥值集合。
 */
function collectKnownSecrets(extraKey) {
  return [extraKey, ...readAuthEnvEntries().map(([, value]) => value)];
}

/**
 * 校验可选字符串参数；若非字符串返回中文错误提示，通过返回 null。
 */
function validateOptionalString(args, field) {
  if (args[field] !== undefined && typeof args[field] !== 'string') {
    return `参数错误：${field} 必须是字符串。`;
  }
  return null;
}

/**
 * 校验可选数组参数；若非数组返回中文错误提示，通过返回 null。
 */
function validateOptionalArray(args, field, label = '数组') {
  if (args[field] !== undefined && !Array.isArray(args[field])) {
    return `参数错误：${field} 必须是${label}。`;
  }
  return null;
}

/**
 * 校验调度派工工具共用的可选元参数（role_name、thread_id）。
 */
function validateDispatchMetaArgs(args) {
  return (
    validateOptionalString(args, 'role_name') ||
    validateOptionalString(args, 'thread_id') ||
    validateOptionalString(args, 'cwd')
  );
}

/**
 * 校验可选数值参数。
 */
function validateOptionalNumber(value, name, { integer = false, min = null, max = null } = {}) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new Error(`参数 ${name} 必须是有效数字。`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`参数 ${name} 必须是整数。`);
  }
  if (min !== null && value < min) {
    throw new Error(`参数 ${name} 不能小于 ${min}。`);
  }
  if (max !== null && value > max) {
    throw new Error(`参数 ${name} 不能大于 ${max}。`);
  }
  return value;
}

/**
 * 格式化模型列表输出文本。
 */
function formatModelsOutput(modelsResult) {
  const { models, sourceUrl } = modelsResult;
  if (!models || models.length === 0) {
    return `已连接 Magpie 网关（${sourceUrl}），但当前未返回可用模型。`;
  }

  const lines = [`Magpie 网关可用模型（共 ${models.length} 个，来源：${sourceUrl}）：`];
  for (const item of models) {
    const meta = [];
    if (item.displayName && item.displayName !== item.id) {
      meta.push(`名称: ${item.displayName}`);
    }
    if (item.ownedBy) {
      meta.push(`提供方: ${item.ownedBy}`);
    }
    if (item.contextLength) {
      meta.push(`上下文: ${Math.round(item.contextLength / 1024)}K`);
    }
    if (item.reasoning === true) {
      meta.push('支持推理');
    }
    if (item.protocol) {
      meta.push(`协议: ${item.protocol}`);
    }
    const suffix = meta.length > 0 ? `（${meta.join('，')}）` : '';
    lines.push(`- ${item.id}${suffix}`);
  }
  return lines.join('\n');
}

/**
 * 对带推理档位（effort）的请求做小 max_tokens 保护，避免思考链耗尽额度导致空回复。
 */
function resolveSafeMaxTokens(maxTokens, effort) {
  if (effort !== undefined && maxTokens !== undefined && maxTokens < 1024) {
    return {
      effectiveMaxTokens: 2048,
      adjustedNote: `max_tokens 已从 ${maxTokens} 自动放宽至 2048（避免推理思考耗尽额度）`,
    };
  }
  return {
    effectiveMaxTokens: maxTokens,
    adjustedNote: '',
  };
}

/**
 * 格式化模型回复文本（附带可选用量信息与空输出诊断）。
 */
function formatAskOutput(response, attachedFiles = [], { maxTokens, adjustedNote } = {}) {
  const parts = [];
  if (response.content) {
    parts.push(response.content);
  } else if (response.finishReason === 'length') {
    parts.push(
      `（目标模型返回了空内容：结束原因为 length，当前 max_tokens=${maxTokens ?? '默认'} 可能已被推理思考 token 耗尽，建议不传 max_tokens 或调大至 >= 2048 后重试。）`
    );
  } else {
    parts.push('（目标模型返回了空内容。）');
  }

  const footer = [];
  if (response.model) {
    footer.push(`模型: ${response.model}`);
  }
  if (response.effort) {
    footer.push(`推理档位: ${response.effort}`);
  }
  if (adjustedNote) {
    footer.push(adjustedNote);
  }
  if (attachedFiles.length > 0) {
    footer.push(`附带文件: ${attachedFiles.length} 个`);
  }
  if (response.usage) {
    const u = response.usage;
    const tokenBits = [];
    if (u.inputTokens !== undefined) tokenBits.push(`输入 ${u.inputTokens}`);
    if (u.outputTokens !== undefined) tokenBits.push(`输出 ${u.outputTokens}`);
    if (u.totalTokens !== undefined) tokenBits.push(`总计 ${u.totalTokens}`);
    if (tokenBits.length > 0) {
      footer.push(`Token: ${tokenBits.join(' / ')}`);
    }
  }
  if (response.finishReason) {
    footer.push(`结束原因: ${response.finishReason}`);
  }

  if (footer.length > 0) {
    parts.push(`\n---\n${footer.join(' | ')}`);
  }
  return parts.join('\n');
}

/**
 * 创建 MCP 协议处理器（便于独立单元测试与 stdio 启动复用）。
 * @param {object} [options]
 * @param {MagpieClient} [options.client] Magpie HTTP 客户端实例
 * @param {ReturnType<typeof createClaudeWorker>} [options.claudeWorker] Claude CLI 调度器实例
 * @param {ReturnType<typeof createSwarmStore>} [options.swarmStore] Swarm 状态存储器实例
 * @param {string} [options.swarmAppHtmlPath] 自定义前端单文件 HTML 路径
 * @param {object} [options.fileLimits] 本地文件读取大小限制（测试时可覆盖）
 * @param {(msg: string) => void} [options.logError] stderr 日志记录函数
 */
export function createMcpHandler(options = {}) {
  const client = options.client || createMagpieClientFromEnv();
  const claudeWorker = options.claudeWorker || createClaudeWorker();
  const swarmStore = options.swarmStore || createSwarmStore();
  const coordinatorMonitor =
    options.coordinatorMonitor !== undefined ? options.coordinatorMonitor : createCoordinatorMonitor();
  const swarmAppHtmlPath =
    options.swarmAppHtmlPath ||
    (process.env.MAGPIE_SWARM_APP_HTML && process.env.MAGPIE_SWARM_APP_HTML.trim()
      ? path.resolve(process.env.MAGPIE_SWARM_APP_HTML.trim())
      : DEFAULT_SWARM_APP_HTML_PATH);
  const fileLimits = options.fileLimits;
  const redact = (text) => sanitizeSecrets(text, collectKnownSecrets(client.apiKey));
  const redactFields = (value, fields) => {
    if (!value || typeof value !== 'object') return value;
    const safe = { ...value };
    for (const field of fields) {
      if (typeof safe[field] === 'string') safe[field] = redact(safe[field]);
    }
    return safe;
  };
  const safeDispatch = (params) => ({
    ...params,
    title: redact(params.title),
    promptPreview: redact(params.promptPreview),
    roleName: params.roleName === undefined ? undefined : redact(params.roleName),
    model: redact(params.model),
  });
  const safeFinish = (result) => ({
    ...result,
    summary: redact(result.summary),
    detail: redact(result.detail),
    model: result.model === undefined ? undefined : redact(result.model),
  });
  const safeProgress = (progress) => {
    if (!progress || typeof progress !== 'object') return progress;
    const safe = { ...progress };
    if (typeof safe.activity === 'string') safe.activity = redact(safe.activity);
    if (Array.isArray(safe.todos)) {
      safe.todos = safe.todos.map((item) =>
        item && typeof item === 'object'
          ? { ...item, text: typeof item.text === 'string' ? redact(item.text) : item.text }
          : item
      );
    }
    if (Array.isArray(safe.streamLog)) {
      safe.streamLog = safe.streamLog.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const copy = { ...item };
        if (typeof copy.text === 'string') copy.text = redact(copy.text);
        if (Array.isArray(copy.actions)) {
          copy.actions = copy.actions.map((act) => (typeof act === 'string' ? redact(act) : act));
        }
        return copy;
      });
    }
    return safe;
  };
  const logError =
    options.logError ||
    ((message) => {
      const safe = sanitizeSecrets(String(message), collectKnownSecrets(client.apiKey));
      process.stderr.write(`[magpie-mcp-bridge] ${safe}\n`);
    });

  /**
   * 叠加主控（Coordinator）真实的 Antigravity 会话运行态与中文焦点，不修改底层存储引用。
   */
  async function withLiveCoordinatorState(snapshot) {
    if (!snapshot || !coordinatorMonitor || typeof coordinatorMonitor.probeCoordinatorState !== 'function') {
      return snapshot;
    }
    const cwd = snapshot.currentProject?.cwd || '';
    const boundCid = snapshot.currentProject?.coordinatorConversationId || '';
    if (!cwd && !boundCid) {
      return snapshot;
    }
    const hasWorkingWorkers = (snapshot.members || []).some(
      (m) => m.id !== 'coordinator' && m.status === 'working'
    );
    let probe;
    try {
      probe = await coordinatorMonitor.probeCoordinatorState({
        cwd,
        conversationId: boundCid,
        hasWorkingWorkers,
        redact,
      });
    } catch {
      return snapshot;
    }
    if (!probe) {
      return snapshot;
    }

    const nextMembers = (snapshot.members || []).map((m) => {
      if (m.id !== 'coordinator') return m;
      const next = { ...m, status: probe.status };
      if (probe.status === 'working' && probe.activity) {
        next.activity = redact(probe.activity);
      } else {
        delete next.activity;
      }
      if (probe.lastActiveAt) {
        const probeTs = Date.parse(probe.lastActiveAt);
        const curTs = Date.parse(m.lastActiveAt || '');
        if (!Number.isNaN(probeTs) && (Number.isNaN(curTs) || probeTs > curTs)) {
          next.lastActiveAt = probe.lastActiveAt;
        }
      }
      return next;
    });

    return {
      ...snapshot,
      members: nextMembers,
    };
  }

  /**
   * 统一封装工具派工的 Swarm 自动埋点（startDispatch -> 增量进度上报 -> finishDispatch），避免各工具重复编写 try/catch 样板。
   */
  async function runTrackedDispatch(dispatchParams, executor, buildSuccessFinish, failureExtra = {}) {
    const dispatchCtx = await swarmStore.startDispatch(safeDispatch(dispatchParams));
    const reportProgress = (progress) => {
      if (typeof swarmStore.updateDispatchProgress === 'function') {
        return swarmStore.updateDispatchProgress(dispatchCtx, safeProgress({
          ...progress,
          cwd: progress?.cwd || dispatchParams.cwd,
        }));
      }
      return undefined;
    };
    try {
      const res = await executor(reportProgress);
      await swarmStore.finishDispatch(dispatchCtx, {
        ok: true,
        ...safeFinish(buildSuccessFinish(res)),
      });
      return res;
    } catch (err) {
      const safeErr = sanitizeSecrets(err?.message || String(err), collectKnownSecrets(client.apiKey));
      await swarmStore.finishDispatch(dispatchCtx, {
        ok: false,
        ...failureExtra,
        summary: safeErr,
        detail: safeErr,
      });
      throw err;
    }
  }

  /**
   * 统一封装支持后台延续的 Claude 任务派工（startDispatch -> 持续增量进度 -> 真实完成时 finishDispatch）。
   * 若在 waitMs 内未完成，平滑转后台返回 task_id，面板小狗持续追踪直到后台真正收尾。
   */
  async function runTrackedClaudeTask({
    dispatchParams,
    taskParams,
    buildSuccessFinish,
    failureExtra = {},
  }) {
    const dispatchCtx = await swarmStore.startDispatch(safeDispatch(dispatchParams));
    let dispatchFinished = false;
    const finishOnce = async (payload) => {
      if (dispatchFinished) return;
      dispatchFinished = true;
      await swarmStore.finishDispatch(dispatchCtx, safeFinish(payload));
    };

    const reportProgress = (progress) => {
      if (typeof swarmStore.updateDispatchProgress === 'function') {
        return swarmStore.updateDispatchProgress(dispatchCtx, safeProgress({
          ...progress,
          cwd: progress?.cwd || dispatchParams.cwd,
        }));
      }
      return undefined;
    };

    try {
      const outcome = await claudeWorker.startTask({
        ...taskParams,
        roleName: dispatchParams.roleName,
        memberId: dispatchCtx.memberId,
        boardTaskId: dispatchCtx.taskId,
        onProgress: reportProgress,
        onComplete: async (done) => {
          if (done.record?.status === 'unconfirmed') {
            await reportProgress({ activity: '暂未确认进程树退出，可再次请求暂停', sessionId: done.record.session_id });
            return;
          }
          if (done.ok) {
            await finishOnce({
              ok: true,
              paused: Boolean(done.paused),
              ...buildSuccessFinish(done.result),
            });
          } else {
            const safeErr = sanitizeSecrets(
              done.error?.message || String(done.error),
              collectKnownSecrets(client.apiKey)
            );
            await finishOnce({
              ok: false,
              ...failureExtra,
              sessionId: done.record?.session_id || failureExtra.sessionId,
              summary: safeErr,
              detail: safeErr,
            });
          }
        },
      });

      if (outcome.completed) {
        await finishOnce({
          ok: true,
          paused: Boolean(outcome.paused),
          ...buildSuccessFinish(outcome.result),
        });
      }
      return outcome;
    } catch (err) {
      if (err?.terminationUnconfirmed) throw err;
      const safeErr = sanitizeSecrets(err?.message || String(err), collectKnownSecrets(client.apiKey));
      await finishOnce({
        ok: false,
        ...failureExtra,
        sessionId: err?.sessionId || failureExtra.sessionId,
        summary: safeErr,
        detail: safeErr,
      });
      throw err;
    }
  }

  /**
   * 执行具体工具调用。
   */
  async function handleToolCall(params) {
    const toolName = params?.name;
    const args = params?.arguments ?? {};

    if (typeof toolName !== 'string' || toolName.trim() === '') {
      return toolTextResponse('工具调用失败：缺少有效的工具名称。', true);
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return toolTextResponse('工具调用失败：arguments 必须是 JSON 对象。', true);
    }

    try {
      if (toolName === 'magpie_list_models') {
        const result = await client.listModels();
        return toolTextResponse(formatModelsOutput(result), false);
      }

      if (toolName === 'magpie_ask') {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!model) {
          return toolTextResponse('参数错误：model 为必填项且不能为空。', true);
        }
        if (!prompt) {
          return toolTextResponse('参数错误：prompt 为必填项且不能为空。', true);
        }
        const askArgError =
          validateOptionalString(args, 'system_prompt') || validateDispatchMetaArgs(args);
        if (askArgError) {
          return toolTextResponse(askArgError, true);
        }
        const effort = normalizeEffort(args.effort);

        const temperature = validateOptionalNumber(args.temperature, 'temperature', {
          min: 0,
          max: 2,
        });
        const maxTokens = validateOptionalNumber(args.max_tokens, 'max_tokens', {
          integer: true,
          min: 1,
        });
        const { effectiveMaxTokens, adjustedNote } = resolveSafeMaxTokens(maxTokens, effort);

        let finalPrompt = prompt;
        let attachedFiles = [];
        if (args.file_paths !== undefined) {
          const loaded = await readTextFilesForContext(args.file_paths, fileLimits);
          attachedFiles = loaded.files;
          if (loaded.contextText) {
            finalPrompt = `${prompt}\n\n以下是附带的本地文件内容：\n\n${loaded.contextText}`;
          }
        }

        const response = await runTrackedDispatch(
          {
            toolName: 'magpie_ask',
            harness: 'magpie-api',
            model,
            roleName: args.role_name,
            threadId: args.thread_id,
            title: `问答: ${redact(prompt).slice(0, 48)}`,
            promptPreview: prompt,
            cwd: args.cwd,
            filePaths: args.file_paths,
          },
          () =>
            client.ask({
              model,
              prompt: finalPrompt,
              systemPrompt: args.system_prompt,
              temperature,
              maxTokens: effectiveMaxTokens,
              effort,
            }),
          (res) => ({
            model: res.model || model,
            summary: res.content ? redact(res.content) : '完成问答响应',
            detail: res.content || '完成问答响应',
          })
        );
        return toolTextResponse(
          redact(formatAskOutput(response, attachedFiles, { maxTokens: effectiveMaxTokens, adjustedNote })),
          false
        );
      }

      if (toolName === 'magpie_review_files') {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        if (!model) {
          return toolTextResponse('参数错误：model 为必填项且不能为空。', true);
        }
        if (!Array.isArray(args.file_paths) || args.file_paths.length === 0) {
          return toolTextResponse('参数错误：file_paths 必须是非空文件路径数组。', true);
        }
        const reviewArgError =
          validateOptionalString(args, 'focus') || validateDispatchMetaArgs(args);
        if (reviewArgError) {
          return toolTextResponse(reviewArgError, true);
        }
        const effort = normalizeEffort(args.effort);

        const temperature = validateOptionalNumber(args.temperature, 'temperature', {
          min: 0,
          max: 2,
        });
        const maxTokens = validateOptionalNumber(args.max_tokens, 'max_tokens', {
          integer: true,
          min: 1,
        });
        const { effectiveMaxTokens, adjustedNote } = resolveSafeMaxTokens(maxTokens, effort);

        const loaded = await readTextFilesForContext(args.file_paths, fileLimits);
        const focusText =
          args.focus && args.focus.trim()
            ? args.focus.trim()
            : '正确性、边界条件、安全隐患、协议一致性、可维护性与清晰度';

        const systemPrompt = [
          '你是一名严谨的高级代码评审与技术文档复核专家。',
          '请基于用户提供的文件内容进行客观评审，使用简体中文输出结构化结论。',
          '要求：',
          '1. 仅依据提供的文件内容下结论，不编造未出现的代码或事实。',
          '2. 明确区分【严重缺陷】【一般问题】【优化建议】，每条指出具体文件路径、位置/符号、原因与可执行修改建议。',
          '3. 若未发现明显缺陷，直接给出简明通过结论与剩余风险提示。',
        ].join('\n');

        const reviewPrompt = [
          `请对以下 ${loaded.files.length} 个文件进行评审。`,
          `本次评审重点：${focusText}`,
          '',
          '请按以下结构输出：',
          '1. 总体结论（通过 / 需修改 / 高风险阻塞）',
          '2. 问题清单（按严重程度排序，含文件路径、问题描述、修复建议）',
          '3. 亮点与已验证通过的关键点',
          '',
          '待评审文件内容如下：',
          '',
          loaded.contextText,
        ].join('\n');

        const response = await runTrackedDispatch(
          {
            toolName: 'magpie_review_files',
            harness: 'magpie-api',
            model,
            roleName: args.role_name,
            threadId: args.thread_id,
            title: `评审 ${loaded.files.length} 个文件`,
            promptPreview: focusText,
            cwd: args.cwd,
            filePaths: args.file_paths,
          },
          () =>
            client.ask({
              model,
              prompt: reviewPrompt,
              systemPrompt,
              temperature,
              maxTokens: effectiveMaxTokens,
              effort,
            }),
          (res) => ({
            model: res.model || model,
            summary: res.content ? redact(res.content) : '完成文件评审',
            detail: res.content || '完成文件评审',
          })
        );
        return toolTextResponse(
          redact(formatAskOutput(response, loaded.files, { maxTokens: effectiveMaxTokens, adjustedNote })),
          false
        );
      }

      if (toolName === 'claude_run') {
        const claudeRunErr =
          validateOptionalString(args, 'model') ||
          validateOptionalArray(args, 'allowed_tools', '字符串数组') ||
          validateOptionalString(args, 'permission_mode') ||
          validateOptionalString(args, 'append_system_prompt') ||
          validateDispatchMetaArgs(args);
        if (claudeRunErr) {
          return toolTextResponse(claudeRunErr, true);
        }
        if (args.async !== undefined && typeof args.async !== 'boolean') {
          return toolTextResponse('参数错误：async 必须是布尔值。', true);
        }
        const effort = normalizeEffort(args.effort);
        const timeoutMs = validateOptionalNumber(args.timeout_ms, 'timeout_ms', {
          integer: true,
          min: 1000,
          max: MAX_CLAUDE_TIMEOUT_MS,
        });
        const parsedWaitMs = validateOptionalNumber(args.wait_ms, 'wait_ms', {
          integer: true,
          min: 0,
          max: MAX_WAIT_MS,
        });
        const waitMs = args.async === true ? 0 : parsedWaitMs !== undefined ? parsedWaitMs : DEFAULT_WAIT_MS;

        const dispatchParams = {
          toolName: 'claude_run',
          harness: 'claude-cli',
          model: args.model || 'default',
          roleName: args.role_name,
          threadId: args.thread_id,
          title: `Claude 执行: ${redact(args.prompt).slice(0, 48)}`,
          promptPreview: args.prompt,
          cwd: args.cwd,
        };
        const buildSuccessFinish = (res) => {
          const outputText = typeof res === 'string' ? res : res.text;
          return {
            sessionId: typeof res === 'object' ? res.sessionId : undefined,
            cwd: typeof res === 'object' ? res.cwd : args.cwd,
            model: typeof res === 'object' ? res.model : args.model,
            summary: (typeof res === 'object' && res.summary) || redact(outputText),
            detail: outputText,
          };
        };

        if (typeof claudeWorker.startTask === 'function') {
          const outcome = await runTrackedClaudeTask({
            dispatchParams,
            taskParams: {
              resumed: false,
              prompt: args.prompt,
              cwd: args.cwd,
              model: args.model,
              effort,
              allowedTools: args.allowed_tools,
              permissionMode: args.permission_mode,
              appendSystemPrompt: args.append_system_prompt,
              timeoutMs,
              waitMs,
            },
            buildSuccessFinish,
            failureExtra: { cwd: args.cwd },
          });
          if (!outcome.completed) {
            return toolTextResponse(outcome.text, false, outcome.record);
          }
          const outputText = typeof outcome.result === 'string' ? outcome.result : outcome.result.text;
          return toolTextResponse(redact(outputText), false);
        }

        const result = await runTrackedDispatch(
          dispatchParams,
          (reportProgress) =>
            claudeWorker.run({
              prompt: args.prompt,
              cwd: args.cwd,
              model: args.model,
              effort,
              allowedTools: args.allowed_tools,
              permissionMode: args.permission_mode,
              appendSystemPrompt: args.append_system_prompt,
              timeoutMs,
              onProgress: reportProgress,
            }),
          buildSuccessFinish,
          { cwd: args.cwd }
        );
        const outputText = typeof result === 'string' ? result : result.text;
        return toolTextResponse(redact(outputText), false);
      }

      if (toolName === 'claude_resume') {
        const claudeResumeErr =
          validateOptionalString(args, 'model') ||
          validateOptionalArray(args, 'allowed_tools', '字符串数组') ||
          validateOptionalString(args, 'permission_mode') ||
          validateDispatchMetaArgs(args);
        if (claudeResumeErr) {
          return toolTextResponse(claudeResumeErr, true);
        }
        if (args.async !== undefined && typeof args.async !== 'boolean') {
          return toolTextResponse('参数错误：async 必须是布尔值。', true);
        }
        const effort = normalizeEffort(args.effort);
        const timeoutMs = validateOptionalNumber(args.timeout_ms, 'timeout_ms', {
          integer: true,
          min: 1000,
          max: MAX_CLAUDE_TIMEOUT_MS,
        });
        const parsedWaitMs = validateOptionalNumber(args.wait_ms, 'wait_ms', {
          integer: true,
          min: 0,
          max: MAX_WAIT_MS,
        });
        const waitMs = args.async === true ? 0 : parsedWaitMs !== undefined ? parsedWaitMs : DEFAULT_WAIT_MS;

        let effectiveModel =
          typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        if (!effectiveModel && typeof claudeWorker.resolveSessionModel === 'function') {
          effectiveModel = await claudeWorker.resolveSessionModel(args.session_id);
        }

        const dispatchParams = {
          toolName: 'claude_resume',
          harness: 'claude-cli',
          model: effectiveModel || 'default',
          roleName: args.role_name,
          threadId: args.thread_id,
          title: `Claude 续跑: ${redact(args.prompt).slice(0, 48)}`,
          promptPreview: args.prompt,
          sessionId: args.session_id,
          cwd: args.cwd,
        };
        const buildSuccessFinish = (res) => {
          const outputText = typeof res === 'string' ? res : res.text;
          return {
            sessionId: (typeof res === 'object' && res.sessionId) || args.session_id,
            cwd: typeof res === 'object' ? res.cwd : args.cwd,
            model: typeof res === 'object' ? res.model : effectiveModel,
            summary: (typeof res === 'object' && res.summary) || redact(outputText),
            detail: outputText,
          };
        };

        if (typeof claudeWorker.startTask === 'function') {
          const outcome = await runTrackedClaudeTask({
            dispatchParams,
            taskParams: {
              resumed: true,
              sessionId: args.session_id,
              prompt: args.prompt,
              cwd: args.cwd,
              model: effectiveModel,
              effort,
              allowedTools: args.allowed_tools,
              permissionMode: args.permission_mode,
              timeoutMs,
              waitMs,
            },
            buildSuccessFinish,
            failureExtra: { sessionId: args.session_id, cwd: args.cwd },
          });
          if (!outcome.completed) {
            return toolTextResponse(outcome.text, false, outcome.record);
          }
          const outputText = typeof outcome.result === 'string' ? outcome.result : outcome.result.text;
          return toolTextResponse(redact(outputText), false);
        }

        const result = await runTrackedDispatch(
          dispatchParams,
          (reportProgress) =>
            claudeWorker.resume({
              sessionId: args.session_id,
              prompt: args.prompt,
              cwd: args.cwd,
              model: effectiveModel,
              effort,
              allowedTools: args.allowed_tools,
              permissionMode: args.permission_mode,
              timeoutMs,
              onProgress: reportProgress,
            }),
          buildSuccessFinish,
          { sessionId: args.session_id, cwd: args.cwd }
        );
        const outputText = typeof result === 'string' ? result : result.text;
        return toolTextResponse(redact(outputText), false);
      }

      if (toolName === 'claude_task_status') {
        const statusArgErr =
          validateOptionalString(args, 'action') ||
          validateOptionalString(args, 'task_id') ||
          validateOptionalString(args, 'session_id') ||
          validateOptionalString(args, 'cwd') ||
          validateOptionalString(args, 'role_name') ||
          validateOptionalString(args, 'reason');
        if (statusArgErr) {
          return toolTextResponse(statusArgErr, true);
        }
        const action = args.action === undefined ? 'status' : args.action;
        if (action !== 'status' && action !== 'cancel') {
          return toolTextResponse('参数错误：action 仅支持 status 或 cancel。', true);
        }
        if (args.all !== undefined && typeof args.all !== 'boolean') {
          return toolTextResponse('参数错误：all 必须是布尔值。', true);
        }
        if (action === 'cancel') {
          if (typeof claudeWorker.cancelTasks !== 'function') {
            return toolTextResponse('当前运行环境不支持暂停后台任务。', true);
          }
          const cancelRes = await claudeWorker.cancelTasks({
            taskId: args.task_id,
            sessionId: args.session_id,
            cwd: args.cwd,
            roleName: args.role_name,
            all: Boolean(args.all),
            reason: args.reason,
          });
          return toolTextResponse(redact(cancelRes.text), false, {
            cancelled_count: cancelRes.cancelledCount,
            already_finished_count: cancelRes.alreadyFinishedCount,
            unconfirmed_count: cancelRes.unconfirmedCount,
            tasks: cancelRes.tasks,
          });
        }
        const waitMs = validateOptionalNumber(args.wait_ms, 'wait_ms', {
          integer: true,
          min: 0,
          max: DEFAULT_WAIT_MS,
        });
        const statusRes = await claudeWorker.getTaskStatus({
          taskId: args.task_id,
          sessionId: args.session_id,
          waitMs: waitMs ?? 0,
        });
        return toolTextResponse(statusRes.text, !statusRes.found, statusRes.record || undefined);
      }

      if (toolName === 'claude_list_sessions') {
        const listErr =
          validateOptionalString(args, 'cwd') || validateOptionalString(args, 'session_id');
        if (listErr) {
          return toolTextResponse(listErr, true);
        }
        if (args.include_last_result !== undefined && typeof args.include_last_result !== 'boolean') {
          return toolTextResponse('参数错误：include_last_result 必须是布尔值。', true);
        }
        const output = await claudeWorker.listSessions({
          cwd: args.cwd,
          sessionId: args.session_id,
          includeLastResult: Boolean(args.include_last_result),
        });
        return toolTextResponse(output, false);
      }

      if (toolName === 'magpie_swarm_board') {
        const boardErr = validateOptionalString(args, 'cwd');
        if (boardErr) {
          return toolTextResponse(boardErr, true);
        }
        const snapshot = await withLiveCoordinatorState(
          await swarmStore.getSnapshot({ cwd: args.cwd })
        );
        return toolTextResponse(formatSwarmSnapshotText(snapshot), false, snapshot);
      }

      if (toolName === 'magpie_swarm_plan') {
        const planArgErr =
          validateOptionalString(args, 'cwd') ||
          validateOptionalString(args, 'activation_note') ||
          validateOptionalString(args, 'leader_name') ||
          validateOptionalString(args, 'conversation_id') ||
          validateOptionalArray(args, 'roles', '数组') ||
          validateOptionalArray(args, 'retire_members', '字符串数组');
        if (planArgErr) {
          return toolTextResponse(planArgErr, true);
        }
        if (args.active !== undefined && typeof args.active !== 'boolean') {
          return toolTextResponse('参数错误：active 必须是布尔值。', true);
        }
        if (args.reset_board !== undefined && typeof args.reset_board !== 'boolean') {
          return toolTextResponse('参数错误：reset_board 必须是布尔值。', true);
        }
        if (
          args.mode !== undefined &&
          args.mode !== 'default' &&
          args.mode !== 'heavy-swarm'
        ) {
          return toolTextResponse('参数错误：mode 仅支持 default 或 heavy-swarm。', true);
        }
        if (
          (args.active !== undefined ||
            args.mode !== undefined ||
            args.activation_note !== undefined ||
            args.roles !== undefined) &&
          (!args.cwd || !args.cwd.trim())
        ) {
          return toolTextResponse('参数错误：设置 active/mode/activation_note/roles 时必须提供有效的 cwd。', true);
        }

        const snapshot = await withLiveCoordinatorState(
          await swarmStore.updatePlan({
            goal: redactFields(args.goal, ['title', 'line']),
            threads: Array.isArray(args.threads)
              ? args.threads.map((thread) => redactFields(thread, ['title', 'goal'])) : args.threads,
            task: redactFields(args.task, ['title', 'summary', 'role_name', 'roleName', 'model', 'harness']),
            cwd: args.cwd,
            active: args.active,
            mode: args.mode,
            activationNote: args.activation_note === undefined ? undefined : redact(args.activation_note),
            roles: Array.isArray(args.roles) ? args.roles.map((role) => redactFields(role, ['name', 'model'])) : args.roles,
            leaderName: args.leader_name === undefined ? undefined : redact(args.leader_name),
            conversationId: args.conversation_id,
            retireMembers: args.retire_members,
            resetBoard: args.reset_board,
          })
        );
        return toolTextResponse(formatSwarmSnapshotText(snapshot), false, snapshot);
      }

      if (toolName === 'magpie_swarm_state') {
        const action = args.action === undefined ? 'refresh' : args.action;
        const validActions = [
          'refresh',
          'clear',
          'clear_all',
          'archive_member',
          'archive_errors',
          'cancel_task',
        ];
        if (!validActions.includes(action)) {
          return toolTextResponse(
            `参数错误：action 仅支持 ${validActions.join('、')}。`,
            true
          );
        }
        const scopeErr =
          validateOptionalString(args, 'project_key') ||
          validateOptionalString(args, 'cwd') ||
          validateOptionalString(args, 'member_id') ||
          validateOptionalString(args, 'role_name') ||
          validateOptionalString(args, 'task_id') ||
          validateOptionalString(args, 'reason');
        if (scopeErr) {
          return toolTextResponse(scopeErr, true);
        }
        const scope = { projectKey: args.project_key, cwd: args.cwd };
        if (action === 'archive_member') {
          if (!args.member_id || !args.member_id.trim()) {
            return toolTextResponse('参数错误：archive_member 必须提供有效的 member_id。', true);
          }
          const snapshot = await withLiveCoordinatorState(
            await swarmStore.archiveMember(args.member_id, scope)
          );
          return toolTextResponse(formatSwarmSnapshotText(snapshot), false, snapshot);
        }
        if (action === 'cancel_task') {
          if (args.all !== undefined && typeof args.all !== 'boolean') {
            return toolTextResponse('参数错误：all 必须是布尔值。', true);
          }
          const preSnap = await swarmStore.getSnapshot({ ...scope, requireExisting: true });
          const projectKey = preSnap.currentProject.key;
          const memberId = args.member_id?.trim();
          const roleName = args.role_name?.trim();
          const taskId = args.task_id?.trim();
          const hasSelector = Boolean(
            (args.task_id && args.task_id.trim()) ||
              (args.member_id && args.member_id.trim()) ||
              (args.role_name && args.role_name.trim()) ||
              args.all
          );
          if (!hasSelector) {
            return toolTextResponse(
              '参数错误：cancel_task 需提供 member_id、role_name、task_id 之一或设置 all: true。',
              true
            );
          }
          const targetedMembers = new Set(preSnap.members.filter((member) =>
            memberId ? member.id === memberId : roleName && member.name === roleName
          ).map((member) => member.id));
          const hasWorkerId = taskId?.startsWith('ctask_');
          const candidates = preSnap.tasks.filter((task) =>
            (taskId ? hasWorkerId || task.id === taskId : args.all || targetedMembers.has(task.memberId)) &&
            (task.state === 'working' || Boolean(taskId)));
          const reason = redact(args.reason || '已在面板手动暂停任务');
          let cancelResult = {
            cancelledCount: 0, alreadyFinishedCount: 0, unconfirmedCount: 0, tasks: [],
            text: '当前没有匹配条件且正在运行中的后台 Claude 任务。',
          };
          if (candidates.length && typeof claudeWorker.cancelTasks === 'function') {
            cancelResult = await claudeWorker.cancelTasks({
              taskId, boardTaskIds: candidates.map((task) => task.id),
              cwd: preSnap.currentProject.cwd || undefined,
              memberId, all: Boolean(args.all || roleName), reason,
            });
          }
          let rawSnapshot = await swarmStore.getSnapshot({ projectKey });
          if (!hasWorkerId && candidates.some((task) => task.state === 'working')) {
            // 仅把确认本进程/宿主已无对应活跃或未确认后台记录的孤立 claude-cli 残留任务列入兜底收敛，避免误伤其他活进程任务
            const activeOrUnconfirmedBoardIds = new Set(
              (cancelResult.tasks || [])
                .filter(
                  (rec) =>
                    rec &&
                    (rec.status === 'running' ||
                      rec.status === 'unconfirmed' ||
                      rec.termination_unconfirmed ||
                      rec.persistence_error)
                )
                .map((rec) => rec.board_task_id)
                .filter(Boolean)
            );
            const orphanTaskIds = candidates
              .filter((task) => {
                if (task.state !== 'working') return false;
                const isClaudeManaged =
                  task.harness === 'claude-cli' ||
                  (typeof task.dispatchTool === 'string' && task.dispatchTool.startsWith('claude_'));
                if (!isClaudeManaged) return false;
                if (activeOrUnconfirmedBoardIds.has(task.id)) return false;
                const ownedByOtherLiveProcess =
                  Number.isInteger(task.ownerPid) &&
                  task.ownerPid > 0 &&
                  task.ownerPid !== process.pid &&
                  isPidAlive(task.ownerPid);
                return !ownedByOtherLiveProcess;
              })
              .map((task) => task.id);
            rawSnapshot = await swarmStore.pauseWorkingTasks({
              projectKey,
              boardGeneration: preSnap.boardGeneration,
              taskIds: candidates.map((task) => task.id),
              orphanTaskIds,
              reason,
            });
          }
          const { pausedTaskIds = [], ...updatedBoard } = rawSnapshot;
          const remaining = candidates.filter((task) => task.state === 'working' &&
            rawSnapshot.tasks.some((item) => item.id === task.id && item.state === 'working'));
          const workerBoardIds = new Set(cancelResult.tasks.map((task) => task.board_task_id));
          const unconfirmedBoardCount = hasWorkerId ? 0 : remaining.filter((task) => !workerBoardIds.has(task.id)).length;
          cancelResult = { ...cancelResult, boardPausedCount: pausedTaskIds.length, unconfirmedBoardCount };
          const snapshot = await withLiveCoordinatorState(updatedBoard);
          const text = [cancelResult.text,
            pausedTaskIds.length ? `已将 ${pausedTaskIds.length} 条手工或残留任务记录标为暂停。` : '',
            unconfirmedBoardCount ? `还有 ${unconfirmedBoardCount} 条进行中任务未确认可暂停。` : '',
            formatSwarmSnapshotText(snapshot),
          ].filter(Boolean).join('\n');
          return toolTextResponse(redact(text), false, { ...snapshot, cancelResult });
        }
        const rawSnapshot =
          action === 'clear'
            ? await swarmStore.clear({ clearAll: false, ...scope })
            : action === 'clear_all'
              ? await swarmStore.clear({ clearAll: true })
              : action === 'archive_errors'
                ? await swarmStore.archiveErrors(scope)
                : await swarmStore.getSnapshot(scope);
        const snapshot = await withLiveCoordinatorState(rawSnapshot);
        return toolTextResponse(formatSwarmSnapshotText(snapshot), false, snapshot);
      }

      return toolTextResponse(`未知工具：${toolName}`, true);
    } catch (err) {
      const safeMessage = sanitizeSecrets(err?.message || String(err), collectKnownSecrets(client.apiKey));
      logError(`工具 ${toolName} 执行失败：${safeMessage}`);
      return toolTextResponse(`执行失败：${safeMessage}`, true);
    }
  }

  /**
   * 处理单条已解析的 JSON-RPC 2.0 消息。
   * 返回响应对象；若为无需响应的通知消息，返回 null。
   * @param {any} message
   * @returns {Promise<object | null>}
   */
  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, '无效的 JSON-RPC 请求：消息必须是对象。');
    }

    const { jsonrpc, id, method, params } = message;
    const isNotification = id === undefined;

    if (jsonrpc !== '2.0' || typeof method !== 'string' || method.trim() === '') {
      if (isNotification) {
        return null;
      }
      return jsonRpcError(id ?? null, -32600, '无效的 JSON-RPC 2.0 请求。');
    }

    // 所有通知类消息（无 id）按 JSON-RPC 2.0 规范静默消费，不返回响应
    if (isNotification) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
      }
      logError(`收到未处理的通知消息：${method}`);
      return null;
    }

    if (method === 'initialize') {
      const requestedVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'resources/list') {
      return jsonRpcResult(id, {
        resources: [
          {
            uri: SWARM_APP_URI,
            name: 'Magpie Swarm 调度台',
            description:
              '仿 Swarm 风格的跨 Harness 多模型协同调度面板（概览、任务看板、成员名册、关系拓扑图）。',
            mimeType: SWARM_APP_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
      if (!uri) {
        return jsonRpcError(id, -32602, '参数错误：resources/read 缺少有效的 uri 参数。');
      }
      if (uri !== SWARM_APP_URI) {
        return jsonRpcError(id, -32602, `未知资源 URI：${uri}`);
      }

      let htmlContent;
      try {
        htmlContent = await fs.readFile(swarmAppHtmlPath, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return jsonRpcError(
            id,
            -32603,
            `Swarm 调度台前端页面尚未构建或路径不存在：${swarmAppHtmlPath}。请先在 ui/ 目录执行构建生成 dist/swarm-app.html。`
          );
        }
        return jsonRpcError(
          id,
          -32603,
          `读取 Swarm 调度台前端页面失败（${swarmAppHtmlPath}）：${err?.message || String(err)}`
        );
      }

      return jsonRpcResult(id, {
        contents: [
          {
            uri: SWARM_APP_URI,
            mimeType: SWARM_APP_MIME_TYPE,
            text: htmlContent,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, {
        tools: TOOL_DEFINITIONS,
      });
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params);
      return jsonRpcResult(id, result);
    }

    return jsonRpcError(id, -32601, `不支持的方法：${method}`);
  }

  return {
    handleMessage,
    client,
    claudeWorker,
    swarmStore,
    logError,
  };
}

/**
 * 将 MCP 处理器挂载到 stdio（换行分隔 JSON-RPC 2.0）。
 */
export function startStdioServer(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;

  const handler = createMcpHandler({
    client: options.client,
    claudeWorker: options.claudeWorker,
    swarmStore: options.swarmStore,
    swarmAppHtmlPath: options.swarmAppHtmlPath,
    fileLimits: options.fileLimits,
    logError: (msg) => {
      const safe = sanitizeSecrets(String(msg), collectKnownSecrets(options.client?.apiKey));
      stderr.write(`[magpie-mcp-bridge] ${safe}\n`);
    },
  });

  // 进程启动自愈：自动收敛旧进程意外退出遗留在磁盘上的 working 僵尸状态
  if (typeof handler.swarmStore?.reconcileStaleWorking === 'function') {
    void handler.swarmStore.reconcileStaleWorking().catch((err) => {
      handler.logError(`启动自愈检查失败：${err?.message || String(err)}`);
    });
  }

  let buffer = '';
  const ownsStdio = stdin === process.stdin;
  let stopping;
  let outputClosed = false;

  function shutdown() {
    stopping ??= Promise.resolve().then(() => handler.claudeWorker.shutdown?.()).then((remaining) => {
      if (remaining) handler.logError(`服务关闭时有 ${remaining} 项任务未能确认停止或落盘。`);
    }).catch((err) => handler.logError(`关闭时清理后台任务失败：${err?.message || String(err)}`));
    return stopping;
  }

  function sendResponse(payload) {
    if (!outputClosed) stdout.write(`${JSON.stringify(payload)}\n`);
  }

  /**
   * 并发处理每条 JSON-RPC 请求，避免长耗时工具（claude_run / magpie_ask）
   * 队头阻塞前端 magpie_swarm_state 轮询或其他并行工具调用。
   */
  function dispatchLine(rawLine) {
    const line = rawLine.trim();
    if (!line) {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendResponse(jsonRpcError(null, -32700, 'JSON 解析失败：请求体不是合法 JSON。'));
      return;
    }

    Promise.resolve()
      .then(() => handler.handleMessage(parsed))
      .then((response) => {
        if (response !== null) {
          sendResponse(response);
        }
      })
      .catch((err) => {
        handler.logError(`处理消息发生未预期异常：${err?.message || String(err)}`);
        if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
          sendResponse(
            jsonRpcError(parsed.id, -32603, `内部处理异常：${err?.message || String(err)}`)
          );
        }
      });
  }

  stdin.setEncoding('utf8');
  stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      dispatchLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
  });

  stdin.on('end', () => {
    if (buffer.trim()) {
      dispatchLine(buffer);
      buffer = '';
    }
    if (ownsStdio) void shutdown();
  });

  stdin.on('error', (err) => {
    handler.logError(`标准输入流错误：${err?.message || String(err)}`);
    if (ownsStdio) void shutdown();
  });

  if (ownsStdio) {
    const handleInterrupt = () => stopOnSignal(130);
    const handleTerminate = () => stopOnSignal(143);
    function removeSignalHandlers() {
      process.off('SIGINT', handleInterrupt);
      process.off('SIGTERM', handleTerminate);
    }
    function stopOnSignal(code) {
      stdin.pause();
      void shutdown().finally(() => process.exit(code));
    }
    process.on('SIGINT', handleInterrupt);
    process.on('SIGTERM', handleTerminate);
    stdout.on('error', (err) => {
      outputClosed = true;
      if (err.code !== 'EPIPE') handler.logError(`标准输出流错误：${err.message}`);
      stdin.destroy();
      void shutdown();
    });
    stdin.once('close', () => { void shutdown().finally(removeSignalHandlers); });
  }

  return handler;
}

// 仅在作为独立主脚本直接执行时启动 stdio 监听
const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  startStdioServer();
}
