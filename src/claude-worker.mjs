/**
 * Claude Code CLI 无头子进程调度与托管会话存储模块（零第三方依赖）。
 *
 * 功能：
 * - 通过 `claude -p` 以无头模式执行或续跑（`--resume`）Claude Code 会话。
 * - 自动校验工作目录 `cwd`，按需注入 Magpie 网关环境变量（`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`）。
 * - 解析 `--output-format json` 返回文本与 `session_id`，并将托管会话原子持久化到 `.sessions.json`。
 * - 所有错误信息与日志严格脱敏，防止泄露 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` / `MAGPIE_API_KEY`。
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { isPidAlive, withFileTransaction, writeJsonAtomically } from './file-transaction.mjs';
import { buildSentinelCommand } from '../scripts/wait-tasks.mjs';
import { DEFAULT_BASE_URL, normalizeEffort, readAuthEnvEntries, sanitizeSecret } from './magpie-client.mjs';
import { isSameCwd, truncateText } from './swarm-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 默认会话持久化路径（位于 magpie-mcp-bridge 项目根目录） */
export const DEFAULT_SESSIONS_FILE = path.resolve(__dirname, '../.sessions.json');
/** 默认后台任务持久化路径（位于 magpie-mcp-bridge 项目根目录） */
export const DEFAULT_TASKS_FILE = path.resolve(__dirname, '../.claude-tasks.json');
/** 零 Token 后台哨兵等待脚本路径（供宿主 run_command 后台唤醒主控） */
export const DEFAULT_WAIT_TASKS_SCRIPT = path.resolve(__dirname, '../scripts/wait-tasks.mjs');
/** 默认与最大单次执行超时（毫秒）：60 分钟（1 小时） */
export const DEFAULT_CLAUDE_TIMEOUT_MS = 3600000;
export const MAX_CLAUDE_TIMEOUT_MS = 3600000;
/** 单次 MCP 调用默认同步等待时长（毫秒）：2.5 分钟，严格低于客户端 3 分钟硬超时 */
export const DEFAULT_WAIT_MS = 150000;
/** 单次 MCP 调用允许的最大同步等待时长（毫秒）：2 分 45 秒 */
export const MAX_WAIT_MS = 165000;
/** 默认持久化最大保留会话条数 */
export const MAX_STORED_SESSIONS = 100;
/** 默认持久化最大保留任务条数 */
export const MAX_STORED_TASKS = 60;
/** 单条任务持久化的最大完整回复字符数 */
export const MAX_STORED_RESULT_CHARS = 32000;
/** 单次输出最大采集字节数（防止失控进程撑爆内存） */
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
/** 本地免鉴权默认占位令牌 */
export const DEFAULT_LOCAL_AUTH_TOKEN = 'magpie-local';
/** Claude Code 2.1.332 支持的显式权限模式枚举（不含 default） */
export const VALID_PERMISSION_MODES = Object.freeze([
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
]);

/**
 * 脱敏多个潜在密钥字符串。
 * @param {string} text
 * @param {Array<string | undefined>} secrets
 * @returns {string}
 */
export function sanitizeSecrets(text, secrets = []) {
  const keys = [...new Set(secrets.filter((key) => typeof key === 'string').map((key) => key.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  return keys.reduce((result, key) => sanitizeSecret(result, key), sanitizeSecret(text));
}

/**
 * 校验并规范化工作目录，确保目录真实存在。
 * @param {string} rawCwd
 * @returns {Promise<string>}
 */
export async function validateWorkingDirectory(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new Error('参数错误：cwd 为必填项且不能为空。');
  }
  const resolved = path.resolve(rawCwd.trim());
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`工作目录不存在：${resolved}`);
    }
    throw new Error(`无法访问工作目录 ${resolved}：${err?.message || String(err)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`指定路径不是目录：${resolved}`);
  }
  return resolved;
}

/**
 * 构造 Claude 子进程所需的环境变量（不修改当前进程环境）。
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {{ env: NodeJS.ProcessEnv, secrets: string[] }}
 */
export function buildClaudeChildEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const authEntries = readAuthEnvEntries(baseEnv);
  const secrets = authEntries.map(([, value]) => value.trim()).filter((value) => value && value !== DEFAULT_LOCAL_AUTH_TOKEN);
  for (const [name] of authEntries) delete env[name];
  for (const [name, value] of authEntries) {
    const key = name.toUpperCase();
    const preferred = baseEnv[key];
    env[key] = (typeof preferred === 'string' && preferred.trim()) || env[key] || value.trim();
  }
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (name === key || (key !== 'ANTHROPIC_BASE_URL' && key !== 'MAGPIE_BASE_URL')) continue;
    env[key] ||= env[name];
    delete env[name];
  }
  const magpieBaseUrl =
    typeof env.MAGPIE_BASE_URL === 'string' && env.MAGPIE_BASE_URL.trim()
      ? env.MAGPIE_BASE_URL.trim().replace(/\/+$/, '')
      : DEFAULT_BASE_URL;

  const explicitBaseUrl = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
  env.ANTHROPIC_BASE_URL = explicitBaseUrl || magpieBaseUrl;
  const magpieApiKey = env.MAGPIE_API_KEY?.trim();
  if (!explicitBaseUrl || explicitBaseUrl === magpieBaseUrl) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    const isLocal = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/]|$)/i.test(magpieBaseUrl);
    if (magpieApiKey || isLocal) env.ANTHROPIC_AUTH_TOKEN = magpieApiKey || DEFAULT_LOCAL_AUTH_TOKEN;
  }
  delete env.MAGPIE_API_KEY;

  // 生成用于 `--settings` 的 JSON，确保优先级高于 ~/.claude/settings.json 的 env（防止被其他全局网关劫持）
  const settingsEnv = {
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
  };
  if (env.ANTHROPIC_AUTH_TOKEN) {
    settingsEnv.ANTHROPIC_AUTH_TOKEN = env.ANTHROPIC_AUTH_TOKEN;
    settingsEnv.ANTHROPIC_API_KEY = '';
  } else if (env.ANTHROPIC_API_KEY) {
    settingsEnv.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
    settingsEnv.ANTHROPIC_AUTH_TOKEN = '';
  }
  const settingsOverrideJson = JSON.stringify({ env: settingsEnv });

  return { env, secrets, settingsOverrideJson };
}

/**
 * 解析无头模式最终生效的权限模式：
 * 1. 若调用方显式传了非 'default' 的 permissionMode，校验合法后直接采用；
 * 2. 若未传或传 'default'，优先采用合法的环境变量 CLAUDE_DEFAULT_PERMISSION_MODE；
 * 3. 若仍未确定且调用方传入了非空 allowedTools 白名单，自动兜底使用 'dontAsk'（放行白名单、立即拒绝白名单外工具，避免挂起）；
 * 4. 否则返回 undefined（不传递 --permission-mode）。
 */
export function resolveEffectivePermissionMode(permissionMode, allowedTools, env = {}) {
  const mode = typeof permissionMode === 'string' ? permissionMode.trim() : '';
  if (mode && mode !== 'default') {
    if (!VALID_PERMISSION_MODES.includes(mode)) {
      throw new Error(
        `参数错误：不支持的 permission_mode "${mode}"，可选值为：default、${VALID_PERMISSION_MODES.join('、')}。`
      );
    }
    return mode;
  }

  const envMode =
    typeof env?.CLAUDE_DEFAULT_PERMISSION_MODE === 'string'
      ? env.CLAUDE_DEFAULT_PERMISSION_MODE.trim()
      : '';
  if (envMode && VALID_PERMISSION_MODES.includes(envMode)) {
    return envMode;
  }

  const hasAllowedTools =
    Array.isArray(allowedTools) && allowedTools.some((t) => String(t).trim() !== '');
  if (hasAllowedTools) {
    return 'dontAsk';
  }

  return undefined;
}

/**
 * 解析传递给 Claude CLI `--autocompact` 的自动压缩窗口阈值。
 * 说明：
 * - 通过 Magpie 传入原始第三方模型名（如 `codex/gpt-6.2-sol`、`workbuddy/glm-5.4`）时，
 *   无法命中 `~/.claude/settings.json` 里 `mythos-magpie-*` 别名对应的 `autoCompactWindow`，
 *   会导致会话涨到 350K~440K tokens 仍不触发自动压缩。
 * - 支持通过环境变量 `CLAUDE_AUTOCOMPACT_WINDOW` 显式覆盖（如 `272000`、`272k`、`auto`，或 `off` 关闭注入）。
 * @param {string} [model]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | undefined}
 */
export function resolveAutoCompactWindow(model, env = process.env) {
  const rawOverride =
    typeof env?.CLAUDE_AUTOCOMPACT_WINDOW === 'string'
      ? env.CLAUDE_AUTOCOMPACT_WINDOW.trim()
      : '';
  if (rawOverride) {
    const lower = rawOverride.toLowerCase();
    if (lower === 'off' || lower === 'none' || lower === 'false' || lower === '0') {
      return undefined;
    }
    if (lower === 'auto') {
      return 'auto';
    }
    const match = lower.match(/^(\d+(?:\.\d+)?)\s*(k|m)?$/);
    if (match) {
      const base = Number(match[1]);
      const unit = match[2];
      const tokens = Math.round(unit === 'm' ? base * 1_000_000 : unit === 'k' ? base * 1_000 : base);
      if (Number.isFinite(tokens) && tokens >= 100_000) {
        return String(tokens);
      }
    }
  }

  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  if (!trimmedModel) {
    return undefined;
  }
  // 原生 Claude 模型与已在 settings.json 配置好的 mythos-magpie-* 别名，沿用 Claude CLI 自身配置
  if (/^(?:claude-|mythos-magpie-)/i.test(trimmedModel)) {
    return undefined;
  }
  if (/^codex\//i.test(trimmedModel) || /\bgpt-6\./i.test(trimmedModel)) {
    return '272000';
  }
  if (/^(?:workbuddy|trae-cn)\/(?:glm|deepseek)/i.test(trimmedModel) || /\b(?:glm-5|deepseek-v4)/i.test(trimmedModel)) {
    return '380000';
  }
  if (trimmedModel.includes('/')) {
    return '200000';
  }
  return undefined;
}

/**
 * 组装 Claude CLI 命令行参数。
 * 说明：
 * - 使用 `-p --output-format stream-json --verbose` 流式输出每步工具进度，并通过 stdin 传递 prompt 并立即关闭 stdin，避免与 `--allowedTools` 可变参数冲突或 Windows 命令行转义/长度限制。
 * - 若未显式传 permissionMode 或传 'default'，按 CLAUDE_DEFAULT_PERMISSION_MODE 或非空 allowedTools 自动兜底 dontAsk，否则不传递 `--permission-mode`。
 * - 对第三方网关路由模型自动补齐 `--autocompact`，防止上下文失控膨胀不触发压缩。
 */
export function buildClaudeCliArgs({
  sessionId,
  model,
  effort,
  allowedTools,
  permissionMode,
  appendSystemPrompt,
  settingsOverrideJson,
  env,
}) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];

  if (settingsOverrideJson && String(settingsOverrideJson).trim()) {
    args.push('--settings', String(settingsOverrideJson).trim());
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }
  if (model && model.trim()) {
    args.push('--model', model.trim());
  }
  const autoCompact = resolveAutoCompactWindow(model, env);
  if (autoCompact) {
    args.push('--autocompact', autoCompact);
  }
  const normalizedEffort = normalizeEffort(effort);
  if (normalizedEffort) {
    args.push('--effort', normalizedEffort);
  }
  if (Array.isArray(allowedTools) && allowedTools.length > 0) {
    const cleaned = allowedTools.map((t) => String(t).trim()).filter(Boolean);
    if (cleaned.length > 0) {
      args.push('--allowedTools', cleaned.join(','));
    }
  }
  const effectiveMode = resolveEffectivePermissionMode(permissionMode, allowedTools, env);
  if (effectiveMode) {
    args.push('--permission-mode', effectiveMode);
  }

  if (appendSystemPrompt && appendSystemPrompt.trim()) {
    args.push('--append-system-prompt', appendSystemPrompt.trim());
  }

  return args;
}

/**
 * 从 Claude `--output-format json` 输出中解析文本结果与 session_id。
 * 兼容单个 JSON 对象、JSON 数组以及 NDJSON 多行事件。
 * @param {string} rawStdout
 * @returns {{ resultText: string, sessionId?: string, isError?: boolean, costUsd?: number, durationMs?: number, rawJson?: any }}
 */
export function parseClaudeJsonOutput(rawStdout) {
  const trimmed = (rawStdout || '').trim();
  if (!trimmed) {
    return { resultText: '' };
  }

  const extractFromObject = (obj) => {
    if (!obj || typeof obj !== 'object') {
      return null;
    }
    const sessionId =
      typeof obj.session_id === 'string' && obj.session_id.trim()
        ? obj.session_id.trim()
        : typeof obj.sessionId === 'string' && obj.sessionId.trim()
          ? obj.sessionId.trim()
          : undefined;

    let resultText = '';
    if (typeof obj.result === 'string') {
      resultText = obj.result;
    } else if (typeof obj.text === 'string') {
      resultText = obj.text;
    } else if (typeof obj.message === 'string') {
      resultText = obj.message;
    } else if (Array.isArray(obj.content)) {
      resultText = obj.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
    } else if (obj.message && Array.isArray(obj.message.content)) {
      resultText = obj.message.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
    }

    return {
      resultText,
      sessionId,
      isError: obj.is_error === true || obj.subtype === 'error',
      costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
      durationMs: typeof obj.duration_ms === 'number' ? obj.duration_ms : undefined,
      rawJson: obj,
    };
  };

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      // 若返回事件数组，优先从尾部找 result 类型或汇总最后一条有效记录
      for (let i = parsed.length - 1; i >= 0; i -= 1) {
        const item = parsed[i];
        if (item && typeof item === 'object' && (item.type === 'result' || item.result !== undefined)) {
          const extracted = extractFromObject(item);
          if (extracted) return extracted;
        }
      }
      const last = extractFromObject(parsed[parsed.length - 1]);
      if (last) return last;
    } else {
      const single = extractFromObject(parsed);
      if (single) return single;
    }
  } catch {
    // 按多行 NDJSON / stream-json 解析：优先采纳 type === 'result' 行，并保留沿途捕获的 session_id
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let lastValid = null;
    let resultRow = null;
    let seenSessionId;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        const extracted = extractFromObject(obj);
        if (!extracted) continue;
        if (extracted.sessionId) {
          seenSessionId = extracted.sessionId;
        }
        if (obj.type === 'result' || obj.result !== undefined) {
          resultRow = {
            ...extracted,
            sessionId: extracted.sessionId || seenSessionId,
          };
        } else if (extracted.resultText || extracted.sessionId) {
          lastValid = {
            ...extracted,
            sessionId: extracted.sessionId || seenSessionId,
          };
        }
      } catch {
        // 忽略非 JSON 行
      }
    }
    if (resultRow) {
      return resultRow;
    }
    if (lastValid) {
      return lastValid;
    }
  }

  return { resultText: trimmed };
}

/**
 * 默认追加给无头会话的轻量宏观阶段提示（零额外工具调用）：
 * 说明：Claude Code -p 无头模式下不暴露 TodoWrite 工具，改用轻量文本标记；
 * 开工前先用一行 `[步骤计划]` 列出全阶段，随后每步前输出 `[步骤 X/Y]`，让悬停清单从第 1 步起即可看到所有待执行步骤内容。
 */
const DEFAULT_TODO_GUIDANCE =
  '若当前任务包含 2 个及以上宏观阶段，请在开始第 1 步前先单独输出一行完整中文计划（格式：[步骤计划] 1. 第一步简述 | 2. 第二步简述 | 3. 第三步简述），并在进入每个新阶段前单独输出一行进度标记（格式：[步骤 X/Y] 当前阶段简述），无需调用 TodoWrite 工具。';

/**
 * 规范化单条 Claude 清单状态。
 */
function normalizeTodoStatus(rawStatus) {
  const s = String(rawStatus || '').toLowerCase().trim();
  if (s === 'completed' || s === 'done') return 'completed';
  if (s === 'in_progress' || s === 'working' || s === 'running') return 'in_progress';
  if (s === 'deleted' || s === 'cancelled') return 'deleted';
  return 'pending';
}

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * 将纯英文思考小标题（如 "Implementing ranked results"）转为简洁可读的中文阶段描述，
 * 避免面板上出现难以理解的英文内部思考标题。
 */
function localizeThinkingHeading(heading) {
  const clean = String(heading || '').trim();
  if (!clean) return '';
  if (CJK_RE.test(clean)) {
    return truncateText(clean, 56);
  }
  const lower = clean.toLowerCase();
  if (/\b(implement|build|add|develop|cod|generat|creat)/i.test(lower)) return '正在实现功能代码...';
  if (/\b(writ|draft|compos|author|sav|export)/i.test(lower)) return '正在编写文件内容...';
  if (/\b(check|verif|validat|audit|review|confirm|match|assert)/i.test(lower)) return '正在核验与检查结果...';
  if (/\b(fix|debug|resolv|repair|troubleshoot|patch)/i.test(lower)) return '正在排查并修复问题...';
  if (/\b(test|run|execut|fill|submit|click|upload|browser)/i.test(lower)) return '正在运行脚本与实测...';
  if (/\b(updat|edit|modif|refactor|clean|polish|optimiz|adjust|format)/i.test(lower)) return '正在修改与优化实现...';
  if (/\b(read|analyz|inspect|explor|search|scan|find|parse|extract|map|load)/i.test(lower)) return '正在分析资料与结构...';
  if (/\b(plan|prepar|design|outlin|structur|organiz)/i.test(lower)) return '正在规划执行方案...';
  if (/\b(finish|summariz|report|wrap|final|complet|output)/i.test(lower)) return '正在整理最终结果...';
  return '正在深度思考分析...';
}

/**
 * 从 thinking 文本中提取最新的 Markdown 粗体思考标题（中文优先保留原文，纯英文自动转为中文阶段）。
 */
function extractLatestThinkingHeading(rawThinking, secrets = []) {
  const safe = sanitizeSecrets(String(rawThinking || ''), secrets);
  const matches = [...safe.matchAll(/\*\*([^*\r\n]{2,72})\*\*/g)];
  if (matches.length === 0) {
    return { text: '', isNativeChinese: false };
  }
  // 优先取最后一条包含中文的思考标题
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i][1].replace(/\s+/g, ' ').trim();
    if (CJK_RE.test(candidate)) {
      return { text: truncateText(candidate, 56), isNativeChinese: true };
    }
  }
  const latest = matches[matches.length - 1][1].replace(/\s+/g, ' ').trim();
  return { text: localizeThinkingHeading(latest), isNativeChinese: false };
}

/**
 * 从 assistant 文本中解析完整步骤计划（支持单行 `[步骤计划] 1. A | 2. B | 3. C` 与多行编号列表）。
 * @param {string} rawText
 * @param {string[]} [secrets]
 * @returns {string[] | null}
 */
export function extractStepPlanFromText(rawText, secrets = []) {
  const safe = sanitizeSecrets(String(rawText || ''), secrets);
  const lines = safe.split(/\r?\n/);
  const headerRe = /^\s*(?:[-*]\s*)?(?:\[|【)\s*(?:步骤计划|执行计划|任务计划)\s*(?:\]|】)\s*[:：\-—]?\s*(.*)$/;
  const itemPrefixRe = /^\s*(?:[-*]\s*)?(?:\d{1,2}\s*[.、)）:：]\s*)/;

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(headerRe);
    if (!m) continue;

    const rest = (m[1] || '').trim();
    const collected = [];

    if (rest) {
      // 优先按 | / ｜ / ; / ； 拆分单行计划
      const byDelim = rest
        .split(/\s*[|｜;；]\s*/)
        .map((seg) => seg.replace(/\*\*/g, '').replace(itemPrefixRe, '').trim())
        .filter(Boolean);
      if (byDelim.length >= 2) {
        for (const seg of byDelim) {
          collected.push(truncateText(seg, 64));
        }
      } else {
        // 兼容无分隔符但带编号的单行写法（如 "1. 核对路径 2. 跑单测 3. 输出报告"）
        const numbered = [...rest.matchAll(/(?:^|\s)\d{1,2}\s*[.、)）]\s*([^0-9\r\n][^\r\n]*?)(?=(?:\s+\d{1,2}\s*[.、)）])|$)/g)];
        if (numbered.length >= 2) {
          for (const nm of numbered) {
            const label = nm[1].replace(/\*\*/g, '').trim();
            if (label) collected.push(truncateText(label, 64));
          }
        }
      }
    }

    // 若标题同行没有完整列表，继续收集紧随其后的多行编号项（遇到空行或 [步骤 X/Y] 停止）
    if (collected.length < 2) {
      collected.length = 0;
      for (let j = i + 1; j < lines.length && collected.length < 20; j += 1) {
        const ln = lines[j].trim();
        if (!ln) {
          if (collected.length > 0) break;
          continue;
        }
        if (/^(?:\[|【)\s*(?:步骤|第)/.test(ln)) break;
        const itemMatch = ln.match(/^(?:[-*]\s*)?\d{1,2}\s*[.、)）:：]\s*(.+)$/);
        if (!itemMatch) {
          if (collected.length > 0) break;
          continue;
        }
        const label = itemMatch[1].replace(/\*\*/g, '').trim();
        if (label) {
          collected.push(truncateText(label, 64));
        }
      }
    }

    if (collected.length >= 2) {
      return collected.slice(0, 20);
    }
  }

  return null;
}

/**
 * 从 assistant 文本中解析宏观步骤标记（支持 "[步骤 2/4] xxx" 或 "【第 2 步 / 共 4 步】xxx"）。
 */
function extractStepMarkerFromText(rawText, secrets = []) {
  const safe = sanitizeSecrets(String(rawText || ''), secrets);
  const lines = safe.split(/\r?\n/);
  let found = null;
  const re =
    /^\s*(?:[-*]\s*)?(?:\[|【)\s*(?:步骤|第)?\s*(\d{1,2})\s*(?:步)?\s*[/／]\s*(?:共\s*)?(\d{1,2})\s*(?:步)?\s*(?:\]|】)\s*[:：\-—]?\s*(.+?)\s*$/;
  for (const line of lines) {
    const m = line.match(re);
    if (m) {
      const idx = Number(m[1]);
      const total = Number(m[2]);
      const label = truncateText(m[3].replace(/\*\*/g, '').trim(), 64);
      if (idx >= 1 && total >= idx && total <= 20 && label) {
        found = { stepIndex: idx, stepTotal: total, label };
      }
    }
  }
  return found;
}

/**
 * 从 assistant 文本块中提取“模型中途对人说的话”（剥离 [步骤计划] 与 [步骤 X/Y] 控制行，保留自然段落与换行）。
 */
export function extractAssistantSayText(rawText, secrets = []) {
  const safe = sanitizeSecrets(String(rawText || ''), secrets).trim();
  if (!safe || /^no response requested\.?$/i.test(safe)) {
    return '';
  }
  const lines = safe.split(/\r?\n/);
  const kept = [];
  const planHeaderRe = /^\s*(?:[-*]\s*)?(?:\[|【)\s*(?:步骤计划|执行计划|任务计划)\s*(?:\]|】)/;
  const stepMarkerRe =
    /^\s*(?:[-*]\s*)?(?:\[|【)\s*(?:步骤|第)?\s*\d{1,2}\s*(?:步)?\s*[/／]\s*(?:共\s*)?\d{1,2}\s*(?:步)?\s*(?:\]|】)/;
  let skippingMultiPlan = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (planHeaderRe.test(trimmed)) {
      skippingMultiPlan = true;
      continue;
    }
    if (skippingMultiPlan) {
      if (!trimmed) {
        skippingMultiPlan = false;
        continue;
      }
      if (/^(?:[-*]\s*)?\d{1,2}\s*[.、)）:：]\s*/.test(trimmed)) {
        continue;
      }
      skippingMultiPlan = false;
    }
    if (stepMarkerRe.test(trimmed)) {
      continue;
    }
    kept.push(rawLine);
  }

  const cleaned = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned || /^no response requested\.?$/i.test(cleaned)) {
    return '';
  }
  return cleaned.length > 900 ? `${cleaned.slice(0, 899)}…` : cleaned;
}

/**
 * 从 assistant 普通阶段说明文本中提取可读的首句摘要（过滤 No response requested 等空壳占位）。
 */
function extractAssistantStageSummary(rawText, secrets = []) {
  const safe = sanitizeSecrets(String(rawText || ''), secrets).trim();
  if (!safe || /^no response requested\.?$/i.test(safe)) {
    return '';
  }
  const firstLine = safe
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim())
    .find(Boolean);
  if (!firstLine) {
    return '';
  }
  return truncateText(firstLine, 56);
}

/**
 * 提取工具调用的精简可读动作与写入文件路径（用于断点摘要与实时状态查询）。
 */
function summarizeToolAction(tool, secrets = []) {
  const name = String(tool?.name || '').trim();
  if (!name || name === 'TodoWrite' || name === 'TaskCreate' || name === 'TaskUpdate' || name === 'ToolSearch') {
    return null;
  }
  const input = tool?.input && typeof tool.input === 'object' ? tool.input : {};
  const fileCandidate =
    typeof input.file_path === 'string' && input.file_path.trim()
      ? input.file_path.trim()
      : typeof input.path === 'string' && input.path.trim()
        ? input.path.trim()
        : typeof input.notebook_path === 'string' && input.notebook_path.trim()
          ? input.notebook_path.trim()
          : '';
  const safeFile = fileCandidate ? sanitizeSecrets(fileCandidate, secrets) : '';
  const isWriteTool = /^(Write|Edit|MultiEdit|NotebookEdit)$/i.test(name);

  if (safeFile) {
    return {
      name,
      summary: `${name}: ${truncateText(safeFile, 84)}`,
      filePath: isWriteTool ? safeFile : undefined,
    };
  }
  if (/^(Bash|PowerShell|Shell)$/i.test(name) && typeof input.command === 'string' && input.command.trim()) {
    const safeCmd = truncateText(sanitizeSecrets(input.command.replace(/\s+/g, ' ').trim(), secrets), 72);
    return {
      name,
      summary: `${name}: ${safeCmd}`,
    };
  }
  if (typeof input.pattern === 'string' && input.pattern.trim()) {
    return {
      name,
      summary: `${name}: ${truncateText(sanitizeSecrets(input.pattern.trim(), secrets), 60)}`,
    };
  }
  if (typeof input.url === 'string' && input.url.trim()) {
    return {
      name,
      summary: `${name}: ${truncateText(sanitizeSecrets(input.url.trim(), secrets), 72)}`,
    };
  }
  return { name, summary: name };
}

/**
 * 解析单行 stream-json 事件，提取增量进度信息与结构化断点动作：
 * 优先级：TodoWrite/TaskCreate/TaskUpdate > 文本 "[步骤 X/Y] ..." 标记 > 阶段说明文本 / thinking 粗体标题 > 通用兜底文案。
 */
export function extractStreamProgressEvent(rawLine, secrets = [], onRow) {
  const line = String(rawLine || '').trim();
  if (!line || !line.startsWith('{')) {
    return null;
  }
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  onRow?.(obj);

  const sessionId =
    typeof obj.session_id === 'string' && obj.session_id.trim()
      ? obj.session_id.trim()
      : typeof obj.sessionId === 'string' && obj.sessionId.trim()
        ? obj.sessionId.trim()
        : undefined;

  if (obj.type === 'system' && obj.subtype === 'init') {
    return {
      sessionId,
      todoOps: [],
      activity: '正在分析任务...',
      isGeneric: true,
    };
  }

  if (obj.type === 'system' && obj.subtype === 'api_error') {
    const errObj = obj.error && typeof obj.error === 'object' ? obj.error : {};
    const rawMsg = sanitizeSecrets(
      String(errObj.message || errObj.error?.message || obj.message || ''),
      secrets
    );
    const statusCode =
      typeof errObj.status === 'number' && errObj.status >= 400
        ? errObj.status
        : (() => {
            const m = rawMsg.match(/\b(429|500|502|503|504|529)\b/);
            return m ? Number(m[1]) : null;
          })();
    const attempt = typeof obj.retryAttempt === 'number' && obj.retryAttempt > 0 ? obj.retryAttempt : null;
    const maxRetries = typeof obj.maxRetries === 'number' && obj.maxRetries > 0 ? obj.maxRetries : null;
    const waitSec =
      typeof obj.retryInMs === 'number' && obj.retryInMs >= 500
        ? Math.max(1, Math.round(obj.retryInMs / 1000))
        : null;
    const hint = /temporarily unavailable/i.test(rawMsg)
      ? '（模型暂时不可用）'
      : /overloaded/i.test(rawMsg)
        ? '（上游负载过高）'
        : /rate limit|too many requests/i.test(rawMsg)
          ? '（触发限流）'
          : '';
    const codePart = statusCode ? `上游接口 ${statusCode} 异常` : '上游接口异常';
    const retryPart =
      attempt && maxRetries
        ? `，正在第 ${attempt}/${maxRetries} 次重试`
        : attempt
          ? `，正在第 ${attempt} 次重试`
          : '，正在等待重试';
    const waitPart = waitSec ? `（约 ${waitSec} 秒后）` : '';
    const notice = `${codePart}${hint}${retryPart}${waitPart}…`;
    return {
      sessionId,
      todoOps: [],
      activity: notice,
      statusNotice: notice,
      isGeneric: false,
    };
  }

  if (obj.type === 'system' && obj.subtype === 'status' && obj.status === 'compacting') {
    const notice = '会话上下文较长，正在自动压缩整理…';
    return {
      sessionId,
      todoOps: [],
      activity: notice,
      statusNotice: notice,
      isGeneric: false,
    };
  }

  if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
    const notice = '会话上下文已完成自动压缩整理，继续执行…';
    return {
      sessionId,
      todoOps: [],
      activity: notice,
      statusNotice: notice,
      isGeneric: false,
    };
  }

  if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    const blocks = obj.message.content;
    const toolUses = blocks.filter((b) => b && b.type === 'tool_use');
    const todoOps = [];
    const toolActions = [];

    for (const tool of toolUses) {
      const name = String(tool.name || '').trim();
      const input = tool.input && typeof tool.input === 'object' ? tool.input : {};

      if (name === 'TodoWrite' && Array.isArray(input.todos)) {
        const items = input.todos
          .filter((item) => item && typeof item === 'object')
          .map((item) => {
            const rawText = item.activeForm || item.content || item.subject || '';
            return {
              content: truncateText(sanitizeSecrets(String(item.content || rawText), secrets), 80),
              activeForm: truncateText(sanitizeSecrets(String(rawText), secrets), 80),
              status: normalizeTodoStatus(item.status),
            };
          })
          .filter((item) => item.content || item.activeForm);
        todoOps.push({ op: 'replace', items });
      } else if (name === 'TaskCreate') {
        const rawText = input.activeForm || input.subject || input.description || '';
        const text = truncateText(sanitizeSecrets(String(rawText), secrets), 80);
        if (text) {
          todoOps.push({
            op: 'create',
            item: {
              content: truncateText(sanitizeSecrets(String(input.subject || text), secrets), 80),
              activeForm: text,
              status: 'pending',
            },
          });
        }
      } else if (name === 'TaskUpdate') {
        const taskId = input.taskId !== undefined ? String(input.taskId).trim() : '';
        if (taskId) {
          todoOps.push({
            op: 'update',
            taskId,
            status: input.status ? normalizeTodoStatus(input.status) : undefined,
            content:
              typeof input.subject === 'string' && input.subject.trim()
                ? truncateText(sanitizeSecrets(input.subject, secrets), 80)
                : undefined,
            activeForm:
              typeof input.activeForm === 'string' && input.activeForm.trim()
                ? truncateText(sanitizeSecrets(input.activeForm, secrets), 80)
                : undefined,
          });
        }
      } else {
        const action = summarizeToolAction(tool, secrets);
        if (action) {
          toolActions.push(action);
        }
      }
    }

    const textBlocks = blocks.filter(
      (b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()
    );
    let assistantTextSnippet = '';
    let assistantSay = '';
    if (textBlocks.length > 0) {
      const joinedRaw = sanitizeSecrets(textBlocks.map((b) => b.text).join('\n'), secrets).trim();
      if (joinedRaw && !/^no response requested\.?$/i.test(joinedRaw)) {
        assistantTextSnippet = truncateText(joinedRaw.replace(/\s+/g, ' '), 240);
        assistantSay = extractAssistantSayText(joinedRaw, secrets);
      }
    }

    if (todoOps.length > 0) {
      return {
        sessionId,
        todoOps,
        toolActions,
        assistantTextSnippet: assistantTextSnippet || undefined,
        assistantSay: assistantSay || undefined,
        activity: '',
        isGeneric: false,
      };
    }

    // 优先检查 assistant 文本块（[步骤计划] + 宏观 [步骤 X/Y] 标记或阶段说明）
    if (textBlocks.length > 0) {
      const joinedText = textBlocks.map((b) => b.text).join('\n');
      const planLabels = extractStepPlanFromText(joinedText, secrets);
      const marker = extractStepMarkerFromText(joinedText, secrets);
      if (planLabels || marker) {
        const textTodoOps = [];
        if (planLabels) {
          textTodoOps.push({
            op: 'step_plan',
            labels: planLabels,
          });
        }
        if (marker) {
          textTodoOps.push({
            op: 'step_marker',
            stepIndex: marker.stepIndex,
            stepTotal: marker.stepTotal,
            label: marker.label,
          });
        }
        return {
          sessionId,
          todoOps: textTodoOps,
          toolActions,
          assistantTextSnippet: assistantTextSnippet || undefined,
          assistantSay: assistantSay || undefined,
          activity: marker ? marker.label : planLabels[0] || '',
          isGeneric: false,
        };
      }
      const stageSummary = extractAssistantStageSummary(joinedText, secrets);
      if (stageSummary) {
        return {
          sessionId,
          todoOps: [],
          toolActions,
          assistantTextSnippet: assistantTextSnippet || undefined,
          assistantSay: assistantSay || undefined,
          activity: CJK_RE.test(stageSummary) ? stageSummary : localizeThinkingHeading(stageSummary),
          isGeneric: false,
          isNativeChinese: CJK_RE.test(stageSummary),
        };
      }
    }

    // 其次提取 thinking 块里的粗体思考标题（优先中文；纯英文自动转为中文阶段描述，不覆盖已有中文阶段）
    const thinkingBlocks = blocks.filter((b) => b && b.type === 'thinking');
    if (thinkingBlocks.length > 0) {
      const joinedThinking = thinkingBlocks
        .map((b) => (typeof b.thinking === 'string' ? b.thinking : ''))
        .join('\n');
      const heading = extractLatestThinkingHeading(joinedThinking, secrets);
      if (heading.text) {
        return {
          sessionId,
          todoOps: [],
          toolActions,
          assistantTextSnippet: assistantTextSnippet || undefined,
          activity: heading.text,
          isGeneric: !heading.isNativeChinese,
          isNativeChinese: heading.isNativeChinese,
        };
      }
      return {
        sessionId,
        todoOps: [],
        toolActions,
        assistantTextSnippet: assistantTextSnippet || undefined,
        activity: '正在思考分析...',
        isGeneric: true,
        isNativeChinese: false,
      };
    }

    if (toolUses.length > 0) {
      return {
        sessionId,
        todoOps: [],
        toolActions,
        assistantTextSnippet: assistantTextSnippet || undefined,
        activity: '正在执行任务...',
        isGeneric: true,
      };
    }
  }

  if (obj.type === 'result') {
    return {
      sessionId,
      todoOps: [],
      activity: obj.is_error ? '执行遇到异常，正在汇总...' : '正在汇总执行结果...',
      isGeneric: true,
    };
  }

  if (sessionId) {
    return { sessionId, todoOps: [], activity: '', isGeneric: true };
  }
  return null;
}

/**
 * 维护单次 Claude 会话的内置清单步骤状态（TodoWrite / TaskCreate / TaskUpdate）。
 */
export function createTodoProgressTracker() {
  /** @type {Array<{ id: string, content: string, activeForm: string, status: string }>} */
  let items = [];
  let nextSeq = 1;

  function applyOps(ops = []) {
    let changed = false;
    for (const op of ops) {
      if (op.op === 'replace' && Array.isArray(op.items)) {
        items = op.items.map((it, idx) => ({
          id: String(idx + 1),
          content: it.content || it.activeForm || '',
          activeForm: it.activeForm || it.content || '',
          status: it.status || 'pending',
        }));
        nextSeq = items.length + 1;
        changed = true;
      } else if (op.op === 'create' && op.item) {
        items.push({
          id: String(nextSeq++),
          content: op.item.content || op.item.activeForm || '',
          activeForm: op.item.activeForm || op.item.content || '',
          status: op.item.status || 'pending',
        });
        changed = true;
      } else if (op.op === 'step_plan' && Array.isArray(op.labels) && op.labels.length >= 2) {
        // 预先填充全阶段中文计划，让未执行步骤也能在悬停清单里显示具体要做什么
        const labels = op.labels.slice(0, 20);
        const nextItems = labels.map((label, idx) => {
          const prev = items[idx];
          const keptStatus =
            prev && (prev.status === 'completed' || prev.status === 'in_progress')
              ? prev.status
              : 'pending';
          return {
            id: String(idx + 1),
            content: label,
            activeForm: label,
            status: keptStatus,
          };
        });
        items = nextItems;
        nextSeq = items.length + 1;
        changed = true;
      } else if (op.op === 'step_marker' && op.stepTotal >= 1 && op.stepIndex >= 1) {
        // 兼容文本宏观步骤标记（如 "[步骤 2/4] 整理校验规则"）：按总步数维护清单，保留已提前写入的计划描述
        const total = Math.min(20, Math.max(op.stepTotal, items.length));
        while (items.length < total) {
          const n = items.length + 1;
          items.push({
            id: String(n),
            content: `待执行（步骤 ${n}）`,
            activeForm: `待执行（步骤 ${n}）`,
            status: 'pending',
          });
        }
        for (let i = 0; i < items.length; i += 1) {
          if (i + 1 < op.stepIndex) {
            items[i].status = 'completed';
          } else if (i + 1 === op.stepIndex) {
            items[i].status = 'in_progress';
            if (op.label) {
              items[i].content = op.label;
              items[i].activeForm = op.label;
            }
          } else if (items[i].status === 'in_progress') {
            items[i].status = 'pending';
          }
        }
        nextSeq = items.length + 1;
        changed = true;
      } else if (op.op === 'update' && op.taskId) {
        const idx = items.findIndex((it) => it.id === op.taskId);
        if (idx >= 0) {
          if (op.status === 'deleted') {
            items.splice(idx, 1);
          } else {
            if (op.status) items[idx].status = op.status;
            if (op.content) items[idx].content = op.content;
            if (op.activeForm) items[idx].activeForm = op.activeForm;
          }
          changed = true;
        }
      }
    }
    return changed;
  }

  function getProgress() {
    const activeItems = items.filter((it) => it.status !== 'deleted');
    const stepTotal = activeItems.length;
    if (stepTotal === 0) {
      return null;
    }

    const inProgIdx = activeItems.findIndex((it) => it.status === 'in_progress');
    const completedCount = activeItems.filter((it) => it.status === 'completed').length;
    let stepIndex;
    let current;

    if (inProgIdx >= 0) {
      stepIndex = inProgIdx + 1;
      current = activeItems[inProgIdx];
    } else if (completedCount >= stepTotal) {
      stepIndex = stepTotal;
      current = activeItems[stepTotal - 1];
    } else {
      const nextPendingIdx = activeItems.findIndex((it) => it.status === 'pending');
      stepIndex = nextPendingIdx >= 0 ? nextPendingIdx + 1 : Math.max(1, completedCount);
      current = activeItems[stepIndex - 1] || activeItems[0];
    }

    return {
      stepIndex,
      stepTotal,
      activity: (current?.activeForm || current?.content || '').trim(),
      todos: activeItems.slice(0, 20).map((it) => ({
        text: it.content || it.activeForm,
        status: it.status,
      })),
    };
  }

  return { applyOps, getProgress };
}

/**
 * 截取会话摘要文本，避免 .sessions.json 体积膨胀。
 */
function buildSessionSummary(prompt, resultText, secrets) {
  return truncateText(sanitizeSecrets(resultText || prompt || '', secrets), 160);
}

/**
 * 从磁盘读取托管会话列表。文件不存在时返回空数组。
 * @param {string} [sessionsFile]
 * @returns {Promise<Array<object>>}
 */
export async function readManagedSessions(sessionsFile = DEFAULT_SESSIONS_FILE) {
  let raw;
  try {
    raw = await fs.readFile(sessionsFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw new Error(`读取会话索引文件失败（${sessionsFile}）：${err?.message || String(err)}`);
  }

  if (!raw.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item) => item && typeof item.session_id === 'string');
    }
    if (parsed && Array.isArray(parsed.sessions)) {
      return parsed.sessions.filter((item) => item && typeof item.session_id === 'string');
    }
    return [];
  } catch {
    throw new Error(`会话索引文件已损坏或不是合法 JSON：${sessionsFile}`);
  }
}

/** 在跨进程事务中更新托管会话记录（按 session_id 去重并置顶）。 */
export function upsertManagedSession(
  record,
  sessionsFile = DEFAULT_SESSIONS_FILE,
  maxSessions = MAX_STORED_SESSIONS
) {
  if (!record || !record.session_id) {
    return Promise.resolve();
  }

  return withFileTransaction(sessionsFile, async (file) => {
    const existing = await readManagedSessions(file);
    const filtered = existing.filter((item) => item.session_id !== record.session_id);
    await writeJsonAtomically(file, { version: 1, sessions: [record, ...filtered].slice(0, maxSessions) });
  });
}

/**
 * 推导默认任务持久化文件路径（放在 sessionsFile 同目录下，保证单测与可移植目录自动隔离）。
 */
export function resolveDefaultTasksFile(sessionsFile = DEFAULT_SESSIONS_FILE) {
  const dir = path.dirname(path.resolve(sessionsFile));
  return path.join(dir, '.claude-tasks.json');
}

/**
 * 从磁盘读取托管后台任务记录列表。文件不存在时返回空数组。
 */
export async function readManagedTasks(tasksFile) {
  if (!tasksFile) return [];
  let raw;
  try {
    raw = await fs.readFile(tasksFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw new Error(`读取任务记录文件失败（${tasksFile}）：${err?.message || String(err)}`);
  }
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item) => item && typeof item.task_id === 'string');
    }
    if (parsed && Array.isArray(parsed.tasks)) {
      return parsed.tasks.filter((item) => item && typeof item.task_id === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * 原子更新单条托管任务记录（按 task_id 去重并置顶，限制最大条数）。
 */
export function upsertManagedTask(record, tasksFile, maxTasks = MAX_STORED_TASKS) {
  if (!record || !record.task_id || !tasksFile) {
    return Promise.resolve();
  }
  return withFileTransaction(tasksFile, async (file) => {
    const existing = await readManagedTasks(file);
    const filtered = existing.filter((item) => item.task_id !== record.task_id);
    let historyCount = 0;
    const tasks = [record, ...filtered].filter((item) =>
      item.status === 'running' || item.status === 'unconfirmed' || historyCount++ < maxTasks);
    await writeJsonAtomically(file, { version: 1, tasks });
  });
}

/**
 * 将流式采集的断点信息格式化为可读的中文结构化摘要。
 */
export function formatStructuredCheckpoint(checkpoint, { canResume = true } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    return '';
  }
  const lines = [];
  if (checkpoint.sessionId) {
    lines.push(`- session_id: ${checkpoint.sessionId}${canResume ? '（可用 claude_resume 续跑）' : ''}`);
  }
  if (checkpoint.activity) {
    lines.push(`- 最新阶段: ${checkpoint.activity}`);
  }
  if (Array.isArray(checkpoint.recentTools) && checkpoint.recentTools.length > 0) {
    lines.push(`- 最近操作: ${checkpoint.recentTools.join(' → ')}`);
  }
  if (Array.isArray(checkpoint.touchedFiles) && checkpoint.touchedFiles.length > 0) {
    lines.push(`- 已改动文件: ${checkpoint.touchedFiles.join('、')}`);
  }
  if (checkpoint.lastAssistantText) {
    lines.push(`- 最后回复摘录: ${checkpoint.lastAssistantText}`);
  }
  if (checkpoint.stderrTail) {
    lines.push(`- stderr 末尾: ${checkpoint.stderrTail}`);
  }
  if (lines.length === 0) {
    return '';
  }
  return `【结构化断点摘要】\n${lines.join('\n')}`;
}

/**
 * 终止子进程及其派生进程树（Windows 优先使用 taskkill /T /F 防止残留僵尸 claude.exe）。
 */
async function killProcessTree(child) {
  if (!child.pid) return false;
  if (process.platform === 'win32') {
    const confirmed = await new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3500,
      }, (err) => resolve(!err));
    });
    if (confirmed) return true;
    // Windows 下主进程或其部分子进程已先退出时，taskkill 可能返回非零退出码（如 128）；
    // 二次轮询核实主 PID 已彻底退出时应视为确认完成，避免误判为 unconfirmed 永久卡死。
    const deadline = Date.now() + 300;
    while (isPidAlive(child.pid) && Date.now() < deadline) {
      await delay(40);
    }
    return !isPidAlive(child.pid);
  }

  const group = -child.pid;
  const signalGroup = (signal) => {
    try {
      process.kill(group, signal);
      return 'present';
    } catch (err) {
      return err.code === 'ESRCH' ? 'gone' : 'unknown';
    }
  };
  let status = signalGroup('SIGTERM');
  for (const [waitMs, nextSignal] of [[1500, 'SIGKILL'], [900, 0]]) {
    const deadline = Date.now() + waitMs;
    while (status === 'present' && Date.now() < deadline) {
      await delay(40);
      status = signalGroup(0);
    }
    if (status !== 'present') return status === 'gone';
    status = signalGroup(nextSignal);
  }
  return status === 'gone';
}

/**
 * 提取超时发生前的关键诊断：优先输出流式采集的结构化断点摘要；
 * 若无流式事件（例如子进程未输出 stream-json），回退为脱敏后的末尾输出片段。
 */
export function buildTimeoutDiagnostic(stderr, stdout, secrets = [], checkpoint = null, options) {
  const structured = formatStructuredCheckpoint(checkpoint, options);
  if (structured) {
    const safeErr = sanitizeSecrets(stderr || '', secrets).replace(/\s+/g, ' ').trim();
    if (safeErr) {
      const errTail = safeErr.length > 140 ? `...${safeErr.slice(-137)}` : safeErr;
      return `${structured}\n- stderr 末尾: ${errTail}`;
    }
    return structured;
  }
  const safeErr = sanitizeSecrets(stderr || '', secrets).replace(/\s+/g, ' ').trim();
  const safeOut = sanitizeSecrets(stdout || '', secrets).replace(/\s+/g, ' ').trim();
  const combined = safeErr && safeOut ? `stderr: ${safeErr} | stdout: ${safeOut}` : safeErr || safeOut;
  if (!combined) {
    return '';
  }
  return combined.length > 180 ? `...${combined.slice(-177)}` : combined;
}

/**
 * 通过子进程执行 Claude CLI（支持 .cmd/.bat/.exe 及无扩展名可执行文件）。
 * 使用 stdin 传递 prompt 并立即关闭 stdin，防止 3 秒等待或可变参数冲突；
 * 实时按行解析 stream-json 维护结构化断点，并在提供 onProgress 时节流回报步数、活动与 session_id。
 */
function executeClaudeProcess({
  bin,
  args,
  cwd,
  env,
  prompt,
  timeoutMs,
  secrets,
  onProgress,
  registerCancel,
}) {
  return new Promise((resolve, reject) => {
    const isWindowsCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const command = isWindowsCmd ? process.env.ComSpec || 'cmd.exe' : bin;
    const finalArgs = isWindowsCmd ? ['/d', '/s', '/c', bin, ...args] : args;

    let child;
    try {
      child = spawn(command, finalArgs, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      reject(
        new Error(`启动 Claude CLI 失败（${bin}）：${sanitizeSecrets(err?.message || String(err), secrets)}`)
      );
      return;
    }

    // 写入 prompt 到 stdin 并立即关闭写入端
    if (child.stdin) {
      child.stdin.on('error', () => {
        // 子进程提前退出时忽略 EPIPE
      });
      child.stdin.end(prompt, 'utf8');
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutTail = '';
    let stderrTail = '';
    let streamLineBuf = '';
    let discardLongLine = false;
    let sawStreamEvent = false;
    let parsedResult;
    const todoTracker = createTodoProgressTracker();
    let discoveredSessionId;
    let latestActivity = '';
    const recentTools = [];
    const touchedFiles = [];
    let lastAssistantText = '';
    /** 轻量只读会话流（保留模型中途人话与折叠工具组，上限 30 条，供前端专属只读会话页围观） */
    const streamLog = [];
    let hasSpecificActivity = false;
    let lastPayloadKey = '';
    let lastReportAt = 0;
    let timedOut = false;
    let cancelled = false;
    let cancelReason = '';
    let settled = false;
    let termination = null;
    let childExited = false;

    const getCheckpointSnapshot = () => {
      const snap = {};
      if (discoveredSessionId) snap.sessionId = discoveredSessionId;
      if (latestActivity) snap.activity = latestActivity;
      if (recentTools.length > 0) snap.recentTools = [...recentTools];
      if (touchedFiles.length > 0) snap.touchedFiles = [...touchedFiles];
      if (lastAssistantText) snap.lastAssistantText = lastAssistantText;
      return Object.keys(snap).length > 0 ? snap : null;
    };

    const emitProgressLine = (line) => {
      const evt = extractStreamProgressEvent(line, secrets, (row) => {
        if (row.type === 'result' || typeof row.result === 'string') {
          parsedResult = parseClaudeJsonOutput(line);
        }
        if (typeof row.type === 'string') sawStreamEvent = true;
      });
      if (!evt) return;

      const sessionChanged = Boolean(evt.sessionId && evt.sessionId !== discoveredSessionId);
      if (sessionChanged) {
        discoveredSessionId = evt.sessionId;
      }

      let checkpointChanged = false;
      let streamLogChanged = false;
      const nowIso = new Date().toISOString();

      if (evt.statusNotice) {
        const lastEntry = streamLog[streamLog.length - 1];
        if (lastEntry && lastEntry.kind === 'status') {
          if (lastEntry.text !== evt.statusNotice) {
            lastEntry.text = evt.statusNotice;
            lastEntry.at = nowIso;
            streamLogChanged = true;
          }
        } else {
          streamLog.push({ kind: 'status', at: nowIso, text: evt.statusNotice });
          if (streamLog.length > 30) streamLog.shift();
          streamLogChanged = true;
        }
        latestActivity = evt.statusNotice;
        checkpointChanged = true;
      }

      if (evt.assistantSay) {
        const lastEntry = streamLog[streamLog.length - 1];
        if (!lastEntry || lastEntry.kind !== 'say' || lastEntry.text !== evt.assistantSay) {
          streamLog.push({ kind: 'say', at: nowIso, text: evt.assistantSay });
          if (streamLog.length > 30) streamLog.shift();
          streamLogChanged = true;
        }
      }

      if (Array.isArray(evt.toolActions) && evt.toolActions.length > 0) {
        const newSummaries = [];
        for (const action of evt.toolActions) {
          if (action.summary && recentTools[recentTools.length - 1] !== action.summary) {
            recentTools.push(action.summary);
            if (recentTools.length > 5) {
              recentTools.shift();
            }
            checkpointChanged = true;
          }
          if (action.summary) {
            newSummaries.push(action.summary);
          }
          if (action.filePath && !touchedFiles.includes(action.filePath)) {
            touchedFiles.push(action.filePath);
            if (touchedFiles.length > 10) {
              touchedFiles.shift();
            }
            checkpointChanged = true;
          }
        }
        if (newSummaries.length > 0) {
          const lastEntry = streamLog[streamLog.length - 1];
          if (lastEntry && lastEntry.kind === 'tool' && Array.isArray(lastEntry.actions)) {
            for (const s of newSummaries) {
              if (lastEntry.actions[lastEntry.actions.length - 1] !== s) {
                lastEntry.actions.push(s);
                if (lastEntry.actions.length > 16) lastEntry.actions.shift();
                streamLogChanged = true;
              }
            }
            lastEntry.at = nowIso;
          } else {
            streamLog.push({ kind: 'tool', at: nowIso, actions: newSummaries.slice(0, 16) });
            if (streamLog.length > 30) streamLog.shift();
            streamLogChanged = true;
          }
        }
      }
      if (evt.assistantTextSnippet && evt.assistantTextSnippet !== lastAssistantText) {
        lastAssistantText = evt.assistantTextSnippet;
        checkpointChanged = true;
      }

      const todoChanged =
        Array.isArray(evt.todoOps) && evt.todoOps.length > 0
          ? todoTracker.applyOps(evt.todoOps)
          : false;
      const todoProgress = todoTracker.getProgress();

      let payload;
      if (evt.statusNotice) {
        // 上游接口重试 / 上下文压缩等系统阻塞态，优先显露让用户及时看到，避免长时间假装"正在分析任务..."
        latestActivity = evt.statusNotice;
        payload = {
          ...(todoProgress
            ? {
                stepIndex: todoProgress.stepIndex,
                stepTotal: todoProgress.stepTotal,
                todos: todoProgress.todos,
              }
            : {}),
          activity: evt.statusNotice,
          sessionId: discoveredSessionId,
        };
      } else if (todoProgress) {
        // 最高优先级：宏观步骤清单（TodoWrite 或 [步骤 X/Y]），绝不被普通 thinking/工具噪音冲刷
        hasSpecificActivity = true;
        if (todoProgress.activity) latestActivity = todoProgress.activity;
        payload = {
          stepIndex: todoProgress.stepIndex,
          stepTotal: todoProgress.stepTotal,
          activity: todoProgress.activity,
          todos: todoProgress.todos,
          sessionId: discoveredSessionId,
        };
      } else if (evt.activity && !evt.isGeneric) {
        // 次优先级：真实的阶段说明或 thinking 粗体标题
        hasSpecificActivity = true;
        latestActivity = evt.activity;
        payload = {
          activity: evt.activity,
          sessionId: discoveredSessionId,
        };
      } else if (
        (!hasSpecificActivity && evt.activity) ||
        sessionChanged ||
        checkpointChanged ||
        streamLogChanged
      ) {
        if (!hasSpecificActivity && evt.activity) {
          latestActivity = evt.activity;
        }
        payload = {
          activity: hasSpecificActivity ? undefined : evt.activity || undefined,
          sessionId: discoveredSessionId,
        };
      } else {
        return;
      }

      if (typeof onProgress !== 'function') {
        return;
      }

      const cp = getCheckpointSnapshot();
      const clonedStreamLog =
        streamLog.length > 0
          ? streamLog.map((it) =>
              it.kind === 'tool'
                ? { kind: 'tool', at: it.at, actions: [...it.actions] }
                : { kind: it.kind, at: it.at, text: it.text }
            )
          : undefined;
      const enrichedPayload = {
        ...payload,
        ...(cp
          ? {
              recentTools: cp.recentTools,
              touchedFiles: cp.touchedFiles,
              lastAssistantText: cp.lastAssistantText,
            }
          : {}),
        ...(clonedStreamLog ? { streamLog: clonedStreamLog } : {}),
      };

      const payloadKey = JSON.stringify(enrichedPayload);
      if (payloadKey === lastPayloadKey) {
        return;
      }
      const now = Date.now();
      if (
        todoChanged ||
        streamLogChanged ||
        !evt.isGeneric ||
        sessionChanged ||
        checkpointChanged ||
        !lastReportAt ||
        now - lastReportAt >= 600
      ) {
        lastPayloadKey = payloadKey;
        lastReportAt = now;
        try {
          Promise.resolve(onProgress(enrichedPayload)).catch(() => {});
        } catch {
          // 忽略进度上报异常，不影响主执行流程
        }
      }
    };

    const consumeStdout = (text) => {
      stdoutTail = (stdoutTail + text).slice(-MAX_OUTPUT_BYTES);
      let offset = 0;
      while (offset < text.length) {
        const newline = text.indexOf('\n', offset);
        const end = newline === -1 ? text.length : newline;
        if (!discardLongLine && streamLineBuf.length + end - offset <= MAX_OUTPUT_BYTES) {
          streamLineBuf += text.slice(offset, end);
        } else {
          discardLongLine = true;
          sawStreamEvent = true;
          streamLineBuf = '';
        }
        if (newline === -1) break;
        if (!discardLongLine) emitProgressLine(streamLineBuf);
        streamLineBuf = '';
        discardLongLine = false;
        offset = newline + 1;
      }
    };

    const finishWithOutput = (code, signal, terminationConfirmed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      consumeStdout(stdoutDecoder.end());
      if (streamLineBuf.trim()) emitProgressLine(streamLineBuf);
      resolve({
        code,
        signal,
        stdout: stdoutTail,
        stderr: stderrTail + stderrDecoder.end(),
        parsedResult,
        sawStreamEvent,
        timedOut,
        cancelled,
        cancelReason,
        terminationConfirmed,
        checkpoint: getCheckpointSnapshot(),
      });
    };

    const stopOwnedTree = () => {
      // Windows 上若主进程已退出且主 PID 已不存在，说明已结束，直接返回 true 避免重试暂停死锁。
      // POSIX 上进程组可能晚于主进程退出，但在 PID 被复用（isPidAlive）时不能误杀新进程组。
      if (process.platform === 'win32') {
        if (childExited && !isPidAlive(child.pid)) return true;
        return killProcessTree(child).catch(() => false);
      }
      if (childExited && isPidAlive(child.pid)) return false;
      return killProcessTree(child).catch(() => false);
    };
    const terminate = () => {
      clearTimeout(timer);
      termination = Promise.resolve(stopOwnedTree());
      // Bound the response even if a descendant keeps the pipes open.
      void termination.then(async (confirmed) => {
        await delay(200);
        if (settled) return;
        finishWithOutput(child.exitCode, child.signalCode, confirmed);
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      });
    };
    const timer = setTimeout(() => {
      if (settled || termination) return;
      timedOut = true;
      terminate();
    }, timeoutMs);

    registerCancel?.((reason = '用户主动暂停任务') => {
      if (settled || childExited || termination) return;
      cancelled = true;
      cancelReason = sanitizeSecrets(reason, secrets);
      terminate();
    }, child.pid, stopOwnedTree);

    child.stdout.on('data', (chunk) => consumeStdout(stdoutDecoder.write(chunk)));
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-64 * 1024);
    });
    child.once('exit', () => { childExited = true; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && err.code === 'ENOENT') {
        reject(
          new Error(
            `未找到 Claude CLI 可执行文件（${bin}）。请先安装 @anthropic-ai/claude-code 或通过环境变量 CLAUDE_BIN 指定完整路径。`
          )
        );
        return;
      }
      reject(
        new Error(
          `运行 Claude CLI 失败（${bin}）：${sanitizeSecrets(err?.message || String(err), secrets)}`
        )
      );
    });

    child.on('close', async (code, signal) => {
      const confirmed = termination ? await termination : undefined;
      finishWithOutput(code, signal, confirmed);
    });
  });
}

/**
 * 格式化 Claude 执行结果文本，供 MCP tools/call 返回。
 */
function formatClaudeExecutionOutput({
  resultText,
  sessionId,
  model,
  effort,
  cwd,
  durationMs,
  costUsd,
  resumed,
}) {
  const parts = [];
  if (resultText && resultText.trim()) {
    parts.push(resultText.trim());
  } else {
    parts.push('（Claude CLI 执行完成，但未返回文本内容。）');
  }

  const meta = [];
  meta.push(resumed ? '模式: 会话续跑' : '模式: 新建会话');
  if (sessionId) meta.push(`session_id: ${sessionId}`);
  if (model) meta.push(`模型: ${model}`);
  if (effort) meta.push(`推理档位: ${effort}`);
  if (cwd) meta.push(`工作目录: ${cwd}`);
  if (durationMs !== undefined) meta.push(`耗时: ${durationMs} ms`);
  if (costUsd !== undefined) meta.push(`费用: $${costUsd}`);

  parts.push(`\n---\n${meta.join(' | ')}`);
  return parts.join('\n');
}

/**
 * 解析 Claude CLI 可执行文件路径：
 * 1. 若显式配置 CLAUDE_BIN，优先使用；
 * 2. Windows 下自动探测 `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`，存在则直接调用原生 .exe（避开 .ps1/.cmd 转义问题）；
 * 3. 其他情况回退为 'claude'（由 PATH 解析）。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(p: string) => boolean} [existsSyncImpl]
 * @param {string} [platform]
 * @returns {string}
 */
export function resolveClaudeBin(
  env = process.env,
  existsSyncImpl = fsSync.existsSync,
  platform = process.platform
) {
  if (typeof env?.CLAUDE_BIN === 'string' && env.CLAUDE_BIN.trim()) {
    return env.CLAUDE_BIN.trim();
  }
  if (platform === 'win32' && typeof env?.APPDATA === 'string' && env.APPDATA.trim()) {
    const candidate = path.join(
      env.APPDATA.trim(),
      'npm',
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
      'claude.exe'
    );
    if (existsSyncImpl(candidate)) {
      return candidate;
    }
  }
  return 'claude';
}

/**
 * 截断过长的完整回复以便持久化，保留换行与段落格式。
 */
function clipStoredResultText(text, maxChars = MAX_STORED_RESULT_CHARS) {
  const str = String(text || '').trim();
  if (!str || str.length <= maxChars) {
    return str;
  }
  return `${str.slice(0, maxChars)}\n...（结果过长，已截断至前 ${maxChars} 字符）`;
}

/**
 * 生成零 Token 后台哨兵等待命令（供主控用 run_command 后台休眠等待，干完秒醒）。
 */
export function buildWaitTasksCommand(
  taskIds,
  { waitScriptPath = DEFAULT_WAIT_TASKS_SCRIPT, tasksFile } = {}
) {
  const ids = (Array.isArray(taskIds) ? taskIds : [taskIds])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean);
  return buildSentinelCommand(ids, { waitScriptPath, tasksFile });
}

/**
 * 格式化运行中任务的中文状态回执（用于平滑转后台或 claude_task_status 轮询）。
 */
export function formatRunningTaskOutput(
  record,
  { switchedToBackground = false, waitScriptPath = DEFAULT_WAIT_TASKS_SCRIPT, tasksFile } = {}
) {
  const elapsedMs = Math.max(0, Date.now() - Date.parse(record.started_at || '') || record.duration_ms || 0);
  const elapsedSec = (elapsedMs / 1000).toFixed(1);
  const waitCmd = buildWaitTasksCommand([record.task_id], { waitScriptPath, tasksFile });
  const lines = [
    switchedToBackground
      ? `任务已转入后台继续运行（未超时、进程正常运行中），避免触发客户端 3 分钟 MCP 超时断线。`
      : `后台任务仍在运行中。`,
    `- task_id: ${record.task_id}`,
    `- status: running | 已耗时: ${elapsedSec}s（超时上限 ${Math.round((record.timeout_ms || DEFAULT_CLAUDE_TIMEOUT_MS) / 60000)} 分钟）`,
  ];
  if (record.session_id) {
    lines.push(`- session_id: ${record.session_id}`);
  }
  if (record.role_name || record.model) {
    lines.push(
      `- 成员/模型: ${record.role_name ? `${record.role_name} · ` : ''}${record.model || 'default'}${record.effort ? ` (${record.effort})` : ''}`
    );
  }
  if (record.activity) {
    lines.push(`- 当前阶段: ${record.activity}`);
  }
  if (Array.isArray(record.recent_tools) && record.recent_tools.length > 0) {
    lines.push(`- 最近操作: ${record.recent_tools.join(' → ')}`);
  }
  if (Array.isArray(record.touched_files) && record.touched_files.length > 0) {
    lines.push(`- 已改动文件: ${record.touched_files.join('、')}`);
  }
  if (record.last_assistant_text) {
    lines.push(`- 最新回复摘录: ${record.last_assistant_text}`);
  }
  lines.push(
    `\n下一步（推荐·零 Token 真休眠，任一任务结束 2 秒内自动唤醒）：`,
    `- 请通过 \`run_command\` 启动后台哨兵（设置 \`WaitMsBeforeAsync: 500\`），启动后**立即结束本轮回合进入真正休眠**（切勿循环调用 \`claude_task_status\` 干等消耗额度）：`,
    `  \`${waitCmd}\``,
    `- 若同时派发了多路并行任务，直接把所有运行中的 \`task_id\` 空格拼进同一条命令一次等待即可（默认任一完成即唤醒并自动附带剩余运行中任务的下一轮续等命令；极少数需强制等齐时可加 \`--all\`）。`,
    `- 后台哨兵完成唤醒你后，再调用 \`claude_task_status({ task_id: "${record.task_id}", wait_ms: 0 })\` 瞬间拉取完整最终回复。`
  );
  return lines.join('\n');
}

/**
 * 格式化已结束（done / error / timeout）任务的完整查询输出。
 */
function checkpointFromRecord(record) {
  return {
    sessionId: record.session_id,
    activity: record.activity,
    recentTools: record.recent_tools,
    touchedFiles: record.touched_files,
    lastAssistantText: record.last_assistant_text,
  };
}

export function formatFinishedTaskOutput(record) {
  const canResume = record.status !== 'unconfirmed' && !record.termination_unconfirmed;
  const storageWarning = record.persistence_error ? `\n${record.persistence_error}` : '';
  if (record.status === 'done') {
    const body =
      record.result_text && record.result_text.trim()
        ? record.result_text.trim()
        : record.formatted_output || '（Claude CLI 执行完成，但未返回文本内容。）';
    const meta = [
      `task_id: ${record.task_id}`,
      'status: done',
      record.resumed ? '模式: 会话续跑' : '模式: 新建会话',
    ];
    if (record.session_id) meta.push(`session_id: ${record.session_id}`);
    if (record.exit_code !== undefined && record.exit_code !== null) meta.push(`退出码: ${record.exit_code}`);
    if (record.model) meta.push(`模型: ${record.model}`);
    if (record.effort) meta.push(`推理档位: ${record.effort}`);
    if (record.cwd) meta.push(`工作目录: ${record.cwd}`);
    if (record.duration_ms !== undefined) meta.push(`耗时: ${record.duration_ms} ms`);
    if (record.cost_usd !== undefined) meta.push(`费用: $${record.cost_usd}`);
    return `${body}${storageWarning}\n\n---\n${meta.join(' | ')}`;
  }

  if (record.status === 'paused') {
    const reasonText = record.pause_reason || '任务已按指令暂停，后台进程已安全终止（停止消耗 Token）';
    const lines = [
      `后台任务已暂停（status: paused）：${reasonText}${storageWarning}`,
    ];
    const cpText = formatStructuredCheckpoint(record.checkpoint);
    if (cpText) {
      lines.push('', cpText);
    }
    if (record.session_id) {
      lines.push(
        `\n恢复方式：准备好继续时，直接调用 \`claude_resume({ session_id: "${record.session_id}", cwd: "${String(record.cwd || '').replace(/\\/g, '/')}", prompt: "请从上次暂停处继续完成剩余工作" })\` 即可携带原上下文无缝续跑。`
      );
    }
    const meta = [`task_id: ${record.task_id}`, 'status: paused'];
    if (record.session_id) meta.push(`session_id: ${record.session_id}`);
    if (record.model) meta.push(`模型: ${record.model}`);
    if (record.duration_ms !== undefined) meta.push(`已运行: ${record.duration_ms} ms`);
    if (record.cwd) meta.push(`工作目录: ${record.cwd}`);
    lines.push(`\n---\n${meta.join(' | ')}`);
    return lines.join('\n');
  }

  const lines = [
    `后台任务执行未完成（status: ${record.status}）：`,
    `${record.error_message || '未知错误'}${storageWarning}`,
  ];
  const cpText = formatStructuredCheckpoint(record.checkpoint || checkpointFromRecord(record), { canResume });
  if (cpText && !String(record.error_message || '').includes('【结构化断点摘要】')) {
    lines.push('', cpText);
  }
  const meta = [`task_id: ${record.task_id}`, `status: ${record.status}`];
  if (record.session_id) meta.push(`session_id: ${record.session_id}`);
  if (record.exit_code !== undefined && record.exit_code !== null) meta.push(`退出码: ${record.exit_code}`);
  if (record.duration_ms !== undefined) meta.push(`耗时: ${record.duration_ms} ms`);
  if (record.cwd) meta.push(`工作目录: ${record.cwd}`);
  lines.push(`\n---\n${meta.join(' | ')}`);
  return lines.join('\n');
}

/**
 * 创建 Claude Worker 调度器（便于测试时注入 sessionsFile、tasksFile、env 与自定义进程执行器）。
 */
export function createClaudeWorker(options = {}) {
  const getEnv = options.getEnv || (() => process.env);
  const envSnapshot = getEnv();
  const sessionsFile =
    options.sessionsFile ||
    (typeof envSnapshot?.MAGPIE_SESSIONS_FILE === 'string' && envSnapshot.MAGPIE_SESSIONS_FILE.trim()
      ? path.resolve(envSnapshot.MAGPIE_SESSIONS_FILE.trim())
      : DEFAULT_SESSIONS_FILE);
  const tasksFile = options.tasksFile || envSnapshot.MAGPIE_TASKS_FILE?.trim() || resolveDefaultTasksFile(sessionsFile);
  const runProcess = options.runProcess || executeClaudeProcess;
  /** 进程内活跃及近期完成的托管任务表，供 wait_ms 竞态与 claude_task_status 实时查询 */
  const managedTasks = new Map();
  let shuttingDown = false;

  async function notifyComplete(entry, outcome) {
    try {
      await entry.onComplete?.(outcome);
    } catch {
      // A board callback cannot change the worker outcome already on disk.
    }
  }

  async function persistFinalRecord(record) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await upsertManagedTask({ ...record }, tasksFile);
        return;
      } catch (err) {
        if (attempt >= 2) throw err;
        await delay(100 * 2 ** attempt);
      }
    }
  }

  const validPid = (pid) => Number.isInteger(pid) && pid > 0;
  const ownerExited = (record) => validPid(record.owner_pid) && !isPidAlive(record.owner_pid);
  const isUnconfirmed = (record) => record.status === 'unconfirmed' || record.termination_unconfirmed ||
    (record.status === 'running' && validPid(record.child_pid) && ownerExited(record));

  async function readReconciledTasks(matches) {
    const canReconcile = (record) => isUnconfirmed(record) && ownerExited(record) &&
      validPid(record.child_pid) && !isPidAlive(record.child_pid);
    const matched = (await readManagedTasks(tasksFile)).filter(matches);
    if (!matched.some(canReconcile)) return matched;

    // Recheck the latest row under the lock so a concurrent update cannot be overwritten.
    return withFileTransaction(tasksFile, async (file) => {
      const records = await readManagedTasks(file);
      const selected = [];
      let changed = false;
      for (const record of records) {
        if (!matches(record)) continue;
        if (canReconcile(record)) {
          const now = new Date().toISOString();
          record.status = 'interrupted';
          record.updated_at = now;
          record.finished_at = now;
          record.error_message = '原 MCP 进程和已记录的子进程均已退出。';
          delete record.termination_unconfirmed;
          changed = true;
        }
        selected.push(record);
      }
      if (changed) await writeJsonAtomically(file, { version: 1, tasks: records });
      return selected;
    });
  }

  /**
   * 按 session_id 反查该会话此前实际使用的非默认模型名（优先 .sessions.json，兜底 .claude-tasks.json）。
   * 仅用于 claude_resume 省略 model 时自动继承原模型，避免回落到 Claude CLI 默认模型导致网关报错。
   */
  async function resolveSessionModel(sessionId) {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanId) return undefined;
    try {
      const sessions = await readManagedSessions(sessionsFile);
      const matchedSession = sessions.find(
        (item) =>
          item.session_id === cleanId &&
          typeof item.model === 'string' &&
          item.model.trim() &&
          item.model.trim() !== 'default'
      );
      if (matchedSession) {
        return matchedSession.model.trim();
      }
    } catch {
      // 索引文件异常时降级尝试任务记录，不阻断续跑主流程
    }
    try {
      const tasks = await readManagedTasks(tasksFile);
      const matchedTask = tasks.find(
        (item) =>
          item.session_id === cleanId &&
          typeof item.model === 'string' &&
          item.model.trim() &&
          item.model.trim() !== 'default'
      );
      if (matchedTask) {
        return matchedTask.model.trim();
      }
    } catch {
      // 忽略兜底读取失败
    }
    return undefined;
  }

  /**
   * 同步校验参数并准备 Claude CLI 执行上下文（避免异步转后台后才暴露参数错误）。
   */
  async function prepareInvocation({
    prompt,
    cwd,
    sessionId,
    model,
    effort,
    allowedTools,
    permissionMode,
    appendSystemPrompt,
    timeoutMs,
    resumed,
  }) {
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    if (!cleanPrompt) {
      throw new Error('参数错误：prompt 为必填项且不能为空。');
    }
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (resumed && !cleanSessionId) {
      throw new Error('参数错误：session_id 为必填项且不能为空。');
    }

    const normalizedEffort = normalizeEffort(effort);
    const validatedCwd = await validateWorkingDirectory(cwd);
    if (resumed) {
      const previous = await readReconciledTasks((record) => record.session_id === cleanSessionId);
      const pending = previous.find(isUnconfirmed);
      if (pending) {
        throw new Error(`无法续跑：同一会话的旧任务 ${pending.task_id} 尚未确认子进程退出。请先核对原任务状态，确认退出后再续跑。`);
      }
    }
    let resolvedModel = typeof model === 'string' && model.trim() ? model.trim() : undefined;
    if (!resolvedModel && resumed && cleanSessionId) {
      resolvedModel = await resolveSessionModel(cleanSessionId);
    }
    const effectiveTimeout =
      timeoutMs !== undefined ? timeoutMs : DEFAULT_CLAUDE_TIMEOUT_MS;

    const baseEnv = getEnv();
    const claudeBin = resolveClaudeBin(baseEnv);

    const { env, secrets, settingsOverrideJson } = buildClaudeChildEnv(baseEnv);
    const effectiveAppendPrompt =
      appendSystemPrompt && appendSystemPrompt.trim()
        ? `${appendSystemPrompt.trim()}\n\n${DEFAULT_TODO_GUIDANCE}`
        : DEFAULT_TODO_GUIDANCE;
    const args = buildClaudeCliArgs({
      sessionId: cleanSessionId || undefined,
      model: resolvedModel,
      effort: normalizedEffort,
      allowedTools,
      permissionMode,
      appendSystemPrompt: effectiveAppendPrompt,
      settingsOverrideJson,
      env: baseEnv,
    });

    return {
      cleanPrompt,
      cleanSessionId: cleanSessionId || undefined,
      normalizedEffort,
      validatedCwd,
      effectiveTimeout,
      claudeBin,
      env,
      secrets,
      args,
      modelLabel: resolvedModel || 'default',
      rawModel: resolvedModel,
      resumed: Boolean(resumed),
    };
  }

  /**
   * 执行已校验的 Claude 子进程调用、解析结构化输出与断点并持久化会话记录。
   */
  async function executePrepared(prepared, { onProgress, taskId, registerCancel, pendingCancelReason } = {}) {
    const startedAtMs = Date.now();
    const proc = pendingCancelReason !== null && pendingCancelReason !== undefined
      ? { cancelled: true, cancelReason: pendingCancelReason, terminationConfirmed: true, skippedStart: true }
      : await runProcess({
          bin: prepared.claudeBin,
          args: prepared.args,
          cwd: prepared.validatedCwd,
          env: prepared.env,
          prompt: prepared.cleanPrompt,
          timeoutMs: prepared.effectiveTimeout,
          secrets: prepared.secrets,
          onProgress,
          registerCancel,
        });

    const elapsedMs = Date.now() - startedAtMs;
    const rawStderr = typeof proc.stderr === 'string'
      ? sanitizeSecrets(proc.stderr, prepared.secrets).replace(/\s+/g, ' ').trim()
      : '';
    const stderrTail = rawStderr
      ? rawStderr.length > 300
        ? `...${rawStderr.slice(-297)}`
        : rawStderr
      : '';
    const checkpoint = proc.cancelled && stderrTail
      ? { ...(proc.checkpoint || {}), stderrTail }
      : proc.checkpoint || null;

    if (proc.cancelled && proc.terminationConfirmed !== true) {
      const error = new Error('已请求暂停，暂未确认进程树退出。');
      error.terminationUnconfirmed = true;
      error.checkpoint = checkpoint;
      error.sessionId = checkpoint?.sessionId || prepared.cleanSessionId;
      throw error;
    }

    if (proc.cancelled) {
      const pausedSessionId = checkpoint?.sessionId || prepared.cleanSessionId;
      const pauseReason = sanitizeSecrets(proc.cancelReason || '用户主动暂停任务', prepared.secrets);
      const pauseSummary = checkpoint?.activity
        ? `已暂停（停在：${checkpoint.activity}）`
        : `已暂停：${pauseReason}`;
      if (pausedSessionId) {
        await upsertManagedSession(
          {
            session_id: pausedSessionId,
            cwd: prepared.validatedCwd,
            model: prepared.modelLabel,
            updated_at: new Date().toISOString(),
            summary: buildSessionSummary(prepared.cleanPrompt, checkpoint?.lastAssistantText || pauseSummary),
            last_task_id: taskId,
            last_status: 'paused',
            last_duration_ms: elapsedMs,
          },
          sessionsFile
        );
      }
      const cpText = formatStructuredCheckpoint(checkpoint);
      const text = [
        `后台任务已暂停（${proc.skippedStart ? '子进程尚未启动' : '已确认进程树退出'}）：${pauseReason}`,
        cpText ? `\n${cpText}` : '',
        pausedSessionId
          ? `\n恢复方式：准备好继续时，使用 \`claude_resume\` 传入 \`session_id: "${pausedSessionId}"\` 即可携带原上下文无缝续跑。`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        paused: true,
        pauseReason,
        text,
        resultText: '',
        sessionId: pausedSessionId,
        model: prepared.modelLabel,
        effort: prepared.normalizedEffort,
        cwd: prepared.validatedCwd,
        durationMs: elapsedMs,
        exitCode: proc.code ?? null,
        checkpoint,
        summary: pauseSummary,
      };
    }

    if (proc.timedOut) {
      const timeoutSessionId = checkpoint?.sessionId || prepared.cleanSessionId;
      if (timeoutSessionId && proc.terminationConfirmed === true) {
        await upsertManagedSession(
          {
            session_id: timeoutSessionId,
            cwd: prepared.validatedCwd,
            model: prepared.modelLabel,
            updated_at: new Date().toISOString(),
            summary: buildSessionSummary(prepared.cleanPrompt, checkpoint?.lastAssistantText || '执行超时'),
            last_task_id: taskId,
            last_status: 'timeout',
            last_duration_ms: elapsedMs,
          },
          sessionsFile
        );
      }
      const diag = buildTimeoutDiagnostic(proc.stderr, proc.stdout, prepared.secrets, checkpoint, {
        canResume: proc.terminationConfirmed === true,
      });
      const diagSuffix = diag
        ? diag.startsWith('【结构化断点摘要】')
          ? `\n\n${diag}`
          : ` 末尾输出诊断：${diag}`
        : '';
      const err = new Error(
        `Claude CLI 执行超时（超过 ${prepared.effectiveTimeout} ms，工作目录：${prepared.validatedCwd}），${proc.terminationConfirmed === true ? '已确认进程树退出' : '暂未确认进程树退出'}。${diagSuffix}`
      );
      err.isTimeout = true;
      err.terminationUnconfirmed = proc.terminationConfirmed !== true;
      err.checkpoint = checkpoint;
      err.sessionId = timeoutSessionId;
      err.exitCode = proc.code ?? null;
      err.durationMs = elapsedMs;
      throw err;
    }

    const missingResult = proc.sawStreamEvent && !proc.parsedResult;
    const parsed = proc.parsedResult || (missingResult ? {} : parseClaudeJsonOutput(proc.stdout));
    const safeStderr = sanitizeSecrets(proc.stderr || '', prepared.secrets).trim();
    const safeResultText = sanitizeSecrets(parsed.resultText || '', prepared.secrets);
    const finalSessionId = parsed.sessionId || checkpoint?.sessionId || prepared.cleanSessionId;

    if (proc.code !== 0 || parsed.isError || missingResult) {
      const reason =
        safeResultText ||
        (missingResult && proc.code === 0 ? '流式输出缺少最终 result 事件。' : '') ||
        clipStoredResultText(safeStderr, 2000) ||
        `退出码 ${proc.code ?? '未知'}${proc.signal ? `（信号 ${proc.signal}）` : ''}`;
      const cpText = formatStructuredCheckpoint(checkpoint);
      const err = new Error(`Claude CLI 执行失败：${reason}${cpText ? `\n\n${cpText}` : ''}`);
      err.checkpoint = checkpoint;
      err.sessionId = finalSessionId;
      err.exitCode = proc.code ?? null;
      err.durationMs = parsed.durationMs ?? elapsedMs;
      err.resultText = safeResultText;
      throw err;
    }

    const durationMs = parsed.durationMs ?? elapsedMs;
    const storedResultText = clipStoredResultText(safeResultText);
    if (finalSessionId) {
      await upsertManagedSession(
        {
          session_id: finalSessionId,
          cwd: prepared.validatedCwd,
          model: prepared.modelLabel,
          updated_at: new Date().toISOString(),
          summary: buildSessionSummary(prepared.cleanPrompt, safeResultText, prepared.secrets),
          last_task_id: taskId,
          last_status: 'done',
          last_exit_code: proc.code ?? 0,
          last_duration_ms: durationMs,
          ...(parsed.costUsd !== undefined ? { last_cost_usd: parsed.costUsd } : {}),
          ...(storedResultText ? { last_result_text: storedResultText } : {}),
        },
        sessionsFile
      );
    }

    return {
      text: formatClaudeExecutionOutput({
        resultText: safeResultText,
        sessionId: finalSessionId,
        model: prepared.rawModel,
        effort: prepared.normalizedEffort,
        cwd: prepared.validatedCwd,
        durationMs,
        costUsd: parsed.costUsd,
        resumed: prepared.resumed,
      }),
      resultText: safeResultText,
      sessionId: finalSessionId,
      model: prepared.modelLabel,
      effort: prepared.normalizedEffort,
      cwd: prepared.validatedCwd,
      durationMs,
      costUsd: parsed.costUsd,
      exitCode: proc.code ?? 0,
      checkpoint,
      summary: buildSessionSummary(prepared.cleanPrompt, safeResultText, prepared.secrets),
    };
  }

  /**
   * 内部共用执行逻辑（同步阻塞至完成，供直接调用 run/resume 使用）。
   */
  async function invokeClaude(params) {
    const prepared = await prepareInvocation(params);
    return executePrepared(prepared, { onProgress: params.onProgress });
  }

  /**
   * 启动受托管的后台可执行任务，支持在 waitMs 内同步返回、超期后平滑转后台不报错不断线。
   */
  async function startTask({
    waitMs = DEFAULT_WAIT_MS,
    roleName,
    memberId,
    boardTaskId,
    onProgress,
    onComplete,
    ...params
  } = {}) {
    if (shuttingDown) throw new Error('MCP 服务正在关闭，无法启动任务。');
    const prepared = await prepareInvocation(params);
    if (shuttingDown) throw new Error('MCP 服务正在关闭，无法启动任务。');
    const taskId = `ctask_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const startedAtIso = new Date().toISOString();

    const record = {
      task_id: taskId,
      status: 'running',
      owner_pid: process.pid,
      board_task_id: boardTaskId,
      resumed: prepared.resumed,
      cwd: prepared.validatedCwd,
      model: prepared.modelLabel,
      effort: prepared.normalizedEffort,
      role_name: typeof roleName === 'string' && roleName.trim() ? roleName.trim() : undefined,
      member_id: typeof memberId === 'string' && memberId.trim() ? memberId.trim() : undefined,
      session_id: prepared.cleanSessionId,
      timeout_ms: prepared.effectiveTimeout,
      started_at: startedAtIso,
      updated_at: startedAtIso,
      activity: '正在启动任务...',
      recent_tools: [],
      touched_files: [],
      last_assistant_text: '',
    };

    const entry = {
      record,
      settled: false,
      outcome: null,
      promise: null,
      cancelFn: null,
      retryStop: null,
      retryPromise: null,
      onComplete,
      pendingCancelReason: null,
    };
    managedTasks.set(taskId, entry);
    const initialSave = upsertManagedTask({ ...record }, tasksFile);
    let lastProgressAttempt = Date.now();
    let progressTimer;
    let progressWrite;
    let dirtyProgress = false;
    let urgentProgress = false;
    let captureProgress = true;
    let capturedSession = Boolean(record.session_id);
    const flushProgress = () => {
      clearTimeout(progressTimer);
      progressTimer = undefined;
      if (!captureProgress || !dirtyProgress || progressWrite) return;
      const wait = 3000 - (Date.now() - lastProgressAttempt);
      if (!urgentProgress && wait > 0) {
        progressTimer = setTimeout(flushProgress, wait).unref();
        return;
      }
      dirtyProgress = false;
      urgentProgress = false;
      lastProgressAttempt = Date.now();
      progressWrite = upsertManagedTask({ ...record }, tasksFile).catch(() => {
        // Preserve the latest snapshot and retry even if the CLI sends no more output.
        dirtyProgress = true;
        lastProgressAttempt = Date.now();
      }).finally(() => {
        progressWrite = undefined;
        flushProgress();
      });
    };
    const handleProgress = (progress) => {
      if (!captureProgress) return;
      record.updated_at = new Date().toISOString();
      const firstSession = Boolean(progress?.sessionId && !capturedSession);
      if (progress?.sessionId) {
        record.session_id = progress.sessionId;
        capturedSession = true;
      }
      if (progress?.activity) record.activity = sanitizeSecrets(progress.activity, prepared.secrets);
      if (Array.isArray(progress?.recentTools)) record.recent_tools = progress.recentTools.map((tool) =>
        sanitizeSecrets(tool, prepared.secrets).replace(/^(Bash|PowerShell|Shell):.*$/i, '$1'));
      if (Array.isArray(progress?.touchedFiles)) record.touched_files = progress.touchedFiles.map((file) => sanitizeSecrets(file, prepared.secrets));
      if (progress?.lastAssistantText) record.last_assistant_text = sanitizeSecrets(progress.lastAssistantText, prepared.secrets);
      dirtyProgress = true;
      urgentProgress ||= firstSession;
      flushProgress();
      return onProgress?.(progress);
    };

    const runPromise = (async () => {
      let result;
      let error;
      try {
        await initialSave;
        result = await executePrepared(prepared, {
          onProgress: handleProgress,
          taskId,
          pendingCancelReason: entry.pendingCancelReason,
          registerCancel: (fn, childPid, retryStop) => {
            entry.cancelFn = fn;
            entry.retryStop = retryStop;
            if (Number.isInteger(childPid) && childPid > 0) {
              record.child_pid = childPid;
              dirtyProgress = true;
              urgentProgress = true;
              flushProgress();
            }
            if (entry.pendingCancelReason !== null) fn(entry.pendingCancelReason);
          },
        });
      } catch (err) {
        error = err;
      }
      captureProgress = false;
      clearTimeout(progressTimer);
      const finishedAt = new Date().toISOString();
      record.status = error?.terminationUnconfirmed ? 'unconfirmed'
        : error?.isTimeout ? 'timeout' : error ? 'error' : result.paused ? 'paused' : 'done';
      record.updated_at = finishedAt;
      if (record.status === 'unconfirmed') record.termination_unconfirmed = true;
      else record.finished_at = finishedAt;
      record.session_id = result?.sessionId || error?.sessionId || record.session_id;
      record.exit_code = result?.exitCode ?? error?.exitCode ?? null;
      record.duration_ms = result?.durationMs ?? error?.durationMs ?? Date.now() - Date.parse(startedAtIso);
      record.checkpoint = result?.checkpoint || error?.checkpoint || checkpointFromRecord(record);
      if (result?.paused) record.pause_reason = result.pauseReason;
      if (result?.costUsd !== undefined) record.cost_usd = result.costUsd;
      if (result?.resultText || error?.resultText) record.result_text = clipStoredResultText(result?.resultText || error.resultText);
      if (error) record.error_message = clipStoredResultText(sanitizeSecrets(error.message || String(error), prepared.secrets), 4000);
      entry.cancelFn = null;
      if (record.status !== 'unconfirmed') entry.retryStop = null;
      try {
        await persistFinalRecord(record);
      } catch (err) {
        record.persistence_error = `任务状态落盘失败：${sanitizeSecrets(err.message || String(err), prepared.secrets)}`;
        if (!error) error = new Error(record.persistence_error);
      }
      const outcome = { ok: !error, paused: Boolean(result?.paused), taskId, result, error, record: { ...record } };
      entry.settled = true;
      entry.outcome = outcome;
      await notifyComplete(entry, outcome);
      return outcome;
    })();

    entry.promise = runPromise;
    void runPromise.then(() => {
      const settledEntries = [...managedTasks].filter(([, item]) =>
        item.settled && item.record.status !== 'unconfirmed' && !item.record.persistence_error);
      for (const [id] of settledEntries.slice(0, Math.max(0, settledEntries.length - MAX_STORED_TASKS))) {
        managedTasks.delete(id);
      }
    });
    await initialSave;

    const effectiveWaitMs = typeof waitMs === 'number' && waitMs >= 0 ? waitMs : DEFAULT_WAIT_MS;
    if (effectiveWaitMs === 0) {
      return {
        completed: false,
        taskId,
        record: { ...record },
        text: formatRunningTaskOutput(record, { switchedToBackground: true, tasksFile }),
      };
    }

    let timer = null;
    const waitResult = await Promise.race([
      runPromise.then((outcome) => ({ kind: 'settled', outcome })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'wait_elapsed' }), effectiveWaitMs);
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }

    if (waitResult.kind === 'settled') {
      const { outcome } = waitResult;
      if (outcome.ok) {
        return {
          completed: true,
          ok: true,
          paused: Boolean(outcome.paused),
          taskId,
          result: outcome.result,
          record: outcome.record,
        };
      }
      throw outcome.error;
    }

    return {
      completed: false,
      taskId,
      record: { ...record },
      text: formatRunningTaskOutput(record, { switchedToBackground: true, tasksFile }),
    };
  }

  async function waitForStops(stops, waitMs) {
    if (!stops.length) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(stops),
        new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function shutdown() {
    shuttingDown = true;
    const targets = [...managedTasks.values()].filter((entry) => !entry.settled || entry.record.status === 'unconfirmed');
    const reason = 'MCP 服务正在关闭';
    await waitForStops(targets.map((entry) => requestTaskStop(entry, reason)), 4000);
    const retries = targets.filter((entry) => entry.settled && entry.record.status === 'unconfirmed' && entry.retryStop);
    await waitForStops(retries.map((entry) => requestTaskStop(entry, reason)), 3500);
    return targets.filter((entry) => !entry.settled || entry.record.status === 'unconfirmed' || entry.record.persistence_error).length;
  }

  function requestTaskStop(entry, reason) {
    const { record } = entry;
    if (record.status !== 'unconfirmed') {
      if (record.status === 'running') {
        entry.pendingCancelReason = reason;
        entry.cancelFn?.(reason);
      }
      return entry.promise;
    }
    if (!entry.retryStop) return entry.promise;
    entry.retryPromise ||= (async () => {
      await entry.promise;
      if (!await entry.retryStop()) return;
      entry.retryStop = () => true;
      const updated = {
        ...record,
        status: 'paused',
        pause_reason: sanitizeSecrets(reason, readAuthEnvEntries(getEnv()).map(([, value]) => value)),
        finished_at: new Date().toISOString(),
      };
      updated.updated_at = updated.finished_at;
      delete updated.termination_unconfirmed;
      delete updated.error_message;
      delete updated.persistence_error;
      await persistFinalRecord(updated);
      Object.assign(record, updated);
      delete record.termination_unconfirmed;
      delete record.error_message;
      delete record.persistence_error;
      entry.retryStop = null;
      const result = {
        paused: true, sessionId: record.session_id, cwd: record.cwd, model: record.model,
        summary: '已确认进程树退出', text: formatFinishedTaskOutput(record),
      };
      entry.outcome = { ok: true, paused: true, taskId: record.task_id, result, record: { ...record } };
      await notifyComplete(entry, entry.outcome);
    })().catch((err) => {
      record.persistence_error = `暂停记录未能更新：${sanitizeSecrets(err.message || String(err), readAuthEnvEntries(getEnv()).map(([, value]) => value))}`;
    }).finally(() => { entry.retryPromise = null; });
    return entry.retryPromise;
  }

  /**
   * 主动暂停（安全终止进程树）指定或当前项目全部运行中的后台 Claude 任务，保留 session_id 与结构化断点以便随时续跑。
   */
  async function cancelTasks({
    taskId,
    boardTaskIds,
    sessionId,
    cwd,
    roleName,
    memberId,
    all = false,
    reason = '用户主动暂停任务',
  } = {}) {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    const cleanCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : '';
    const cleanRole = typeof roleName === 'string' ? roleName.trim() : '';
    const cleanMemberId = typeof memberId === 'string' ? memberId.trim() : '';
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : '用户主动暂停任务';

    if (!cleanTaskId && !cleanSessionId && !cleanRole && !cleanMemberId && !all) {
      throw new Error('参数错误：暂停任务需至少提供 task_id、session_id、role_name、member_id 之一，或设置 all: true。');
    }

    const boardIds = boardTaskIds ? new Set(boardTaskIds) : null;
    const matches = (record) =>
      (!boardIds || boardIds.has(record.board_task_id)) &&
      (!cleanTaskId || record.task_id === cleanTaskId || record.board_task_id === cleanTaskId) &&
      (!cleanSessionId || record.session_id === cleanSessionId) &&
      (!cleanCwd || isSameCwd(record.cwd, cleanCwd)) &&
      (cleanMemberId ? record.member_id === cleanMemberId : !cleanRole || record.role_name === cleanRole);
    const targets = [...managedTasks.values()].filter((entry) =>
      (!entry.settled || entry.record.status === 'unconfirmed') && matches(entry.record));
    const targetIds = new Set(targets.map((entry) => entry.record.task_id));
    const stops = targets.map((entry) => requestTaskStop(entry, cleanReason));
    const otherRecords = await readReconciledTasks((record) =>
      !targetIds.has(record.task_id) && matches(record) &&
      (isUnconfirmed(record) || (record.status === 'running' && isPidAlive(record.owner_pid)) ||
        (cleanTaskId && record.status !== 'running')));

    // 等待被叫停的进程树干净退出并落盘断点（最多等 3.5 秒）
    await waitForStops(stops, 3500);

    const cancelledCount = targets.filter((entry) =>
      entry.settled && entry.record.status === 'paused' && !entry.record.persistence_error).length;
    const tasks = [...targets.map(({ record, settled }) => ({
      ...record,
      ...(!settled ? { termination_unconfirmed: true } : {}),
    })), ...otherRecords];
    const unconfirmedCount = tasks.filter((record) => record.status === 'running' ||
      isUnconfirmed(record) || record.persistence_error).length;
    const alreadyFinishedCount = tasks.length - cancelledCount - unconfirmedCount;
    const lines = tasks.length
      ? [`后台暂停结果：已暂停 ${cancelledCount} 个，已结束 ${alreadyFinishedCount} 个，未确认退出 ${unconfirmedCount} 个。`]
      : ['当前没有匹配条件且正在运行中的后台 Claude 任务。'];
    for (const rec of tasks) {
      const parts = [
        rec.task_id,
        rec.role_name ? `成员: ${rec.role_name}` : null,
        rec.model ? `模型: ${rec.model}` : null,
        `状态: ${rec.status}`,
        rec.session_id ? `session_id: ${rec.session_id}` : null,
        rec.activity ? `暂停前阶段: ${rec.activity}` : null,
      ].filter(Boolean);
      lines.push(`- ${parts.join(' | ')}`);
      const cp = formatStructuredCheckpoint(rec.checkpoint || checkpointFromRecord(rec), {
        canResume: rec.status === 'paused' && !rec.termination_unconfirmed && !rec.persistence_error,
      });
      if (rec.persistence_error) lines.push(rec.persistence_error);
      if (cp) {
        lines.push(cp);
      }
    }
    if (cancelledCount) lines.push('\n确认暂停后，可用对应 `session_id` 调用 `claude_resume` 续跑。');

    return { cancelledCount, alreadyFinishedCount, unconfirmedCount, tasks, text: lines.join('\n') };
  }

  /**
   * 按 task_id 或 session_id 查询后台任务实时状态或完整最终回复；支持可选 waitMs 短等待。
   */
  async function getTaskStatus({ taskId, sessionId, waitMs = 0 } = {}) {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanTaskId && !cleanSessionId) {
      throw new Error('参数错误：task_id 与 session_id 至少需要提供一个。');
    }

    let entry = cleanTaskId ? managedTasks.get(cleanTaskId) || null : null;
    if (!entry && cleanSessionId) {
      for (const candidate of managedTasks.values()) {
        if (candidate.record.session_id === cleanSessionId) {
          if (
            !entry ||
            Date.parse(candidate.record.started_at || '') >= Date.parse(entry.record.started_at || '')
          ) {
            entry = candidate;
          }
        }
      }
    }

    if (entry && !entry.settled && waitMs > 0) {
      let timer = null;
      await Promise.race([
        entry.promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      if (timer) {
        clearTimeout(timer);
      }
    }

    if (entry) {
      const snapshot = { ...entry.record };
      return {
        found: true,
        record: snapshot,
        text:
          snapshot.status === 'running'
            ? formatRunningTaskOutput(snapshot, { switchedToBackground: false, tasksFile })
            : formatFinishedTaskOutput({ ...snapshot, result_text: entry.outcome?.result?.resultText || snapshot.result_text }),
      };
    }

    // 回退到磁盘持久化任务表（支持跨重启查历史任务完整回复）
    let [stored] = await readReconciledTasks((record) => cleanTaskId
      ? record.task_id === cleanTaskId : record.session_id === cleanSessionId);

    if (stored) {
      if (stored.status === 'running') {
        if (isPidAlive(stored.owner_pid)) {
          return { found: true, record: stored, text: formatRunningTaskOutput(stored, { tasksFile }) };
        }
        const unconfirmed = Boolean(stored.child_pid || stored.termination_unconfirmed);
        stored = {
          ...stored,
          status: unconfirmed ? 'unconfirmed' : 'error',
          ...(unconfirmed ? { termination_unconfirmed: true } : {}),
          checkpoint: stored.checkpoint || checkpointFromRecord(stored),
          error_message: unconfirmed
            ? '原 MCP 进程已退出，暂未确认子进程树退出。请先核对进程状态。'
            : '原后台任务的 MCP 进程已退出，请核对进程状态和最后断点。',
        };
      }
      return {
        found: true,
        record: stored,
        text: formatFinishedTaskOutput(stored),
      };
    }

    // 若仅提供 session_id，再兜底查询 .sessions.json 的末次完整回复
    if (cleanSessionId) {
      const sessions = await readManagedSessions(sessionsFile);
      const sess = sessions.find((s) => s.session_id === cleanSessionId);
      if (sess) {
        const fallbackRecord = {
          task_id: sess.last_task_id || `session:${sess.session_id}`,
          status: sess.last_status || 'done',
          resumed: true,
          cwd: sess.cwd,
          model: sess.model,
          session_id: sess.session_id,
          duration_ms: sess.last_duration_ms,
          cost_usd: sess.last_cost_usd,
          exit_code: sess.last_exit_code,
          result_text: sess.last_result_text || sess.summary || '',
        };
        return {
          found: true,
          record: fallbackRecord,
          text: formatFinishedTaskOutput(fallbackRecord),
        };
      }
    }

    return {
      found: false,
      record: null,
      text: cleanTaskId
        ? `未找到 task_id 为 "${cleanTaskId}" 的任务记录。`
        : `未找到 session_id 为 "${cleanSessionId}" 的任务记录。`,
    };
  }

  /**
   * 启动新的无头 Claude 会话。
   */
  async function run(params) {
    return invokeClaude({ ...params, resumed: false });
  }

  /**
   * 按 session_id 续跑既有 Claude 会话。
   */
  async function resume(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) {
      throw new Error('参数错误：session_id 为必填项且不能为空。');
    }
    return invokeClaude({ ...params, sessionId, resumed: true });
  }

  /**
   * 列出已托管的 Claude 会话（支持按 cwd / session_id 过滤及拉取完整末次回复）。
   */
  async function listSessions({ cwd, sessionId, includeLastResult = false } = {}) {
    const sessions = await readManagedSessions(sessionsFile);
    let filtered = sessions;
    let normalizedFilter = '';
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';

    if (cwd !== undefined && String(cwd).trim() !== '') {
      normalizedFilter = path.resolve(String(cwd).trim());
      filtered = filtered.filter((item) => isSameCwd(item.cwd, normalizedFilter));
    }
    if (cleanSessionId) {
      filtered = filtered.filter((item) => item.session_id === cleanSessionId);
    }

    if (filtered.length === 0) {
      if (cleanSessionId) {
        return `未找到 session_id 为 ${cleanSessionId} 的托管 Claude 会话记录。`;
      }
      return normalizedFilter
        ? `工作目录 ${normalizedFilter} 下暂无已托管的 Claude 会话记录。`
        : '当前暂无已托管的 Claude 会话记录。';
    }

    const lines = [
      cleanSessionId
        ? `托管 Claude 会话详情（${cleanSessionId}）：`
        : normalizedFilter
          ? `工作目录 ${normalizedFilter} 下的托管 Claude 会话（共 ${filtered.length} 条）：`
          : `已托管的 Claude 会话（共 ${filtered.length} 条）：`,
    ];
    for (const item of filtered) {
      const extraMeta = [];
      if (item.last_status) extraMeta.push(`末次状态: ${item.last_status}`);
      if (item.last_duration_ms !== undefined) extraMeta.push(`耗时: ${item.last_duration_ms} ms`);
      if (item.last_cost_usd !== undefined) extraMeta.push(`费用: $${item.last_cost_usd}`);
      if (item.last_task_id) extraMeta.push(`task_id: ${item.last_task_id}`);
      const metaSuffix = extraMeta.length > 0 ? ` | ${extraMeta.join(' | ')}` : '';
      lines.push(
        `- ${item.session_id} | 模型: ${item.model || 'default'} | 目录: ${item.cwd} | 更新: ${item.updated_at}${metaSuffix}${item.summary ? ` | 摘要: ${item.summary}` : ''}`
      );
      if (includeLastResult || cleanSessionId) {
        const fullText = item.last_result_text || item.summary || '（暂无完整回复记录）';
        lines.push(`  【末次完整回复】\n${fullText}`);
      }
    }
    return lines.join('\n');
  }

  return {
    run,
    resume,
    startTask,
    getTaskStatus,
    cancelTasks,
    shutdown,
    listSessions,
    resolveSessionModel,
    sessionsFile,
    tasksFile,
  };
}
