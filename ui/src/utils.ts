export function escapeHtml(input: unknown): string {
  const str = String(input ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type ModelFamily = 'gemini' | 'codex' | 'workbuddy' | 'claude' | 'neutral';

export function getModelFamily(model?: string, harness?: string): ModelFamily {
  const m = (model || '').toLowerCase();
  const h = (harness || '').toLowerCase();

  if (m.includes('gemini') || h.includes('antigravity')) {
    return 'gemini';
  }
  if (m.includes('codex') || m.includes('gpt') || /\bo[134](-|$)/.test(m)) {
    return 'codex';
  }
  if (
    m.includes('workbuddy') ||
    m.includes('deepseek') ||
    m.includes('glm') ||
    m.includes('kimi') ||
    m.includes('qwen') ||
    m.includes('minimax') ||
    m.includes('mimo') ||
    m.includes('hy4')
  ) {
    return 'workbuddy';
  }
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku') || h.includes('claude')) {
    return 'claude';
  }
  return 'neutral';
}

export function formatHarnessLabel(harness?: string): string {
  const raw = (harness || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return '未知 Harness';
  if (lower === 'antigravity') return 'Antigravity';
  if (lower === 'claude-cli' || lower === 'claude_cli' || lower === 'claude') return 'Claude CLI';
  if (lower === 'magpie-api' || lower === 'magpie_api' || lower === 'magpie') return 'Magpie API';
  return raw;
}

export function normalizeTaskState(state?: string): 'working' | 'pending' | 'done' | 'error' | 'paused' {
  const s = (state || '').toLowerCase().trim();
  if (s === 'working' || s === 'running' || s === 'in_progress') return 'working';
  if (s === 'done' || s === 'completed' || s === 'success') return 'done';
  if (s === 'paused') return 'paused';
  if (s === 'error' || s === 'failed' || s === 'blocked' || s === 'cancelled' || s === 'interrupted') return 'error';
  return 'pending';
}

export function formatTaskStateLabel(state?: string): string {
  const s = (state || '').toLowerCase().trim();
  if (s === 'working' || s === 'running' || s === 'in_progress') return '进行中';
  if (s === 'done' || s === 'completed' || s === 'success') return '已完成';
  if (s === 'blocked') return '阻塞';
  if (s === 'error' || s === 'failed') return '失败';
  if (s === 'paused') return '已暂停';
  if (s === 'cancelled') return '已取消';
  if (s === 'interrupted') return '已中断';
  return '待办';
}

export function normalizeMemberStatus(status?: string): 'working' | 'idle' | 'error' {
  const s = (status || '').toLowerCase().trim();
  if (s === 'working' || s === 'busy' || s === 'running' || s === 'in_progress') return 'working';
  if (s === 'error' || s === 'failed' || s === 'offline') return 'error';
  return 'idle';
}

export function formatMemberStatusLabel(status?: string): string {
  const normalized = normalizeMemberStatus(status);
  if (normalized === 'working') return '执行中';
  if (normalized === 'error') return '异常';
  return '待命';
}

export function formatTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    // 尝试提取 HH:MM:SS
    const match = iso.match(/\d{2}:\d{2}:\d{2}/);
    return match ? match[0] : iso;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatDuration(durationMs?: number, startedAt?: string, state?: string): string {
  let ms = durationMs;
  if (ms === undefined && startedAt && normalizeTaskState(state) === 'working') {
    const start = new Date(startedAt).getTime();
    if (!Number.isNaN(start)) {
      ms = Math.max(0, Date.now() - start);
    }
  }
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m ${rem}s`;
}

export function formatFeedType(type?: string): { label: string; cls: string } {
  const t = (type || '').toLowerCase().trim();
  if (t === 'dispatch' || t === 'assign' || t === 'start') return { label: '派工', cls: 'feed-dispatch' };
  if (t === 'report' || t === 'done' || t === 'result') return { label: '回报', cls: 'feed-report' };
  if (t === 'error' || t === 'fail' || t === 'blocked') return { label: '异常', cls: 'feed-error' };
  if (t === 'plan' || t === 'goal') return { label: '规划', cls: 'feed-plan' };
  return { label: type || '动态', cls: 'feed-neutral' };
}

export function truncateMiddle(text: string, maxLen = 28): string {
  if (!text || text.length <= maxLen) return text;
  const keep = Math.floor((maxLen - 1) / 2);
  return `${text.slice(0, keep)}…${text.slice(text.length - keep)}`;
}

export function truncateEnd(text: string, maxLen = 10): string {
  const s = (text || '').trim();
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

const RAW_MODEL_PREFIX_RE = /^(?:codex|workbuddy|trae-cn|zcode|cursor|claude-cli|magpie-api|openai|anthropic)\s*[/:]/i;
const WRAPPER_NAME_RE = /^(?:magpie\s*api|claude\s*cli)\s*\(/i;

function isRawModelName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (RAW_MODEL_PREFIX_RE.test(trimmed)) return true;
  if (WRAPPER_NAME_RE.test(trimmed)) return true;
  if (trimmed.includes('/') && !/\s/.test(trimmed)) return true;
  return false;
}

export function getFriendlyRoleFallback(model?: string, harness?: string): string {
  const m = (model || '').toLowerCase();
  const h = (harness || '').toLowerCase();
  if (m.includes('gemini') || h.includes('antigravity')) return '总控协调';
  if (m.includes('codex') || m.includes('gpt')) return '工程开发';
  if (m.includes('deepseek')) return '批量分析';
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || h.includes('claude')) {
    return '代码协同';
  }
  if (m.includes('glm') || m.includes('kimi') || m.includes('mimo')) return '文档助手';
  return '协同助手';
}

/**
 * 返回成员的干净职能主名称，绝不在主标题露出 codex/、workbuddy/ 等模型前缀。
 */
export function getCleanMemberName(member: {
  id?: string;
  name?: string;
  role?: string;
  model?: string;
  harness?: string;
}): string {
  const id = (member.id || '').trim();
  const rawName = (member.name || '').trim();
  const rawRole = (member.role || '').trim();

  if (id.toLowerCase() === 'coordinator' || (member.harness || '').toLowerCase() === 'antigravity') {
    return rawName && !isRawModelName(rawName) ? rawName : 'Coordinator';
  }

  if (rawName && !isRawModelName(rawName)) {
    return rawName;
  }

  if (rawRole && !isRawModelName(rawRole)) {
    return rawRole;
  }

  return getFriendlyRoleFallback(member.model, member.harness);
}

