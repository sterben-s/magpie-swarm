#!/usr/bin/env node
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MagpieClient, DEFAULT_BASE_URL, normalizeBaseUrl, sanitizeSecret } from '../src/magpie-client.mjs';
import { resolveClaudeBin, VALID_PERMISSION_MODES } from '../src/claude-worker.mjs';
import { commandPath, quoteCommandArgument } from './wait-tasks.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PLUGIN_TEMPLATE_DIR = path.join(REPO_ROOT, 'plugin');
const USAGE = `用法：node scripts/install-plugin.mjs [选项]
  --target <dir>              插件安装目录
  --data-dir <dir>            任务与看板数据目录
  --base-url <url>            Magpie 网关地址（默认 ${DEFAULT_BASE_URL}）
  --api-key <key>             网关认证密钥（也可通过 MAGPIE_API_KEY 提供）
  --protocol <name>           openai 或 anthropic（默认 openai）
  --claude-bin <path|command> Claude CLI 的路径或 PATH 命令
  --permission-mode <mode>   无头 CLI 权限模式
  --dry-run                  预览目标文件，不写入也不自检
  --check                    仅运行环境自检，不写入配置
  --skip-check               安装后跳过环境自检
  --no-backup                覆盖前跳过配置备份
  --help                     显示用法`;

export function parseInstallArgs(argv) {
  const home = os.homedir();
  const opts = {
    targetDir: path.join(home, '.gemini', 'config', 'plugins', 'magpie-bridge'),
    dataDir: path.join(home, '.gemini', 'antigravity', 'plugin_data', 'magpie-bridge'),
    baseUrl: DEFAULT_BASE_URL,
    apiKey: process.env.MAGPIE_API_KEY?.trim() || '',
    protocol: 'openai', permissionMode: '', claudeBin: '',
    dryRun: false, checkOnly: false, skipCheck: false, noBackup: false, help: false,
  };
  const switches = new Map([
    ['--dry-run', 'dryRun'], ['--check', 'checkOnly'], ['--skip-check', 'skipCheck'],
    ['--no-backup', 'noBackup'], ['--help', 'help'],
  ]);
  const valueOptions = new Map([
    ['--target', 'targetDir'], ['--data-dir', 'dataDir'], ['--base-url', 'baseUrl'],
    ['--api-key', 'apiKey'], ['--protocol', 'protocol'], ['--permission-mode', 'permissionMode'],
    ['--claude-bin', 'claudeBin'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (switches.has(arg)) opts[switches.get(arg)] = true;
    else if (valueOptions.has(arg)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith('-')) throw new Error(`${arg} 缺少参数值。`);
      opts[valueOptions.get(arg)] = value;
    } else throw new Error(`未知选项：${arg}`);
  }
  opts.targetDir = path.resolve(opts.targetDir);
  opts.dataDir = path.resolve(opts.dataDir);
  opts.baseUrl = normalizeBaseUrl(opts.baseUrl);
  let url;
  try { url = new URL(opts.baseUrl); } catch { /* validated below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('--base-url 必须是 HTTP(S) 基础地址，且无认证信息、查询参数或片段。');
  }
  if (!['openai', 'anthropic'].includes(opts.protocol)) throw new Error('--protocol 仅支持 openai 或 anthropic。');
  if (opts.permissionMode && opts.permissionMode !== 'default' && !VALID_PERMISSION_MODES.includes(opts.permissionMode)) {
    throw new Error('--permission-mode 不是受支持的权限模式。');
  }
  if (opts.checkOnly && (opts.dryRun || opts.skipCheck)) throw new Error('--check 不能与 --dry-run 或 --skip-check 同用。');
  opts.claudeBin = /[/\\]/.test(opts.claudeBin) ? commandPath(path.resolve(opts.claudeBin)) : opts.claudeBin;
  return opts;
}

async function existsFile(file, mode = constants.R_OK) {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    await fs.access(file, mode);
    return true;
  } catch {
    return false;
  }
}

async function probeClaude(bin) {
  const executable = resolveClaudeBin({ ...process.env, ...(bin ? { CLAUDE_BIN: bin } : {}) });
  const searchDirs = /[/\\]/.test(executable) ? [''] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32' && !path.extname(executable) ? ['.exe', '.com'] : [''];
  for (const dir of searchDirs) {
    for (const ext of extensions) {
      if (await existsFile(dir ? path.join(dir, executable + ext) : executable + ext, constants.X_OK)) return true;
    }
  }
  return false;
}

async function checkEnvironment(opts) {
  const results = await Promise.allSettled([
    existsFile(path.join(REPO_ROOT, 'dist', 'swarm-app.html')),
    new MagpieClient({ baseUrl: opts.baseUrl, apiKey: opts.apiKey, protocol: opts.protocol, timeoutMs: 4000 }).listModels(),
    probeClaude(opts.claudeBin),
  ]);
  const [app, gateway, claude] = results;
  return [
    { name: `Node.js ${process.version}`, ready: Number(process.versions.node.split('.')[0]) >= 18, fix: '安装 Node.js 18 或更新版本，再运行 node --version' },
    { name: '面板 dist/swarm-app.html', ready: app.value === true, fix: '在仓库执行 npm install --prefix ui，再执行 npm run build:ui' },
    { name: 'Magpie /v1/models', ready: gateway.status === 'fulfilled',
      detail: gateway.status === 'rejected' ? sanitizeSecret(gateway.reason?.message, opts.apiKey) : undefined,
      fix: '启动 Magpie，核对 --base-url 与 MAGPIE_API_KEY，再运行安装器的 --check' },
    { name: 'Claude CLI 可执行文件', ready: claude.value === true,
      fix: '安装 Claude Code CLI，运行 claude --version，或用 --claude-bin 指定可执行文件' },
  ];
}

async function installFiles(opts, outputs) {
  const oldFiles = await Promise.all(outputs.map(async ({ rel, dstPath }) => {
    try {
      return { rel, content: await fs.readFile(dstPath) };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return { rel };
    }
  }));
  await fs.mkdir(opts.dataDir, { recursive: true });
  const parent = path.dirname(opts.targetDir);
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, '.magpie-install-'));
  const replaced = [];
  let backupDir;
  async function stageFile(directory, rel, data) {
    const file = path.join(directory, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
    return file;
  }
  try {
    for (const item of outputs) await stageFile(staging, item.rel, item.rendered);
    const existing = oldFiles.filter((item) => item.content !== undefined);
    if (existing.length && !opts.noBackup) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupDir = await fs.mkdtemp(`${opts.targetDir}.bak.${timestamp}-`);
      for (const item of existing) await stageFile(backupDir, item.rel, item.content);
    }
    for (const [index, item] of outputs.entries()) {
      await fs.mkdir(path.dirname(item.dstPath), { recursive: true });
      await fs.rename(path.join(staging, item.rel), item.dstPath);
      replaced.push({ ...oldFiles[index], dstPath: item.dstPath });
    }
    return backupDir;
  } catch (err) {
    const restored = await Promise.allSettled(replaced.reverse().map(async (item) => {
      if (item.content === undefined) await fs.unlink(item.dstPath);
      else await fs.rename(await stageFile(staging, item.rel, item.content), item.dstPath);
    }));
    if (restored.some((result) => result.status === 'rejected')) {
      throw new Error(`安装写入失败，部分文件未能回滚。${backupDir ? `备份目录为 ${backupDir}。` : ''}`, { cause: err });
    }
    throw err;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

export async function installPlugin(argv = process.argv.slice(2)) {
  const opts = parseInstallArgs(argv);
  if (opts.help) return { help: true };
  if (opts.checkOnly) return { checks: await checkEnvironment(opts), checkOnly: true };
  const serverEntry = commandPath(path.join(REPO_ROOT, 'src', 'server.mjs'));
  const waitScript = commandPath(path.join(REPO_ROOT, 'scripts', 'wait-tasks.mjs'));
  const taskStore = commandPath(path.join(opts.dataDir, '.claude-tasks.json'));
  const files = ['plugin.json', 'mcp_config.json', path.join('rules', 'AGENTS.md'), path.join('skills', 'magpie', 'SKILL.md')];
  const outputs = await Promise.all(files.map(async (rel) => {
    const raw = await fs.readFile(path.join(PLUGIN_TEMPLATE_DIR, rel), 'utf8');
    let rendered = raw;
    if (rel === 'mcp_config.json') {
      const cfg = JSON.parse(raw);
      const server = cfg.mcpServers['magpie-bridge'];
      server.args[0] = serverEntry;
      Object.assign(server.env, {
        MAGPIE_BASE_URL: opts.baseUrl,
        MAGPIE_PROTOCOL: opts.protocol,
        MAGPIE_SWARM_STATE_FILE: commandPath(path.join(opts.dataDir, 'swarm-state.json')),
        MAGPIE_SESSIONS_FILE: commandPath(path.join(opts.dataDir, 'sessions.json')),
        ...(opts.apiKey ? { MAGPIE_API_KEY: opts.apiKey } : {}),
        ...(opts.claudeBin ? { CLAUDE_BIN: opts.claudeBin } : {}),
        ...(opts.permissionMode ? { CLAUDE_DEFAULT_PERMISSION_MODE: opts.permissionMode } : {}),
      });
      rendered = `${JSON.stringify(cfg, null, 2)}\n`;
    } else if (rel.endsWith('SKILL.md')) {
      rendered = raw.replace('"{{WAIT_TASKS_SCRIPT}}"', () => quoteCommandArgument(waitScript))
        .replace('{{TASKS_STORE_FLAG}}', () => ` --store ${quoteCommandArgument(taskStore)}`);
    }
    return { rel, dstPath: path.join(opts.targetDir, rel), rendered };
  }));

  const backupDir = opts.dryRun ? undefined : await installFiles(opts, outputs);
  const checks = opts.dryRun || opts.skipCheck ? undefined : await checkEnvironment(opts);
  return { targetDir: opts.targetDir, dataDir: opts.dataDir, dryRun: opts.dryRun,
    files: outputs.map((item) => item.dstPath), backupDir, checks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  installPlugin().then((result) => {
    if (result.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    const lines = [];
    if (!result.checkOnly) {
      lines.push(result.dryRun ? 'Magpie Swarm 安装预览' : 'Magpie Swarm 插件配置已写入',
        `- 插件目录 ${result.targetDir}`, `- 数据目录 ${result.dataDir}`,
        `- ${result.dryRun ? '计划写入' : '已写入'} ${result.files.length} 个文件`);
      if (result.backupDir) lines.push(`- 旧配置备份 ${result.backupDir}`);
    }
    if (result.checks) {
      for (const [ready, label] of [[true, '已就绪'], [false, '待处理']]) {
        const rows = result.checks.filter((item) => item.ready === ready);
        lines.push(`\n${label}`, ...(rows.length ? rows.map((item) => ready ? `- ${item.name}` :
          `- ${item.name}${item.detail ? `（${item.detail}）` : ''}。处理方式：${item.fix}`) : ['- 无']));
      }
      if (result.checkOnly && result.checks.some((item) => !item.ready)) process.exitCode = 1;
    } else if (!result.dryRun) lines.push('- 已按要求跳过环境自检');
    if (!result.checkOnly && !result.dryRun) lines.push('\n重启 Google Antigravity 后，在项目会话中输入 /magpie。');
    process.stdout.write(`${lines.join('\n')}\n`);
  }).catch((err) => {
    process.stderr.write(`安装失败：${sanitizeSecret(err.message, process.env.MAGPIE_API_KEY)}\n${USAGE}\n`);
    process.exitCode = 1;
  });
}
