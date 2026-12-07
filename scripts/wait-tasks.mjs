#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isPidAlive } from '../src/file-transaction.mjs';

export { isPidAlive };
const scriptPath = fileURLToPath(import.meta.url);
const DEFAULT_STORE_PATH = fileURLToPath(new URL('../.claude-tasks.json', import.meta.url));
const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 3660000;
const DEFAULT_MISSING_GRACE_MS = 10000;
const USAGE = `用法：node scripts/wait-tasks.mjs <task_id1> [task_id2 ...] [选项]
  --any                  任一任务结束即唤醒（默认）
  --all                  等全部任务进入终态
  --store <path>         任务记录文件（默认 .claude-tasks.json）
  --interval <ms>        轮询间隔（默认 2000，最小 100）
  --timeout <ms>         总等待上限（默认 3660000）
  --missing-grace <ms>   记录缺失宽限（默认 10000）
  --help                 显示用法`;

export function parseArgs(argv) {
  const opts = {
    taskIds: [], waitAny: true, storePath: DEFAULT_STORE_PATH,
    intervalMs: DEFAULT_INTERVAL_MS, timeoutMs: DEFAULT_TIMEOUT_MS, missingGraceMs: DEFAULT_MISSING_GRACE_MS,
  };
  const numberOptions = new Map([
    ['--interval', ['intervalMs', 100]], ['--timeout', ['timeoutMs', 1]], ['--missing-grace', ['missingGraceMs', 0]],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all' || arg === '--any') opts.waitAny = arg === '--any';
    else if (arg === '--help') opts.help = true;
    else if (arg === '--store' || numberOptions.has(arg)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith('-')) throw new Error(`${arg} 缺少参数值。`);
      if (arg === '--store') opts.storePath = path.resolve(value);
      else {
        const [field, min] = numberOptions.get(arg);
        const ms = Number(value);
        if (!Number.isSafeInteger(ms) || ms < min) throw new Error(`${arg} 需要至少为 ${min} 的整数。`);
        opts[field] = ms;
      }
    } else if (arg.startsWith('-')) throw new Error(`未知选项：${arg}`);
    else if (arg.trim() && !opts.taskIds.includes(arg.trim())) opts.taskIds.push(arg.trim());
  }
  return opts;
}

export function quoteCommandArgument(value) {
  if (process.platform === 'win32') {
    if (/["`$]/.test(value)) return `'${value.replace(/'/g, "''")}'`;
    return `"${value}"`;
  }
  return `"${value.replace(/["`$\\]/g, '\\$&')}"`;
}

export function commandPath(file) {
  return process.platform === 'win32' ? file.replace(/\\/g, '/') : file;
}

export function buildSentinelCommand(ids, { waitScriptPath = scriptPath, tasksFile, flags = [] } = {}) {
  const args = ids.map((id) => /^[\w.-]+$/.test(id) && !id.startsWith('-') ? id : quoteCommandArgument(id));
  const parts = ['node', quoteCommandArgument(commandPath(waitScriptPath)), ...args, ...flags];
  if (tasksFile && path.resolve(tasksFile) !== DEFAULT_STORE_PATH) {
    parts.push('--store', quoteCommandArgument(commandPath(path.resolve(tasksFile))));
  }
  return parts.join(' ');
}

async function readTasksMapSafe(storePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath, 'utf8'));
    const tasks = Array.isArray(parsed) ? parsed : parsed?.tasks;
    if (!Array.isArray(tasks)) return null;
    return new Map(tasks.filter((item) => typeof item?.task_id === 'string').map((item) => [item.task_id, item]));
  } catch (err) {
    return err.code === 'ENOENT' ? new Map() : null;
  }
}

const isWaiting = (state) => state.status === 'running' || state.status === 'awaiting_record';

function formatWakeSummary(opts, states, timedOut, waitedMs) {
  const rows = [...states.values()];
  const mode = opts.waitAny ? '任一完成即唤醒' : '全部完成唤醒';
  const interrupted = rows.some((entry) => entry.status === 'interrupted');
  const paused = rows.some((entry) => entry.status === 'paused');
  const unconfirmed = rows.some((entry) => entry.status === 'unconfirmed');
  const title = timedOut ? '等待超兜底上限' : unconfirmed ? '进程退出未确认' : interrupted ? '意外中断' : paused ? '已暂停' : '已就绪';
  const lines = [`【Magpie 后台任务${title}】${mode}，已等待 ${(waitedMs / 1000).toFixed(1)}s。`];
  for (const row of rows) {
    const stateNote = {
      missing: '（记录缺失超出宽限，请核对任务 ID 与任务库）',
      awaiting_record: '（仍在等待持久化记录）',
      interrupted: '（原 MCP 进程已退出，请核对进程与断点）',
      unconfirmed: '（暂未确认子进程树退出）',
    }[row.status] || '';
    lines.push(`- ${[
      row.task_id, `状态: ${row.status}${stateNote}`, row.role_name && `成员: ${row.role_name}`,
      row.model && `模型: ${row.model}`, row.session_id && `session_id: ${row.session_id}`,
      row.activity && `最后阶段: ${row.activity}`,
    ].filter(Boolean).join(' | ')}`);
  }
  const fetchRows = timedOut ? rows : rows.filter((row) => !isWaiting(row) && row.status !== 'missing');
  if (fetchRows.length) {
    const hints = fetchRows.map(({ task_id }) => `claude_task_status({ task_id: ${JSON.stringify(task_id)}, wait_ms: 0 })`);
    lines.push(`\n请立即调用 ${hints.join('、')} 查询${timedOut ? '当前状态与断点' : '结果或最后断点'}。`);
    if (interrupted || unconfirmed) lines.push('确认原进程树已退出后，再按断点使用 claude_resume。');
  }
  const remaining = rows.filter(isWaiting).map((row) => row.task_id);
  const budget = opts.timeoutMs - waitedMs;
  if (!timedOut && budget > 0 && remaining.length) {
    const flags = opts.waitAny ? [] : ['--all'];
    if (opts.intervalMs !== DEFAULT_INTERVAL_MS) flags.push('--interval', String(opts.intervalMs));
    if (opts.missingGraceMs !== DEFAULT_MISSING_GRACE_MS) flags.push('--missing-grace', String(opts.missingGraceMs));
    flags.push('--timeout', String(budget));
    lines.push(`\n仍需等待的任务（${remaining.length} 个）：${remaining.join('、')}`,
      '下一轮续等命令（沿用剩余等待预算）：',
      `  ${buildSentinelCommand(remaining, { tasksFile: opts.storePath, flags })}`);
  }
  return lines.join('\n');
}

export async function runWaitTasks(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (!opts.help && !opts.taskIds.length) throw new Error('至少需要一个 task_id。');
  } catch (err) {
    process.stderr.write(`${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const startedAt = Date.now();
  const states = new Map(opts.taskIds.map((id) => [id, { task_id: id, status: 'awaiting_record' }]));
  const absentSince = new Map();
  for (;;) {
    const records = await readTasksMapSafe(opts.storePath);
    const now = Date.now();
    const waitedMs = now - startedAt;
    for (const [id, previous] of states) {
      if (!isWaiting(previous)) continue;
      const record = records?.get(id);
      if (record) {
        absentSince.delete(id);
        const lostOwner = record.status === 'running' &&
          (record.owner_pid ? !isPidAlive(record.owner_pid) : waitedMs >= opts.missingGraceMs);
        const status = record.termination_unconfirmed || (lostOwner && record.child_pid)
          ? 'unconfirmed' : lostOwner ? 'interrupted' : record.status;
        states.set(id, { ...record, status: status || 'unknown' });
      } else if (records) {
        const since = absentSince.get(id) ?? (previous.status === 'awaiting_record' ? startedAt : now);
        absentSince.set(id, since);
        if (now - since >= opts.missingGraceMs) states.set(id, { ...previous, status: 'missing' });
      }
    }
    const terminalCount = [...states.values()].filter((row) => !isWaiting(row)).length;
    const ready = opts.waitAny ? terminalCount > 0 : terminalCount === states.size;
    const timedOut = !ready && waitedMs >= opts.timeoutMs;
    if (ready || timedOut) {
      process.stdout.write(`${formatWakeSummary(opts, states, timedOut, waitedMs)}\n`);
      return timedOut ? 1 : 0;
    }
    await delay(Math.min(opts.intervalMs, Math.max(1, opts.timeoutMs - waitedMs), 2 ** 31 - 1));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  runWaitTasks().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`wait-tasks 执行异常：${err.message}\n`);
    process.exitCode = 1;
  });
}
