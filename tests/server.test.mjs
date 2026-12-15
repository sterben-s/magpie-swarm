/**
 * magpie-mcp-bridge 单元测试与 stdio 协议端到端测试（基于 node:test，零第三方依赖）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { MagpieClient, sanitizeSecret } from '../src/magpie-client.mjs';
import { createMcpHandler, startStdioServer } from '../src/server.mjs';
import { readTextFilesForContext } from '../src/file-context.mjs';
import {
  buildClaudeChildEnv,
  buildClaudeCliArgs,
  createClaudeWorker,
  createTodoProgressTracker,
  DEFAULT_CLAUDE_TIMEOUT_MS,
  DEFAULT_WAIT_TASKS_SCRIPT,
  MAX_CLAUDE_TIMEOUT_MS,
  extractAssistantSayText,
  extractStepPlanFromText,
  extractStreamProgressEvent,
  formatRunningTaskOutput,
  parseClaudeJsonOutput,
  resolveAutoCompactWindow,
  resolveClaudeBin,
  resolveEffectivePermissionMode,
  readManagedSessions,
  readManagedTasks,
  upsertManagedTask,
} from '../src/claude-worker.mjs';
import { isPidAlive, withFileTransaction, writeJsonAtomically } from '../src/file-transaction.mjs';
import { analyzeTranscriptEvents, createCoordinatorMonitor } from '../src/coordinator-monitor.mjs';
import { createSwarmStore } from '../src/swarm-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENTRY = path.resolve(__dirname, '../src/server.mjs');

/**
 * 启动本地 mock Magpie HTTP 网关，返回基础 URL、请求记录与关闭函数。
 */
async function startMockGateway(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    if (rawBody) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = null;
      }
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      jsonBody,
    };
    requests.push(record);
    await handler(record, res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * 以 stdio 子进程方式拉起 server.mjs，发送多条 NDJSON 消息并收集全部 stdout 响应行与 stderr 输出。
 */
async function runStdioSession(linesToSend, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        ...envOverrides,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    child.on('error', reject);
    child.on('close', (code) => {
      const rawLines = stdoutBuf
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const messages = rawLines.map((line) => JSON.parse(line));
      resolve({ code, messages, rawLines, stderr: stderrBuf });
    });

    for (const item of linesToSend) {
      const payload = typeof item === 'string' ? item : JSON.stringify(item);
      child.stdin.write(`${payload}\n`);
    }
    child.stdin.end();
  });
}

test('stdio 端到端：支持 initialize、notifications/initialized、ping、tools/list 及三项工具调用，且无 stdout 污染', async () => {
  const secretKey = 'sk-magpie-test-secret-987654';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-mcp-test-'));
  const sampleFile = path.join(tempDir, 'demo.js');
  await fs.writeFile(sampleFile, 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');

  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'codex/gpt-6.2-sol',
              display_name: 'GPT-6.2 Sol',
              owned_by: 'codex',
              context_length: 262144,
              max_output_tokens: 32768,
              reasoning: true,
            },
            {
              id: 'workbuddy/auto',
              display_name: 'Workbuddy Auto',
              owned_by: 'workbuddy',
              context_length: 131072,
            },
          ],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const userMsg = req.jsonBody?.messages?.find((m) => m.role === 'user')?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test-1',
          model: req.jsonBody?.model,
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: `已收到模型 ${req.jsonBody?.model} 请求，内容长度 ${userMsg.length}`,
              },
            },
          ],
          usage: {
            prompt_tokens: 42,
            completion_tokens: 18,
            total_tokens: 60,
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  try {
    const session = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        },
        {
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'ping',
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/list',
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'magpie_list_models',
            arguments: {},
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'magpie_ask',
            arguments: {
              model: 'codex-gpt-5',
              prompt: '解释这段代码',
              system_prompt: '简洁回答',
              temperature: 0.2,
              max_tokens: 512,
              file_paths: [sampleFile],
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'magpie_review_files',
            arguments: {
              model: 'workbuddy-pro',
              file_paths: [sampleFile],
              focus: '检查边界条件与可读性',
            },
          },
        },
        '{invalid-json',
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'unknown/method',
        },
      ],
      {
        MAGPIE_BASE_URL: gateway.baseUrl,
        MAGPIE_API_KEY: secretKey,
        MAGPIE_TIMEOUT_MS: '5000',
        MAGPIE_SWARM_STATE_FILE: path.join(tempDir, '.swarm-state.json'),
        MAGPIE_SESSIONS_FILE: path.join(tempDir, '.sessions.json'),
      }
    );

    assert.equal(session.code, 0);
    // notifications/initialized 不返回响应，因此 9 行输入应对应 8 条 JSON-RPC 响应（并发模式下按 id 匹配）
    assert.equal(session.messages.length, 8);
    const byId = (targetId) => session.messages.find((m) => m.id === targetId);

    // 1. initialize
    const initResp = byId(1);
    assert.ok(initResp);
    assert.equal(initResp.result.protocolVersion, '2025-03-26');
    assert.equal(initResp.result.serverInfo.name, 'magpie-mcp-bridge');
    assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} });

    // 2. ping
    assert.deepEqual(byId(2), { jsonrpc: '2.0', id: 2, result: {} });

    // 3. tools/list
    const toolsResp = byId(3);
    const toolNames = toolsResp.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'magpie_list_models',
      'magpie_ask',
      'magpie_review_files',
      'claude_run',
      'claude_resume',
      'claude_task_status',
      'claude_list_sessions',
      'magpie_swarm_board',
      'magpie_swarm_plan',
      'magpie_swarm_state',
    ]);

    // 4. magpie_list_models
    const listResp = byId(4);
    assert.equal(listResp.result.isError, undefined);
    assert.match(listResp.result.content[0].text, /codex\/gpt-6\.2-sol/);
    assert.match(listResp.result.content[0].text, /支持推理/);
    assert.match(listResp.result.content[0].text, /workbuddy\/auto/);

    // 5. magpie_ask
    const askResp = byId(5);
    assert.equal(askResp.result.isError, undefined);
    assert.match(askResp.result.content[0].text, /codex-gpt-5/);
    assert.match(askResp.result.content[0].text, /附带文件: 1 个/);

    // 核对发往 mock 网关的鉴权头和文件内容拼接
    const askReq = gateway.requests.find((r) => r.url === '/v1/chat/completions' && r.jsonBody.model === 'codex-gpt-5');
    assert.ok(askReq);
    assert.equal(askReq.headers.authorization, `Bearer ${secretKey}`);
    assert.equal(askReq.jsonBody.temperature, 0.2);
    assert.equal(askReq.jsonBody.max_tokens, 512);
    assert.equal(askReq.jsonBody.messages[0].role, 'system');
    assert.match(askReq.jsonBody.messages[1].content, /export function add/);

    // 6. magpie_review_files
    const reviewResp = byId(6);
    assert.equal(reviewResp.result.isError, undefined);
    const reviewReq = gateway.requests.find(
      (r) => r.url === '/v1/chat/completions' && r.jsonBody.model === 'workbuddy-pro'
    );
    assert.ok(reviewReq);
    assert.match(reviewReq.jsonBody.messages[0].content, /代码评审/);
    assert.match(reviewReq.jsonBody.messages[1].content, /检查边界条件与可读性/);
    assert.match(reviewReq.jsonBody.messages[1].content, /export function add/);

    // 7. 无效 JSON 与未知方法
    assert.equal(byId(null).error.code, -32700);
    assert.equal(byId(7).error.code, -32601);

    // 确认 stderr 与 stdout 均未泄露密钥
    assert.equal(session.stderr.includes(secretKey), false);
    assert.equal(session.rawLines.join('\n').includes(secretKey), false);
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('Anthropic 协议兼容模式：正确调用 /v1/messages 并携带 x-api-key 与 anthropic-version', async () => {
  const secretKey = 'sk-ant-test-secret-5555';
  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_123',
          model: req.jsonBody.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '来自 Anthropic 兼容通道的回复' }],
          usage: { input_tokens: 15, output_tokens: 9 },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new MagpieClient({
      baseUrl: gateway.baseUrl,
      apiKey: secretKey,
      timeoutMs: 5000,
      protocol: 'anthropic',
    });

    const result = await client.ask({
      model: 'claude-sonnet-4',
      prompt: '你好',
      systemPrompt: '你是助手',
      maxTokens: 256,
    });

    assert.equal(result.content, '来自 Anthropic 兼容通道的回复');
    assert.equal(result.usage.totalTokens, 24);
    assert.equal(gateway.requests.length, 1);
    assert.equal(gateway.requests[0].headers['x-api-key'], secretKey);
    assert.equal(gateway.requests[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(gateway.requests[0].jsonBody.system, '你是助手');
    assert.equal(gateway.requests[0].jsonBody.max_tokens, 256);
  } finally {
    await gateway.close();
  }
});

test('错误处理与密钥脱敏：非 2xx 回显密钥、超时与连接失败均返回清晰中文且不泄露 API Key', async () => {
  const secretKey = 'sk-super-secret-do-not-leak-001';
  const gateway = await startMockGateway(async (req, res) => {
    if (req.url === '/v1/models') {
      // 模拟网关在 401 报错体中意外回显了密钥
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `Invalid token Bearer ${secretKey} (${secretKey})` },
        })
      );
      return;
    }
    if (req.url === '/v1/chat/completions') {
      // 模拟慢响应触发超时
      await new Promise((r) => setTimeout(r, 300));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }));
      return;
    }
    res.writeHead(500);
    res.end('server boom');
  });

  const swarmTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-err-swarm-'));
  try {
    const logs = [];
    const swarmStore = createSwarmStore({ stateFile: path.join(swarmTempDir, '.swarm-state.json') });
    const client = new MagpieClient({
      baseUrl: gateway.baseUrl,
      apiKey: secretKey,
      timeoutMs: 80,
    });
    const handler = createMcpHandler({
      client,
      swarmStore,
      logError: (msg) => logs.push(msg),
    });

    // 1. 401 错误与密钥脱敏
    const authResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'magpie_list_models', arguments: {} },
    });
    assert.equal(authResp.result.isError, true);
    assert.match(authResp.result.content[0].text, /鉴权失败/);
    assert.equal(authResp.result.content[0].text.includes(secretKey), false);
    assert.equal(logs.join('\n').includes(secretKey), false);

    // 2. 超时错误
    const timeoutResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'magpie_ask', arguments: { model: 'codex', prompt: 'hi' } },
    });
    assert.equal(timeoutResp.result.isError, true);
    assert.match(timeoutResp.result.content[0].text, /超时/);

    // 3. 连接失败（关闭网关后再请求）
    await gateway.close();
    const connResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'magpie_list_models', arguments: {} },
    });
    assert.equal(connResp.result.isError, true);
    assert.match(connResp.result.content[0].text, /无法连接|网络失败/);
  } finally {
    try {
      await gateway.close();
    } catch {
      // 已关闭则忽略
    }
    await fs.rm(swarmTempDir, { recursive: true, force: true });
  }
});

test('本地文件安全读取：拒绝过大文件、总大小超限、二进制文件及不存在路径', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-file-ctx-'));
  const bigFile = path.join(tempDir, 'big.txt');
  const smallA = path.join(tempDir, 'a.txt');
  const smallB = path.join(tempDir, 'b.txt');
  const binFile = path.join(tempDir, 'bin.dat');

  await fs.writeFile(bigFile, 'x'.repeat(200), 'utf8');
  await fs.writeFile(smallA, 'a'.repeat(80), 'utf8');
  await fs.writeFile(smallB, 'b'.repeat(80), 'utf8');
  await fs.writeFile(binFile, Buffer.from([0x50, 0x4b, 0x00, 0x03, 0x04]));

  try {
    await assert.rejects(
      () => readTextFilesForContext([bigFile], { maxFileBytes: 100, maxTotalBytes: 300 }),
      /超过单文件上限/
    );

    await assert.rejects(
      () => readTextFilesForContext([smallA, smallB], { maxFileBytes: 100, maxTotalBytes: 120 }),
      /超过总大小上限/
    );

    await assert.rejects(() => readTextFilesForContext([binFile]), /疑似二进制文件/);

    await assert.rejects(
      () => readTextFilesForContext([path.join(tempDir, 'missing.txt')]),
      /找不到文件/
    );

    // 脱敏函数直接单元测试
    assert.equal(sanitizeSecret('Authorization: Bearer abc123456', 'abc123456'), 'Authorization: Bearer [REDACTED]');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('免鉴权模式：未配置 MAGPIE_API_KEY 时不发送 Authorization 或 x-api-key 请求头', async () => {
  const gateway = await startMockGateway((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'codex/gpt-6.2-sol' }] }));
  });

  try {
    const client = new MagpieClient({
      baseUrl: gateway.baseUrl,
      timeoutMs: 5000,
    });
    const result = await client.listModels();
    assert.equal(result.models.length, 1);
    assert.equal(result.models[0].id, 'codex/gpt-6.2-sol');
    assert.equal(gateway.requests[0].headers.authorization, undefined);
    assert.equal(gateway.requests[0].headers['x-api-key'], undefined);
  } finally {
    await gateway.close();
  }
});

test('Claude Worker：通过 mock CLI 验证 claude_run、claude_resume、claude_list_sessions 与环境变量注入', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-claude-worker-'));
  const workDirA = path.join(tempDir, 'proj-a');
  const workDirB = path.join(tempDir, 'proj-b');
  await fs.mkdir(workDirA, { recursive: true });
  await fs.mkdir(workDirB, { recursive: true });

  const mockBin = path.join(tempDir, 'mock-claude.cmd');
  const mockScript = path.join(tempDir, 'mock-claude.mjs');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const invLogFile = path.join(tempDir, 'invocations.jsonl');

  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinPrompt = fs.readFileSync(0, 'utf8').trim();
fs.appendFileSync(${JSON.stringify(invLogFile)}, JSON.stringify({
  args,
  stdinPrompt,
  cwd: process.cwd(),
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
}) + '\\n');

if (stdinPrompt.includes('fail-secret')) {
  process.stderr.write('Auth error with sk-leak-test-999');
  process.exit(2);
}
if (stdinPrompt.includes('sleep-timeout')) {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ result: 'too late', session_id: 's-timeout' }));
  }, 1500);
} else {
  const resumeIdx = args.indexOf('--resume');
  const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'sess-' + (process.cwd().endsWith('proj-b') ? 'b1' : 'a1');
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: sid,
    result: 'MOCK_OK:' + stdinPrompt,
    duration_ms: 123,
    total_cost_usd: 0.002,
  }));
}
`,
    'utf8'
  );

  // 在 Windows 下构造 .cmd 包装调用 node mock-claude.mjs；POSIX 下构造 shell 脚本
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  try {
    const worker = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({
        ...process.env,
        CLAUDE_BIN: mockBin,
        MAGPIE_BASE_URL: 'http://127.0.0.1:3425/',
        ANTHROPIC_BASE_URL: '',
        ANTHROPIC_AUTH_TOKEN: '',
        ANTHROPIC_API_KEY: '',
        MAGPIE_API_KEY: '',
        CLAUDE_DEFAULT_PERMISSION_MODE: '',
      }),
    });
    const swarmStore = createSwarmStore({ stateFile: path.join(tempDir, '.swarm-state.json') });
    const handler = createMcpHandler({ claudeWorker: worker, swarmStore });

    // 1. claude_run 新建会话（项目 A）
    const runResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: '生成首页组件',
          cwd: workDirA,
          model: 'codex/gpt-6.2-sol',
          allowed_tools: ['Read', 'Edit', 'Bash'],
          permission_mode: 'acceptEdits',
          append_system_prompt: '只改前端目录',
        },
      },
    });
    assert.equal(runResp.result.isError, undefined);
    assert.match(runResp.result.content[0].text, /MOCK_OK:生成首页组件/);
    assert.match(runResp.result.content[0].text, /session_id: sess-a1/);

    // 2. claude_resume 续跑会话（项目 A）
    const resumeResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'claude_resume',
        arguments: {
          session_id: 'sess-a1',
          prompt: '补充单测',
          cwd: workDirA,
          model: 'codex/gpt-6.2-sol',
        },
      },
    });
    assert.equal(resumeResp.result.isError, undefined);
    assert.match(resumeResp.result.content[0].text, /MOCK_OK:补充单测/);
    assert.match(resumeResp.result.content[0].text, /模式: 会话续跑/);

    // 3. claude_run 在项目 B 再建一条会话，检验 list_sessions cwd 过滤
    const runBResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: 'proj-b 任务',
          cwd: workDirB,
          model: 'workbuddy/deepseek-v4-pro',
        },
      },
    });
    assert.equal(runBResp.result.isError, undefined);

    const listAllResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: {
        name: 'claude_list_sessions',
        arguments: {},
      },
    });
    assert.match(listAllResp.result.content[0].text, /sess-a1/);
    assert.match(listAllResp.result.content[0].text, /sess-b1/);

    const listFilteredResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 105,
      method: 'tools/call',
      params: {
        name: 'claude_list_sessions',
        arguments: { cwd: workDirA },
      },
    });
    assert.match(listFilteredResp.result.content[0].text, /sess-a1/);
    assert.equal(listFilteredResp.result.content[0].text.includes('sess-b1'), false);

    // 4. 校验传入 mock CLI 的真实参数、stdin prompt、--settings 覆盖与环境变量注入
    const invocations = (await fs.readFile(invLogFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(invocations.length, 3);
    assert.equal(invocations[0].ANTHROPIC_BASE_URL, 'http://127.0.0.1:3425');
    assert.equal(invocations[0].ANTHROPIC_AUTH_TOKEN, 'magpie-local');
    assert.equal(invocations[0].stdinPrompt, '生成首页组件');
    assert.ok(invocations[0].args.includes('-p'));
    const settingsIdx = invocations[0].args.indexOf('--settings');
    assert.ok(settingsIdx >= 0);
    const parsedSettings = JSON.parse(invocations[0].args[settingsIdx + 1]);
    assert.equal(parsedSettings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3425');
    assert.equal(parsedSettings.env.ANTHROPIC_AUTH_TOKEN, 'magpie-local');
    assert.equal(parsedSettings.env.ANTHROPIC_API_KEY, '');
    assert.ok(invocations[0].args.includes('--allowedTools'));
    assert.ok(invocations[0].args.includes('Read,Edit,Bash'));
    assert.ok(invocations[0].args.includes('--permission-mode'));
    assert.ok(invocations[0].args.includes('acceptEdits'));
    assert.ok(invocations[0].args.includes('--append-system-prompt'));
    assert.ok(invocations[1].args.includes('--resume'));
    assert.ok(invocations[1].args.includes('sess-a1'));
    // 默认 permission_mode 未传或为 default 时，不传 --permission-mode
    assert.equal(invocations[1].args.includes('--permission-mode'), false);
    assert.equal(invocations[2].args.includes('--permission-mode'), false);

    // 5. 校验不存在 cwd、失败脱敏与超时
    const badCwdResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 106,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: { prompt: 'hi', cwd: path.join(tempDir, 'not-exists') },
      },
    });
    assert.equal(badCwdResp.result.isError, true);
    assert.match(badCwdResp.result.content[0].text, /工作目录不存在/);

    const workerWithKey = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({
        ...process.env,
        CLAUDE_BIN: mockBin,
        MAGPIE_API_KEY: 'sk-leak-test-999',
      }),
    });
    const handlerWithKey = createMcpHandler({ claudeWorker: workerWithKey, swarmStore, logError: () => {} });
    const failResp = await handlerWithKey.handleMessage({
      jsonrpc: '2.0',
      id: 107,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: { prompt: 'fail-secret', cwd: workDirA },
      },
    });
    assert.equal(failResp.result.isError, true);
    assert.equal(failResp.result.content[0].text.includes('sk-leak-test-999'), false);

    // 直接测试超时保护（不通过 schema 1000ms 下限）
    await assert.rejects(
      () => worker.run({ prompt: 'sleep-timeout', cwd: workDirA, timeoutMs: 120 }),
      /执行超时/
    );

    // 验证非法的 permission_mode 会被拒绝
    const badModeResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 108,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: { prompt: 'hi', cwd: workDirA, permission_mode: 'invalidMode' },
      },
    });
    assert.equal(badModeResp.result.isError, true);
    assert.match(badModeResp.result.content[0].text, /不支持的 permission_mode/);

    // 验证 NDJSON 多行输出解析兼容性
    const ndjson = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'step1' }] } }),
      JSON.stringify({ type: 'result', session_id: 's-ndjson', result: 'final answer' }),
    ].join('\n');
    const parsedNdjson = parseClaudeJsonOutput(ndjson);
    assert.equal(parsedNdjson.sessionId, 's-ndjson');
    assert.equal(parsedNdjson.resultText, 'final answer');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('MCP App 资源与 Swarm 自动埋点：验证 resources/list/read、_meta 元数据、自动埋点与 state 刷新/清空', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-swarm-app-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const htmlFile = path.join(tempDir, 'swarm-app.html');
  const workDir = path.join(tempDir, 'workspace');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(htmlFile, '<!doctype html><html><body>Magpie Swarm UI</body></html>', 'utf8');

  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: req.jsonBody.model,
          choices: [{ finish_reason: 'stop', message: { content: 'DeepSeek 分析完成' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'mock-claude.cmd' : 'mock-claude.sh');
  const mockScript = path.join(tempDir, 'mock-claude.mjs');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  type: 'result',
  session_id: 'swarm-sess-1',
  result: 'Claude 编码完成',
  duration_ms: 88,
}));
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  try {
    const swarmStore = createSwarmStore({ stateFile });
    const claudeWorker = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({ ...process.env, CLAUDE_BIN: mockBin }),
    });
    const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
    const handler = createMcpHandler({
      client,
      claudeWorker,
      swarmStore,
      swarmAppHtmlPath: htmlFile,
      logError: () => {},
    });

    // 1. initialize 返回 resources 能力
    const initResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 201,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} });

    // 2. resources/list 与 resources/read
    const resListResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 202,
      method: 'resources/list',
    });
    assert.equal(resListResp.result.resources.length, 1);
    assert.equal(resListResp.result.resources[0].uri, 'ui://magpie-swarm/app.html');
    assert.equal(resListResp.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resReadResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 203,
      method: 'resources/read',
      params: { uri: 'ui://magpie-swarm/app.html' },
    });
    assert.equal(resReadResp.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resReadResp.result.contents[0].text, /Magpie Swarm UI/);

    // 3. tools/list 校验 _meta 元数据
    const toolsListResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 204,
      method: 'tools/list',
    });
    const boardTool = toolsListResp.result.tools.find((t) => t.name === 'magpie_swarm_board');
    assert.deepEqual(boardTool._meta, {
      ui: { resourceUri: 'ui://magpie-swarm/app.html' },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Magpie Swarm' },
          { type: 'global', title: 'Magpie Swarm' },
        ],
      },
    });
    const stateTool = toolsListResp.result.tools.find((t) => t.name === 'magpie_swarm_state');
    assert.deepEqual(stateTool._meta, { ui: { visibility: ['app'] } });

    // 4. 自动埋点验证：依次调用 magpie_ask、claude_run、magpie_swarm_plan
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 205,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: { model: 'workbuddy/deepseek-v4-pro', prompt: '批量整理字段' },
      },
    });

    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 206,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: { model: 'codex/gpt-6.2-sol', prompt: '修复组件样式', cwd: workDir },
      },
    });

    const planResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 207,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          goal: { title: '全栈需求冲刺', line: '三方协作完成开发与验收' },
          threads: [{ id: 'th-1', title: '前端改造', goal: '实现看板UI', taskIds: [] }],
        },
      },
    });
    assert.equal(planResp.result.structuredContent.goal.title, '全栈需求冲刺');
    assert.equal(planResp.result.structuredContent.threads.length, 1);

    // 5. magpie_swarm_board 返回完整结构化快照
    const boardResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 208,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    const snap = boardResp.result.structuredContent;
    assert.ok(snap.updatedAt);
    assert.ok(snap.members.some((m) => m.id === 'coordinator' && m.harness === 'antigravity'));
    assert.ok(snap.members.some((m) => m.id === 'magpie-api:workbuddy/deepseek-v4-pro'));
    const claudeMember = snap.members.find((m) => m.id === 'claude-cli:codex/gpt-6.2-sol');
    assert.ok(claudeMember);
    assert.equal(claudeMember.sessionId, 'swarm-sess-1');
    assert.equal(claudeMember.status, 'idle');
    assert.equal(snap.tasks.length, 2);
    assert.ok(snap.tasks.every((t) => t.state === 'done'));
    assert.ok(snap.edges.some((e) => e.from === 'coordinator' && e.to === 'claude-cli:codex/gpt-6.2-sol'));
    assert.ok(snap.edges.some((e) => e.from === 'claude-cli:codex/gpt-6.2-sol' && e.to === 'coordinator'));
    assert.ok(snap.feed.length >= 5);

    // 6. magpie_swarm_state 刷新与清空
    const refreshResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 209,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh' } },
    });
    assert.equal(refreshResp.result.structuredContent.tasks.length, 2);

    const clearResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 210,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'clear' } },
    });
    assert.equal(clearResp.result.structuredContent.tasks.length, 0);
    assert.equal(clearResp.result.structuredContent.edges.length, 0);
    assert.equal(clearResp.result.structuredContent.feed.length, 0);
    assert.equal(clearResp.result.structuredContent.members.length, 1);
    assert.equal(clearResp.result.structuredContent.members[0].id, 'coordinator');
    assert.deepEqual(clearResp.result.structuredContent.activations, []);
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('项目级协同激活态：支持开启/同步 sessionId/board 文本回显/clear 保留与关闭', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-activation-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const workDir = path.join(tempDir, 'active-proj');
  await fs.mkdir(workDir, { recursive: true });

  // 写入一份不含 activations 的旧格式状态文件，验证向后兼容
  await fs.writeFile(
    stateFile,
    JSON.stringify({
      updatedAt: '2026-11-29T10:00:00.000Z',
      goal: { title: '旧版目标', line: '旧版说明' },
      threads: [],
      members: [],
      tasks: [],
      edges: [],
      feed: [],
    }),
    'utf8'
  );

  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'mock-claude.cmd' : 'mock-claude.sh');
  const mockScript = path.join(tempDir, 'mock-claude.mjs');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  type: 'result',
  session_id: 'act-sess-888',
  result: '工程编码完成',
  duration_ms: 45,
}));
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  try {
    const swarmStore = createSwarmStore({ stateFile });
    const claudeWorker = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({ ...process.env, CLAUDE_BIN: mockBin }),
    });
    const handler = createMcpHandler({
      claudeWorker,
      swarmStore,
      logError: () => {},
    });

    // 1. 兼容旧状态文件：无激活项目时 board 文本应清晰提示
    const initialBoard = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 301,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    assert.deepEqual(initialBoard.result.structuredContent.activations, []);
    assert.match(initialBoard.result.content[0].text, /当前无激活的 Magpie 协同项目/);

    // 2. 开启项目协同激活态（default 模式）
    const activateResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 302,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: workDir,
          active: true,
          mode: 'default',
          activation_note: '前后端联调',
          roles: [{ name: 'GPT工程主力', model: 'codex/gpt-6.2-sol' }],
        },
      },
    });
    assert.equal(activateResp.result.isError, undefined);
    assert.equal(activateResp.result.structuredContent.activations.length, 1);
    assert.equal(activateResp.result.structuredContent.activations[0].active, true);
    assert.equal(activateResp.result.structuredContent.activations[0].mode, 'default');

    // 3. 调用 claude_run 后应自动将 sessionId 同步入该 cwd 的激活记录
    const runResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 303,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          cwd: workDir,
          model: 'codex/gpt-6.2-sol',
          prompt: '实现登录页',
        },
      },
    });
    assert.equal(runResp.result.isError, undefined);

    // 4. magpie_swarm_board 文本回显激活项目、模式与 sessionId
    const activeBoard = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 304,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    const boardText = activeBoard.result.content[0].text;
    assert.match(boardText, /已激活的 Magpie 协同项目/);
    assert.match(boardText, /模式: default/);
    assert.match(boardText, /前后端联调/);
    assert.match(boardText, /act-sess-888/);

    // 5. clear 保留激活态
    const clearResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 305,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'clear' } },
    });
    assert.equal(clearResp.result.structuredContent.tasks.length, 0);
    assert.equal(clearResp.result.structuredContent.activations.length, 1);
    assert.equal(clearResp.result.structuredContent.activations[0].active, true);

    // 6. 关闭激活态（active: false），文本回显恢复无激活项目
    const deactivateResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 306,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: { cwd: workDir, active: false },
      },
    });
    assert.equal(deactivateResp.result.structuredContent.activations[0].active, false);
    assert.match(deactivateResp.result.content[0].text, /当前无激活的 Magpie 协同项目/);

    // 7. clear_all 连同激活态一并清空
    const clearAllResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 307,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'clear_all' } },
    });
    assert.deepEqual(clearAllResp.result.structuredContent.activations, []);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('跨机器可移植性：MAGPIE_SESSIONS_FILE / MAGPIE_SWARM_STATE_FILE 自动创建父目录且 Windows 自动探测 claude.exe', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-portable-'));
  const nestedPluginData = path.join(tempDir, 'nested', 'plugin-data');
  const sessionsFile = path.join(nestedPluginData, 'sessions.json');
  const stateFile = path.join(nestedPluginData, 'swarm-state.json');
  const workDir = path.join(tempDir, 'proj');
  const fakeAppData = path.join(tempDir, 'appdata');
  const fakeClaudeExe = path.join(
    fakeAppData,
    'npm',
    'node_modules',
    '@anthropic-ai',
    'claude-code',
    'bin',
    'claude.exe'
  );
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(path.dirname(fakeClaudeExe), { recursive: true });
  await fs.writeFile(fakeClaudeExe, 'stub', 'utf8');

  try {
    // 1. resolveClaudeBin：显式 CLAUDE_BIN > Windows 自动探测 claude.exe > 回退 claude
    assert.equal(resolveClaudeBin({ CLAUDE_BIN: '/custom/claude', APPDATA: fakeAppData }, undefined, 'win32'), '/custom/claude');
    assert.equal(resolveClaudeBin({ APPDATA: fakeAppData }, undefined, 'win32'), fakeClaudeExe);
    assert.equal(resolveClaudeBin({ APPDATA: path.join(tempDir, 'missing-appdata') }, undefined, 'win32'), 'claude');
    assert.equal(resolveClaudeBin({ APPDATA: fakeAppData }, undefined, 'darwin'), 'claude');

    // 2. MAGPIE_SESSIONS_FILE 在父目录尚未存在时自动 mkdir 并落盘
    const worker = createClaudeWorker({
      getEnv: () => ({
        MAGPIE_SESSIONS_FILE: sessionsFile,
        APPDATA: fakeAppData,
      }),
      runProcess: async ({ bin }) => ({
        code: 0,
        signal: null,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({ session_id: 'portable-s1', result: `BIN:${bin}` }),
      }),
    });
    assert.equal(worker.sessionsFile, sessionsFile);

    const swarmStore = createSwarmStore({ stateFile });
    const handler = createMcpHandler({
      claudeWorker: worker,
      swarmStore,
      logError: () => {},
    });

    const runResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 401,
      method: 'tools/call',
      params: { name: 'claude_run', arguments: { prompt: 'hello', cwd: workDir } },
    });
    assert.equal(runResp.result.isError, undefined);

    const listResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 402,
      method: 'tools/call',
      params: { name: 'claude_list_sessions', arguments: {} },
    });
    assert.match(listResp.result.content[0].text, /portable-s1/);

    const savedSessions = JSON.parse(await fs.readFile(sessionsFile, 'utf8'));
    const savedState = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(savedSessions.sessions[0].session_id, 'portable-s1');
    assert.equal(savedState.version, 2);
    assert.equal(savedState.projects[savedState.activeProject].tasks.length, 1);

    // 3. 并发写入同一 sessionsFile 与 stateFile 时，串行写队列应保证不丢记录
    let seq = 0;
    const concurrentWorker = createClaudeWorker({
      getEnv: () => ({ MAGPIE_SESSIONS_FILE: sessionsFile }),
      runProcess: async () => {
        seq += 1;
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ session_id: `concurrent-s${seq}`, result: 'OK' }),
        };
      },
    });
    const concurrentHandler = createMcpHandler({
      claudeWorker: concurrentWorker,
      swarmStore,
      logError: () => {},
    });
    await Promise.all([
      concurrentHandler.handleMessage({
        jsonrpc: '2.0',
        id: 403,
        method: 'tools/call',
        params: { name: 'claude_run', arguments: { prompt: 'c1', cwd: workDir } },
      }),
      concurrentHandler.handleMessage({
        jsonrpc: '2.0',
        id: 404,
        method: 'tools/call',
        params: { name: 'claude_run', arguments: { prompt: 'c2', cwd: workDir } },
      }),
    ]);
    const afterConcurrentSessions = JSON.parse(await fs.readFile(sessionsFile, 'utf8'));
    assert.equal(afterConcurrentSessions.sessions.length, 3);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('成员职能命名分层与 thread_id 自动归组：主名称不含模型前缀且支持自定义 role_name', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-roles-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const workDir = path.join(tempDir, 'proj');
  await fs.mkdir(workDir, { recursive: true });

  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: req.jsonBody.model,
          choices: [{ finish_reason: 'stop', message: { content: '完成输出' } }],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // 预置一条含旧版模型前缀的脏成员记录，验证兼容清洗
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        updatedAt: '2026-11-30T00:00:00.000Z',
        goal: { title: '职能测试', line: '测试说明' },
        threads: [{ id: 'th-ui', title: '前端工作线', goal: '完成 UI', taskIds: [] }],
        members: [
          {
            id: 'magpie-api:codex/gpt-6.2-astra',
            name: 'codex/gpt-6.2-astra',
            role: 'codex/gpt-6.2-astra',
            harness: 'magpie-api',
            model: 'codex/gpt-6.2-astra',
            status: 'idle',
            calls: 1,
            lastActiveAt: '2026-11-30T00:00:00.000Z',
          },
        ],
        tasks: [],
        edges: [],
        feed: [],
      }),
      'utf8'
    );

    const swarmStore = createSwarmStore({ stateFile });
    const claudeWorker = createClaudeWorker({
      sessionsFile,
      runProcess: async () => ({
        code: 0,
        signal: null,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({ session_id: 'role-s1', result: '前端代码已修改' }),
      }),
    });
    const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
    const handler = createMcpHandler({
      client,
      claudeWorker,
      swarmStore,
      logError: () => {},
    });

    // 1. 匿名调用两个不同 DeepSeek 模型，应自动生成干净中文职能名且不重名（不带 workbuddy/ 前缀）
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 501,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: { model: 'workbuddy/deepseek-v4.1-flash', prompt: '分析 A' },
      },
    });
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 502,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: { model: 'workbuddy/deepseek-v4-pro', prompt: '分析 B' },
      },
    });

    // 2. 显式传入 role_name 与 thread_id（同模型分饰两角 + 自动加入 thread.taskIds）
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 503,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: {
          model: 'codex/gpt-6.2-astra',
          role_name: '标语创意',
          thread_id: 'th-ui',
          prompt: '写 3 句标语',
        },
      },
    });
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 504,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          model: 'codex/gpt-6.2-astra',
          role_name: '前端开发',
          thread_id: 'th-ui',
          prompt: '实现组件',
          cwd: workDir,
        },
      },
    });

    const boardResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 505,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    const snap = boardResp.result.structuredContent;

    // 所有非 coordinator 成员的主标题都不能包含模型厂商前缀
    const externalMembers = snap.members.filter((m) => m.id !== 'coordinator');
    assert.equal(externalMembers.length, 5);
    for (const m of externalMembers) {
      assert.equal(/^(codex|workbuddy|trae-cn|zcode|cursor)\//i.test(m.name), false);
      assert.ok(m.model);
    }

    // 匿名成员自动清洗与去重序号
    const cleanedLegacy = snap.members.find((m) => m.id === 'magpie-api:codex/gpt-6.2-astra');
    assert.equal(cleanedLegacy.name, '架构顾问');
    assert.equal(cleanedLegacy.model, 'codex/gpt-6.2-astra');

    const ds1 = snap.members.find((m) => m.id === 'magpie-api:workbuddy/deepseek-v4.1-flash');
    const ds2 = snap.members.find((m) => m.id === 'magpie-api:workbuddy/deepseek-v4-pro');
    assert.equal(ds1.name, '文档分析');
    assert.equal(ds2.name, '文档分析 2');

    // 自定义 role_name 成员与 thread_id 归组
    const sloganMember = snap.members.find((m) => m.name === '标语创意');
    const feMember = snap.members.find((m) => m.name === '前端开发');
    assert.ok(sloganMember);
    assert.equal(sloganMember.model, 'codex/gpt-6.2-astra');
    assert.ok(feMember);
    assert.equal(feMember.model, 'codex/gpt-6.2-astra');

    const uiThread = snap.threads.find((t) => t.id === 'th-ui');
    assert.equal(uiThread.taskIds.length, 2);
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('effort 推理档位透传与原生 antigravity 成员通过 magpie_swarm_plan 无缝入盘', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-effort-native-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const workDir = path.join(tempDir, 'proj');
  const reviewFile = path.join(workDir, 'spec.md');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(reviewFile, '# 设计文档\n内容正常\n', 'utf8');

  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: req.jsonBody.model,
          choices: [{ finish_reason: 'stop', message: { content: '推理档位回复OK' } }],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cliCalls = [];
  try {
    const swarmStore = createSwarmStore({ stateFile });
    const claudeWorker = createClaudeWorker({
      sessionsFile,
      runProcess: async ({ args }) => {
        cliCalls.push(args);
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ session_id: 'eff-sess-1', result: 'CLI 档位回复OK' }),
        };
      },
    });
    const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
    const handler = createMcpHandler({
      client,
      claudeWorker,
      swarmStore,
      logError: () => {},
    });

    // 1. magpie_ask 与 magpie_review_files 透传 reasoning_effort 并标注推理档位
    const askEffResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 601,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: {
          model: 'workbuddy/deepseek-v4.1-flash',
          prompt: '批量处理数据',
          effort: 'max',
          role_name: '批量处理',
        },
      },
    });
    assert.equal(askEffResp.result.isError, undefined);
    assert.match(askEffResp.result.content[0].text, /推理档位: max/);
    assert.equal(gateway.requests[0].jsonBody.reasoning_effort, 'max');

    const reviewEffResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 602,
      method: 'tools/call',
      params: {
        name: 'magpie_review_files',
        arguments: {
          model: 'codex/gpt-6.2-sol',
          file_paths: [reviewFile],
          effort: 'high',
        },
      },
    });
    assert.equal(reviewEffResp.result.isError, undefined);
    assert.match(reviewEffResp.result.content[0].text, /推理档位: high/);
    assert.equal(gateway.requests[1].jsonBody.reasoning_effort, 'high');

    // 2. claude_run 与 claude_resume 传入 --effort 并标注推理档位
    const runEffResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 603,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          model: 'codex/gpt-6.2-sol',
          prompt: '构建前端',
          cwd: workDir,
          effort: 'high',
          role_name: '前端开发',
        },
      },
    });
    assert.equal(runEffResp.result.isError, undefined);
    assert.match(runEffResp.result.content[0].text, /推理档位: high/);
    assert.ok(cliCalls[0].includes('--effort'));
    assert.equal(cliCalls[0][cliCalls[0].indexOf('--effort') + 1], 'high');

    const resumeEffResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 604,
      method: 'tools/call',
      params: {
        name: 'claude_resume',
        arguments: {
          session_id: 'eff-sess-1',
          prompt: '继续验证',
          cwd: workDir,
          model: 'workbuddy/deepseek-v4.1-flash',
          effort: 'max',
        },
      },
    });
    assert.equal(resumeEffResp.result.isError, undefined);
    assert.match(resumeEffResp.result.content[0].text, /推理档位: max/);
    assert.equal(cliCalls[1][cliCalls[1].indexOf('--effort') + 1], 'max');

    // 非法 effort 拒绝
    const badEffResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 605,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: { model: 'codex/gpt-6.2-sol', prompt: 'hi', effort: 'ultra' },
      },
    });
    assert.equal(badEffResp.result.isError, true);
    assert.match(badEffResp.result.content[0].text, /不支持的 effort/);

    // 3. magpie_swarm_plan 登记原生 antigravity 成员（working -> done），验证自动成员、thread 归组、feed 与双向连线
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 606,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          threads: [{ id: 'th-design', title: '视觉与交互设计', goal: '输出界面规范', taskIds: [] }],
          task: {
            id: 'design-task-1',
            title: '设计调度台卡片布局',
            role_name: '方案设计',
            thread_id: 'th-design',
            harness: 'antigravity',
            model: 'Gemini 4 Hydrogen (High)',
            state: 'working',
          },
        },
      },
    });

    const boardWhileWorking = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 607,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    const workingSnap = boardWhileWorking.result.structuredContent;
    const designMemberWorking = workingSnap.members.find((m) => m.name === '方案设计');
    assert.ok(designMemberWorking);
    assert.equal(designMemberWorking.harness, 'antigravity');
    assert.equal(designMemberWorking.model, 'Gemini 4 Hydrogen (High)');
    assert.equal(designMemberWorking.status, 'working');
    assert.equal(designMemberWorking.calls, 1);
    assert.ok(workingSnap.threads[0].taskIds.includes('design-task-1'));
    assert.ok(workingSnap.edges.some((e) => e.from === 'coordinator' && e.to === designMemberWorking.id));

    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 608,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          task: {
            id: 'design-task-1',
            state: 'done',
            summary: '已完成三栏视觉与色板方案',
          },
        },
      },
    });

    const boardAfterDone = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 609,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: {} },
    });
    const doneSnap = boardAfterDone.result.structuredContent;
    const designMemberDone = doneSnap.members.find((m) => m.name === '方案设计');
    assert.equal(designMemberDone.status, 'idle');
    assert.equal(designMemberDone.calls, 1);
    const designTask = doneSnap.tasks.find((t) => t.id === 'design-task-1');
    assert.equal(designTask.state, 'done');
    assert.equal(designTask.summary, '已完成三栏视觉与色板方案');
    assert.ok(doneSnap.edges.some((e) => e.from === designMemberDone.id && e.to === 'coordinator'));
    assert.ok(
      doneSnap.feed.some(
        (f) => f.from === designMemberDone.id && f.to === 'coordinator' && f.type === 'report'
      )
    );
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('Coordinator 同步 working/idle、超时末尾诊断与无头权限默认兜底', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-phase14-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const workDir = path.join(tempDir, 'proj');
  await fs.mkdir(workDir, { recursive: true });

  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'slow-claude.cmd' : 'slow-claude.sh');
  const mockScript = path.join(tempDir, 'slow-claude.mjs');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
process.stderr.write('Running step 12 with Bearer sk-timeout-secret-777 waiting on slow endpoint');
setInterval(() => {}, 1000);
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  try {
    // 1. Coordinator 状态同步：任意成员 working 时 Coordinator 同步为 working；全员完成后恢复 idle
    const swarmStore = createSwarmStore({ stateFile });
    const d1 = await swarmStore.startDispatch({
      toolName: 'magpie_ask',
      harness: 'magpie-api',
      model: 'workbuddy/deepseek-v4.1-flash',
      roleName: '文档分析',
      title: '任务一',
    });
    const d2 = await swarmStore.startDispatch({
      toolName: 'claude_run',
      harness: 'claude-cli',
      model: 'codex/gpt-6.2-sol',
      roleName: '前端开发',
      title: '任务二',
    });

    let snap = await swarmStore.getSnapshot();
    // 协调者严格跟随自身实际状态，不因存在 working 子成员而被动伪装为 working
    assert.equal(snap.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(snap.members.find((m) => m.name === '文档分析').status, 'working');
    assert.equal(snap.members.find((m) => m.name === '前端开发').status, 'working');

    await swarmStore.finishDispatch(d1, { ok: true, summary: '完成任务一' });
    snap = await swarmStore.getSnapshot();
    assert.equal(snap.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(snap.members.find((m) => m.name === '文档分析').status, 'idle');
    assert.equal(snap.members.find((m) => m.name === '前端开发').status, 'working');

    await swarmStore.finishDispatch(d2, { ok: true, summary: '完成任务二' });
    snap = await swarmStore.getSnapshot();
    assert.equal(snap.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(snap.members.find((m) => m.name === '前端开发').status, 'idle');

    // 2. 真实子进程超时强杀 + 末尾诊断信息 + 密钥脱敏
    const worker = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({
        ...process.env,
        CLAUDE_BIN: mockBin,
        MAGPIE_API_KEY: 'sk-timeout-secret-777',
      }),
    });

    await assert.rejects(
      () => worker.run({ prompt: 'timeout-diag', cwd: workDir, timeoutMs: 250 }),
      (err) => {
        assert.match(err.message, /执行超时/);
        assert.match(err.message, /末尾输出诊断/);
        assert.match(err.message, /Running step 12/);
        assert.equal(err.message.includes('sk-timeout-secret-777'), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    // 3. 无头权限默认兜底逻辑：显式传参 > CLAUDE_DEFAULT_PERMISSION_MODE > 非空 allowed_tools 兜底 dontAsk > 不传
    assert.equal(
      resolveEffectivePermissionMode('acceptEdits', ['Read'], { CLAUDE_DEFAULT_PERMISSION_MODE: 'dontAsk' }),
      'acceptEdits'
    );
    assert.equal(
      resolveEffectivePermissionMode(undefined, ['Read'], { CLAUDE_DEFAULT_PERMISSION_MODE: 'bypassPermissions' }),
      'bypassPermissions'
    );
    assert.equal(
      resolveEffectivePermissionMode('default', ['Read', 'PowerShell(ego-browser *)'], {}),
      'dontAsk'
    );
    assert.equal(resolveEffectivePermissionMode(undefined, [], {}), undefined);

    const argsWithAllowed = buildClaudeCliArgs({
      model: 'codex/gpt-6.2-sol',
      allowedTools: ['Read', 'PowerShell(ego-browser *)'],
      env: {},
    });
    assert.equal(argsWithAllowed[argsWithAllowed.indexOf('--permission-mode') + 1], 'dontAsk');

    const argsWithEnvMode = buildClaudeCliArgs({
      model: 'codex/gpt-6.2-sol',
      env: { CLAUDE_DEFAULT_PERMISSION_MODE: 'dontAsk' },
    });
    assert.equal(argsWithEnvMode[argsWithEnvMode.indexOf('--permission-mode') + 1], 'dontAsk');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('stdio 并发非阻塞：长耗时工具执行期间 magpie_swarm_state 立即返回 working 快照，不被队头阻塞', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-stdio-concurrent-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');

  let releaseSlowRequest;
  const slowRequestStarted = new Promise((resolve) => {
    // 网关收到请求时触发，确保 startDispatch 已落盘
    releaseSlowRequest = resolve;
  });
  let finishSlowRequest;
  const slowRequestGate = new Promise((resolve) => {
    finishSlowRequest = resolve;
  });

  const gateway = await startMockGateway(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      releaseSlowRequest();
      await slowRequestGate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: req.jsonBody.model,
          choices: [{ finish_reason: 'stop', message: { content: '慢任务完成' } }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const responses = [];
    const waiters = new Map();
    let outBuf = '';

    stdout.setEncoding('utf8');
    stdout.on('data', (chunk) => {
      outBuf += chunk;
      let idx = outBuf.indexOf('\n');
      while (idx !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          responses.push(msg);
          const resolver = waiters.get(msg.id);
          if (resolver) {
            waiters.delete(msg.id);
            resolver(msg);
          }
        }
        idx = outBuf.indexOf('\n');
      }
    });

    const waitForId = (id, timeoutMs = 3000) => {
      const existing = responses.find((r) => r.id === id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`等待响应 id=${id} 超时`));
        }, timeoutMs);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };

    const swarmStore = createSwarmStore({ stateFile });
    const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
    startStdioServer({ stdin, stdout, stderr, client, swarmStore });

    // 1. 发送长耗时 magpie_ask（id: 901），被网关挂起
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 901,
        method: 'tools/call',
        params: {
          name: 'magpie_ask',
          arguments: {
            model: 'workbuddy/deepseek-v4.1-flash',
            prompt: '执行慢速文档分析',
            role_name: '文档分析',
          },
        },
      })}\n`
    );

    await slowRequestStarted;

    // 2. 在 901 尚未返回前发送 magpie_swarm_state 刷新（id: 902）
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 902,
        method: 'tools/call',
        params: {
          name: 'magpie_swarm_state',
          arguments: { action: 'refresh' },
        },
      })}\n`
    );

    // 断言 902 立即返回（早于 901），且快照实时反映 working 与派工消息
    const midResp = await waitForId(902, 2000);
    assert.equal(
      responses.some((r) => r.id === 901),
      false,
      'magpie_swarm_state 必须在慢任务完成前先返回'
    );
    const midSnap = midResp.result.structuredContent;
    assert.equal(midSnap.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(midSnap.members.find((m) => m.name === '文档分析').status, 'working');
    assert.equal(
      midSnap.feed.some((f) => f.type === 'dispatch'),
      true
    );

    // 3. 放行慢任务，验证 901 正常返回后 903 刷新恢复为 idle
    finishSlowRequest();
    const slowResp = await waitForId(901, 2000);
    assert.equal(slowResp.result.isError, undefined);
    assert.match(slowResp.result.content[0].text, /慢任务完成/);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 903,
        method: 'tools/call',
        params: {
          name: 'magpie_swarm_state',
          arguments: { action: 'refresh' },
        },
      })}\n`
    );
    const endResp = await waitForId(903, 2000);
    const endSnap = endResp.result.structuredContent;
    assert.equal(endSnap.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(endSnap.members.find((m) => m.name === '文档分析').status, 'idle');
  } finally {
    finishSlowRequest?.();
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('对齐原生 Swarm 机制：stream-json 实时步数与活动上报、重启孤立 working 自愈与历史异常归档', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-native-parity-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  const workDir = path.join(tempDir, 'workspace');
  await fs.mkdir(workDir, { recursive: true });

  // 1. 验证 buildClaudeCliArgs 默认启用 stream-json --verbose
  const cliArgs = buildClaudeCliArgs({ model: 'workbuddy/deepseek-v4.1-flash', env: {} });
  assert.equal(cliArgs[cliArgs.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(cliArgs.includes('--verbose'), true);

  // 2. 验证 TodoWrite 清单解析，且细碎 Read 工具不暴露底层文件名噪音
  const todoEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: '摸清页面接口', status: 'completed' },
                { content: '梳理字段映射规则', activeForm: '正在梳理字段映射规则', status: 'in_progress' },
                { content: '汇总写入规格文档', status: 'pending' },
              ],
            },
          },
        ],
      },
    })
  );
  assert.equal(todoEvt.sessionId, 'live-sess-99');
  assert.equal(todoEvt.todoOps.length, 1);
  assert.equal(todoEvt.todoOps[0].op, 'replace');
  assert.equal(todoEvt.todoOps[0].items.length, 3);

  const minorReadEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Read',
            input: { file_path: 'c:/proj/src/round-09-details.mjs' },
          },
        ],
      },
    })
  );
  assert.equal(minorReadEvt.activity, '正在执行任务...');
  assert.equal(minorReadEvt.isGeneric, true);

  // 验证 [步骤 X/Y] 宏观文本标记与 thinking 粗体标题提取（对齐原生 Swarm，避免死板卡在“正在思考分析...”）
  const stepMarkerEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [{ type: 'text', text: '[步骤 2/4] 编写填表脚本与校验器' }],
      },
    })
  );
  assert.equal(stepMarkerEvt.todoOps[0].op, 'step_marker');
  assert.equal(stepMarkerEvt.todoOps[0].stepIndex, 2);
  assert.equal(stepMarkerEvt.todoOps[0].stepTotal, 4);
  assert.equal(stepMarkerEvt.activity, '编写填表脚本与校验器');

  const thinkingHeadingEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [
          {
            type: 'thinking',
            thinking: '**Mapping Vue form fields****Implementing ranked results**',
          },
        ],
      },
    })
  );
  assert.equal(thinkingHeadingEvt.activity, '正在实现功能代码...');
  assert.equal(thinkingHeadingEvt.isNativeChinese, false);

  const zhThinkingEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [
          {
            type: 'thinking',
            thinking: '**Implementing helper****校验匿名版 PPTX 字段完整度**',
          },
        ],
      },
    })
  );
  assert.equal(zhThinkingEvt.activity, '校验匿名版 PPTX 字段完整度');
  assert.equal(zhThinkingEvt.isNativeChinese, true);
  assert.equal(zhThinkingEvt.isGeneric, false);

  const stageTextEvt = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'live-sess-99',
      message: {
        content: [{ type: 'text', text: '我会沿用已有载荷，补写填表脚本并核对本地命令。' }],
      },
    })
  );
  assert.equal(stageTextEvt.activity, '我会沿用已有载荷，补写填表脚本并核对本地命令。');
  assert.equal(stageTextEvt.isGeneric, false);

  // 3. 验证真实子进程流式 TodoWrite 实时写入 stepIndex / stepTotal / activity，且后续细碎工具不覆盖清单进度
  const mockScript = path.join(tempDir, 'mock-stream-claude.mjs');
  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'mock-stream.cmd' : 'mock-stream.sh');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
writeLine({ type: 'system', subtype: 'init', session_id: 'stream-sess-01' });
setTimeout(() => {
  writeLine({
    type: 'assistant',
    session_id: 'stream-sess-01',
    message: {
      content: [{
        type: 'tool_use',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: '采集上传页字段', status: 'completed' },
            { content: '整理接口校验规则', activeForm: '整理接口校验规则', status: 'in_progress' },
            { content: '输出规格文档', status: 'pending' }
          ]
        }
      }]
    }
  });
}, 80);
setTimeout(() => {
  // 细碎底层工具调用不应覆盖宏观清单进度
  writeLine({
    type: 'assistant',
    session_id: 'stream-sess-01',
    message: {
      content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/tmp/round-09-details.mjs' } }]
    }
  });
}, 200);
setTimeout(() => {
  writeLine({
    type: 'result',
    session_id: 'stream-sess-01',
    result: '流式任务执行成功',
    duration_ms: 420
  });
  process.exit(0);
}, 420);
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  try {
    const swarmStore = createSwarmStore({ stateFile });
    const claudeWorker = createClaudeWorker({
      sessionsFile,
      getEnv: () => ({ ...process.env, CLAUDE_BIN: mockBin }),
    });
    const handler = createMcpHandler({
      claudeWorker,
      swarmStore,
      logError: () => {},
    });

    const longPrompt = `第一行：请执行完整回归检查\n${'详细要求与边界说明。'.repeat(30)}\n尾部校验锚点：END_OF_LONG_PROMPT`;
    const runPromise = handler.handleMessage({
      jsonrpc: '2.0',
      id: 951,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: longPrompt,
          cwd: workDir,
          model: 'workbuddy/deepseek-v4.1-flash',
          role_name: '流式探查',
        },
      },
    });

    // 在任务中途轮询快照，应观测到 sessionId 与宏观清单步骤 2/3（绝不被 round-09-details.mjs 覆盖）
    let sawTodoProgress = false;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const snap = await swarmStore.getSnapshot();
      const mem = snap.members.find((m) => m.name === '流式探查');
      if (
        mem &&
        mem.status === 'working' &&
        mem.sessionId === 'stream-sess-01' &&
        mem.stepIndex === 2 &&
        mem.stepTotal === 3 &&
        mem.activity === '整理接口校验规则'
      ) {
        sawTodoProgress = true;
        break;
      }
    }
    assert.equal(sawTodoProgress, true, '流式执行中途必须实时写入 Claude 清单步骤（stepIndex/stepTotal/activity）');

    const runResp = await runPromise;
    assert.equal(runResp.result.isError, undefined);
    assert.match(runResp.result.content[0].text, /流式任务执行成功/);

    const afterRun = await swarmStore.getSnapshot();
    const doneMem = afterRun.members.find((m) => m.name === '流式探查');
    assert.equal(doneMem.status, 'idle');
    assert.equal(doneMem.activity, undefined);
    // 任务正常完工后，步骤进度自动全部收敛为已完成（3/3 全部绿勾）
    assert.equal(doneMem.stepIndex, 3);
    assert.equal(doneMem.stepTotal, 3);
    assert.ok(Array.isArray(doneMem.todos) && doneMem.todos.every((item) => item.status === 'completed'));
    // 验证看板 feed.detail 保留完整派工长文（含换行与尾部锚点，不再被截断为 180 字）
    const dispatchFeed = afterRun.feed.find((f) => f.type === 'dispatch' && f.detail);
    assert.ok(dispatchFeed);
    assert.match(dispatchFeed.detail, /END_OF_LONG_PROMPT/);
    assert.equal(dispatchFeed.detail.includes('\n'), true);

    // 4. 验证启动自愈：构造孤立 working 状态后调用 reconcileStaleWorking
    const dStale = await swarmStore.startDispatch({
      toolName: 'claude_run',
      harness: 'claude-cli',
      model: 'codex/gpt-6.2-sol',
      roleName: '残留任务',
      title: '模拟崩溃遗留任务',
    });
    assert.ok(dStale.taskId);
    const legacyState = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const legacyTask = Object.values(legacyState.projects).flatMap((bucket) => bucket.tasks)
      .find((item) => item.id === dStale.taskId);
    delete legacyTask.ownerPid;
    await fs.writeFile(stateFile, JSON.stringify(legacyState));
    const reconciled = await swarmStore.reconcileStaleWorking();
    assert.equal(reconciled.members.find((m) => m.id === 'coordinator').status, 'idle');
    assert.equal(reconciled.members.find((m) => m.name === '残留任务').status, 'idle');
    assert.equal(reconciled.tasks.find((t) => t.id === dStale.taskId).state, 'error');

    // 5. 验证 archive_errors 一键归档历史异常成员
    const dErr = await swarmStore.startDispatch({
      toolName: 'claude_run',
      harness: 'claude-cli',
      model: 'codex/gpt-6.2-sol',
      roleName: '超时成员',
      title: '超时测试',
    });
    await swarmStore.finishDispatch(dErr, { ok: false, summary: '执行超时' });
    let errSnap = await swarmStore.getSnapshot();
    assert.equal(errSnap.members.find((m) => m.name === '超时成员').status, 'error');

    const archResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 952,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_state',
        arguments: { action: 'archive_errors' },
      },
    });
    assert.equal(archResp.result.isError, undefined);
    const archivedMem = archResp.result.structuredContent.members.find((m) => m.name === '超时成员');
    assert.equal(archivedMem.status, 'idle');
    assert.equal(archivedMem.archived, true);

    // 6. 验证 magpie_swarm_plan 支持 retire_members 清退成员与 reset_board 清空面板（保留激活态）
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 953,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: workDir,
          active: true,
          mode: 'default',
          roles: [{ name: '流式探查', model: 'workbuddy/deepseek-v4.1-flash', sessionId: 'stream-sess-01' }],
        },
      },
    });
    const retireResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 954,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: workDir,
          retire_members: ['*'],
        },
      },
    });
    assert.equal(retireResp.result.isError, undefined);
    const retiredSnap = retireResp.result.structuredContent;
    assert.equal(
      retiredSnap.members.filter((m) => m.id !== 'coordinator').every((m) => m.archived === true),
      true
    );
    assert.equal(retiredSnap.activations[0].roles.length, 0);

    const resetResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 955,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: workDir,
          active: true,
          reset_board: true,
        },
      },
    });
    assert.equal(resetResp.result.isError, undefined);
    const resetSnap = resetResp.result.structuredContent;
    assert.equal(resetSnap.members.length, 1);
    assert.equal(resetSnap.members[0].id, 'coordinator');
    assert.equal(resetSnap.tasks.length, 0);
    assert.equal(resetSnap.activations.length, 1);
    assert.equal(resetSnap.activations[0].active, true);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('按项目 cwd 分仓隔离：多项目并行互不串台、旧版 v1 自动迁移、file_paths 自动归仓与单仓清空互不干扰', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-project-buckets-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const projA = path.join(tempDir, 'project-alpha');
  const projB = path.join(tempDir, 'project-beta');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });
  const fileInB = path.join(projB, 'index.js');
  await fs.writeFile(fileInB, 'export const b = 2;\n', 'utf8');

  const gateway = await startMockGateway((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: req.jsonBody.model,
          choices: [{ finish_reason: 'stop', message: { content: '网关分析完成' } }],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // 1. 预先写入旧版 v1 单仓格式（验证自动无损迁移到 projA 分仓）
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        updatedAt: '2026-11-30T10:00:00.000Z',
        goal: { title: '老项目 Alpha 目标', line: '来自 v1 旧文件' },
        threads: [],
        members: [
          {
            id: 'coordinator',
            name: 'Coordinator',
            role: '总控协调',
            harness: 'antigravity',
            model: 'Gemini',
            status: 'idle',
            calls: 1,
            lastActiveAt: '2026-11-30T10:00:00.000Z',
          },
          {
            id: 'claude-cli:role:Alpha开发',
            name: 'Alpha开发',
            role: 'Alpha开发',
            harness: 'claude-cli',
            model: 'codex/gpt-6.2-sol',
            status: 'idle',
            calls: 1,
            cwd: projA,
            lastActiveAt: '2026-11-30T10:00:00.000Z',
          },
        ],
        tasks: [],
        edges: [],
        feed: [],
        activations: [{ cwd: projA, active: true, mode: 'default', updatedAt: '2026-11-30T10:00:00.000Z' }],
      }),
      'utf8'
    );

    const swarmStore = createSwarmStore({ stateFile });
    const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
    const handler = createMcpHandler({ client, swarmStore, logError: () => {} });

    const migratedSnap = await swarmStore.getSnapshot();
    assert.equal(migratedSnap.currentProject.label, 'project-alpha');
    assert.equal(migratedSnap.goal.title, '老项目 Alpha 目标');
    assert.equal(migratedSnap.members.some((m) => m.name === 'Alpha开发'), true);

    // 2. 开启第二个项目 projB，并派发任务；验证两仓完全隔离
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 971,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: projB,
          active: true,
          mode: 'default',
          goal: { title: 'Beta 新项目', line: '独立分仓互不干扰' },
        },
      },
    });

    // 不传 cwd、仅传 projB 下的 file_paths，应自动归入 projB 分仓
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 972,
      method: 'tools/call',
      params: {
        name: 'magpie_review_files',
        arguments: {
          model: 'workbuddy/deepseek-v4.1-flash',
          file_paths: [fileInB],
          role_name: 'Beta评审',
        },
      },
    });

    const boardA = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 973,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: { cwd: projA } },
    });
    const snapA = boardA.result.structuredContent;
    assert.equal(snapA.projects.length, 2);
    assert.equal(snapA.currentProject.label, 'project-alpha');
    assert.equal(snapA.members.some((m) => m.name === 'Alpha开发'), true);
    assert.equal(snapA.members.some((m) => m.name === 'Beta评审'), false);

    const boardB = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 974,
      method: 'tools/call',
      params: { name: 'magpie_swarm_board', arguments: { cwd: projB } },
    });
    const snapB = boardB.result.structuredContent;
    assert.equal(snapB.currentProject.label, 'project-beta');
    assert.equal(snapB.members.some((m) => m.name === 'Beta评审'), true);
    assert.equal(snapB.members.some((m) => m.name === 'Alpha开发'), false);

    // 3. 仅清空 projB 分仓，确认 projA 数据完好无损
    const clearB = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 975,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_state',
        arguments: { action: 'clear', project_key: snapB.currentProject.key },
      },
    });
    assert.equal(clearB.result.structuredContent.members.length, 1);

    const afterClearA = await swarmStore.getSnapshot({ cwd: projA });
    assert.equal(afterClearA.members.some((m) => m.name === 'Alpha开发'), true);
    assert.equal(afterClearA.goal.title, '老项目 Alpha 目标');
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('各项目分仓支持总控自行敲定 leader_name 且互不串台', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-leader-name-'));
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const projA = path.join(tempDir, 'memory-project');
  const projB = path.join(tempDir, 'scheme-project');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });

  const swarmStore = createSwarmStore({ stateFile });
  const client = new MagpieClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1000 });
  const handler = createMcpHandler({ client, swarmStore, logError: () => {} });

  try {
    // 项目 A 设定自定义总控名
    const resA = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 981,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: projA,
          active: true,
          mode: 'default',
          leader_name: '记忆架构主理人',
          goal: { title: '个人记忆系统', line: 'Phase 1 开发' },
        },
      },
    });
    assert.equal(resA.result.isError, undefined);
    assert.match(resA.result.content[0].text, /项目总控：记忆架构主理人/);
    assert.equal(
      resA.result.structuredContent.members.find((m) => m.id === 'coordinator').name,
      '记忆架构主理人'
    );

    // 项目 B 设定另一个自定义总控名
    const resB = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 982,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: projB,
          active: true,
          mode: 'default',
          leader_name: '方案交付掌舵手',
          goal: { title: '方案自动化', line: '端到端联调' },
        },
      },
    });
    assert.equal(resB.result.isError, undefined);
    assert.match(resB.result.content[0].text, /项目总控：方案交付掌舵手/);

    // 项目 A 后续更新目标时不传 leader_name，应保持原自定义名字不变
    const resA2 = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 983,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: projA,
          goal: { title: '个人记忆系统 v2', line: '保持总控名不变' },
        },
      },
    });
    assert.equal(
      resA2.result.structuredContent.members.find((m) => m.id === 'coordinator').name,
      '记忆架构主理人'
    );

    // 核对两个项目仓完全隔离
    const snapA = await swarmStore.getSnapshot({ cwd: projA });
    const snapB = await swarmStore.getSnapshot({ cwd: projB });
    assert.equal(snapA.members.find((m) => m.id === 'coordinator').name, '记忆架构主理人');
    assert.equal(snapB.members.find((m) => m.id === 'coordinator').name, '方案交付掌舵手');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('实战反馈 P0/P1/P2：平滑转后台、claude_task_status 完整回复、结构化超时断点与推理 max_tokens 保护', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-field-opt-'));
  const workDir = path.join(tempDir, 'proj');
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  await fs.mkdir(workDir, { recursive: true });

  // 1. Mock 真实流式子进程（支持异步慢完成 + 结构化断点超时两种模式）
  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'stream-claude.cmd' : 'stream-claude.sh');
  const mockScript = path.join(tempDir, 'stream-claude.mjs');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (prompt.includes('CASE_TIMEOUT_CP')) {
  emit({ type: 'system', subtype: 'init', session_id: 'cp-sess-99' });
  emit({
    type: 'assistant',
    session_id: 'cp-sess-99',
    message: {
      content: [
        { type: 'text', text: '[步骤 2/3] 正在校验脚本输出' },
        { type: 'tool_use', name: 'Write', input: { file_path: 'scripts/demo.mjs' } },
        { type: 'tool_use', name: 'PowerShell', input: { command: 'node verify.mjs --strict' } }
      ]
    }
  });
  setInterval(() => {}, 1000);
} else {
  emit({ type: 'system', subtype: 'init', session_id: 'bg-sess-01' });
  emit({
    type: 'assistant',
    session_id: 'bg-sess-01',
    message: {
      content: [
        { type: 'text', text: '[步骤 1/2] 正在编写核心脚本' },
        { type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.mjs' } }
      ]
    }
  });
  setTimeout(() => {
    const fullReply = [
      '全部 3 项交付已完成：',
      '1. 修改文件：src/app.mjs（新增异步任务轮询与断点持久化）',
      '2. 实测验证：node --test 退出码 0，17/17 全部通过，无回归。',
      '3. 完整尾部校验标记：FULL_RESULT_TAIL_VERIFIED_2026_' + 'X'.repeat(220)
    ].join('\\n');
    emit({
      type: 'result',
      session_id: 'bg-sess-01',
      is_error: false,
      duration_ms: 260,
      total_cost_usd: 0.012,
      result: fullReply
    });
    process.exit(0);
  }, 260);
}
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  // 2. Mock 网关验证 max_tokens 放宽与空输出 length 诊断
  let callIdx = 0;
  const gateway = await startMockGateway((req, res) => {
    if (req.url === '/v1/chat/completions') {
      callIdx += 1;
      if (callIdx === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl-mt-1',
            model: req.jsonBody.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '推理完成：已放宽输出上限。' },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cmpl-mt-2',
          model: req.jsonBody.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '' },
              finish_reason: 'length',
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const swarmStore = createSwarmStore({ stateFile });
  const claudeWorker = createClaudeWorker({
    sessionsFile,
    getEnv: () => ({ ...process.env, CLAUDE_BIN: mockBin }),
  });
  const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 5000 });
  const handler = createMcpHandler({ client, claudeWorker, swarmStore, logError: () => {} });

  try {
    // 场景 A：wait_ms 到期平滑转后台，不报错不杀进程；随后通过 claude_task_status 等待并拿回完整未截断回复
    const bgStart = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 991,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: '执行重型编码任务',
          cwd: workDir,
          model: 'codex/gpt-6.2-sol',
          role_name: '后台开发',
          wait_ms: 80,
        },
      },
    });
    assert.equal(bgStart.result.isError, undefined);
    assert.match(bgStart.result.content[0].text, /任务已转入后台继续运行/);
    const taskId = bgStart.result.structuredContent?.task_id;
    assert.ok(taskId);

    const midSnap = await swarmStore.getSnapshot({ cwd: workDir });
    assert.equal(midSnap.members.find((m) => m.name === '后台开发').status, 'working');

    const statusResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 992,
      method: 'tools/call',
      params: {
        name: 'claude_task_status',
        arguments: { task_id: taskId, wait_ms: 3000 },
      },
    });
    assert.equal(statusResp.result.isError, undefined);
    assert.match(statusResp.result.content[0].text, /status: done/);
    assert.match(statusResp.result.content[0].text, /退出码: 0/);
    assert.match(statusResp.result.content[0].text, /FULL_RESULT_TAIL_VERIFIED_2026_/);

    // 后台完成后 Swarm 面板自动收敛为 idle
    await new Promise((r) => setTimeout(r, 30));
    const endSnap = await swarmStore.getSnapshot({ cwd: workDir });
    assert.equal(endSnap.members.find((m) => m.name === '后台开发').status, 'idle');

    // claude_list_sessions 按 session_id 也可拉取完整末次回复
    const sessDetail = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 993,
      method: 'tools/call',
      params: {
        name: 'claude_list_sessions',
        arguments: { session_id: 'bg-sess-01' },
      },
    });
    assert.equal(sessDetail.result.isError, undefined);
    assert.match(sessDetail.result.content[0].text, /【末次完整回复】/);
    assert.match(sessDetail.result.content[0].text, /FULL_RESULT_TAIL_VERIFIED_2026_/);

    // 场景 B：超时强杀时返回结构化断点摘要并记入 session_id
    const timeoutResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 994,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: 'CASE_TIMEOUT_CP',
          cwd: workDir,
          role_name: '超时断点测试',
          timeout_ms: 1000,
          wait_ms: 5000,
        },
      },
    });
    assert.equal(timeoutResp.result.isError, true);
    const timeoutText = timeoutResp.result.content[0].text;
    assert.match(timeoutText, /【结构化断点摘要】/);
    assert.match(timeoutText, /cp-sess-99/);
    assert.match(timeoutText, /scripts\/demo\.mjs/);
    assert.match(timeoutText, /PowerShell: node verify\.mjs --strict/);
    assert.match(timeoutText, /正在校验脚本输出/);

    // 场景 C：带 effort 且 max_tokens < 1024 自动放宽至 2048；空正文+length 返回明确诊断
    const safeMtResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 995,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: {
          model: 'workbuddy/deepseek-v4.1-flash',
          prompt: '简述方案要点',
          effort: 'medium',
          max_tokens: 400,
        },
      },
    });
    assert.equal(safeMtResp.result.isError, undefined);
    assert.equal(gateway.requests[0].jsonBody.max_tokens, 2048);
    assert.match(safeMtResp.result.content[0].text, /max_tokens 已从 400 自动放宽至 2048/);

    const emptyLenResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 996,
      method: 'tools/call',
      params: {
        name: 'magpie_ask',
        arguments: {
          model: 'workbuddy/deepseek-v4.1-flash',
          prompt: '极短上限测试',
          max_tokens: 100,
        },
      },
    });
    assert.equal(emptyLenResp.result.isError, undefined);
    assert.match(emptyLenResp.result.content[0].text, /结束原因为 length/);
    assert.match(emptyLenResp.result.content[0].text, /推理思考 token 耗尽/);
  } finally {
    await gateway.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('主控真实运行态监测：自动按 cwd 绑定 Antigravity 会话、实时同步 working/focus/idle、换会话自切与过期防卡死', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-coord-mon-'));
  const projMem = path.join(tempDir, 'demo-memory-app');
  const brainDir = path.join(tempDir, 'brain');
  const stateFile = path.join(tempDir, '.swarm-state.json');
  await fs.mkdir(projMem, { recursive: true });

  const cid1 = 'conv-mem-session-1';
  const cid2 = 'conv-mem-session-2';
  const log1 = path.join(brainDir, cid1, '.system_generated', 'logs', 'transcript.jsonl');
  const log2 = path.join(brainDir, cid2, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(log1), { recursive: true });
  await fs.mkdir(path.dirname(log2), { recursive: true });

  let fakeNow = Date.now();
  const swarmStore = createSwarmStore({ stateFile });
  const coordinatorMonitor = createCoordinatorMonitor({
    brainDir,
    nowFn: () => fakeNow,
    staleMs: 6 * 60 * 1000,
  });
  const client = new MagpieClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1000 });
  const handler = createMcpHandler({
    client,
    swarmStore,
    coordinatorMonitor,
    logError: () => {},
  });

  const writeTranscript = async (filePath, records) => {
    const body = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
    await fs.writeFile(filePath, body, 'utf8');
  };

  try {
    // 1. 初始化项目分仓（未显式传 conversation_id，验证自动发现绑定）
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1001,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_plan',
        arguments: {
          cwd: projMem,
          active: true,
          mode: 'default',
          leader_name: '织梦总控',
          goal: { title: '个人记忆系统', line: 'Phase 1 开发' },
        },
      },
    });

    const t1 = new Date(fakeNow - 3000).toISOString();
    const t2 = new Date(fakeNow - 1000).toISOString();
    await writeTranscript(log1, [
      { step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: t1, content: '检查任务' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t2,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('检查后台 Minor 修复任务完成情况') },
          },
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: JSON.stringify('magpie-bridge_magpie-bridge'),
              ToolName: JSON.stringify('magpie_swarm_plan'),
              Arguments: JSON.stringify({ cwd: projMem, active: true }),
            },
          },
        ],
      },
    ]);

    const stateWorking = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1002,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh', cwd: projMem } },
    });
    const coordWorking = stateWorking.result.structuredContent.members.find((m) => m.id === 'coordinator');
    assert.equal(coordWorking.name, '织梦总控');
    assert.equal(coordWorking.status, 'working');
    assert.equal(coordWorking.activity, '检查后台 Minor 修复任务完成情况');

    // 2. 主控完成本轮回复 -> 立即切回 idle 并清空实时 activity
    fakeNow += 2000;
    await writeTranscript(log1, [
      { step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: t1, content: '检查任务' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t2,
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: JSON.stringify('magpie-bridge_magpie-bridge'),
              ToolName: JSON.stringify('magpie_swarm_plan'),
              Arguments: JSON.stringify({ cwd: projMem, active: true }),
            },
          },
        ],
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(fakeNow).toISOString(),
        content: '检查完毕，请指示下一步。',
      },
    ]);

    const stateIdle = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1003,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh', cwd: projMem } },
    });
    const coordIdle = stateIdle.result.structuredContent.members.find((m) => m.id === 'coordinator');
    assert.equal(coordIdle.status, 'idle');
    assert.equal(coordIdle.activity, undefined);

    // 3. 用户新发消息（主控刚收到 USER_INPUT 正在思考） -> 立即切回 working
    fakeNow += 2000;
    await writeTranscript(log1, [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t2,
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: JSON.stringify('magpie-bridge_magpie-bridge'),
              ToolName: JSON.stringify('magpie_swarm_plan'),
              Arguments: JSON.stringify({ cwd: projMem, active: true }),
            },
          },
        ],
      },
      {
        step_index: 4,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(fakeNow).toISOString(),
        content: '开始下一轮',
      },
    ]);

    const stateUserInput = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1004,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh', cwd: projMem } },
    });
    const coordUserInput = stateUserInput.result.structuredContent.members.find(
      (m) => m.id === 'coordinator'
    );
    assert.equal(coordUserInput.status, 'working');
    assert.equal(coordUserInput.activity, '正在分析用户需求...');

    // 4. 同项目新开接续会话 cid2（超过冷却窗口后自动切换监控到最新会话）
    fakeNow += 6000;
    await writeTranscript(log2, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(fakeNow).toISOString(),
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('新会话接续 Phase 2 联调') },
          },
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: JSON.stringify('magpie-bridge_magpie-bridge'),
              ToolName: JSON.stringify('claude_resume'),
              Arguments: JSON.stringify({ cwd: projMem, session_id: 's-1', prompt: '继续' }),
            },
          },
        ],
      },
    ]);
    // 确保 log2 的文件 mtime 晚于 log1
    const futureSec = (Date.now() + 5000) / 1000;
    await fs.utimes(log2, futureSec, futureSec);

    const stateSwitched = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1005,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh', cwd: projMem } },
    });
    const coordSwitched = stateSwitched.result.structuredContent.members.find(
      (m) => m.id === 'coordinator'
    );
    assert.equal(coordSwitched.status, 'working');
    assert.equal(coordSwitched.activity, '新会话接续 Phase 2 联调');

    // 5. 超过 6 分钟无新写入 -> 防卡死自动回落为 idle
    fakeNow += 10 * 60 * 1000;
    const stateStale = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1006,
      method: 'tools/call',
      params: { name: 'magpie_swarm_state', arguments: { action: 'refresh', cwd: projMem } },
    });
    const coordStale = stateStale.result.structuredContent.members.find((m) => m.id === 'coordinator');
    assert.equal(coordStale.status, 'idle');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('零 Token 后台哨兵 wait-tasks.mjs：全部终态唤醒、--any 任一唤醒、缺失宽限退出与提示语生成', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-wait-tasks-'));
  const tasksFile = path.join(tempDir, '.claude-tasks.json');

  const writeTasks = async (tasks) => {
    await fs.writeFile(tasksFile, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8');
  };

  const runWaitCli = (cliArgs) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [DEFAULT_WAIT_TASKS_SCRIPT, ...cliArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

  try {
    // 1. formatRunningTaskOutput 生成可直接执行的零 Token 哨兵命令
    const hintText = formatRunningTaskOutput(
      {
        task_id: 'ctask_demo_01',
        status: 'running',
        role_name: '检索研发',
        model: 'codex/gpt-6.2-sol',
        started_at: new Date().toISOString(),
      },
      { switchedToBackground: true, tasksFile }
    );
    assert.match(hintText, /wait-tasks\.mjs/);
    assert.match(hintText, /ctask_demo_01/);
    assert.match(hintText, /--store/);
    assert.match(hintText, /零 Token 真休眠/);

    // 2. --all 模式：2 个任务先后完成，等全部非 running 时才退出 0
    await writeTasks([
      {
        task_id: 'ctask_a',
        status: 'running',
        role_name: '检索研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-a',
        activity: '修改代码',
      },
      {
        task_id: 'ctask_b',
        status: 'running',
        role_name: '接口研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-b',
        activity: '运行测试',
      },
    ]);

    const waitAllPromise = runWaitCli([
      'ctask_a',
      'ctask_b',
      '--all',
      '--store',
      tasksFile,
      '--interval',
      '100',
      '--timeout',
      '5000',
    ]);

    await new Promise((r) => setTimeout(r, 140));
    await writeTasks([
      {
        task_id: 'ctask_a',
        status: 'done',
        role_name: '检索研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-a',
        duration_ms: 1200,
      },
      {
        task_id: 'ctask_b',
        status: 'running',
        role_name: '接口研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-b',
        activity: '最后收尾',
      },
    ]);

    await new Promise((r) => setTimeout(r, 180));
    await writeTasks([
      {
        task_id: 'ctask_a',
        status: 'done',
        role_name: '检索研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-a',
        duration_ms: 1200,
      },
      {
        task_id: 'ctask_b',
        status: 'error',
        role_name: '接口研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-b',
        duration_ms: 2100,
      },
    ]);

    const allRes = await waitAllPromise;
    assert.equal(allRes.code, 0);
    assert.match(allRes.stdout, /全部完成唤醒/);
    assert.match(allRes.stdout, /ctask_a \| 状态: done/);
    assert.match(allRes.stdout, /ctask_b \| 状态: error/);
    assert.match(allRes.stdout, /claude_task_status\(\{ task_id: "ctask_a", wait_ms: 0 \}\)/);

    // 3. 默认模式（无需传 --any）：任一完成即唤醒，并自动输出剔除已完成 ID 后的下一轮续等命令
    await writeTasks([
      { task_id: 'ctask_c', status: 'running', role_name: '甲' },
      { task_id: 'ctask_d', status: 'running', role_name: '乙' },
    ]);
    const waitAnyPromise = runWaitCli([
      'ctask_c',
      'ctask_d',
      '--store',
      tasksFile,
      '--interval',
      '100',
      '--timeout',
      '5000',
    ]);
    await new Promise((r) => setTimeout(r, 150));
    await writeTasks([
      { task_id: 'ctask_c', status: 'done', role_name: '甲', duration_ms: 500 },
      { task_id: 'ctask_d', status: 'running', role_name: '乙', activity: '还在跑' },
    ]);
    const anyRes = await waitAnyPromise;
    assert.equal(anyRes.code, 0);
    assert.match(anyRes.stdout, /任一完成即唤醒/);
    assert.match(anyRes.stdout, /ctask_c \| 状态: done/);
    assert.match(anyRes.stdout, /仍需等待的任务（1 个）：ctask_d/);
    const nextCmdLine = anyRes.stdout
      .split(/\r?\n/)
      .find((line) => line.includes('wait-tasks.mjs') && line.includes('ctask_d'));
    assert.ok(nextCmdLine, '应自动附带剩余运行中任务的下一轮续等命令');
    assert.ok(!nextCmdLine.includes('ctask_c'), '下一轮续等命令绝不能再带入已完成的 task_id');
    assert.match(anyRes.stdout, /ctask_d \| 状态: running/);

    // 4. 缺失 task_id 超过宽限期立即唤醒告警，不死等
    const missingRes = await runWaitCli([
      'ctask_not_exist',
      '--store',
      tasksFile,
      '--interval',
      '100',
      '--missing-grace',
      '120',
      '--timeout',
      '5000',
    ]);
    assert.equal(missingRes.code, 0);
    assert.match(missingRes.stdout, /ctask_not_exist \| 状态: missing/);

    // 5. MCP 宿主进程意外退出（owner_pid 已不存在）：哨兵立刻判定 interrupted 提前唤醒，不白等兜底超时
    const deadPid = await new Promise((resolve, reject) => {
      const dummy = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      const pid = dummy.pid;
      dummy.on('error', reject);
      dummy.on('close', () => resolve(pid));
    });
    await writeTasks([
      {
        task_id: 'ctask_orphaned',
        status: 'running',
        owner_pid: deadPid,
        role_name: '检索研发',
        model: 'codex/gpt-6.2-sol',
        session_id: 'sess-orphan-1',
        activity: '正在写入索引层',
      },
    ]);
    const t0 = Date.now();
    const orphanRes = await runWaitCli([
      'ctask_orphaned',
      '--store',
      tasksFile,
      '--interval',
      '100',
      '--timeout',
      '10000',
    ]);
    assert.equal(orphanRes.code, 0);
    assert.ok(Date.now() - t0 < 4000, '应立即检测到 owner_pid 退出并提前唤醒，而不是等满 10s 超时');
    assert.match(orphanRes.stdout, /后台任务意外中断/);
    assert.match(orphanRes.stdout, /ctask_orphaned \| 状态: interrupted/);
    assert.match(orphanRes.stdout, /session_id: sess-orphan-1/);
    assert.match(orphanRes.stdout, /claude_resume/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('步骤计划解析 [步骤计划]：支持单行与多行计划，未执行步骤保留具体中文描述不退化为占位符', () => {
  // 1. 单行管道分隔版 + 紧跟 [步骤 1/4]
  const tracker = createTodoProgressTracker();
  const evt1 = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'plan-sess-1',
      message: {
        content: [
          {
            type: 'text',
            text:
              '[步骤计划] 1. 核对上一轮反例与隔离边界 | 2. 运行隔离全量 pytest | 3. 重跑并发探针 | 4. 汇总签收结论\n[步骤 1/4] 核对上一轮反例与隔离边界',
          },
        ],
      },
    })
  );
  assert.ok(evt1 && Array.isArray(evt1.todoOps) && evt1.todoOps.length === 2);
  tracker.applyOps(evt1.todoOps);
  const p1 = tracker.getProgress();
  assert.equal(p1.stepIndex, 1);
  assert.equal(p1.stepTotal, 4);
  assert.equal(p1.todos[0].status, 'in_progress');
  assert.equal(p1.todos[3].status, 'pending');
  assert.equal(p1.todos[3].text, '汇总签收结论');

  // 2. 推进至第 3 步时，第 4 步依然保持具体中文计划描述，不被 "步骤 4" 覆盖
  const evt3 = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      session_id: 'plan-sess-1',
      message: {
        content: [{ type: 'text', text: '[步骤 3/4] 重跑预算与并发探针' }],
      },
    })
  );
  tracker.applyOps(evt3.todoOps);
  const p3 = tracker.getProgress();
  assert.equal(p3.stepIndex, 3);
  assert.equal(p3.todos[0].status, 'completed');
  assert.equal(p3.todos[1].status, 'completed');
  assert.equal(p3.todos[2].status, 'in_progress');
  assert.equal(p3.todos[2].text, '重跑预算与并发探针');
  assert.equal(p3.todos[3].status, 'pending');
  assert.equal(p3.todos[3].text, '汇总签收结论');

  // 3. 多行编号列表版解析
  const multi = extractStepPlanFromText(
    '【步骤计划】\n1. 读取设计稿\n2. 编写组件与样式\n3. 实机截图验收\n[步骤 1/3] 读取设计稿'
  );
  assert.deepEqual(multi, ['读取设计稿', '编写组件与样式', '实机截图验收']);
});

test('可暂停与可续跑机制：支持 claude_task_status(action=cancel) 与面板 magpie_swarm_state(cancel_task) 安全终止进程并保留断点', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-pause-test-'));
  const workDir = path.join(tempDir, 'proj');
  const stateFile = path.join(tempDir, '.swarm-state.json');
  const sessionsFile = path.join(tempDir, '.sessions.json');
  await fs.mkdir(workDir, { recursive: true });

  const mockBin = path.join(tempDir, process.platform === 'win32' ? 'long-claude.cmd' : 'long-claude.sh');
  const mockScript = path.join(tempDir, 'long-claude.mjs');
  await fs.writeFile(
    mockScript,
    `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sid = prompt.includes('WORKER_B') ? 'pause-sess-B' : 'pause-sess-A';
emit({ type: 'system', subtype: 'init', session_id: sid });
emit({
  type: 'assistant',
  session_id: sid,
  message: {
    content: [
      { type: 'text', text: '[步骤计划] 1. 读取源码 | 2. 修改逻辑 | 3. 跑测试\\n[步骤 2/3] 正在修改核心逻辑' },
      { type: 'tool_use', name: 'Edit', input: { file_path: 'src/core.mjs' } }
    ]
  }
});
setInterval(() => {}, 1000);
`,
    'utf8'
  );
  if (process.platform === 'win32') {
    await fs.writeFile(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    await fs.writeFile(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    await fs.chmod(mockBin, 0o755);
  }

  const swarmStore = createSwarmStore({ stateFile });
  const claudeWorker = createClaudeWorker({
    sessionsFile,
    getEnv: () => ({ ...process.env, CLAUDE_BIN: mockBin }),
  });
  const handler = createMcpHandler({
    client: new MagpieClient({ baseUrl: 'http://127.0.0.1:9999' }),
    claudeWorker,
    swarmStore,
    coordinatorMonitor: null,
  });

  try {
    // 启动 2 个后台长跑任务
    const startA = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1101,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: 'WORKER_A 重构检索层',
          cwd: workDir,
          model: 'codex/gpt-6.2-sol',
          role_name: '检索研发',
          async: true,
        },
      },
    });
    const startB = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1102,
      method: 'tools/call',
      params: {
        name: 'claude_run',
        arguments: {
          prompt: 'WORKER_B 重构接口层',
          cwd: workDir,
          model: 'workbuddy/glm-5.4',
          role_name: '接口研发',
          async: true,
        },
      },
    });
    const taskIdA = startA.result.structuredContent?.task_id;
    const taskIdB = startB.result.structuredContent?.task_id;
    assert.ok(taskIdA && taskIdB);

    // 等子进程输出 init 和进度事件落盘
    await new Promise((r) => setTimeout(r, 450));

    // 场景 A：总控通过 claude_task_status(action="cancel") 精准暂停 A
    const cancelA = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1103,
      method: 'tools/call',
      params: {
        name: 'claude_task_status',
        arguments: {
          action: 'cancel',
          task_id: taskIdA,
          reason: '需求调整先暂停',
        },
      },
    });
    assert.equal(cancelA.result.isError, undefined);
    assert.equal(cancelA.result.structuredContent?.cancelled_count, 1);
    assert.match(cancelA.result.content[0].text, /已暂停 1 个，已结束 0 个，未确认退出 0 个/);
    assert.match(cancelA.result.content[0].text, /pause-sess-A/);

    // 查 A 的任务状态：应为 paused（非 error）且保留断点与续跑命令
    const checkA = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1104,
      method: 'tools/call',
      params: {
        name: 'claude_task_status',
        arguments: { task_id: taskIdA, wait_ms: 0 },
      },
    });
    assert.equal(checkA.result.isError, undefined);
    assert.equal(checkA.result.structuredContent?.status, 'paused');
    assert.match(checkA.result.content[0].text, /status: paused/);
    assert.match(checkA.result.content[0].text, /claude_resume/);

    // 此时 Swarm 面板里 检索研发 干净回落为 idle（不标红），接口研发 仍在 working
    const midSnap = await swarmStore.getSnapshot({ cwd: workDir });
    assert.equal(midSnap.members.find((m) => m.name === '检索研发').status, 'idle');
    assert.equal(midSnap.members.find((m) => m.name === '接口研发').status, 'working');
    assert.equal(midSnap.tasks.find((t) => t.title.includes('WORKER_A')).state, 'paused');

    // 场景 B：用户在面板点击「全部暂停」触发 magpie_swarm_state(action="cancel_task")
    const cancelAllResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1105,
      method: 'tools/call',
      params: {
        name: 'magpie_swarm_state',
        arguments: {
          action: 'cancel_task',
          cwd: workDir,
          all: true,
        },
      },
    });
    assert.equal(cancelAllResp.result.isError, undefined);
    const finalSnap = cancelAllResp.result.structuredContent;
    assert.equal(finalSnap.members.find((m) => m.name === '接口研发').status, 'idle');
    assert.equal(finalSnap.tasks.find((t) => t.title.includes('WORKER_B')).state, 'paused');

    const checkB = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1106,
      method: 'tools/call',
      params: {
        name: 'claude_task_status',
        arguments: { task_id: taskIdB, wait_ms: 0 },
      },
    });
    assert.equal(checkB.result.structuredContent?.status, 'paused');
    assert.equal(checkB.result.structuredContent?.session_id, 'pause-sess-B');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('跨平台一键安装脚本 install-plugin.mjs：正确渲染通用模板且零占位符残留', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-install-test-'));
  const targetDir = path.join(tempDir, 'plugins', 'magpie-bridge');
  const dataDir = path.join(tempDir, 'plugin_data', 'magpie-bridge');
  const scriptPath = path.resolve(__dirname, '../scripts/install-plugin.mjs');

  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          scriptPath,
          '--target',
          targetDir,
          '--data-dir',
          dataDir,
          '--base-url',
          'http://127.0.0.1:4000',
          '--permission-mode',
          'acceptEdits',
          '--skip-check',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Magpie Swarm 插件配置已写入/);

    const mcpCfg = JSON.parse(await fs.readFile(path.join(targetDir, 'mcp_config.json'), 'utf8'));
    const srv = mcpCfg.mcpServers['magpie-bridge'];
    assert.ok(srv.args[0].endsWith('/src/server.mjs'));
    assert.equal(srv.env.MAGPIE_BASE_URL, 'http://127.0.0.1:4000');
    assert.equal(srv.env.CLAUDE_DEFAULT_PERMISSION_MODE, 'acceptEdits');
    assert.ok(!JSON.stringify(mcpCfg).includes('{{'));

    const pluginMeta = JSON.parse(await fs.readFile(path.join(targetDir, 'plugin.json'), 'utf8'));
    assert.equal(pluginMeta.author, 'sterben');

    const skillText = await fs.readFile(path.join(targetDir, 'skills', 'magpie', 'SKILL.md'), 'utf8');
    assert.ok(!skillText.includes('{{'));
    assert.match(skillText, /wait-tasks\.mjs/);
    assert.match(skillText, /--store/);
    assert.match(skillText, /magpie_swarm_plan.*紧接调用 `magpie_swarm_board\(\{ cwd \}\)`/);
    assert.match(skillText, /\.magpie-handoff\/.*\.gitignore/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

const SPRINT = 'v2.0.1';
const INSTALL_SCRIPT = path.resolve(__dirname, '../scripts/install-plugin.mjs');
const SWARM_MODULE = new URL('../src/swarm-store.mjs', import.meta.url).href;
const WORKER_MODULE = new URL('../src/claude-worker.mjs', import.meta.url).href;

async function testDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-v201-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(args, options) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { timeout: 15_000, ...options }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(assertion, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

async function callTool(handler, name, args) {
  const reply = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: args } });
  return reply.result;
}

test(`${SPRINT} 跨进程并发写入三种存储，回收陈旧锁且保留在线任务`, async (t) => {
  const dir = await testDirectory(t);
  const stateFile = path.join(dir, 'swarm-state.json');
  const sessionsFile = path.join(dir, 'sessions.json');
  const tasksFile = path.join(dir, '.claude-tasks.json');
  // Use an absent PID outside the usual allocation range so Windows cannot
  // immediately recycle a just-exited test child's PID for a contender.
  const absentPid = 2 ** 31 - 4;
  assert.equal(isPidAlive(absentPid), false);
  const staleAt = Date.now() - 60_000;
  await fs.writeFile(`${stateFile}.lock`, JSON.stringify({ pid: absentPid, createdAt: staleAt, staleMs: 30_000 }));
  await fs.writeFile(`${stateFile}.lock.lock`, String(absentPid));
  await fs.utimes(`${stateFile}.lock.lock`, new Date(staleAt), new Date(staleAt));
  const producer = `
    import path from 'node:path';
    import { createSwarmStore } from ${JSON.stringify(SWARM_MODULE)};
    import { upsertManagedSession, upsertManagedTask } from ${JSON.stringify(WORKER_MODULE)};
    const [dir, worker] = process.argv.slice(1);
    const store = createSwarmStore({ stateFile: path.join(dir, 'swarm-state.json') });
    for (let i = 0; i < 7; i++) {
      const id = worker + '-' + i;
      await Promise.all([
        store.startDispatch({ cwd: path.join(dir, worker), title: id, toolName: 'claude_run', harness: 'claude-cli' }),
        upsertManagedSession({ session_id: id }, path.join(dir, 'sessions.json')),
        upsertManagedTask({ task_id: id, status: 'running', owner_pid: process.pid }, path.join(dir, '.claude-tasks.json')),
      ]);
    }
    process.stdout.write('ready\\n');
    if (worker === 'live') process.stdin.resume();
  `;
  const live = spawn(process.execPath, ['--input-type=module', '-e', producer, dir, 'live']);
  const liveClosed = once(live, 'close');
  t.after(() => { live.stdin.end(); return liveClosed; });
  const ready = Promise.race([
    once(live.stdout, 'data'), liveClosed.then(() => { throw new Error('在线实例没有启动'); }),
  ]);
  const other = await Promise.all(['dead-a', 'dead-b'].map((id) => runNode(['--input-type=module', '-e', producer, dir, id])));
  for (const result of other) assert.equal(result.code, 0, result.stderr);
  await ready;
  assert.equal((await readManagedSessions(sessionsFile)).length, 21);
  assert.equal((await readManagedTasks(tasksFile)).length, 21);
  const store = createSwarmStore({ stateFile });
  const reconciled = await store.reconcileStaleWorking();
  assert.equal(reconciled.projects.length, 3);
  const liveBoard = await store.getSnapshot({ cwd: path.join(dir, 'live') });
  assert.equal(liveBoard.tasks.length, 7);
  assert.ok(liveBoard.tasks.every((row) => row.state === 'working' && row.ownerPid === live.pid));
  assert.equal(liveBoard.members.find((member) => member.id !== 'coordinator').status, 'working');
  const deadBoard = await store.getSnapshot({ cwd: path.join(dir, 'dead-a') });
  assert.equal(deadBoard.tasks.filter((row) => row.state === 'error').length, 7);
  const worker = createClaudeWorker({ sessionsFile, tasksFile });
  assert.equal((await worker.getTaskStatus({ taskId: 'live-0' })).record.status, 'running');
  assert.equal((await worker.getTaskStatus({ taskId: 'dead-a-0' })).record.status, 'error');
  const cancel = await worker.cancelTasks({ taskId: 'live-0' });
  assert.equal(cancel.cancelledCount, 0);
  assert.equal(cancel.unconfirmedCount, 1);
  assert.equal((await fs.readdir(dir)).filter((name) => /\.(lock|tmp)$/.test(name)).length, 0);
  live.stdin.end();
  await liveClosed;
});

test(`${SPRINT} 活跃文件锁超龄时仍独占，事务异常后释放`, async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'state.json');
  const entered = deferred();
  const release = deferred();
  const holder = withFileTransaction(file, async () => {
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${file}.lock`, old, old);
    entered.resolve();
    await release.promise;
    throw new Error('fixture aborted');
  });
  const rejects = assert.rejects(holder, /fixture aborted/);
  await entered.promise;
  const module = new URL('../src/file-transaction.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withFileTransaction } from ${JSON.stringify(module)};
    console.log('trying');
    await withFileTransaction(process.argv[1], () => console.log('acquired'));
  `, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  try {
    await until(() => assert.match(output, /trying/));
    await delay(120);
    assert.doesNotMatch(output, /acquired/);
  } finally {
    release.resolve();
    await rejects;
    await closed;
  }
  assert.match(output, /acquired/);
  await assert.rejects(fs.stat(`${file}.lock`), { code: 'ENOENT' });
});

test(`${SPRINT} MCP 实例退出后，另一实例从磁盘回读节流保存的断点`, async (t) => {
  const dir = await testDirectory(t);
  const sessionsFile = path.join(dir, 'sessions.json');
  const tasksFile = path.join(dir, 'worker-tasks.json');
  const producer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createClaudeWorker } from ${JSON.stringify(WORKER_MODULE)};
    const [cwd, sessionsFile, tasksFile] = process.argv.slice(1);
    process.stdin.resume();
    const worker = createClaudeWorker({ sessionsFile, tasksFile, runProcess: ({ onProgress }) => {
      onProgress({ sessionId: 'shared-checkpoint', activity: '开始读取' });
      onProgress({ sessionId: 'shared-checkpoint', activity: '已写入索引',
        recentTools: ['Edit: search.mjs'], touchedFiles: ['search.mjs'], lastAssistantText: '索引可供接续' });
      return new Promise(() => {});
    } });
    await worker.startTask({ cwd, prompt: 'fixture', waitMs: 0 });
  `, dir, sessionsFile, tasksFile], { stdio: ['pipe', 'ignore', 'inherit'] });
  const closed = once(producer, 'close');
  const observer = createClaudeWorker({ sessionsFile, tasksFile });
  let stored;
  try {
    stored = await until(async () => {
      const [record] = await readManagedTasks(tasksFile);
      assert.equal(record?.activity, '已写入索引');
      return record;
    }, 6000);
    assert.equal(stored.status, 'running');
    assert.equal(stored.owner_pid, producer.pid);
    const online = await observer.getTaskStatus({ taskId: stored.task_id });
    assert.equal(online.record.status, 'running');
    assert.match(online.text, /已写入索引/);
  } finally {
    producer.stdin.end();
    await closed;
  }
  const offline = await observer.getTaskStatus({ sessionId: stored.session_id });
  assert.equal(offline.record.status, 'error');
  assert.deepEqual(offline.record.checkpoint, {
    sessionId: 'shared-checkpoint', activity: '已写入索引', recentTools: ['Edit: search.mjs'],
    touchedFiles: ['search.mjs'], lastAssistantText: '索引可供接续',
  });
  assert.match(offline.text, /结构化断点摘要[\s\S]*shared-checkpoint[\s\S]*已写入索引[\s\S]*Edit: search\.mjs[\s\S]*已改动文件: search\.mjs/);
  assert.equal((await readManagedTasks(tasksFile))[0].status, 'running');
});

test(`${SPRINT} 同模型双角色会话隔离，清退只更新当前分仓`, async (t) => {
  const dir = await testDirectory(t);
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const model = 'same-model';
  const roles = ['编码', '验收'].map((name) => ({ name, model }));
  const cwd = path.join(dir, 'a');
  const otherCwd = path.join(dir, 'b');
  await store.updatePlan({ cwd: otherCwd, active: true, roles });
  await store.updatePlan({ cwd, active: true, roles });
  const dispatch = (roleName) => store.startDispatch({ cwd, roleName, model, harness: 'claude-cli', toolName: 'claude_run' });
  const [coding, review] = await Promise.all([dispatch('编码'), dispatch('验收')]);
  await store.finishDispatch(review, { ok: true, cwd, model, sessionId: 'review-session' });
  await store.finishDispatch(coding, { ok: true, cwd, model, sessionId: 'coding-session' });
  let snapshot = await store.getSnapshot({ cwd });
  assert.deepEqual(snapshot.activations.find((item) => item.cwd === cwd).roles,
    [{ ...roles[0], sessionId: 'coding-session' }, { ...roles[1], sessionId: 'review-session' }]);
  snapshot = await store.updatePlan({ retireMembers: ['*'] });
  assert.deepEqual(snapshot.activations.find((item) => item.cwd === cwd).roles, []);
  assert.deepEqual(snapshot.activations.find((item) => item.cwd === otherCwd).roles, roles);
});

test(`${SPRINT} 分仓变更拒绝未知或冲突选择器，清空代次阻止旧任务复写`, async (t) => {
  const dir = await testDirectory(t);
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const cwd = path.join(dir, 'workspace');
  const dispatch = () => store.startDispatch({ cwd, model: 'same-model', roleName: '研发', harness: 'claude-cli', toolName: 'claude_run' });
  const old = await dispatch();
  const before = await store.getSnapshot({ cwd });
  for (const scope of [{ projectKey: 'absent' }, { cwd: path.join(dir, 'absent') }]) {
    await assert.rejects(store.clear(scope), /分仓不存在/);
    await assert.rejects(store.archiveMember(old.memberId, scope), /分仓不存在/);
    await assert.rejects(store.archiveErrors(scope), /分仓不存在/);
    await assert.rejects(store.pauseWorkingTasks({ ...scope, all: true }), /分仓不存在/);
  }
  await assert.rejects(store.clear({ projectKey: before.currentProject.key, cwd: path.join(dir, 'absent') }), /选择器冲突/);
  assert.deepEqual(await store.getSnapshot({ cwd }), before);
  const cleared = await store.clear({ cwd });
  assert.equal(cleared.boardGeneration, before.boardGeneration + 1);
  const next = await dispatch();
  const fresh = await store.getSnapshot({ cwd });
  await store.finishDispatch(old, { ok: true, cwd, sessionId: 'stale-session', summary: 'stale-summary' });
  await store.updateDispatchProgress(old, { activity: 'stale-progress' });
  assert.deepEqual(await store.getSnapshot({ cwd }), fresh);
  const reset = await store.updatePlan({ cwd, resetBoard: true });
  assert.equal(reset.boardGeneration, cleared.boardGeneration + 1);
  await store.finishDispatch(next, { ok: true, cwd, summary: 'stale-summary' });
  assert.deepEqual(await store.getSnapshot({ cwd }), reset);
  const clearingAll = await dispatch();
  const empty = await store.clear({ clearAll: true });
  await store.finishDispatch(clearingAll, { ok: true, cwd, summary: 'stale-summary' });
  assert.deepEqual(await store.getSnapshot(), empty);
  const promoted = await store.startDispatch({ model: 'legacy', toolName: 'magpie_ask', harness: 'magpie-api' });
  await store.updatePlan({ cwd, active: true });
  await store.finishDispatch(promoted, { ok: true, summary: '完成旧默认仓任务' });
  assert.equal((await store.getSnapshot({ cwd })).tasks[0].state, 'done');
  const newProject = await store.updatePlan({ cwd: path.join(dir, 'new-project') });
  assert.equal(newProject.boardGeneration, empty.boardGeneration);
});

test(`${SPRINT} 异步回执带自定义任务库，首个会话立即落盘并节流更新断点`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'installed data', '.claude-tasks.json');
  const dispatched = deferred();
  const finish = deferred();
  const worker = createClaudeWorker({
    sessionsFile: path.join(dir, 'sessions.json'), tasksFile,
    runProcess: ({ onProgress }) => { dispatched.resolve(onProgress); return finish.promise; },
  });
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const handler = createMcpHandler({ claudeWorker: worker, swarmStore: store, coordinatorMonitor: null });
  const start = await callTool(handler, 'claude_run', { cwd: dir, prompt: 'fixture', async: true });
  assert.match(start.content[0].text, /--store .*installed data\/\.claude-tasks\.json/);
  const { task_id: taskId } = start.structuredContent;
  const progress = await dispatched.promise;
  try {
    await progress({ sessionId: 'first-session', activity: '第一阶段', recentTools: ['Read'] });
    const first = await until(async () => {
      const [row] = await readManagedTasks(tasksFile);
      assert.equal(row.session_id, 'first-session');
      return row;
    }, 1500);
    await progress({ sessionId: 'first-session', activity: '第二阶段', recentTools: ['PowerShell: private input', 'Edit'], touchedFiles: ['file.mjs'] });
    assert.equal((await readManagedTasks(tasksFile))[0].activity, '第一阶段');
    await until(async () => {
      const [row] = await readManagedTasks(tasksFile);
      assert.equal(row.activity, '第二阶段');
      assert.ok(row.updated_at >= first.updated_at);
      assert.deepEqual(row.recent_tools, ['PowerShell', 'Edit']);
      assert.deepEqual(row.touched_files, ['file.mjs']);
    });
  } finally {
    finish.resolve({ code: 0, stdout: '{"result":"完成","session_id":"first-session"}' });
    await worker.getTaskStatus({ taskId, waitMs: 2000 });
  }
});

test(`${SPRINT} 任务历史上限保留全部活跃记录，步骤上限为 20`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'tasks.json');
  await fs.writeFile(tasksFile, JSON.stringify({ tasks: Array.from({ length: 65 }, (_, i) => ({ task_id: `r${i}`, status: 'running' })) }));
  await upsertManagedTask({ task_id: 'old', status: 'done' }, tasksFile, 1);
  await upsertManagedTask({ task_id: 'new', status: 'done' }, tasksFile, 1);
  const rows = await readManagedTasks(tasksFile);
  assert.equal(rows.filter((row) => row.status === 'running').length, 65);
  assert.ok(!rows.some((row) => row.task_id === 'old'));
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json'), maxTasks: 1 });
  const start = () => store.startDispatch({ cwd: dir, toolName: 'claude_run', harness: 'claude-cli' });
  const [first, second, third] = await Promise.all([start(), start(), start()]);
  const tracker = createTodoProgressTracker();
  tracker.applyOps([{ op: 'step_plan', labels: Array.from({ length: 22 }, (_, i) => `步骤 ${i}`) }]);
  assert.equal(tracker.getProgress().todos.length, 20);
  await store.updateDispatchProgress(first, { todos: Array.from({ length: 22 }, (_, i) => ({ text: `步骤 ${i}` })) });
  const active = await store.getSnapshot({ cwd: dir });
  assert.equal(active.tasks.length, 3);
  assert.equal(active.members.find((row) => row.id === first.memberId).todos.length, 20);
  await store.finishDispatch(second, { ok: true });
  await store.finishDispatch(third, { ok: true });
  assert.ok((await store.getSnapshot({ cwd: dir })).tasks.some((row) => row.id === first.taskId));
});

test(`${SPRINT} 取消分别统计抢先完成与未确认退出，空匹配明确回执`, async (t) => {
  const dir = await testDirectory(t);
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const worker = createClaudeWorker({
    sessionsFile: path.join(dir, 'sessions.json'),
    runProcess: ({ prompt, registerCancel }) => new Promise((resolve) => {
      registerCancel(() => resolve(prompt === 'race'
        ? { code: 0, stdout: '{"result":"正常完成"}' }
        : { cancelled: true, terminationConfirmed: false }));
    }),
  });
  const handler = createMcpHandler({ swarmStore: store, claudeWorker: worker, coordinatorMonitor: null });
  const start = (prompt) => callTool(handler, 'claude_run', { cwd: dir, prompt, async: true });
  const cancel = (selector) => callTool(handler, 'magpie_swarm_state', { cwd: dir, action: 'cancel_task', ...selector });
  const a = await start('race');
  const b = await start('unconfirmed');
  const raced = await cancel({ task_id: a.structuredContent.task_id });
  assert.equal(raced.structuredContent.cancelResult.alreadyFinishedCount, 1);
  assert.equal(raced.structuredContent.cancelResult.cancelledCount, 0);
  assert.equal(raced.structuredContent.tasks.find((row) => row.id === a.structuredContent.board_task_id).state, 'done');
  assert.equal(raced.structuredContent.tasks.find((row) => row.id === b.structuredContent.board_task_id).state, 'working');
  const uncertain = await cancel({ task_id: b.structuredContent.board_task_id });
  assert.equal(uncertain.structuredContent.cancelResult.unconfirmedCount, 1);
  assert.equal(uncertain.structuredContent.cancelResult.cancelledCount, 0);
  assert.match(uncertain.content[0].text, /未确认退出 1 个/);
  await store.updatePlan({ cwd: dir, task: { id: 'manual', state: 'working' } });
  const none = await cancel({ task_id: 'missing' });
  assert.match(none.content[0].text, /没有匹配条件/);
  assert.equal(none.structuredContent.cancelResult.boardPausedCount, 0);
  assert.equal(none.structuredContent.tasks.find((row) => row.id === 'manual').state, 'working');
  const manual = await cancel({ task_id: 'manual' });
  assert.equal(manual.structuredContent.cancelResult.boardPausedCount, 1);
  assert.match(manual.content[0].text, /已暂停 1/);
});

test(`${SPRINT} 启动前收到取消，释放存储锁后跳过创建子进程`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'tasks.json');
  const locked = deferred();
  const release = deferred();
  const holder = withFileTransaction(tasksFile, async () => { locked.resolve(); await release.promise; });
  await locked.promise;
  let launches = 0;
  const worker = createClaudeWorker({
    sessionsFile: path.join(dir, 'sessions.json'), tasksFile,
    runProcess: async () => { launches += 1; return { code: 0, stdout: '{"result":"unexpected"}' }; },
  });
  let started;
  let pending;
  try {
    started = worker.startTask({ cwd: dir, prompt: 'start later', waitMs: 1000 });
    // Validation awaits a directory stat. Subsequent task persistence is held by the fixture lock.
    await delay(120);
    pending = worker.cancelTasks({ all: true, cwd: dir });
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal((await pending).cancelledCount, 1);
  assert.equal((await started).paused, true);
  assert.equal(launches, 0);
});

test(`${SPRINT} 哨兵把运行后消失的记录终结为 missing，超时无续等命令`, async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'task store.json');
  const active = { task_id: 'still-running', status: 'running', owner_pid: process.pid };
  const disappearing = { ...active, task_id: 'later-missing', activity: '在消失前已观察到的断点' };
  await writeJsonAtomically(file, { tasks: [active, disappearing] });
  const args = ['--store', file, '--interval', '100', '--missing-grace', '120'];
  const waiting = runNode([DEFAULT_WAIT_TASKS_SCRIPT, disappearing.task_id, active.task_id, ...args, '--timeout', '3000']);
  await delay(400);
  await writeJsonAtomically(file, { tasks: [active] });
  const result = await waiting;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /later-missing \| 状态: missing/);
  assert.match(result.stdout, /在消失前已观察到的断点/);
  const command = result.stdout.split(/\r?\n/).find((line) => line.includes('wait-tasks.mjs'));
  assert.match(command, /still-running.*--timeout.*--store/);
  assert.doesNotMatch(command, /later-missing/);
  const expired = await runNode([DEFAULT_WAIT_TASKS_SCRIPT, active.task_id, 'not-yet', '--store', file, '--timeout', '80']);
  assert.equal(expired.code, 1);
  assert.match(expired.stdout, /not-yet \| 状态: awaiting_record/);
  assert.doesNotMatch(expired.stdout, /wait-tasks\.mjs|续等命令/);
  const unknown = await runNode([DEFAULT_WAIT_TASKS_SCRIPT, '--unknwon']);
  assert.equal(unknown.code, 2);
  for (const flag of ['--all', '--any', '--missing-grace', '--store', '--help']) assert.ok(unknown.stderr.includes(flag));
  assert.equal((await runNode([DEFAULT_WAIT_TASKS_SCRIPT, '--store', '--any'])).code, 2);
  assert.equal((await runNode([DEFAULT_WAIT_TASKS_SCRIPT, '--help'])).code, 0);
});

test(`${SPRINT} 安装检查锚定实际网关，重装备份旧配置并保留裸命令`, async (t) => {
  const dir = await testDirectory(t);
  const target = path.join(dir, 'plugin');
  const data = path.join(dir, process.platform === 'win32' ? 'data with space' : 'data with "quote" and \\');
  const apiKey = 'fixture-install-key';
  const gateway = await startMockGateway((req, res) => {
    res.writeHead(req.headers['x-api-key'] === apiKey ? 200 : 401);
    res.end('{"data":[]}');
  });
  t.after(gateway.close);
  const args = ['--target', target, '--data-dir', data, '--base-url', gateway.baseUrl,
    '--api-key', apiKey, '--protocol', 'anthropic', '--claude-bin', 'claude'];
  const preview = await runNode([INSTALL_SCRIPT, ...args, '--dry-run']);
  assert.equal(preview.code, 0);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  assert.equal(gateway.requests.length, 0);
  const installed = await runNode([INSTALL_SCRIPT, ...args]);
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /已就绪[\s\S]*Magpie \/v1\/models[\s\S]*待处理/);
  assert.doesNotMatch(installed.stdout, new RegExp(apiKey));
  assert.equal(gateway.requests[0].url, '/v1/models');
  const cfgFile = path.join(target, 'mcp_config.json');
  const cfg = JSON.parse(await fs.readFile(cfgFile, 'utf8')).mcpServers['magpie-bridge'].env;
  assert.equal(cfg.CLAUDE_BIN, 'claude');
  assert.equal(cfg.MAGPIE_API_KEY, apiKey);
  assert.equal(cfg.MAGPIE_PROTOCOL, 'anthropic');
  assert.equal(path.normalize(cfg.MAGPIE_SESSIONS_FILE), path.join(data, 'sessions.json'));
  await fs.writeFile(cfgFile, '{"previous":true}');
  const upgraded = await runNode([INSTALL_SCRIPT, ...args, '--skip-check']);
  assert.equal(upgraded.code, 0, upgraded.stderr);
  const backups = (await fs.readdir(dir)).filter((name) => name.startsWith('plugin.bak.'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(dir, backups[0], 'mcp_config.json'), 'utf8'), '{"previous":true}');
  const noBackup = await runNode([INSTALL_SCRIPT, ...args, '--skip-check', '--no-backup']);
  assert.equal(noBackup.code, 0, noBackup.stderr);
  assert.equal((await fs.readdir(dir)).filter((name) => name.startsWith('plugin.bak.')).length, 1);
  for (const invalid of [['--protocol', '--dry-run'], ['--protocol', 'unsupported'], ['--cluade-bin', 'claude'], ['--data-dir']]) {
    const failure = await runNode([INSTALL_SCRIPT, ...args, ...invalid]);
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /用法[\s\S]*--skip-check/);
    assert.doesNotMatch(failure.stderr, new RegExp(apiKey));
  }
  assert.equal((await runNode([INSTALL_SCRIPT, '--help'])).code, 0);
});

test(`${SPRINT} 路由通过 --settings 强制隔离外部网关与密钥，结果与持久化严格脱敏`, async (t) => {
  const dir = await testDirectory(t);
  const key = 'fixture-magpie-key';
  const externalKey = 'fixture-external-key';
  const env = { MAGPIE_API_KEY: key, ANTHROPIC_API_KEY: externalKey, ANTHROPIC_AUTH_TOKEN: 'fixture-external-token' };
  let invocation;
  const worker = createClaudeWorker({
    sessionsFile: path.join(dir, 'sessions.json'), getEnv: () => env,
    runProcess: async (options) => {
      invocation = options;
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: `${key} ${externalKey}`, session_id: 'auth-session' }) };
    },
  });
  const result = await worker.run({ cwd: dir, prompt: 'auth fixture' });
  assert.equal(invocation.env.ANTHROPIC_AUTH_TOKEN, key);
  assert.equal(invocation.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(invocation.env.MAGPIE_API_KEY, undefined);
  const settingsIdx = invocation.args.indexOf('--settings');
  assert.ok(settingsIdx >= 0, '必须通过 --settings 强制覆盖 ~/.claude/settings.json 中的外部网关配置');
  const parsedSettings = JSON.parse(invocation.args[settingsIdx + 1]);
  assert.equal(parsedSettings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3425');
  assert.equal(parsedSettings.env.ANTHROPIC_AUTH_TOKEN, key);
  assert.equal(parsedSettings.env.ANTHROPIC_API_KEY, '');
  assert.doesNotMatch(JSON.stringify(invocation.args), /fixture-external/);
  assert.equal(result.resultText, '[REDACTED] [REDACTED]');
  assert.equal((await readManagedSessions(worker.sessionsFile))[0].last_result_text, '[REDACTED] [REDACTED]');
  assert.equal(buildClaudeChildEnv({ ANTHROPIC_API_KEY: externalKey }).env.ANTHROPIC_AUTH_TOKEN, 'magpie-local');
  const explicit = buildClaudeChildEnv({ ANTHROPIC_BASE_URL: 'https://api.example.test', ANTHROPIC_API_KEY: externalKey });
  assert.equal(explicit.env.ANTHROPIC_API_KEY, externalKey);
  assert.equal(explicit.env.ANTHROPIC_AUTH_TOKEN, undefined);
  const explicitSettings = JSON.parse(explicit.settingsOverrideJson);
  assert.equal(explicitSettings.env.ANTHROPIC_BASE_URL, 'https://api.example.test');
  assert.equal(explicitSettings.env.ANTHROPIC_API_KEY, externalKey);
  assert.equal(explicitSettings.env.ANTHROPIC_AUTH_TOKEN, '');
});

test(`${SPRINT} 三种工具的成功结果与看板先脱敏再裁剪，MCP 版本来自包`, async (t) => {
  const dir = await testDirectory(t);
  const key = 'fixture-secret-that-crosses-the-cutoff';
  const responseText = `${'r'.repeat(153)}${key} final`;
  const prompt = `${'p'.repeat(43)}${key} tail`;
  const file = path.join(dir, 'input.txt');
  await fs.writeFile(file, 'review fixture');
  const stateFile = path.join(dir, 'board.json');
  const store = createSwarmStore({ stateFile });
  const handler = createMcpHandler({
    swarmStore: store, coordinatorMonitor: null,
    client: { apiKey: key, ask: async () => ({ content: responseText }) },
    claudeWorker: { run: async () => ({ text: responseText, cwd: dir, summary: responseText }) },
  });
  for (const [name, args] of [
    ['magpie_ask', { model: 'fixture', prompt }],
    ['magpie_review_files', { model: 'fixture', file_paths: [file], focus: prompt }],
    ['claude_run', { prompt }],
  ]) {
    const response = await callTool(handler, name, { cwd: dir, ...args });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.match(response.content[0].text, /\[REDACTED\] final/);
  }
  const raw = await fs.readFile(stateFile, 'utf8');
  assert.doesNotMatch(raw, /fixture-secret|fixtures?-|p{43}fixt/);
  const snapshot = await store.getSnapshot({ cwd: dir });
  assert.ok(snapshot.tasks.every((row) => /\[REDACTED\]/.test(row.summary)));
  const init = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(init.result.serverInfo.version, pkg.version);
  assert.equal(pkg.version, '2.0.1');
});

test(`${SPRINT} 网关拒绝超限声明与逐块超限的响应体`, async (t) => {
  const limit = 32 * 1024 * 1024;
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let requests = 0;
  const gateway = await startMockGateway(async (_, res) => {
    if (++requests === 1) {
      res.writeHead(200, { 'Content-Length': limit + 1 });
      res.flushHeaders();
      return;
    }
    res.writeHead(500);
    await pipeline(Readable.from(Array(33).fill(chunk)), res).catch((err) => {
      if (!res.destroyed) throw err;
    });
  });
  t.after(gateway.close);
  const client = new MagpieClient({ baseUrl: gateway.baseUrl, timeoutMs: 3000 });
  await assert.rejects(client.listModels(), /32 MiB 上限/);
  await assert.rejects(client.listModels(), /32 MiB 上限/);
});

async function mockCli(t, source) {
  const dir = await testDirectory(t);
  const script = path.join(dir, 'cli.mjs');
  await fs.writeFile(script, source);
  const cmd = path.join(dir, process.platform === 'win32' ? 'mock.cmd' : 'mock.sh');
  if (process.platform === 'win32') await fs.writeFile(cmd, `@echo off\r\n"${process.execPath}" "${script}"\r\n`);
  else await fs.writeFile(cmd, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  return { dir, cmd, worker: createClaudeWorker({ sessionsFile: path.join(dir, 'sessions.json'), getEnv: () => ({ ...process.env, CLAUDE_BIN: cmd }) }) };
}

test(`${SPRINT} 长流保留末尾结果，跨块中文解码且缺 result 时明确失败`, async (t) => {
  const { dir, worker } = await mockCli(t, `
    import fs from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { once } from 'node:events';
    const prompt = fs.readFileSync(0, 'utf8');
    const write = async (chunk) => { if (!process.stdout.write(chunk)) await once(process.stdout, 'drain'); };
    const text = JSON.stringify({ type: 'assistant', session_id: 'stream-session', message: { content: [{ type: 'text', text: '[步骤 1/2] 正在处理中文' }] } });
    const line = Buffer.from(text + '\\n');
    const offset = line.indexOf(Buffer.from('中')) + 1;
    await write(line.subarray(0, offset));
    await sleep(70);
    await write(line.subarray(offset));
    if (prompt === 'missing') process.exit(0);
    const block = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 11; i++) await write(block);
    await write('\\n' + JSON.stringify({ type: 'result', result: '最终答案' }) + '\\n');
  `);
  const seen = [];
  const result = await worker.run({ cwd: dir, prompt: 'long', onProgress: (progress) => seen.push(progress) });
  assert.equal(result.resultText, '最终答案');
  assert.equal(result.sessionId, 'stream-session');
  assert.ok(seen.some((progress) => progress.activity === '正在处理中文'));
  await assert.rejects(worker.run({ cwd: dir, prompt: 'missing' }), /缺少最终 result/);
});

test(`${SPRINT} 暂停真实进程树，确认派生进程退出后返回 paused`, async (t) => {
  const { dir, worker } = await mockCli(t, `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync('leaf.pid', String(leaf.pid));
    process.on('SIGTERM', () => { if (leaf.exitCode !== null || leaf.signalCode !== null) process.exit(0); });
    leaf.on('exit', () => process.exit(0));
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'tree-session' }));
    setInterval(() => {}, 1000);
  `);
  const start = await worker.startTask({ cwd: dir, prompt: 'tree', waitMs: 0 });
  const leafPid = await until(async () => {
    const pid = Number(await fs.readFile(path.join(dir, 'leaf.pid'), 'utf8'));
    assert.ok(isPidAlive(pid));
    return pid;
  });
  t.after(() => {
    if (isPidAlive(leafPid)) process.kill(leafPid, 'SIGKILL');
  });
  const result = await worker.cancelTasks({ taskId: start.taskId });
  assert.equal(result.cancelledCount, 1, result.text);
  assert.equal(result.unconfirmedCount, 0);
  assert.equal(result.tasks[0].status, 'paused');
  await until(() => assert.equal(isPidAlive(leafPid), false));
});

test(`${SPRINT} 复验：Windows 原子替换重试 EPERM、EACCES 和 EBUSY`, async (t) => {
  const dir = await testDirectory(t);
  const target = path.join(dir, 'state.json');
  await writeJsonAtomically(target, { before: true });
  const rename = fs.rename;
  const errors = ['EPERM', 'EACCES', 'EBUSY'];
  let attempts = 0;
  t.mock.method(fs, 'rename', async (source, destination) => {
    if (destination !== target) return rename(source, destination);
    const code = errors[attempts++];
    if (code) throw Object.assign(new Error('fixture sharing violation'), { code });
    return rename(source, destination);
  });
  if (process.platform === 'win32') {
    await writeJsonAtomically(target, { after: true });
    assert.equal(attempts, 4);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { after: true });
  } else {
    await assert.rejects(writeJsonAtomically(target, { after: true }), { code: 'EPERM' });
    assert.equal(attempts, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { before: true });
  }
});

test(`${SPRINT} 复验：节流窗口重试失败断点，终态写入失败后保留真实结果`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'tasks.json');
  const started = deferred();
  const finish = deferred();
  const writeFile = fs.writeFile;
  let progressFailures = 0;
  let finalFailures = 0;
  t.mock.method(fs, 'writeFile', async (file, value, options) => {
    if (String(file).startsWith(tasksFile + '.') && typeof value === 'string' && value.includes('"tasks"')) {
      const [record] = JSON.parse(value).tasks;
      if (record.status === 'running' && record.activity === '新断点' && progressFailures++ === 0) {
        throw Object.assign(new Error('temporary progress write failure'), { code: 'EIO' });
      }
      if (record.status === 'done' && finalFailures++ === 0) {
        throw Object.assign(new Error('temporary final write failure'), { code: 'EIO' });
      }
    }
    return writeFile(file, value, options);
  });
  const worker = createClaudeWorker({ tasksFile, sessionsFile: path.join(dir, 'sessions.json'),
    runProcess: ({ onProgress }) => { started.resolve(onProgress); return finish.promise; },
  });
  const { taskId } = await worker.startTask({ cwd: dir, prompt: 'fixture', waitMs: 0 });
  (await started.promise)({ sessionId: 'fixture-session', activity: '新断点' });
  try {
    await until(async () => {
      const [record] = await readManagedTasks(tasksFile);
      assert.equal(record.activity, '新断点');
      assert.equal(record.session_id, 'fixture-session');
      assert.equal(progressFailures, 2);
    }, 6500);
  } finally {
    finish.resolve({ code: 0, stdout: '{"result":"完成"}' });
    await worker.getTaskStatus({ taskId, waitMs: 2500 });
  }
  const [record] = await readManagedTasks(tasksFile);
  assert.equal(finalFailures, 2);
  assert.equal(record.status, 'done');
  assert.equal(record.result_text, '完成');
  assert.equal(record.checkpoint.activity, '新断点');
});

test(`${SPRINT} 复验：未知分仓读取隔离，暂停卡使用任务自己的续跑字段`, async (t) => {
  const dir = await testDirectory(t);
  const cwd = path.join(dir, 'active');
  const unknown = path.join(dir, 'unknown');
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  await store.updatePlan({ cwd, active: true });
  const dispatch = (sessionId) => store.startDispatch({ cwd, sessionId, toolName: 'claude_run', harness: 'claude-cli', roleName: '同一角色' });
  const earlier = await dispatch('earlier');
  const paused = await dispatch('original');
  const taskCwd = path.join(cwd, 'worker');
  await store.updateDispatchProgress(paused, { sessionId: 'latest-on-task', cwd: taskCwd });
  await store.finishDispatch(paused, { ok: true, paused: true });
  await store.finishDispatch(earlier, { ok: true, sessionId: 'earlier-completed', cwd });
  const active = await store.getSnapshot();
  const task = active.tasks.find((row) => row.id === paused.taskId);
  assert.equal(active.members.find((row) => row.id === paused.memberId).sessionId, 'earlier-completed');
  assert.deepEqual([task.state, task.sessionId, task.cwd], ['paused', 'latest-on-task', taskCwd]);
  assert.equal(active.tasks.find((row) => row.id === earlier.taskId).sessionId, 'earlier-completed');
  const empty = await store.getSnapshot({ cwd: unknown });
  assert.equal(empty.currentProject.cwd, unknown);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.activations, []);
  assert.deepEqual(empty.projects.map((project) => project.cwd), [unknown]);
  await assert.rejects(store.getSnapshot({ projectKey: 'unknown-project-key' }), /分仓不存在/);
  assert.deepEqual(await store.getSnapshot(), active);
});

test(`${SPRINT} 复验：计划和主控焦点先脱敏，手工暂停写入结束时间`, async (t) => {
  const dir = await testDirectory(t);
  const key = 'fixture-secret-visible-across-cutoff';
  const stateFile = path.join(dir, 'board.json');
  const store = createSwarmStore({ stateFile });
  const focus = `${'x'.repeat(48)}${key}`;
  const handler = createMcpHandler({
    client: { apiKey: key }, swarmStore: store,
    coordinatorMonitor: { probeCoordinatorState: ({ redact }) => analyzeTranscriptEvents([{
      type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_focus', args: { focus } }],
    }], { fileMtimeMs: Date.now(), redact }) },
  });
  const plan1 = await callTool(handler, 'magpie_swarm_plan', {
    cwd: dir, active: true, activation_note: key, goal: { title: key, line: key },
    task: { id: 'card', title: key, summary: key, state: 'working' },
  });
  assert.equal(plan1.isError, undefined);
  const paused = await callTool(handler, 'magpie_swarm_plan', {
    cwd: dir, task: { id: 'card', state: 'paused', sessionId: 'manual-session' },
  });
  const task = paused.structuredContent.tasks.find((row) => row.id === 'card');
  assert.equal(task.state, 'paused');
  assert.ok(Number.isFinite(Date.parse(task.finishedAt)));
  assert.equal(task.sessionId, 'manual-session');
  assert.equal(task.cwd, dir);
  const raw = await fs.readFile(stateFile, 'utf8');
  assert.ok(!raw.includes(key));
  assert.match(JSON.stringify(plan1.structuredContent), /\[REDACTED\]/);
  assert.equal(plan1.structuredContent.members[0].activity, `${'x'.repeat(48)}[REDA...`);
  const list = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find((entry) => entry.name === 'magpie_swarm_plan');
  assert.ok(tool.inputSchema.properties.task.properties.state.enum.includes('paused'));
});

test(`${SPRINT} 复验：Windows 大小写凭据变体全部隔离和脱敏`, () => {
  const base = { Magpie_Api_Key: 'local-key', Anthropic_Api_Key: 'external-key', anthropic_auth_token: 'external-token', ANTHROPIC_AUTH_TOKEN: 'duplicate-token' };
  const routed = buildClaudeChildEnv(base);
  assert.deepEqual(Object.keys(routed.env).sort(), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);
  assert.equal(routed.env.ANTHROPIC_AUTH_TOKEN, 'local-key');
  assert.deepEqual(new Set(routed.secrets), new Set(Object.values(base)));
  const explicit = buildClaudeChildEnv({ ...base, ANTHROPIC_BASE_URL: 'https://api.example.test' });
  assert.equal(explicit.env.ANTHROPIC_AUTH_TOKEN, 'duplicate-token');
  assert.equal(explicit.env.ANTHROPIC_API_KEY, 'external-key');
  assert.ok(!Object.hasOwn(explicit.env, 'Anthropic_Api_Key'));
});

test(`${SPRINT} 复验：未确认的暂停保留句柄并允许重试，确认后才附续跑说明`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'tasks.json');
  const checkpoint = { sessionId: 'retry-session', activity: '正在核对改动' };
  const worker = createClaudeWorker({
    tasksFile, sessionsFile: path.join(dir, 'sessions.json'),
    runProcess: ({ registerCancel }) => new Promise((resolve) => {
      registerCancel(() => resolve({ cancelled: true, terminationConfirmed: false, checkpoint }), process.pid, () => true);
    }),
  });
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const handler = createMcpHandler({ swarmStore: store, claudeWorker: worker, coordinatorMonitor: null });
  const started = await callTool(handler, 'claude_run', { cwd: dir, prompt: 'fixture', async: true });
  const taskId = started.structuredContent.task_id;
  const boardTaskId = started.structuredContent.board_task_id;
  const cancel = () => callTool(handler, 'magpie_swarm_state', { cwd: dir, action: 'cancel_task', task_id: boardTaskId });
  const first = await cancel();
  assert.equal(first.structuredContent.cancelResult.unconfirmedCount, 1);
  assert.equal(first.structuredContent.tasks[0].state, 'working');
  assert.doesNotMatch(first.content[0].text, /claude_resume/);
  const [saved] = await readManagedTasks(tasksFile);
  assert.equal(saved.status, 'unconfirmed');
  assert.equal(saved.child_pid, process.pid);
  assert.equal(saved.finished_at, undefined);
  const status = await worker.getTaskStatus({ taskId });
  assert.match(status.text, /暂未确认/);
  assert.doesNotMatch(status.text, /claude_resume/);
  const second = await cancel();
  assert.equal(second.structuredContent.cancelResult.cancelledCount, 1);
  assert.equal(second.structuredContent.cancelResult.unconfirmedCount, 0);
  const [card] = second.structuredContent.tasks;
  assert.deepEqual([card.state, card.sessionId, card.cwd], ['paused', 'retry-session', dir]);
  assert.match(second.content[0].text, /claude_resume/);
  assert.equal((await readManagedTasks(tasksFile))[0].status, 'paused');

  const orphan = { task_id: 'orphaned-tree', status: 'running', owner_pid: 2 ** 31 - 4,
    child_pid: process.pid, session_id: 'orphan-session' };
  await upsertManagedTask(orphan, tasksFile);
  const diskStatus = await worker.getTaskStatus({ taskId: orphan.task_id });
  assert.equal(diskStatus.record.status, 'unconfirmed');
  assert.doesNotMatch(diskStatus.text, /claude_resume/);
  const sentinel = await runNode([DEFAULT_WAIT_TASKS_SCRIPT, orphan.task_id, '--store', tasksFile, '--timeout', '500']);
  assert.equal(sentinel.code, 0);
  assert.match(sentinel.stdout, /orphaned-tree \| 状态: unconfirmed/);
  assert.match(sentinel.stdout, /确认原进程树已退出后/);
});

test(`${SPRINT} 跨重启拦截未确认的同会话续跑，子进程退出后持久化收敛并放行`, async (t) => {
  const dir = await testDirectory(t);
  const tasksFile = path.join(dir, 'tasks.json');
  const orphan = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(orphan, 'close');
  t.after(() => { orphan.stdin.end(); return exited; });
  const ownerPid = 2 ** 31 - 4;
  assert.equal(isPidAlive(ownerPid), false);
  assert.ok(isPidAlive(orphan.pid));
  const fixture = { status: 'unconfirmed', owner_pid: ownerPid, child_pid: orphan.pid, termination_unconfirmed: true, cwd: dir };
  await writeJsonAtomically(tasksFile, { tasks: [
    { ...fixture, task_id: 'resume-old', session_id: 'resume-session' },
    { ...fixture, task_id: 'status-old', session_id: 'status-session' },
    { ...fixture, task_id: 'cancel-old', session_id: 'cancel-session' },
    { ...fixture, task_id: 'unknown-child', session_id: 'unknown-session', child_pid: undefined },
  ] });
  let launches = 0;
  const worker = createClaudeWorker({ tasksFile, sessionsFile: path.join(dir, 'sessions.json'),
    runProcess: async () => { launches += 1; return { code: 0, stdout: '{"result":"续跑成功"}' }; },
  });
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const handler = createMcpHandler({ swarmStore: store, claudeWorker: worker, coordinatorMonitor: null, logError: () => {} });
  const resume = (sessionId) => callTool(handler, 'claude_resume', { cwd: dir, session_id: sessionId, prompt: '继续' });
  const blocked = await resume('resume-session');
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /无法续跑.*resume-old.*尚未确认子进程退出/);
  assert.equal(launches, 0);
  assert.equal((await worker.getTaskStatus({ taskId: 'status-old' })).record.status, 'unconfirmed');
  assert.equal((await worker.cancelTasks({ taskId: 'cancel-old' })).unconfirmedCount, 1);

  orphan.stdin.end();
  await exited;
  assert.equal(isPidAlive(orphan.pid), false);
  assert.equal((await worker.getTaskStatus({ taskId: 'status-old' })).record.status, 'interrupted');
  const cancelled = await worker.cancelTasks({ taskId: 'cancel-old' });
  assert.equal(cancelled.unconfirmedCount, 0);
  assert.equal(cancelled.alreadyFinishedCount, 1);
  const resumed = await resume('resume-session');
  assert.equal(resumed.isError, undefined, resumed.content[0].text);
  assert.match(resumed.content[0].text, /续跑成功/);
  assert.equal((await resume('unknown-session')).isError, true);
  assert.equal(launches, 1);
  const saved = await readManagedTasks(tasksFile);
  assert.equal(saved.find((record) => record.task_id === 'unknown-child').status, 'unconfirmed');
  for (const id of ['resume-old', 'status-old', 'cancel-old']) {
    const record = saved.find((item) => item.task_id === id);
    assert.equal(record.status, 'interrupted');
    assert.equal(record.termination_unconfirmed, undefined);
  }
});

test(`${SPRINT} 复验：真实 stdio 退出清理进程树，隔离注入的流`, { timeout: 25_000 }, async (t) => {
  const { dir, cmd } = await mockCli(t, `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync('leaf.pid', String(leaf.pid));
    process.on('SIGTERM', () => { if (leaf.exitCode !== null || leaf.signalCode !== null) process.exit(0); });
    leaf.on('exit', () => process.exit(0));
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'closed-session' }));
    setInterval(() => {}, 1000);
  `);
  for (const [trigger, expectedCode] of [['eof', 0], ['SIGINT', 130], ['SIGTERM', 143]]) {
    const workDir = path.join(dir, trigger);
    await fs.mkdir(workDir);
    const tasksFile = path.join(workDir, 'tasks.json');
    const serverModule = new URL('../src/server.mjs', import.meta.url).href;
    // Windows does not deliver POSIX signals through ChildProcess.kill().
    // IPC triggers the real registered handler there without terminating the process first.
    const ipcSignal = trigger !== 'eof' && process.platform === 'win32';
    const args = ipcSignal ? ['--input-type=module', '-e', `
      import { startStdioServer } from ${JSON.stringify(serverModule)};
      startStdioServer();
      process.once('message', (signal) => process.emit(signal));
    `] : [SERVER_ENTRY];
    const server = spawn(process.execPath, args, {
      env: { ...process.env, CLAUDE_BIN: cmd, MAGPIE_TASKS_FILE: tasksFile,
        MAGPIE_SWARM_STATE_FILE: path.join(workDir, 'board.json'), MAGPIE_SESSIONS_FILE: path.join(workDir, 'sessions.json'),
        MAGPIE_ANTIGRAVITY_BRAIN_DIR: path.join(workDir, 'brain') },
      stdio: ['pipe', 'ignore', 'pipe', ...(ipcSignal ? ['ipc'] : [])],
    });
    const exited = once(server, 'close');
    let stderr = '';
    server.stderr.on('data', (data) => { stderr += data; });
    let leafPid;
    try {
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'claude_run', arguments: { cwd: workDir, prompt: 'shutdown fixture', async: true } } })}\n`);
      leafPid = await until(async () => {
        const [record] = await readManagedTasks(tasksFile);
        assert.equal(record?.session_id, 'closed-session');
        assert.ok(isPidAlive(record.child_pid));
        return Number(await fs.readFile(path.join(workDir, 'leaf.pid'), 'utf8'));
      }, 8000);
      assert.ok(isPidAlive(leafPid));
      if (trigger === 'eof') server.stdin.end();
      else if (ipcSignal) server.send(trigger);
      else server.kill(trigger);
      const [code] = await exited;
      assert.equal(code, expectedCode, stderr);
      await until(() => assert.equal(isPidAlive(leafPid), false));
      const [saved] = await readManagedTasks(tasksFile);
      assert.equal(saved.status, 'paused');
      assert.equal(saved.session_id, 'closed-session');
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.stdin.end();
      await exited;
      if (isPidAlive(leafPid)) process.kill(leafPid, 'SIGKILL');
    }
  }

  const stdin = new PassThrough();
  let shutdowns = 0;
  startStdioServer({ stdin, stdout: new PassThrough(), stderr: new PassThrough(),
    swarmStore: { reconcileStaleWorking: async () => {} }, claudeWorker: { shutdown: () => { shutdowns += 1; } } });
  const ended = once(stdin, 'end');
  stdin.end();
  await ended;
  assert.equal(shutdowns, 0);
});

test('成员只读会话流：采集模型中途人话、合并工具胶囊并在完工时将所有步骤收敛为已完成', async (t) => {
  const secret = 'sk-test-sessionlog-secret-999';
  const rawAssistant = [
    '[步骤计划]',
    '1. 核对配置文件',
    '2. 修改核心逻辑',
    '3. 运行全量回归',
    '',
    '[步骤 1/3] 正在核对配置文件',
    `我先检查一遍配置路径，确认没有泄漏 ${secret}。`,
  ].join('\n');

  const cleanedSay = extractAssistantSayText(rawAssistant, [secret]);
  assert.ok(cleanedSay.includes('我先检查一遍配置路径'));
  assert.ok(!cleanedSay.includes('[步骤计划]'));
  assert.ok(!cleanedSay.includes('[步骤 1/3]'));
  assert.ok(!cleanedSay.includes(secret));

  const streamEvent = extractStreamProgressEvent(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '[步骤 2/3] 修改核心逻辑\n已经定位到根因，准备动手改两处边界判断。' },
          { type: 'tool_use', name: 'Read', input: { file_path: 'src/demo.mjs' } },
        ],
      },
    }),
    []
  );
  assert.equal(streamEvent.assistantSay, '已经定位到根因，准备动手改两处边界判断。');
  assert.equal(streamEvent.toolActions.length, 1);
  assert.equal(streamEvent.toolActions[0].summary, 'Read: src/demo.mjs');

  const retryEvent = extractStreamProgressEvent(
    JSON.stringify({
      type: 'system',
      subtype: 'api_error',
      retryAttempt: 4,
      maxRetries: 10,
      retryInMs: 4063,
      error: { status: 503, message: '503 The requested model is temporarily unavailable.' },
    }),
    []
  );
  assert.equal(retryEvent.isGeneric, false);
  assert.match(retryEvent.activity, /上游接口 503 异常/);
  assert.match(retryEvent.activity, /模型暂时不可用/);
  assert.match(retryEvent.activity, /4\/10/);
  assert.equal(retryEvent.statusNotice, retryEvent.activity);

  const compactStartEvent = extractStreamProgressEvent(
    JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }),
    []
  );
  assert.equal(compactStartEvent.isGeneric, false);
  assert.match(compactStartEvent.activity, /正在自动压缩整理/);
  assert.equal(compactStartEvent.statusNotice, compactStartEvent.activity);

  const compactEvent = extractStreamProgressEvent(
    JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
    []
  );
  assert.equal(compactEvent.isGeneric, false);
  assert.match(compactEvent.activity, /自动压缩整理/);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-sessionlog-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const store = createSwarmStore({
    stateFile: path.join(tmpDir, 'swarm-state.json'),
    defaultCwd: tmpDir,
  });

  const ctx = await store.startDispatch({
    harness: 'claude-cli',
    model: 'codex/gpt-6.2-sol',
    roleName: '研发小狗',
    title: '修复边界判断',
    promptPreview: '请修复 src/demo.mjs 的两处边界判断并补充测试',
    cwd: tmpDir,
  });

  await store.updateDispatchProgress(ctx, {
    stepIndex: 2,
    stepTotal: 2,
    todos: [
      { text: '核对源码', status: 'completed' },
      { text: '修改边界判断并跑测试', status: 'in_progress' },
    ],
    activity: '编辑 demo.mjs',
    streamLog: [
      { kind: 'say', at: '2026-12-02T00:00:01.000Z', text: '我先读一下 demo.mjs。' },
      { kind: 'tool', at: '2026-12-02T00:00:02.000Z', actions: ['读取 demo.mjs', '编辑 demo.mjs'] },
      { kind: 'say', at: '2026-12-02T00:00:03.000Z', text: '改好了，现在跑一下单测验证。' },
    ],
  });

  let snap = await store.getSnapshot({ cwd: tmpDir });
  let member = snap.members.find((m) => m.id === ctx.memberId);
  assert.ok(Array.isArray(member.sessionLog));
  assert.deepEqual(
    member.sessionLog.map((e) => e.kind),
    ['task', 'say', 'tool', 'say']
  );
  assert.deepEqual(member.sessionLog[2].actions, ['读取 demo.mjs', '编辑 demo.mjs']);

  await store.finishDispatch(ctx, {
    ok: true,
    summary: '已完成两处边界判断修复，单测全部通过。',
  });

  snap = await store.getSnapshot({ cwd: tmpDir });
  member = snap.members.find((m) => m.id === ctx.memberId);
  assert.equal(member.status, 'idle');
  assert.equal(member.stepIndex, 2);
  assert.equal(member.stepTotal, 2);
  assert.deepEqual(
    member.todos.map((item) => item.status),
    ['completed', 'completed']
  );
  assert.equal(member.sessionLog.at(-1)?.kind, 'result');
  assert.ok(member.sessionLog.at(-1)?.text.includes('已完成两处边界判断修复'));
});

test('自动压缩窗口 --autocompact：第三方路由模型按窗口注入，原生别名不干预且支持环境变量覆盖', () => {
  assert.equal(resolveAutoCompactWindow('codex/gpt-6.2-sol', {}), '272000');
  assert.equal(resolveAutoCompactWindow('workbuddy/deepseek-v4.1-flash', {}), '380000');
  assert.equal(resolveAutoCompactWindow('workbuddy/glm-5.4', {}), '380000');
  assert.equal(resolveAutoCompactWindow('custom/other-model', {}), '200000');
  assert.equal(resolveAutoCompactWindow('claude-sonnet-4-5', {}), undefined);
  assert.equal(resolveAutoCompactWindow('mythos-magpie-6350530076', {}), undefined);
  assert.equal(resolveAutoCompactWindow(undefined, {}), undefined);

  // 环境变量覆盖（数字、k 简写、auto、off 及低于 100k 非法值回退）
  assert.equal(resolveAutoCompactWindow('codex/gpt-6.2-sol', { CLAUDE_AUTOCOMPACT_WINDOW: '240k' }), '240000');
  assert.equal(resolveAutoCompactWindow('codex/gpt-6.2-sol', { CLAUDE_AUTOCOMPACT_WINDOW: 'auto' }), 'auto');
  assert.equal(resolveAutoCompactWindow('codex/gpt-6.2-sol', { CLAUDE_AUTOCOMPACT_WINDOW: 'off' }), undefined);
  assert.equal(resolveAutoCompactWindow('codex/gpt-6.2-sol', { CLAUDE_AUTOCOMPACT_WINDOW: '50000' }), '272000');

  const codexArgs = buildClaudeCliArgs({ model: 'codex/gpt-6.2-sol', env: {} });
  assert.equal(codexArgs[codexArgs.indexOf('--autocompact') + 1], '272000');

  const dsArgs = buildClaudeCliArgs({ model: 'workbuddy/deepseek-v4.1-flash', env: {} });
  assert.equal(dsArgs[dsArgs.indexOf('--autocompact') + 1], '380000');

  const nativeArgs = buildClaudeCliArgs({ model: 'claude-sonnet-4-5', env: {} });
  assert.equal(nativeArgs.includes('--autocompact'), false);

  const disabledArgs = buildClaudeCliArgs({
    model: 'codex/gpt-6.2-sol',
    env: { CLAUDE_AUTOCOMPACT_WINDOW: 'off' },
  });
  assert.equal(disabledArgs.includes('--autocompact'), false);
});

test('暂停自愈回归：真实子进程暂停不误判 unconfirmed，且面板暂停可收敛无主僵尸 claude-cli 任务而不误伤他进程', { timeout: 20_000 }, async (t) => {
  const { dir, cmd } = await mockCli(t, `
    import { spawn } from 'node:child_process';
    // 模拟工具子进程提前退出后再收到暂停（Windows taskkill 常见竞态）
    const shortChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    shortChild.unref();
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'win-pause-session' }));
    setInterval(() => {}, 1000);
  `);
  const tasksFile = path.join(dir, 'tasks.json');
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const worker = createClaudeWorker({
    tasksFile,
    sessionsFile: path.join(dir, 'sessions.json'),
    getEnv: () => ({ ...process.env, CLAUDE_BIN: cmd }),
  });
  const handler = createMcpHandler({ swarmStore: store, claudeWorker: worker, coordinatorMonitor: null });

  // 场景 1：真实子进程启动后立刻暂停，应确认退出并收敛为 paused + idle
  const started = await callTool(handler, 'claude_run', {
    cwd: dir,
    prompt: '真实暂停验证',
    role_name: '核心开发',
    async: true,
  });
  await until(async () => {
    const [rec] = await readManagedTasks(tasksFile);
    assert.equal(rec?.session_id, 'win-pause-session');
  }, 5000);
  const paused = await callTool(handler, 'magpie_swarm_state', {
    cwd: dir,
    action: 'cancel_task',
    task_id: started.structuredContent.board_task_id,
  });
  assert.equal(paused.structuredContent.cancelResult.unconfirmedCount, 0);
  assert.equal(paused.structuredContent.cancelResult.cancelledCount, 1);
  assert.equal(
    paused.structuredContent.tasks.find((item) => item.id === started.structuredContent.board_task_id)?.state,
    'paused'
  );
  assert.equal(
    paused.structuredContent.members.find((m) => m.name === '核心开发')?.status,
    'idle'
  );

  // 场景 2：看板残留无主僵尸 claude-cli 任务（同进程无对应后台记录），点暂停应安全收敛，且不误伤其他活进程任务
  const orphanCtx = await store.startDispatch({
    toolName: 'claude_resume',
    harness: 'claude-cli',
    model: 'codex/gpt-6.2-sol',
    roleName: '核心开发',
    title: '历史无主僵尸任务',
    cwd: dir,
  });
  const foreignHost = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const foreignExited = once(foreignHost, 'close');
  t.after(() => {
    foreignHost.stdin.end();
    return foreignExited;
  });
  const foreignCtx = await store.startDispatch({
    toolName: 'claude_run',
    harness: 'claude-cli',
    model: 'codex/gpt-6.2-sol',
    roleName: '远端活进程成员',
    title: '另一活进程正在跑的任务',
    cwd: dir,
  });
  // 将 foreignCtx 的 ownerPid 改写为另一活进程 PID，模拟跨进程活跃任务
  const rawBoard = JSON.parse(await fs.readFile(path.join(dir, 'board.json'), 'utf8'));
  for (const bucket of Object.values(rawBoard.projects || {})) {
    const fTask = (bucket.tasks || []).find((item) => item.id === foreignCtx.taskId);
    if (fTask) fTask.ownerPid = foreignHost.pid;
  }
  await writeJsonAtomically(path.join(dir, 'board.json'), rawBoard);

  const cleared = await callTool(handler, 'magpie_swarm_state', {
    cwd: dir,
    action: 'cancel_task',
    all: true,
  });
  assert.equal(cleared.structuredContent.cancelResult.boardPausedCount, 1);
  assert.equal(
    cleared.structuredContent.tasks.find((item) => item.id === orphanCtx.taskId)?.state,
    'paused'
  );
  assert.equal(
    cleared.structuredContent.members.find((m) => m.name === '核心开发')?.status,
    'idle'
  );
  assert.equal(
    cleared.structuredContent.tasks.find((item) => item.id === foreignCtx.taskId)?.state,
    'working'
  );
});

test('成员单任务时长限制：默认与上限均为 60 分钟（3600000 ms），支持 60 分钟并拒绝超限值', async (t) => {
  assert.equal(DEFAULT_CLAUDE_TIMEOUT_MS, 3600000);
  assert.equal(MAX_CLAUDE_TIMEOUT_MS, 3600000);

  const dir = await testDirectory(t);
  let capturedTimeoutMs;
  const worker = createClaudeWorker({
    tasksFile: path.join(dir, 'tasks.json'),
    sessionsFile: path.join(dir, 'sessions.json'),
    runProcess: async ({ timeoutMs }) => {
      capturedTimeoutMs = timeoutMs;
      return { code: 0, stdout: '{"result":"ok"}' };
    },
  });
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const handler = createMcpHandler({ swarmStore: store, claudeWorker: worker, coordinatorMonitor: null });

  const okResp = await callTool(handler, 'claude_run', {
    cwd: dir,
    prompt: '验证一小时上限',
    timeout_ms: 3600000,
  });
  assert.equal(okResp.isError, undefined, okResp.content?.[0]?.text);
  assert.equal(capturedTimeoutMs, 3600000);

  const overResp = await callTool(handler, 'claude_run', {
    cwd: dir,
    prompt: '超过一小时上限应报错',
    timeout_ms: 3600001,
  });
  assert.equal(overResp.isError, true);
  assert.match(overResp.content[0].text, /3600000/);
});

test('暂停断点诊断：手动暂停时保留脱敏后的 stderr 末尾输出便于排查网络/压缩挂起', async (t) => {
  const dir = await testDirectory(t);
  const secret = 'sk-pause-stderr-secret-12345';
  const tasksFile = path.join(dir, 'tasks.json');
  const worker = createClaudeWorker({
    tasksFile,
    sessionsFile: path.join(dir, 'sessions.json'),
    getEnv: () => ({ ...process.env, MAGPIE_API_KEY: secret }),
    runProcess: ({ registerCancel }) =>
      new Promise((resolve) => {
        registerCancel(() =>
          resolve({
            cancelled: true,
            terminationConfirmed: true,
            stderr: `Upstream stream stalled using ${secret} while compacting`,
            checkpoint: { sessionId: 'pause-diag-session', activity: '会话上下文较长，正在自动压缩整理…' },
          })
        );
      }),
  });

  const started = await worker.startTask({ cwd: dir, prompt: 'diag', waitMs: 0 });
  const cancelled = await worker.cancelTasks({ taskId: started.taskId, reason: '测试暂停采集 stderr' });
  assert.equal(cancelled.cancelledCount, 1);
  assert.match(cancelled.text, /stderr 末尾:.*Upstream stream stalled/);
  assert.doesNotMatch(cancelled.text, new RegExp(secret));

  const [saved] = await readManagedTasks(tasksFile);
  assert.equal(saved.status, 'paused');
  assert.match(saved.checkpoint?.stderrTail || '', /Upstream stream stalled/);
  assert.doesNotMatch(saved.checkpoint?.stderrTail || '', new RegExp(secret));
});

test('claude_resume 省略 model 时自动沿用原会话模型（支持 .sessions.json 优先、.claude-tasks.json 兜底与显式覆盖）', async (t) => {
  const dir = await testDirectory(t);
  const sessionsFile = path.join(dir, 'sessions.json');
  const tasksFile = path.join(dir, 'tasks.json');
  const capturedCalls = [];
  const worker = createClaudeWorker({
    sessionsFile,
    tasksFile,
    runProcess: async ({ args }) => {
      capturedCalls.push([...args]);
      const resumeIdx = args.indexOf('--resume');
      const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'sess-inherit-1';
      return {
        code: 0,
        stdout: JSON.stringify({
          type: 'result',
          session_id: sid,
          result: `OK:${sid}`,
        }),
      };
    },
  });
  const store = createSwarmStore({ stateFile: path.join(dir, 'board.json') });
  const handler = createMcpHandler({
    swarmStore: store,
    claudeWorker: worker,
    coordinatorMonitor: null,
  });

  // 1. 首轮 claude_run 指定 codex/gpt-6.3-astra
  const runResp = await callTool(handler, 'claude_run', {
    cwd: dir,
    prompt: '首轮标审',
    model: 'codex/gpt-6.3-astra',
    role_name: '独立标审-Astra',
  });
  assert.equal(runResp.isError, undefined, runResp.content?.[0]?.text);
  assert.equal(capturedCalls[0][capturedCalls[0].indexOf('--model') + 1], 'codex/gpt-6.3-astra');

  // 2. 次轮 claude_resume 省略 model：自动继承 codex/gpt-6.3-astra 及 --autocompact 272000，看板不退回 default
  const resumeInheritResp = await callTool(handler, 'claude_resume', {
    cwd: dir,
    session_id: 'sess-inherit-1',
    prompt: '二轮复审',
    role_name: '独立标审-Astra',
  });
  assert.equal(resumeInheritResp.isError, undefined, resumeInheritResp.content?.[0]?.text);
  assert.equal(
    capturedCalls[1][capturedCalls[1].indexOf('--model') + 1],
    'codex/gpt-6.3-astra'
  );
  assert.equal(
    capturedCalls[1][capturedCalls[1].indexOf('--autocompact') + 1],
    '272000'
  );
  assert.match(resumeInheritResp.content[0].text, /模型: codex\/gpt-6\.3-astra/);
  const snapshotAfterInherit = await store.getSnapshot({ cwd: dir });
  assert.equal(
    snapshotAfterInherit.members.find((m) => m.name === '独立标审-Astra')?.model,
    'codex/gpt-6.3-astra'
  );

  // 3. 仅在 tasks.json 有记录（sessions.json 尚无该 session）时也能兜底继承原模型
  await writeJsonAtomically(tasksFile, {
    version: 1,
    tasks: [
      {
        task_id: 'ctask_task_only_1',
        status: 'paused',
        session_id: 'sess-task-only',
        cwd: dir,
        model: 'codex/gpt-6.2-sol',
      },
    ],
  });
  const resumeTaskFallbackResp = await callTool(handler, 'claude_resume', {
    cwd: dir,
    session_id: 'sess-task-only',
    prompt: '从暂停任务兜底续跑',
    role_name: '独立标审-Sol',
  });
  assert.equal(resumeTaskFallbackResp.isError, undefined, resumeTaskFallbackResp.content?.[0]?.text);
  assert.equal(
    capturedCalls[2][capturedCalls[2].indexOf('--model') + 1],
    'codex/gpt-6.2-sol'
  );
  assert.equal(
    capturedCalls[2][capturedCalls[2].indexOf('--autocompact') + 1],
    '272000'
  );

  // 4. 显式传入新 model 时允许覆盖切换
  const resumeSwitchResp = await callTool(handler, 'claude_resume', {
    cwd: dir,
    session_id: 'sess-inherit-1',
    prompt: '三轮切模型复审',
    model: 'workbuddy/deepseek-v4.1-flash',
    role_name: '独立标审-Astra',
  });
  assert.equal(resumeSwitchResp.isError, undefined, resumeSwitchResp.content?.[0]?.text);
  assert.equal(
    capturedCalls[3][capturedCalls[3].indexOf('--model') + 1],
    'workbuddy/deepseek-v4.1-flash'
  );
  assert.equal(
    capturedCalls[3][capturedCalls[3].indexOf('--autocompact') + 1],
    '380000'
  );
});
