#!/usr/bin/env node
/**
 * Magpie 后台任务零 Token 哨兵等待脚本（零第三方依赖）。
 *
 * 用途：
 * - 供 Antigravity 主控通过 `run_command`（WaitMsBeforeAsync: 500）挂入原生后台任务后立即结束本轮回合进入真正休眠（0 模型调用、0 Token 消耗）。
 * - 每隔固定间隔本地只读轮询 `.claude-tasks.json`，默认采用事件驱动流水线模式（任一指定 `task_id` 进入终态即 2 秒内唤醒，对齐原生 Swarm `swarm_wait`；传 `--all` 可切换为全员等齐）。
 * - 唤醒时自动列出仍处于 `running` 的任务并拼好下一轮可直接执行的续等命令，防止误带已完成 `task_id` 造成秒醒循环。
 *
 * 用法：
 *   node scripts/wait-tasks.mjs <task_id1> [task_id2 ...] [--all] [--any] [--store <path>] [--interval <ms>] [--timeout <ms>] [--missing-grace <ms>]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_STORE_PATH = path.resolve(__dirname, '../.claude-tasks.json');
const DEFAULT_INTERVAL_MS = 2000;
const MIN_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 1860000; // 31 分钟兜底（略高于 30 分钟任务上限）
const DEFAULT_MISSING_GRACE_MS = 10000; // 刚派发落盘宽限期 10 秒

/**
 * 解析命令行参数。
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const taskIds = [];
  // 默认事件驱动（任一完成即唤醒，对齐原生 Swarm）；传 --all 时切换为全员等齐
  let waitAny = true;
  let storePath = DEFAULT_STORE_PATH;
  let intervalMs = DEFAULT_INTERVAL_MS;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let missingGraceMs = DEFAULT_MISSING_GRACE_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--any') {
      waitAny = true;
      continue;
    }
    if (arg === '--all') {
      waitAny = false;
      continue;
    }
    if (arg === '--store' && argv[i + 1]) {
      storePath = path.resolve(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--interval' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n >= MIN_INTERVAL_MS) {
        intervalMs = Math.floor(n);
      }
      i += 1;
      continue;
    }
    if (arg === '--timeout' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n > 0) {
        timeoutMs = Math.floor(n);
      }
      i += 1;
      continue;
    }
    if (arg === '--missing-grace' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n >= 0) {
        missingGraceMs = Math.floor(n);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    const clean = arg.trim();
    if (clean && !taskIds.includes(clean)) {
      taskIds.push(clean);
    }
  }

  return {
    taskIds,
    waitAny,
    storePath,
    intervalMs,
    timeoutMs,
    missingGraceMs,
  };
}

/**
 * 容错读取 `.claude-tasks.json` 任务映射（忽略并发写切换瞬间的空文件或半截 JSON）。
 * @param {string} storePath
 * @returns {Promise<Map<string, object> | null>}
 */
async function readTasksMapSafe(storePath) {
  let raw;
  try {
    raw = await fs.readFile(storePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return new Map();
    }
    return null;
  }
  if (!raw || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.tasks)
        ? parsed.tasks
        : [];
    const map = new Map();
    for (const item of list) {
      if (item && typeof item.task_id === 'string' && item.task_id.trim()) {
        map.set(item.task_id.trim(), item);
      }
    }
    return map;
  } catch {
    return null;
  }
}

/**
 * 探测指定进程 PID 是否仍存活（零开销；EPERM 视为存活，仅 ESRCH 视为已退出）。
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return true;
  }
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * 休眠指定毫秒数。
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 格式化中文唤醒汇总报告。
 */
function formatWakeSummary({ taskIds, states, waitAny, timedOut, waitedMs, storePath }) {
  const modeLabel = waitAny ? '任一完成即唤醒' : '全部完成唤醒';
  const waitedSec = (waitedMs / 1000).toFixed(1);
  const hasInterrupted = taskIds.some((id) => states.get(id)?.status === 'interrupted');
  const hasPaused = taskIds.some((id) => states.get(id)?.status === 'paused');
  const header = timedOut
    ? `【Magpie 后台任务等待超兜底上限】已等待 ${waitedSec}s（模式：${modeLabel}），仍有任务未结束，请立即核查状态：`
    : hasInterrupted
      ? `【Magpie 后台任务意外中断】检测到宿主 MCP 服务进程已退出（模式：${modeLabel}，已休眠等待 ${waitedSec}s），已提前唤醒避免白等：`
      : hasPaused
        ? `【Magpie 后台任务已暂停】监控的任务已被手动暂停（模式：${modeLabel}，已休眠等待 ${waitedSec}s），进程已安全终止：`
        : `【Magpie 后台任务已就绪】共监控 ${taskIds.length} 个任务（模式：${modeLabel}，已休眠等待 ${waitedSec}s）：`;

  const lines = [header];
  const terminalIds = [];
  const remainingRunningIds = [];

  for (const id of taskIds) {
    const entry = states.get(id);
    if (!entry) {
      lines.push(`- ${id} | 状态: missing（未在任务表中找到该 task_id，请核对是否输错或已过期）`);
      continue;
    }
    const status = entry.status || 'unknown';
    if (status === 'running') {
      remainingRunningIds.push(id);
    } else {
      terminalIds.push(id);
    }
    const parts = [
      `${id}`,
      `状态: ${status}${status === 'interrupted' ? '（原 MCP 进程已退出，请查断点续跑）' : ''}`,
      entry.role_name ? `成员: ${entry.role_name}` : null,
      entry.model ? `模型: ${entry.model}` : null,
      entry.session_id ? `session_id: ${entry.session_id}` : null,
      entry.duration_ms !== undefined ? `耗时: ${(entry.duration_ms / 1000).toFixed(1)}s` : null,
      entry.activity && (status === 'running' || status === 'interrupted')
        ? `最后阶段: ${entry.activity}`
        : null,
    ].filter(Boolean);
    lines.push(`- ${parts.join(' | ')}`);
  }

  const fetchIds = terminalIds.length > 0 ? terminalIds : taskIds;
  const fetchHints = fetchIds
    .map((id) => `claude_task_status({ task_id: "${id}", wait_ms: 0 })`)
    .join('、');
  lines.push(
    hasInterrupted
      ? `\n下一步：请立即调用 ${fetchHints} 查看最后落盘断点，并按需用 \`claude_resume\` 按原 \`session_id\` 续跑补完。`
      : `\n下一步：请立即调用 ${fetchHints} 拉取已就绪任务的完整最终回复（勿再传长 wait_ms 干等）。`
  );

  if (remainingRunningIds.length > 0) {
    const scriptPosix = __filename.replace(/\\/g, '/');
    const cmdParts = [`node "${scriptPosix}"`, ...remainingRunningIds];
    if (!waitAny) {
      cmdParts.push('--all');
    }
    if (storePath && path.resolve(storePath) !== path.resolve(DEFAULT_STORE_PATH)) {
      cmdParts.push(`--store "${String(path.resolve(storePath)).replace(/\\/g, '/')}"`);
    }
    lines.push(
      `\n仍在后台运行的任务（${remainingRunningIds.length} 个）：${remainingRunningIds.join('、')}`,
      `收完上述已就绪任务后，若需继续等待其余任务（如有新派任务把新 task_id 空格拼在末尾，切勿再带入已完成的 task_id），请直接运行以下哨兵并立即结束回合休眠：`,
      `  ${cmdParts.join(' ')}`
    );
  }

  return lines.join('\n');
}

/**
 * 主等待循环。
 */
export async function runWaitTasks(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.taskIds.length === 0) {
    process.stderr.write(
      '用法：node scripts/wait-tasks.mjs <task_id1> [task_id2 ...] [--any] [--store <path>] [--interval <ms>] [--timeout <ms>]\n'
    );
    return 2;
  }

  const startedAt = Date.now();
  const lastKnown = new Map();

  while (true) {
    const map = await readTasksMapSafe(opts.storePath);
    const now = Date.now();
    const elapsedMs = now - startedAt;

    if (map) {
      let terminalCount = 0;
      for (const id of opts.taskIds) {
        const rec = map.get(id);
        if (rec) {
          let effectiveRec = rec;
          // 保护机制：若任务仍标记为 running，但其所属 MCP 服务进程已退出，立即判定中断唤醒总控，绝不死等 31 分钟
          if (rec.status === 'running' && rec.owner_pid && !isPidAlive(rec.owner_pid)) {
            effectiveRec = { ...rec, status: 'interrupted' };
          }
          lastKnown.set(id, effectiveRec);
          if (effectiveRec.status && effectiveRec.status !== 'running') {
            terminalCount += 1;
          }
        } else if (elapsedMs >= opts.missingGraceMs) {
          // 超过宽限期仍找不到记录，判定缺失并唤醒总控核查，避免死等
          terminalCount += 1;
        }
      }

      const satisfied = opts.waitAny
        ? terminalCount >= 1
        : terminalCount >= opts.taskIds.length;

      if (satisfied) {
        process.stdout.write(
          `${formatWakeSummary({
            taskIds: opts.taskIds,
            states: lastKnown,
            waitAny: opts.waitAny,
            timedOut: false,
            waitedMs: elapsedMs,
            storePath: opts.storePath,
          })}\n`
        );
        return 0;
      }
    }

    if (elapsedMs >= opts.timeoutMs) {
      process.stdout.write(
        `${formatWakeSummary({
          taskIds: opts.taskIds,
          states: lastKnown,
          waitAny: opts.waitAny,
          timedOut: true,
          waitedMs: elapsedMs,
          storePath: opts.storePath,
        })}\n`
      );
      return 1;
    }

    const remaining = Math.max(50, opts.timeoutMs - elapsedMs);
    await sleep(Math.min(opts.intervalMs, remaining));
  }
}

// 仅当直接作为 CLI 运行时自动执行，方便测试按模块导入
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  runWaitTasks()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`wait-tasks 执行异常：${err?.message || String(err)}\n`);
      process.exit(1);
    });
}
