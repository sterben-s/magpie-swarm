#!/usr/bin/env node
/**
 * Magpie Swarm (magpie-bridge) 一键跨平台插件安装脚本（零第三方依赖）。
 *
 * 功能：
 * - 将仓库内置的通用纯净 `plugin/` 模板安装到 Google Antigravity 插件目录（默认 `~/.gemini/config/plugins/magpie-bridge`）。
 * - 自动将 `mcp_config.json` 中的 MCP Server 入口路径、数据目录，以及 `skills/magpie/SKILL.md` 中的哨兵脚本路径替换为本机真实路径。
 * - 数据文件默认存放于 `~/.gemini/antigravity/plugin_data/magpie-bridge/`，避免污染代码仓库。
 *
 * 用法：
 *   node scripts/install-plugin.mjs [--target <dir>] [--data-dir <dir>] [--base-url <url>] [--permission-mode <mode>] [--claude-bin <path>] [--dry-run]
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_TEMPLATE_DIR = path.join(REPO_ROOT, 'plugin');

function toPosixPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

export function parseInstallArgs(argv) {
  const home = os.homedir();
  const opts = {
    targetDir: path.join(home, '.gemini', 'config', 'plugins', 'magpie-bridge'),
    dataDir: path.join(home, '.gemini', 'antigravity', 'plugin_data', 'magpie-bridge'),
    baseUrl: 'http://127.0.0.1:3425',
    permissionMode: '',
    claudeBin: '',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      opts.targetDir = path.resolve(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = path.resolve(argv[++i]);
    } else if (arg === '--base-url' && argv[i + 1]) {
      opts.baseUrl = argv[++i].trim().replace(/\/+$/, '');
    } else if (arg === '--permission-mode' && argv[i + 1]) {
      opts.permissionMode = argv[++i].trim();
    } else if (arg === '--claude-bin' && argv[i + 1]) {
      opts.claudeBin = argv[++i].trim();
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    }
  }
  return opts;
}

function renderTemplate(content, vars) {
  let out = content;
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`{{${k}}}`).join(v);
  }
  return out;
}

export async function installPlugin(argv = process.argv.slice(2)) {
  const opts = parseInstallArgs(argv);
  const serverEntry = toPosixPath(path.join(REPO_ROOT, 'src', 'server.mjs'));
  const waitScript = toPosixPath(path.join(REPO_ROOT, 'scripts', 'wait-tasks.mjs'));
  const dataDirPosix = toPosixPath(opts.dataDir);
  const tasksStorePath = `${dataDirPosix}/.claude-tasks.json`;

  const vars = {
    SERVER_ENTRY: serverEntry,
    WAIT_TASKS_SCRIPT: waitScript,
    DATA_DIR: dataDirPosix,
    MAGPIE_BASE_URL: opts.baseUrl,
    TASKS_STORE_FLAG: ` --store "${tasksStorePath}"`,
  };

  const files = [
    'plugin.json',
    'mcp_config.json',
    path.join('rules', 'AGENTS.md'),
    path.join('skills', 'magpie', 'SKILL.md'),
  ];

  const outputs = [];
  for (const rel of files) {
    const srcPath = path.join(PLUGIN_TEMPLATE_DIR, rel);
    const dstPath = path.join(opts.targetDir, rel);
    const raw = await fs.readFile(srcPath, 'utf8');
    let rendered = renderTemplate(raw, vars);

    if (rel === 'mcp_config.json') {
      const cfg = JSON.parse(rendered);
      const env = cfg.mcpServers['magpie-bridge'].env;
      if (opts.claudeBin) {
        env.CLAUDE_BIN = toPosixPath(opts.claudeBin);
      }
      if (opts.permissionMode) {
        env.CLAUDE_DEFAULT_PERMISSION_MODE = opts.permissionMode;
      }
      rendered = `${JSON.stringify(cfg, null, 2)}\n`;
    }

    outputs.push({ rel, dstPath, rendered });
  }

  if (!opts.dryRun) {
    await fs.mkdir(opts.dataDir, { recursive: true });
    for (const item of outputs) {
      await fs.mkdir(path.dirname(item.dstPath), { recursive: true });
      await fs.writeFile(item.dstPath, item.rendered, 'utf8');
    }
  }

  return {
    targetDir: opts.targetDir,
    dataDir: opts.dataDir,
    files: outputs.map((o) => o.dstPath),
    dryRun: opts.dryRun,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  installPlugin()
    .then((res) => {
      const modeTag = res.dryRun ? '（Dry-Run 预览，未实际写入）' : '';
      process.stdout.write(
        [
          `Magpie Swarm 插件安装完成${modeTag}！`,
          `- 插件目录: ${res.targetDir}`,
          `- 数据目录: ${res.dataDir}`,
          `- 已写入文件: ${res.files.length} 个`,
          '',
          '下一步：',
          '1. 确保本机 Magpie 网关已启动（默认 http://127.0.0.1:3425）。',
          '2. 重启 Google Antigravity 加载 magpie-bridge 插件。',
          '3. 在任意项目会话中输入 /magpie 即可开启多模型协同与像素小狗调度面板！',
        ].join('\n') + '\n'
      );
    })
    .catch((err) => {
      process.stderr.write(`安装失败：${err?.message || String(err)}\n`);
      process.exit(1);
    });
}
