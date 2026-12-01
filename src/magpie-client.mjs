/**
 * Magpie 本机网关 HTTP 客户端模块（零第三方依赖，基于 Node.js 原生 http/https）。
 *
 * 特性：
 * - 支持通过环境变量 MAGPIE_BASE_URL、MAGPIE_API_KEY、MAGPIE_TIMEOUT_MS 配置。
 * - 默认超时 10 分钟（600000 ms），使用原生 http/https 避免 undici 默认 5 分钟 headersTimeout 提前截断长推理请求。
 * - 同时兼容 OpenAI（/v1/models、/v1/chat/completions）与 Anthropic（/v1/messages）协议。
 * - 所有错误信息强制脱敏，严禁泄露 API Key；对连接失败、超时、非 2xx 响应提供清晰中文说明。
 */

import http from 'node:http';
import https from 'node:https';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:3425';
export const DEFAULT_TIMEOUT_MS = 600000;
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
/** 支持的推理强度档位枚举 */
export const VALID_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 构造 AbortError，保持与原生 fetch 的超时错误判定兼容。
 */
function createAbortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * 使用 Node.js 原生 http/https 发起请求（无 undici 5 分钟 headersTimeout 限制），
 * 返回与 fetch 兼容的最小响应对象。
 */
function nativeHttpFetch(rawUrl, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const urlObj = new URL(rawUrl);
    const transport = urlObj.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    const payload = body !== undefined ? Buffer.from(String(body), 'utf8') : null;
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }

    let settled = false;
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    };

    const req = transport.request(
      urlObj,
      {
        method,
        headers: reqHeaders,
      },
      (res) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);

        const status = res.statusCode || 0;
        const statusText = res.statusMessage || '';
        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText,
          text: () =>
            new Promise((resolveText, rejectText) => {
              if (signal?.aborted) {
                res.destroy();
                rejectText(createAbortError());
                return;
              }
              const chunks = [];
              let bytes = 0;
              let bodySettled = false;
              const fail = (err) => {
                if (bodySettled) return;
                bodySettled = true;
                signal?.removeEventListener('abort', onBodyAbort);
                chunks.length = 0;
                rejectText(err);
                res.destroy();
              };
              const onBodyAbort = () => fail(createAbortError());
              const failSize = () => fail(new Error('Magpie 网关响应体超过 32 MiB 上限。'));
              signal?.addEventListener('abort', onBodyAbort, { once: true });
              res.on('error', (err) => fail(signal?.aborted ? createAbortError() : err));
              if (Number(res.headers['content-length']) > MAX_RESPONSE_BYTES) {
                failSize();
                return;
              }
              res.on('data', (chunk) => {
                bytes += chunk.length;
                if (bytes > MAX_RESPONSE_BYTES) failSize();
                else if (!bodySettled) chunks.push(chunk);
              });
              res.on('end', () => {
                if (bodySettled) return;
                bodySettled = true;
                signal?.removeEventListener('abort', onBodyAbort);
                resolveText(Buffer.concat(chunks).toString('utf8'));
              });
            }),
        });
      }
    );

    const onAbort = () => {
      req.destroy();
      finishReject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      finishReject(signal?.aborted ? createAbortError() : err);
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * 规范化并校验可选推理强度档位。
 * @param {string | undefined} rawEffort
 * @returns {string | undefined}
 */
export function normalizeEffort(rawEffort) {
  if (rawEffort === undefined) {
    return undefined;
  }
  if (typeof rawEffort !== 'string' || !rawEffort.trim()) {
    throw new Error(`参数错误：effort 仅支持 ${VALID_EFFORT_LEVELS.join('、')}。`);
  }
  const normalized = rawEffort.trim().toLowerCase();
  if (!VALID_EFFORT_LEVELS.includes(normalized)) {
    throw new Error(`参数错误：不支持的 effort "${rawEffort}"，可选值为：${VALID_EFFORT_LEVELS.join('、')}。`);
  }
  return normalized;
}

/**
 * 对错误文本与日志做密钥脱敏处理，避免 API Key 或认证头内容泄露。
 * @param {string} text 原始文本
 * @param {string} [apiKey] 当前配置的 API Key
 * @returns {string} 脱敏后的文本
 */
const AUTH_ENV_NAMES = new Set(['MAGPIE_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']);

export function readAuthEnvEntries(env = process.env) {
  return Object.entries(env).filter(([name, value]) =>
    AUTH_ENV_NAMES.has(name.toUpperCase()) && typeof value === 'string');
}

export function sanitizeSecret(text, apiKey = '') {
  let result = String(text ?? '');
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (trimmedKey) {
    result = result.split(trimmedKey).join('[REDACTED]');
  }
  // 兜底脱敏常见认证头格式
  result = result.replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[REDACTED]');
  result = result.replace(/(x-api-key\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]');
  return result;
}

/**
 * 规范化网关基础 URL（移除尾部斜杠）。
 * @param {string} [rawUrl]
 * @returns {string}
 */
export function diagnosticUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '无效的网关地址';
  }
}

export function normalizeBaseUrl(rawUrl) {
  const value = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : DEFAULT_BASE_URL;
  return value.replace(/\/+$/, '');
}

/**
 * 解析超时毫秒数，非法值回退为默认值。
 * @param {string | number | undefined} rawTimeout
 * @returns {number}
 */
export function parseTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(rawTimeout);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

/**
 * 从响应体 JSON 或纯文本中提取简短错误摘要。
 * @param {string} rawBody
 * @returns {string}
 */
function extractErrorSummary(rawBody, apiKey) {
  const trimmed = (rawBody || '').trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed);
    const detail =
      parsed?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.detail;
    if (typeof detail === 'string' && detail.trim()) {
      return sanitizeSecret(detail.trim(), apiKey).slice(0, 400);
    }
  } catch {
    // 非 JSON 响应体，直接截取纯文本
  }
  return sanitizeSecret(trimmed, apiKey).slice(0, 400);
}

/**
 * 根据 HTTP 状态码生成清晰中文错误提示。
 */
function buildHttpErrorMessage(status, statusText, rawBody, safeUrl, apiKey) {
  const summary = extractErrorSummary(rawBody, apiKey);
  const detailSuffix = summary ? ` 详情：${summary}` : '';

  if (status === 401 || status === 403) {
    return `Magpie 网关鉴权失败（HTTP ${status}，${safeUrl}），请检查环境变量 MAGPIE_API_KEY 是否正确配置。${detailSuffix}`;
  }
  if (status === 404) {
    return `Magpie 网关接口不存在（HTTP 404，${safeUrl}），请确认 MAGPIE_BASE_URL 与协议路径是否匹配。${detailSuffix}`;
  }
  if (status === 429) {
    return `Magpie 网关触发限流或配额不足（HTTP 429，${safeUrl}），请稍后重试。${detailSuffix}`;
  }
  if (status >= 500) {
    return `Magpie 网关服务端异常（HTTP ${status} ${statusText || ''}，${safeUrl}），请检查本机 Magpie 日志或上游模型状态。${detailSuffix}`;
  }
  return `Magpie 网关请求失败（HTTP ${status} ${statusText || ''}，${safeUrl}）。${detailSuffix}`;
}

/**
 * 提取 OpenAI 响应中的文本内容（兼容字符串或内容块数组）。
 */
function extractOpenAiContent(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const rawContent = choice?.message?.content ?? choice?.text ?? '';
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * 提取 Anthropic 响应中的文本内容。
 */
function extractAnthropicContent(data) {
  if (typeof data?.content === 'string') {
    return data.content;
  }
  if (Array.isArray(data?.content)) {
    return data.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

/**
 * 从环境变量构建 MagpieClient 实例。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {MagpieClient}
 */
export function createMagpieClientFromEnv(env = process.env) {
  const protocolRaw = typeof env.MAGPIE_PROTOCOL === 'string' ? env.MAGPIE_PROTOCOL.trim().toLowerCase() : '';
  const protocol = protocolRaw === 'anthropic' ? 'anthropic' : 'openai';
  return new MagpieClient({
    baseUrl: env.MAGPIE_BASE_URL,
    apiKey: env.MAGPIE_API_KEY,
    timeoutMs: env.MAGPIE_TIMEOUT_MS,
    protocol,
  });
}

/**
 * Magpie 网关客户端。
 */
export class MagpieClient {
  /**
   * @param {object} [config]
   * @param {string} [config.baseUrl] 网关基础地址，默认 http://127.0.0.1:3425
   * @param {string} [config.apiKey] 可选鉴权密钥
   * @param {number | string} [config.timeoutMs] 请求超时时间（毫秒），默认 600000（10 分钟）
   * @param {'openai' | 'anthropic'} [config.protocol] 调用协议，默认 openai
   * @param {typeof fetch} [config.fetchImpl] 可选自定义 fetch（便于单测注入）
   */
  constructor(config = {}) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
    this.timeoutMs = parseTimeoutMs(config.timeoutMs);
    this.protocol = config.protocol === 'anthropic' ? 'anthropic' : 'openai';
    this.fetchImpl = config.fetchImpl || nativeHttpFetch;
  }

  /**
   * 构造请求头（按协议附加可选鉴权头）。
   */
  buildHeaders(extraHeaders = {}, protocol = this.protocol) {
    const headers = {
      Accept: 'application/json',
      ...extraHeaders,
    };
    if (this.apiKey) {
      if (protocol === 'anthropic') {
        headers['x-api-key'] = this.apiKey;
      } else {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
    }
    if (protocol === 'anthropic') {
      headers['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
    }
    return headers;
  }

  /**
   * 执行带超时与中文错误封装的 JSON HTTP 请求。
   */
  async requestJson(endpointPath, { method = 'GET', body, protocol = this.protocol } = {}) {
    const url = `${this.baseUrl}${endpointPath}`;
    const safeUrl = diagnosticUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers = this.buildHeaders(
      body !== undefined ? { 'Content-Type': 'application/json' } : {},
      protocol
    );

    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new Error(
          `请求 Magpie 网关超时（超过 ${this.timeoutMs} ms，地址：${safeUrl}），可尝试增大 MAGPIE_TIMEOUT_MS 或检查模型响应速度。`
        );
      }
      const causeCode = err?.cause?.code || err?.code || '';
      const rawReason = sanitizeSecret(err?.cause?.message || err?.message || String(err), this.apiKey);
      if (causeCode === 'ECONNREFUSED') {
        throw new Error(
          `无法连接到本机 Magpie 网关（${safeUrl}，连接被拒绝），请确认 Magpie 服务已启动且端口配置正确。`
        );
      }
      throw new Error(
        `请求 Magpie 网关网络失败（${safeUrl}）：${rawReason}。请检查本机 Magpie 服务状态与 MAGPIE_BASE_URL。`
      );
    }

    let rawText;
    try {
      rawText = await response.text();
    } catch (err) {
      clearTimeout(timer);
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new Error(
          `读取 Magpie 网关响应超时（超过 ${this.timeoutMs} ms，地址：${safeUrl}）。`
        );
      }
      throw new Error(
        `读取 Magpie 网关响应失败（${safeUrl}）：${sanitizeSecret(err?.message || String(err), this.apiKey)}`
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(
        buildHttpErrorMessage(response.status, sanitizeSecret(response.statusText, this.apiKey), rawText, safeUrl, this.apiKey)
      );
    }

    if (!rawText.trim()) {
      return {};
    }

    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(
        `Magpie 网关返回了无法解析的非 JSON 响应（${safeUrl}）：${sanitizeSecret(rawText, this.apiKey).slice(0, 200)}`
      );
    }
  }

  /**
   * 查询 Magpie 网关当前可用模型列表（GET /v1/models）。
   * @returns {Promise<{ models: Array<{ id: string, ownedBy?: string, protocol?: string }>, sourceUrl: string }>}
   */
  async listModels() {
    const endpoint = '/v1/models';
    const data = await this.requestJson(endpoint, { method: 'GET' });
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];

    const models = rawList
      .map((item) => {
        if (typeof item === 'string') {
          return { id: item };
        }
        if (item && typeof item === 'object') {
          const id = item.id || item.name || item.model;
          if (typeof id === 'string' && id.trim()) {
            return {
              id: id.trim(),
              displayName: typeof item.display_name === 'string' ? item.display_name : undefined,
              ownedBy: typeof item.owned_by === 'string' ? item.owned_by : undefined,
              contextLength:
                typeof item.context_length === 'number' ? item.context_length : undefined,
              maxOutputTokens:
                typeof item.max_output_tokens === 'number' ? item.max_output_tokens : undefined,
              reasoning: typeof item.reasoning === 'boolean' ? item.reasoning : undefined,
              protocol: typeof item.protocol === 'string' ? item.protocol : undefined,
            };
          }
        }
        return null;
      })
      .filter(Boolean);

    return {
      models,
      sourceUrl: `${this.baseUrl}${endpoint}`,
    };
  }

  /**
   * 向指定模型发送提示词并获取文本响应。
   * @param {object} params
   * @param {string} params.model 目标模型或路由 ID
   * @param {string} params.prompt 用户提示词
   * @param {string} [params.systemPrompt] 可选系统提示词
   * @param {number | string} [params.temperature] 可选采样温度
   * @param {number} [params.maxTokens] 可选最大输出 token 数
   * @param {string} [params.effort] 可选推理档位（low | medium | high | xhigh | max）
   */
  async ask({ model, prompt, systemPrompt, temperature, maxTokens, effort }) {
    const normalizedEffort = normalizeEffort(effort);
    if (this.protocol === 'anthropic') {
      const payload = {
        model,
        max_tokens: maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
      };
      if (systemPrompt && systemPrompt.trim()) {
        payload.system = systemPrompt;
      }
      if (temperature !== undefined) {
        payload.temperature = temperature;
      }

      const data = await this.requestJson('/v1/messages', {
        method: 'POST',
        body: payload,
        protocol: 'anthropic',
      });

      return {
        model: data?.model || model,
        content: extractAnthropicContent(data),
        effort: normalizedEffort,
        finishReason: data?.stop_reason || undefined,
        usage: data?.usage
          ? {
              inputTokens: data.usage.input_tokens,
              outputTokens: data.usage.output_tokens,
              totalTokens:
                typeof data.usage.input_tokens === 'number' &&
                typeof data.usage.output_tokens === 'number'
                  ? data.usage.input_tokens + data.usage.output_tokens
                  : undefined,
            }
          : undefined,
      };
    }

    // 默认 OpenAI 兼容协议：POST /v1/chat/completions
    const messages = [];
    if (systemPrompt && systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const payload = {
      model,
      messages,
      stream: false,
    };
    if (temperature !== undefined) {
      payload.temperature = temperature;
    }
    if (maxTokens !== undefined) {
      payload.max_tokens = maxTokens;
    }
    if (normalizedEffort) {
      payload.reasoning_effort = normalizedEffort;
    }

    const data = await this.requestJson('/v1/chat/completions', {
      method: 'POST',
      body: payload,
      protocol: 'openai',
    });

    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    return {
      model: data?.model || model,
      content: extractOpenAiContent(data),
      effort: normalizedEffort,
      finishReason: choice?.finish_reason || undefined,
      usage: data?.usage
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined,
    };
  }
}
