/**
 * Antigravity 主控（Coordinator）真实运行态只读监测模块（零第三方依赖）。
 *
 * 原理：
 * - 只读读取 Antigravity 文档化对话日志 `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 *   的末尾 64 KB（按 mtimeMs + size 做文件指纹缓存，文件未变更零重复解析）。
 * - 精准判定当前主控会话处于 `working`（收到 USER_INPUT、正在思考或执行工具）还是 `idle`（已输出最终回复且无未决 tool_calls）。
 * - 实时提取主控本轮最新的中文 `update_focus` 焦点或当前工具动作，用于面板展示。
 * - 支持显式绑定 `conversation_id`，也支持在未显式传参时，通过结构化匹配 `call_mcp_tool`（magpie-bridge + cwd）自动发现并绑定对应项目的最新主控会话。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSameCwd, truncateText } from './swarm-store.mjs';

/** 单次尾读最大字节数（64 KB，足以覆盖当前轮次全部事件，避免大文件撑爆内存） */
const TAIL_READ_BYTES = 64 * 1024;
/** 扫描自动发现的冷却时间（毫秒），防止 1.5s 轮询频繁扫目录 */
const DISCOVERY_COOLDOWN_MS = 4000;
/** 扫描自动发现最多检查最近修改的会话数 */
const MAX_DISCOVERY_CANDIDATES = 12;
/** 若日志末尾停在非结束态但超过该时长无任何写入，则视为异常中断自动回落为 idle（6 分钟） */
const STALE_WORKING_MS = 6 * 60 * 1000;
/** 仅认作 magpie 协同主控调用的 MCP 工具名集合 */
const MAGPIE_COORDINATOR_TOOLS = new Set([
  'magpie_swarm_plan',
  'magpie_swarm_board',
  'claude_run',
  'claude_resume',
  'claude_task_status',
  'claude_list_sessions',
  'magpie_ask',
  'magpie_review_files',
]);

/**
 * 解析 Antigravity brain 根目录。
 */
export function resolveAntigravityBrainDir(env = process.env) {
  if (typeof env?.MAGPIE_ANTIGRAVITY_BRAIN_DIR === 'string' && env.MAGPIE_ANTIGRAVITY_BRAIN_DIR.trim()) {
    return path.resolve(env.MAGPIE_ANTIGRAVITY_BRAIN_DIR.trim());
  }
  if (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    return path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim()), 'brain');
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

/**
 * 解包 transcript.jsonl 中带外层双引号的 JSON 字符串字段。
 */
function unwrapJsonField(raw) {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * 仅读取文件最后 maxBytes 字节，返回完整行数组（若从文件中间截断，自动丢弃残缺首行）。
 */
async function readTailLines(filePath, maxBytes = TAIL_READ_BYTES) {
  const fh = await fs.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    if (stat.size === 0) {
      return { lines: [], stat };
    }
    const readLen = Math.min(stat.size, maxBytes);
    const startPos = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, startPos);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const rawLines = text.split(/\r?\n/);
    // 若非从文件头开始读，第一行大概率从中间截断，丢弃之
    if (startPos > 0 && rawLines.length > 0) {
      rawLines.shift();
    }
    const lines = rawLines.filter((l) => l.trim().startsWith('{'));
    return { lines, stat };
  } finally {
    await fh.close();
  }
}

/**
 * 将主控最近一次工具调用转为精简可读的中文活动文案。
 */
function describeCoordinatorToolCall(tc, redact) {
  if (!tc || typeof tc !== 'object') return '';
  const name = String(tc.name || '').trim();
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};

  if (name === 'update_focus') {
    const focus = unwrapJsonField(args.focus);
    return typeof focus === 'string' && focus.trim() ? truncateText(redact(focus), 56) : '';
  }
  if (name === 'call_mcp_tool') {
    const toolName = String(unwrapJsonField(args.ToolName) || '').trim();
    if (toolName === 'claude_run') return '正在派发新任务给成员...';
    if (toolName === 'claude_resume') return '正在向成员续跑派工...';
    if (toolName === 'claude_task_status') return '正在检查后台任务进展...';
    if (toolName === 'magpie_swarm_plan') return '正在更新协同计划...';
    if (toolName === 'magpie_swarm_board') return '正在查看调度看板...';
    if (toolName === 'magpie_ask' || toolName === 'magpie_review_files') return '正在委派评审/分析任务...';
    if (toolName) return `正在调用外部工具（${truncateText(redact(toolName), 28)}）...`;
  }
  if (name === 'read_file') return '正在查阅关键材料...';
  if (name === 'write_file' || name === 'edit_file') return '正在整理文档或配置...';
  if (name === 'run_command') {
    const summary = unwrapJsonField(args.toolSummary);
    if (typeof summary === 'string' && summary.trim()) {
      return `正在执行：${truncateText(redact(summary), 40)}`;
    }
    return '正在运行检查命令...';
  }
  if (name === 'search_web') return '正在检索外部资料...';
  if (name === 'invoke_subagent' || name === 'send_message') return '正在协调子代理执行...';
  if (name === 'schedule') return '正在安排定时提醒...';
  return '';
}

/**
 * 解析 transcript 末尾事件列表，判断主控当前处于 working 还是 idle，并提取本轮中文活动文案。
 * @param {Array<object>} events
 * @param {{ fileMtimeMs: number, nowMs?: number, staleMs?: number }} ctx
 */
export function analyzeTranscriptEvents(
  events,
  { fileMtimeMs, nowMs = Date.now(), staleMs = STALE_WORKING_MS, redact = (text) => text } = {}
) {
  if (!Array.isArray(events) || events.length === 0) {
    return null;
  }

  const last = events[events.length - 1];
  const lastType = String(last.type || '').toUpperCase();
  const lastStatus = String(last.status || '').toUpperCase();
  const lastToolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
  const lastCreatedAt = typeof last.created_at === 'string' ? last.created_at : '';
  const lastTs = Date.parse(lastCreatedAt) || fileMtimeMs || nowMs;
  const ageMs = Math.max(0, nowMs - Math.max(lastTs, fileMtimeMs || 0));

  // 判定是否处于运行中（working）：
  // 1. 最后一条是无 tool_calls 的 DONE PLANNER_RESPONSE -> 本轮已结束，处于 idle
  // 2. 遇到明确的取消/失败/错误终止态 -> idle
  // 3. 其他情况（USER_INPUT、带 tool_calls 的 PLANNER_RESPONSE、工具返回 GENERIC 等）且文件近期有活跃写入 -> working
  let isWorking = false;
  if (
    lastStatus.includes('CANCEL') ||
    lastStatus.includes('ERROR') ||
    lastStatus.includes('FAIL') ||
    lastStatus.includes('ABORT')
  ) {
    isWorking = false;
  } else if (lastType === 'PLANNER_RESPONSE' && lastToolCalls.length === 0 && lastStatus === 'DONE') {
    isWorking = false;
  } else if (ageMs <= staleMs) {
    isWorking = true;
  }

  // 从本轮起点（最近一条 USER_INPUT 之后）向后提取最新的 focus / 工具动作
  let turnStartIdx = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (String(events[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      turnStartIdx = i;
      break;
    }
  }

  let latestFocus = '';
  let latestToolActivity = '';
  let lastActiveAt = lastCreatedAt || (fileMtimeMs ? new Date(fileMtimeMs).toISOString() : '');

  for (let i = turnStartIdx; i < events.length; i += 1) {
    const ev = events[i];
    if (typeof ev?.created_at === 'string' && ev.created_at) {
      lastActiveAt = ev.created_at;
    }
    const calls = Array.isArray(ev?.tool_calls) ? ev.tool_calls : [];
    for (const tc of calls) {
      if (tc?.name === 'update_focus') {
        const text = describeCoordinatorToolCall(tc, redact);
        if (text) latestFocus = text;
      } else {
        const desc = describeCoordinatorToolCall(tc, redact);
        if (desc) latestToolActivity = desc;
      }
    }
  }

  let activity = '';
  if (isWorking) {
    if (latestFocus) {
      activity = latestFocus;
    } else if (lastType === 'USER_INPUT') {
      activity = '正在分析用户需求...';
    } else if (latestToolActivity) {
      activity = latestToolActivity;
    } else {
      activity = '正在思考与协调调度...';
    }
  }

  return {
    status: isWorking ? 'working' : 'idle',
    activity,
    lastActiveAt,
  };
}

/**
 * 从解析后的事件列表中检查是否调用过属于目标项目 cwd 的 magpie-bridge MCP 工具。
 */
export function matchMagpieProjectFromEvents(events, targetCwd) {
  if (!Array.isArray(events) || events.length === 0 || !targetCwd) {
    return false;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const calls = Array.isArray(events[i]?.tool_calls) ? events[i].tool_calls : [];
    for (const tc of calls) {
      if (tc?.name !== 'call_mcp_tool') continue;
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
      const serverName = String(unwrapJsonField(args.ServerName) || '').toLowerCase();
      const toolName = String(unwrapJsonField(args.ToolName) || '').trim();
      if (!serverName.includes('magpie-bridge') && !MAGPIE_COORDINATOR_TOOLS.has(toolName)) {
        continue;
      }
      if (!MAGPIE_COORDINATOR_TOOLS.has(toolName)) {
        continue;
      }
      const toolArgs = unwrapJsonField(args.Arguments);
      if (toolArgs && typeof toolArgs === 'object') {
        if (typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() && isSameCwd(toolArgs.cwd, targetCwd)) {
          return true;
        }
        if (Array.isArray(toolArgs.file_paths)) {
          for (const fp of toolArgs.file_paths) {
            if (typeof fp === 'string' && fp.trim()) {
              const resolvedFp = path.resolve(fp.trim());
              const resolvedTarget = path.resolve(targetCwd);
              if (
                isSameCwd(resolvedFp, resolvedTarget) ||
                resolvedFp.toLowerCase().startsWith(`${resolvedTarget.toLowerCase()}${path.sep}`)
              ) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * 创建主控状态监测器实例（可注入 brainDir 与 nowFn 便于单元测试）。
 */
export function createCoordinatorMonitor(options = {}) {
  const brainDir = options.brainDir || resolveAntigravityBrainDir(options.env || process.env);
  const nowFn = options.nowFn || (() => Date.now());
  const staleMs = typeof options.staleMs === 'number' ? options.staleMs : STALE_WORKING_MS;

  /** @type {Map<string, { mtimeMs: number, size: number, events: Array<object> }>} */
  const fileCache = new Map();
  /** @type {Map<string, { conversationId: string, discoveredAt: number }>} */
  const projectDiscoveryCache = new Map();

  function getTranscriptPath(conversationId) {
    const clean = String(conversationId || '').trim();
    if (!clean || /[\\/]/.test(clean) || clean.includes('..')) {
      return '';
    }
    return path.join(brainDir, clean, '.system_generated', 'logs', 'transcript.jsonl');
  }

  async function readEventsCached(conversationId) {
    const filePath = getTranscriptPath(conversationId);
    if (!filePath) return null;
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return null;
    }
    const cached = fileCache.get(conversationId);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached;
    }
    try {
      const { lines, stat: freshStat } = await readTailLines(filePath);
      const events = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') {
            events.push(parsed);
          }
        } catch {
          // 忽略单行解析异常
        }
      }
      const entry = {
        mtimeMs: freshStat.mtimeMs,
        size: freshStat.size,
        events,
      };
      fileCache.set(conversationId, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * 为指定项目 cwd 自动发现最近调用过 magpie-bridge 的主控会话 ID（带冷却缓存）。
   */
  async function discoverConversationIdForProject(cwd, { force = false } = {}) {
    if (!cwd || !String(cwd).trim()) return '';
    const cacheKey = path.resolve(String(cwd).trim()).toLowerCase();
    const now = nowFn();
    const cached = projectDiscoveryCache.get(cacheKey);
    if (!force && cached && cached.conversationId && now - cached.discoveredAt < DISCOVERY_COOLDOWN_MS) {
      return cached.conversationId;
    }

    let entries;
    try {
      entries = await fs.readdir(brainDir, { withFileTypes: true });
    } catch {
      return cached?.conversationId || '';
    }

    const candidates = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const cid = dirent.name;
      const tPath = getTranscriptPath(cid);
      if (!tPath) continue;
      try {
        const st = await fs.stat(tPath);
        candidates.push({ cid, mtimeMs: st.mtimeMs });
      } catch {
        // 无 transcript.jsonl 跳过
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const top = candidates.slice(0, MAX_DISCOVERY_CANDIDATES);

    let matchedCid = '';
    for (const cand of top) {
      const data = await readEventsCached(cand.cid);
      if (data && matchMagpieProjectFromEvents(data.events, cwd)) {
        matchedCid = cand.cid;
        break;
      }
    }

    projectDiscoveryCache.set(cacheKey, {
      conversationId: matchedCid,
      discoveredAt: now,
    });
    return matchedCid;
  }

  /**
   * 读取指定项目仓的主控实时运行状态（优先使用已绑定的 conversationId；
   * 若未绑定或同项目已有更新的活跃主控会话接手，则自动切换到最新会话）。
   */
  async function probeCoordinatorState({ cwd, conversationId, hasWorkingWorkers = false, redact } = {}) {
    let cid = typeof conversationId === 'string' ? conversationId.trim() : '';
    let discovered = false;

    if (cwd) {
      const autoCid = await discoverConversationIdForProject(cwd);
      if (!cid && autoCid) {
        cid = autoCid;
        discovered = true;
      } else if (cid && autoCid && autoCid !== cid) {
        // 若同项目出现了更新且调用过 magpie-bridge 的主控会话，自动切换到更新的那一个
        const boundData = await readEventsCached(cid);
        const autoData = await readEventsCached(autoCid);
        if (autoData && (!boundData || autoData.mtimeMs > boundData.mtimeMs)) {
          cid = autoCid;
          discovered = true;
        }
      }
    }

    if (!cid) {
      return null;
    }

    const data = await readEventsCached(cid);
    if (!data || data.events.length === 0) {
      return null;
    }

    // 若项目有正在运行中的子成员，放宽防卡死阈值为 10 分钟（避免同步等长工具时误判）
    const effectiveStaleMs = hasWorkingWorkers ? Math.max(staleMs, 10 * 60 * 1000) : staleMs;
    const state = analyzeTranscriptEvents(data.events, {
      fileMtimeMs: data.mtimeMs,
      nowMs: nowFn(),
      staleMs: effectiveStaleMs,
      redact,
    });
    if (!state) {
      return null;
    }

    return {
      conversationId: cid,
      discovered,
      ...state,
    };
  }

  return {
    brainDir,
    discoverConversationIdForProject,
    probeCoordinatorState,
  };
}
