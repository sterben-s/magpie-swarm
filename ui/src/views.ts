import {
  dogSpriteMarkup,
  dogTileBgStyle,
  getDogImageSrc,
  normalizeDogState,
  resolveDogSpec,
} from './pixel-dogs';
import {
  SwarmEdge,
  SwarmFeedItem,
  SwarmMember,
  SwarmMemberLogItem,
  SwarmSnapshot,
  SwarmTask,
  TabId,
  isSnapshotEmpty,
} from './types';
import {
  escapeHtml,
  formatDuration,
  formatFeedType,
  formatHarnessLabel,
  formatMemberStatusLabel,
  formatTaskStateLabel,
  formatTime,
  getCleanMemberName,
  getModelFamily,
  normalizeMemberStatus,
  normalizeTaskState,
  truncateEnd,
  truncateMiddle,
} from './utils';

export type GraphSubView = 'park' | 'mentions';
export type ReplayTiming = 'even' | 'real';

export interface UiViewState {
  activeTab: TabId;
  graphView: GraphSubView;
  autoRefresh: boolean;
  demoMode: boolean;
  connected: boolean;
  isStandalone: boolean;
  isRefreshing: boolean;
  isMutating: boolean;
  isSwitchingProject: boolean;
  confirmation: 'clear' | 'pause-all' | null;
  statusNote: string;
  manualCopyMemberId: string | null;
  errorMessage: string;
  expandedFeedIds: Set<string>;
  expandedMemberIds: Set<string>;
  inspectMemberId: string | null;
  memberStepsOpen: boolean;
  memberHistoryOpen: boolean;
  expandedToolKeys: Set<string>;
  expandedTaskPrompt: boolean;
  threadOpenOverrides: Map<string, boolean>;
  threadsSectionOpen: boolean;
  runningExpanded: boolean;
  progressExpanded: boolean;
  selectedNodeId: string | null;
  overviewMemberFilter: string | null;
  boardFiltersOpen: boolean;
  boardFromFilter: string;
  boardToFilter: string;
  boardChipFilter: string;
  boardFollowLatest: boolean;
  boardQuery: string;
  rosterQuery: string;
  rosterRetiredOpen: boolean;
  selectedProjectKey: string | null;
  containerWidth: number;
  graphZoom: number;
  graphHideInactive: boolean;
  graphExpandAll: boolean;
  replayIdx: number | null;
  replayPlaying: boolean;
  replayTiming: ReplayTiming;
  replaySpeed: number;
}

const SHIMMER_MS = 1900;

function shimmerText(text: string): string {
  const delay = -(Date.now() % SHIMMER_MS);
  return `<span class="animate-shimmer-text" style="animation-delay:${delay}ms">${escapeHtml(text)}</span>`;
}

function resolveCoordinator(members: SwarmMember[], updatedAt = ''): SwarmMember {
  return (
    members.find((m) => m.id === 'coordinator' || m.harness.toLowerCase() === 'antigravity') || {
      id: 'coordinator',
      name: 'Coordinator',
      role: '总控协调',
      harness: 'antigravity',
      model: 'Gemini',
      status: 'idle',
      calls: 0,
      lastActiveAt: updatedAt,
    }
  );
}

function filterVisibleWorkers(
  workers: SwarmMember[],
  frame: GraphFrame,
  hideInactive: boolean
): SwarmMember[] {
  if (!hideInactive) return workers;
  return workers.filter((m) => {
    const st = frame.statusByMember.get(m.id) || normalizeMemberStatus(m.status);
    return st !== 'idle' || (frame.replaying && frame.activeMembers.has(m.id));
  });
}

function getTaskIndicatorClass(state?: string): 'running' | 'done' | 'blocked' | 'queued' | 'paused' {
  const st = normalizeTaskState(state);
  if (st === 'working') return 'running';
  if (st === 'done' || st === 'paused') return st;
  if (st === 'error') return 'blocked';
  return 'queued';
}

function renderModelBadge(model?: string, harness?: string): string {
  const text = (model || '').trim() || '未指定模型';
  const family = getModelFamily(text, harness);
  return `<span class="m-badge badge-${family}" title="${escapeHtml(text)}"><span class="m-badge-dot"></span>${escapeHtml(text)}</span>`;
}

function renderHarnessTag(harness?: string): string {
  const label = formatHarnessLabel(harness);
  return `<span class="o2-mtag">${escapeHtml(label)}</span>`;
}

function resolveMemberName(memberId: string, memberMap: Map<string, SwarmMember>): string {
  if (!memberId) return 'system';
  if (memberId === 'all') return 'all';
  const found = memberMap.get(memberId);
  if (found) return getCleanMemberName(found);
  if (memberId === 'coordinator') return 'Coordinator';
  return getCleanMemberName({ id: memberId, name: memberId });
}

export function getChronoFeed(feed: SwarmFeedItem[]): SwarmFeedItem[] {
  return feed
    .map((item, idx) => ({ item, idx, ts: Date.parse(item.at) || 0 }))
    .sort((a, b) => a.ts - b.ts || b.idx - a.idx)
    .map((entry) => entry.item);
}

export function getWorkingMembers(snapshot: SwarmSnapshot): SwarmMember[] {
  return snapshot.members.filter((m) => m.id !== 'coordinator' && normalizeMemberStatus(m.status) === 'working');
}

function getCurrentActivation(snapshot: SwarmSnapshot) {
  const cwd = snapshot.currentProject?.cwd;
  if (!cwd) return undefined;
  // 盘符和 UNC 路径使用 Windows 分仓语义，保留 POSIX 路径的大小写。
  const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd);
  const comparePath = (path: string) => windowsPath ? path.replace(/\//g, '\\').toLowerCase() : path;
  return snapshot.activations.find((activation) =>
    activation.active && comparePath(activation.cwd) === comparePath(cwd)
  );
}

function getResumeCommand(
  pausedTask: SwarmTask,
  member: SwarmMember,
  memberTasks: SwarmTask[],
  projectCwd?: string
): string {
  const memberSession = member.sessionId?.trim();
  // 另一条已执行任务可能覆盖成员会话，即使它比当前暂停任务更早派发。
  const canUseMember = !memberTasks.some((task) => task !== pausedTask && (
    task.sessionId ? task.sessionId === memberSession : normalizeTaskState(task.state) !== 'pending'
  ));
  const sessionId = pausedTask.sessionId ?? (canUseMember ? memberSession : undefined);
  const memberCwd = canUseMember && (!memberSession || memberSession === sessionId) ? member.cwd?.trim() : '';
  const cwd = pausedTask.cwd ?? (memberCwd || projectCwd?.trim());
  if (!cwd || !sessionId) return '';
  return `claude_resume(${JSON.stringify({
    session_id: sessionId,
    cwd,
    prompt: '请从上次暂停处继续完成剩余工作。',
    role_name: member.name,
    async: true,
  })})`;
}

function dogTileMarkup(
  member: SwarmMember,
  sizeClass: 'lg' | 'md' | 'sm',
  visualStateOverride?: 'working' | 'idle' | 'done' | 'error'
): string {
  const cleanName = getCleanMemberName(member);
  const spec = resolveDogSpec(member.id, cleanName, member.model, member.harness);
  const st = visualStateOverride ?? normalizeDogState(member.status);
  return `<span class="o2-tile ${sizeClass}" style="${dogTileBgStyle(spec)}">${dogSpriteMarkup(
    member.id,
    st,
    spec.name,
    member.model,
    member.harness
  )}</span>`;
}

function workerChipMarkup(
  memberId: string,
  memberMap: Map<string, SwarmMember>,
  taskState?: string
): string {
  const member = memberMap.get(memberId);
  const name = member ? getCleanMemberName(member) : resolveMemberName(memberId, memberMap);
  const model = member?.model || '';
  const harness = member?.harness || '';
  const st =
    normalizeTaskState(taskState) === 'working' || normalizeMemberStatus(member?.status) === 'working'
      ? 'working'
      : normalizeTaskState(taskState) === 'error'
        ? 'error'
        : 'done';
  return `<span class="o2-wchip dog" title="${escapeHtml(name)}${model ? ` · ${escapeHtml(model)}` : ''}">${dogSpriteMarkup(
    memberId,
    st,
    name,
    model,
    harness
  )}<span>${escapeHtml(truncateEnd(name, 8))}</span></span>`;
}

function emptyTaskCounts() {
  return { done: 0, working: 0, pending: 0, error: 0, paused: 0 };
}

type TaskCounts = ReturnType<typeof emptyTaskCounts>;

function progressRingSvg(tot: TaskCounts): string {
  const sum = tot.done + tot.working + tot.pending + tot.error + tot.paused;
  if (sum > 0 && tot.done === sum) {
    return `<span class="o2-ring full" aria-hidden="true">✓</span>`;
  }
  const total = sum || 1;
  const C = 43.98;
  let off = 0;
  const segs = (
    [
      ['done', tot.done],
      ['running', tot.working],
      ['blocked', tot.error],
      ['paused', tot.paused],
      ['queued', tot.pending],
    ] as const
  )
    .map(([cls, count]) => {
      if (!count) return '';
      const len = (count / total) * C;
      const svg = `<circle cx="9" cy="9" r="7" fill="none" class="seg ${cls}" stroke-width="2.2" stroke-dasharray="${len.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}"/>`;
      off += len;
      return svg;
    })
    .join('');
  return `<svg class="o2-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7" fill="none" class="trk" stroke-width="2.2"/>${segs}</svg>`;
}

function miniThreadBar(n: TaskCounts): string {
  const segs: Array<[string, number]> = [
    ['done', n.done],
    ['running', n.working],
    ['blocked', n.error],
    ['paused', n.paused],
    ['queued', n.pending],
  ];
  return `<span class="o2-mbar" aria-hidden="true">${segs
    .map(([cls, count]) => (count > 0 ? `<i class="${cls}" style="flex:${count}"></i>` : ''))
    .join('')}</span>`;
}

interface UnifiedBoardMessage {
  id: string;
  taskId?: string;
  seq: number;
  at: string;
  from: string;
  to: string;
  type: string;
  model: string;
  toolTag?: string;
  bodyText: string;
  detailText?: string;
  metaLine?: string;
  taskState?: string;
  durationMs?: number;
  isAll?: boolean;
}

const DISPATCH_PREFIX_RE = /^派发\s+([a-z_]+)(?:\s*\([^)]*\))?\s*[：:]\s*(?:(?:问答|评审|执行|续跑)[：:]\s*)?/i;

function extractDispatchInfo(rawSummary: string, promptPreview?: string): {
  toolTag?: string;
  bodyText: string;
} {
  let text = (rawSummary || '').trim();
  let toolTag: string | undefined;

  const m = text.match(DISPATCH_PREFIX_RE);
  if (m) {
    toolTag = m[1];
    text = text.slice(m[0].length).trim();
  }

  const prompt = (promptPreview || '').trim();
  if (prompt) {
    // 若 promptPreview 比裁剪后的 summary 更完整（或二者前缀一致），直接保留完整单一文本，绝不重复展示两遍
    const normSum = text.replace(/\.\.\.$/, '').replace(/\s+/g, ' ').trim();
    const normPrompt = prompt.replace(/\s+/g, ' ').trim();
    if (!normSum || normPrompt.startsWith(normSum) || normPrompt.length > normSum.length + 12) {
      return { toolTag, bodyText: prompt };
    }
  }

  return { toolTag, bodyText: text || prompt || '—' };
}

function buildBoardMessages(
  snapshot: SwarmSnapshot,
  memberMap: Map<string, SwarmMember>
): UnifiedBoardMessage[] {
  const chronoFeed = getChronoFeed(snapshot.feed);
  const tasksByMember = new Map<string, SwarmTask[]>();
  for (const t of snapshot.tasks) {
    const arr = tasksByMember.get(t.memberId) || [];
    arr.push(t);
    tasksByMember.set(t.memberId, arr);
  }

  const tasksById = new Map<string, SwarmTask>();
  for (const t of snapshot.tasks) {
    tasksById.set(t.id, t);
  }

  /**
   * 仅在缺少 taskId 的历史消息上，按精确时间戳与消息类型匹配对应任务（绝不回退抓该成员最老的历史任务造成串台）。
   */
  const matchTaskForFeed = (item: SwarmFeedItem, candidateTasks: SwarmTask[]): SwarmTask | undefined => {
    if (item.taskId) {
      const exact = tasksById.get(item.taskId);
      if (exact) return exact;
    }
    const feedTs = Date.parse(item.at || '');
    const feedType = (item.type || '').toLowerCase();
    if (feedType === 'plan' || feedType === 'info') {
      return undefined;
    }

    if (!Number.isNaN(feedTs)) {
      let best: SwarmTask | undefined;
      let bestDiff = Infinity;
      for (const t of candidateTasks) {
        const st = normalizeTaskState(t.state);
        if (feedType === 'report' && st !== 'done') continue;
        if (feedType === 'error' && st !== 'error') continue;
        const refIso = feedType === 'dispatch' ? t.startedAt : t.finishedAt || t.startedAt;
        const refTs = Date.parse(refIso || '');
        if (Number.isNaN(refTs)) continue;
        const diff = Math.abs(feedTs - refTs);
        if (diff <= 5000 && diff < bestDiff) {
          bestDiff = diff;
          best = t;
        }
      }
      if (best) return best;
    }

    if (feedType === 'dispatch' && item.summary) {
      return candidateTasks.find((t) => t.title && item.summary.includes(t.title));
    }
    return undefined;
  };

  if (chronoFeed.length > 0) {
    return chronoFeed.map((item, idx) => {
      const targetId = item.from === 'coordinator' ? item.to : item.from;
      const candidateTasks = tasksByMember.get(targetId) || [];
      const matchedTask = matchTaskForFeed(item, candidateTasks);
      const feedType = (item.type || '').toLowerCase();
      // 徽章状态严格服从消息本身类型（report 绝不贴成失败，error 绝不贴成完成）
      const resolvedTaskState =
        feedType === 'report'
          ? 'done'
          : feedType === 'error'
            ? 'error'
            : matchedTask?.state;
      const { toolTag, bodyText } = extractDispatchInfo(
        item.summary || matchedTask?.summary || '',
        item.detail || (feedType === 'dispatch' ? matchedTask?.promptPreview : undefined)
      );
      const detailText = (item.detail || '').trim() || undefined;
      return {
        id: item.id || `msg-${idx + 1}`,
        taskId: item.taskId || matchedTask?.id,
        seq: idx + 1,
        at: item.at || '',
        from: item.from || 'coordinator',
        to: item.to || 'all',
        type: item.type || 'info',
        model: item.model || matchedTask?.model || '',
        toolTag,
        bodyText,
        detailText,
        taskState: resolvedTaskState,
        durationMs: matchedTask?.durationMs,
        isAll: item.to === 'all',
      };
    });
  }

  return snapshot.tasks.map((t, idx) => {
    const isDone = normalizeTaskState(t.state) === 'done';
    const { toolTag, bodyText } = extractDispatchInfo(t.summary || t.title, t.promptPreview);
    return {
      id: t.id,
      seq: idx + 1,
      at: t.finishedAt || t.startedAt || '',
      from: isDone ? t.memberId : 'coordinator',
      to: isDone ? 'coordinator' : t.memberId,
      type: isDone ? 'report' : normalizeTaskState(t.state) === 'error' ? 'error' : 'dispatch',
      model: t.model || '',
      toolTag,
      bodyText,
      taskState: t.state,
      durationMs: t.durationMs,
      isAll: false,
    };
  });
}

export function renderHeader(snapshot: SwarmSnapshot, state: UiViewState): string {
  const boardMessagesCount = snapshot.feed.length > 0 ? snapshot.feed.length : snapshot.tasks.length;
  const activeRosterCount = snapshot.members.filter(
    (m) => m.id === 'coordinator' || !isRetiredOrStaleIssue(m, snapshot)
  ).length;
  // 关系图严格不带数字，成员计数对齐原生 Swarm 仅统计在岗成员
  const tabs: Array<{ id: TabId; label: string; count?: number }> = [
    { id: 'overview', label: '概览' },
    { id: 'board', label: '看板', count: state.isSwitchingProject ? undefined : boardMessagesCount },
    { id: 'roster', label: '成员', count: state.isSwitchingProject ? undefined : activeRosterCount },
    { id: 'graph', label: '关系图' },
  ];

  let liveClass = 'live';
  let liveLabel = '实时';
  if (state.demoMode) {
    liveClass = 'live stale';
    liveLabel = '示例';
  } else if (!state.connected) {
    liveClass = 'live muted';
    liveLabel = state.isStandalone ? '预览' : '等待';
  } else if (state.replayIdx !== null) {
    liveClass = 'live stale';
    liveLabel = '回放';
  } else if (!state.autoRefresh) {
    liveClass = 'live stale';
    liveLabel = '停刷';
  } else if (state.errorMessage) {
    liveClass = 'live stale';
    liveLabel = '未同步';
  }

  const syncTitle = '仅暂停/恢复面板自动刷新，不影响后台成员运行';
  const mutationDisabled = state.isMutating || state.isSwitchingProject || state.replayIdx !== null || state.demoMode;
  const projects = snapshot.projects || [];
  const currentProjKey = state.selectedProjectKey || snapshot.currentProject?.key || projects[0]?.key || '';
  const currentProj =
    projects.find((p) => p.key === currentProjKey) || snapshot.currentProject || null;
  const projectBarHtml =
    !state.demoMode && (projects.length > 1 || (currentProj && currentProj.cwd))
      ? `<div class="project-bar">
          <svg class="project-ico" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3.1l1.4 1.5h5.1A1.2 1.2 0 0 1 14 5.7v6.1A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8Z"/></svg>
          ${
            projects.length > 1
              ? `<select class="project-select" data-action="select-project" aria-label="切换项目分仓" title="${escapeHtml(currentProj?.cwd || currentProj?.label || '')}">
                  ${projects
                    .map((p) => {
                      const suffix =
                        p.workingCount > 0
                          ? ` · ${p.workingCount} 工作中`
                          : p.active
                            ? ' · 已激活'
                            : '';
                      return `<option value="${escapeHtml(p.key)}" ${p.key === currentProjKey ? 'selected' : ''}>${escapeHtml(p.label)}${escapeHtml(suffix)}</option>`;
                    })
                    .join('')}
                </select>
                <span class="project-count">${projects.length} 个项目</span>`
              : `<span class="project-single" title="${escapeHtml(currentProj?.cwd || '')}">${escapeHtml(currentProj?.label || '默认工作区')}</span>`
          }
        </div>`
      : '';

  return `
    <header class="header">
      <div class="header-row">
        <h1 class="swarm-title">Magpie Swarm</h1>
        <button type="button" class="${liveClass}" data-action="toggle-autorefresh-btn" title="${syncTitle}" aria-label="面板自动刷新" aria-pressed="${state.autoRefresh && state.replayIdx === null}">
          <span class="live-dot" aria-hidden="true"></span>
          <span class="live-label">${escapeHtml(liveLabel)}</span>
        </button>
        <div class="header-icons">
          <button type="button" class="icon-btn sm" data-action="refresh" ${state.isRefreshing || state.isMutating || state.replayIdx !== null ? 'disabled' : ''} title="手动刷新状态" aria-label="手动刷新状态">
            <svg class="icon ${state.isRefreshing ? 'spin-inline' : ''}" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6"/><path d="M13.5 2.5v2.6h-2.6"/></svg>
          </button>
          <button type="button" class="icon-btn sm ${state.demoMode ? 'is-on' : ''}" data-action="toggle-demo" ${state.isMutating ? 'disabled' : ''} title="${state.demoMode ? '退出示例预览' : '预览示例布局'}" aria-label="${state.demoMode ? '退出示例预览' : '预览示例布局'}" aria-pressed="${state.demoMode}">
            <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z"/><circle cx="8" cy="8" r="1.7"/></svg>
          </button>
          <button type="button" class="icon-btn sm danger" data-action="clear" ${mutationDisabled || !snapshot.currentProject?.key ? 'disabled' : ''} title="清空当前项目记录" aria-label="清空当前项目记录" aria-expanded="${state.confirmation === 'clear'}">
            <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.2 4.5V3.2h3.6v1.3M5.2 4.5l.5 8.2h4.6l.5-8.2"/></svg>
          </button>
        </div>
      </div>

      ${projectBarHtml}

      ${
        state.statusNote || state.errorMessage
          ? `<div class="header-substatus">
              ${state.statusNote ? `<span class="status-note" role="status">${escapeHtml(state.statusNote)}</span>` : ''}
              ${state.errorMessage ? `<div class="status-error-row"><span class="status-error" role="alert">${escapeHtml(state.errorMessage)}</span><div class="status-actions">
                <button type="button" class="ghost-btn sm" data-action="refresh" ${state.isRefreshing || state.isMutating || state.replayIdx !== null ? 'disabled' : ''}>重试</button>
                <button type="button" class="ghost-btn sm" data-action="dismiss-error">关闭</button>
              </div></div>` : ''}
            </div>`
          : ''
      }
      ${state.confirmation === 'clear' ? renderConfirmation(snapshot, 'clear') : ''}

      <nav class="tabs" role="tablist" aria-label="Swarm 视图">
        ${tabs
          .map((tab) => {
            const active = state.activeTab === tab.id;
            return `<button type="button" role="tab" aria-selected="${active ? 'true' : 'false'}" class="tab ${active ? 'active' : ''}" data-tab="${tab.id}">
              <span>${escapeHtml(tab.label)}</span>${tab.count !== undefined ? `<span class="tab-count">${tab.count}</span>` : ''}
            </button>`;
          })
          .join('')}
      </nav>
    </header>
  `;
}

function renderConfirmation(snapshot: SwarmSnapshot, action: 'clear' | 'pause-all'): string {
  const clearing = action === 'clear';
  const workingCount = getWorkingMembers(snapshot).length;
  return `<div class="confirm-bar" role="group" aria-labelledby="confirm-title">
    <p id="confirm-title"><b>${clearing ? '清空当前项目记录？' : '暂停当前项目全部成员？'}</b></p>
    <p>${clearing
      ? `将清空 ${snapshot.feed.length} 条动态和 ${snapshot.tasks.length} 个任务，操作无法撤销。`
      : `将立即终止 ${workingCount} 位正在运行的成员的后台进程，并保留可用断点。`}</p>
    ${clearing && (workingCount || snapshot.members.some((m) => normalizeMemberStatus(m.status) === 'working'))
      ? '<p class="confirm-warning"><strong>清空不会停止正在运行的后台进程。</strong></p>' : ''}
    <div class="status-actions">
      <button type="button" class="ghost-btn sm" data-action="dismiss-confirmation">取消</button>
      <button type="button" class="ghost-btn sm confirm-submit" data-action="confirm-mutation" ${!clearing && !workingCount ? 'disabled' : ''}>${clearing ? '确认清空' : '确认暂停'}</button>
    </div>
  </div>`;
}

function renderOnboardingEmpty(state: UiViewState): string {
  const coord: SwarmMember = { ...resolveCoordinator([]), status: 'working' };
  const placeholders: SwarmMember[] = [
    { id: 'codex-puppy', name: '工程开发', role: '工程开发', harness: 'claude-cli', model: 'codex/gpt-6.2-sol', status: 'working', calls: 0, lastActiveAt: '' },
    { id: 'deepseek-puppy', name: '代码评审', role: '代码评审', harness: 'magpie-api', model: 'workbuddy/deepseek-v4-pro', status: 'working', calls: 0, lastActiveAt: '' },
    { id: 'claude-puppy', name: '文档整理', role: '文档整理', harness: 'claude-cli', model: 'claude-sonnet-4', status: 'working', calls: 0, lastActiveAt: '' },
  ];
  const Y = [30, 78, 126];
  const paths = Y.map((y, i) => `<path id="onb-p${i}" d="M84 78 C150 78 160 ${y} 226 ${y}"/>`).join('');
  const dots = placeholders
    .map((m, i) => {
      const sp = resolveDogSpec(m.id, m.name, m.model, m.harness);
      const b1 = (i * 0.8).toFixed(1);
      const b2 = (i * 0.8 + 1.2).toFixed(1);
      return `<circle r="3" fill="#D9A74A" opacity="0"><animateMotion dur="2.4s" begin="${b1}s" repeatCount="indefinite" keyPoints="0;1" keyTimes="0;1" calcMode="linear"><mpath href="#onb-p${i}"/></animateMotion><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.15;0.85;1" dur="2.4s" begin="${b1}s" repeatCount="indefinite"/></circle><circle r="3" fill="${sp.accentHex}" opacity="0"><animateMotion dur="2.4s" begin="${b2}s" repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" calcMode="linear"><mpath href="#onb-p${i}"/></animateMotion><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.15;0.85;1" dur="2.4s" begin="${b2}s" repeatCount="indefinite"/></circle>`;
    })
    .join('');

  const dogBadge = (m: SwarmMember, cls: string, posStyle: string) => {
    const sp = resolveDogSpec(m.id, m.name, m.model, m.harness);
    return `<span class="o2-mav dog ${cls}" style="${dogTileBgStyle(sp)};${posStyle}">${dogSpriteMarkup(m.id, 'working', m.name, m.model, m.harness)}</span>`;
  };
  const stepIcon = (m: SwarmMember) => {
    const sp = resolveDogSpec(m.id, m.name, m.model, m.harness);
    const src = getDogImageSrc(m.id, m.name, m.model, m.harness, 'done');
    return `<span class="o2-onb-i" style="${dogTileBgStyle(sp)}">${src ? `<img src="${src}" alt="" width="24" height="24">` : ''}</span>`;
  };

  return `
    <section class="o2-onb">
      <div class="o2-onb-stage" aria-hidden="true">
        <svg class="o2-onb-paths" viewBox="0 0 320 156" width="100%" height="156" preserveAspectRatio="none">
          <g class="o2-onb-lines">${paths}</g>
          ${dots}
        </svg>
        ${dogBadge(coord, 'o2-onb-q', 'left:calc(15.625% - 26px);top:54px')}
        ${placeholders.map((m, i) => dogBadge(m, `o2-onb-w s${i}`, `left:calc(81.875% - 26px);top:${Y[i] - 24}px`)).join('')}
      </div>
      <h2 class="o2-onb-h">等待小狗小队出发</h2>
      <ol class="o2-onb-steps">
        <li>${stepIcon(coord)}<div><b>一个目标</b><span>戴皇冠的雪纳瑞总控（Gemini）拆解任务并派工。</span></div></li>
        <li>${stepIcon(placeholders[0])}<div><b>多犬协同</b><span>Codex GPT、DeepSeek 与 Claude CLI 小狗并行推进。</span></div></li>
        <li>${stepIcon(placeholders[1])}<div><b>实时看板</b><span>调用 <code>magpie_ask</code> 或 <code>claude_run</code> 后自动汇总进度。</span></div></li>
      </ol>
      <div class="o2-onb-actions">
        <button type="button" class="o2-btn pri" data-action="toggle-demo">预览示例布局</button>
        <button type="button" class="o2-btn" data-action="refresh" ${state.isRefreshing ? 'disabled' : ''}>
          ${state.isRefreshing ? '拉取中…' : '重新拉取状态'}
        </button>
      </div>
      <p class="o2-onb-wait">${shimmerText('等待第一次跨 Harness 调度动态')}</p>
    </section>
  `;
}

function renderOverview(
  snapshot: SwarmSnapshot,
  state: UiViewState,
  memberMap: Map<string, SwarmMember>
): string {
  const activation = getCurrentActivation(snapshot);
  const isEmpty = !state.demoMode && isSnapshotEmpty(snapshot);
  const filterWho = state.overviewMemberFilter;
  const visibleTasks = filterWho
    ? snapshot.tasks.filter((t) => t.memberId === filterWho)
    : snapshot.tasks;

  const tot = emptyTaskCounts();
  const runningTasks: SwarmTask[] = [];
  const doneTasks: SwarmTask[] = [];
  const pendingTasks: SwarmTask[] = [];
  const pausedTasks: SwarmTask[] = [];

  for (const task of visibleTasks) {
    const st = normalizeTaskState(task.state);
    tot[st]++;
    if (st === 'working' || st === 'error') {
      runningTasks.push(task);
    } else if (st === 'done') {
      doneTasks.push(task);
    } else if (st === 'paused') {
      pausedTasks.push(task);
    } else {
      pendingTasks.push(task);
    }
  }

  const modeLabel = activation?.mode === 'heavy-swarm' ? '重型模式' : activation?.mode === 'default' ? '默认模式' : activation?.mode;
  const goalTitle = snapshot.goal.title || 'Magpie 跨 Harness 多模型协同';
  const goalLine =
    snapshot.goal.line ||
    '由 Antigravity 雪纳瑞总控统筹调度 Claude CLI 与 Magpie API 网关下的多模型成员。';

  const goalHtml = `
    <section class="o2-goal">
      <div class="o2-goal-top">
        <div class="o2-glbl">GOAL</div>
        ${
          activation
            ? `<span class="o2-act-chip" title="${escapeHtml(activation.cwd)}">已激活 · ${escapeHtml(modeLabel)}</span>`
            : ''
        }
      </div>
      <b>${escapeHtml(goalTitle)}</b>
      <p>${escapeHtml(goalLine)}</p>
    </section>
  `;

  if (isEmpty) return `<div class="o2">${activation ? goalHtml : ''}${renderOnboardingEmpty(state)}</div>`;

  const runningOpen = state.runningExpanded;
  const runningHtml = runningTasks.length
    ? `
      <section class="o2-run ${runningOpen ? 'open' : ''}">
        <button type="button" class="o2-runh" data-action="toggle-running" aria-expanded="${runningOpen}">
          <span class="o2-rundot" aria-hidden="true"></span>
          <b>正在执行</b>
          <em>${runningTasks.length}</em>
          <span class="o2-runph">${tot.working} 进行中${tot.error ? ` · ${tot.error} 异常` : ''}</span>
          <span class="o2-chev" aria-hidden="true"></span>
        </button>
        ${
          runningOpen
            ? `<ul class="o2-runlist">
                ${runningTasks
                  .slice(0, 8)
                  .map((task) => {
                    const st = normalizeTaskState(task.state);
                    const tiCls = st === 'error' ? 'blocked' : 'running';
                    const summaryText = task.summary || '正在处理指令…';
                    return `
                      <li class="o2-runrow">
                        <span class="o2-ti ${tiCls}" aria-label="${escapeHtml(formatTaskStateLabel(task.state))}"></span>
                        <div class="o2-runmain">
                          <div class="o2-runtop">
                            <button type="button" class="o2-runt-btn" data-action="jump-task" data-task-id="${escapeHtml(task.id)}">
                              ${escapeHtml(task.title)}
                            </button>
                            ${workerChipMarkup(task.memberId, memberMap, task.state)}
                          </div>
                          <p class="o2-runnote">${st === 'working' ? shimmerText(summaryText) : escapeHtml(summaryText)}</p>
                        </div>
                      </li>
                    `;
                  })
                  .join('')}
              </ul>`
            : ''
        }
      </section>
    `
    : '';

  const totalCount = visibleTasks.length;
  const openProg = state.progressExpanded;
  const chips: string[] = [];
  if (tot.error > 0) chips.push(`<span class="o2-pchip bad"><i></i>${tot.error} 异常</span>`);
  if (tot.working > 0) chips.push(`<span class="o2-pchip info"><i></i>${tot.working} 进行中</span>`);
  if (tot.paused > 0) chips.push(`<span class="o2-pchip paused"><i aria-hidden="true"></i>${tot.paused} 已暂停</span>`);
  if (tot.pending > 0) chips.push(`<span class="o2-pchip"><i></i>${tot.pending} 待办</span>`);

  const renderOpenTasks = (tasks: SwarmTask[], label: string, kind: 'queued' | 'paused') => tasks.length
    ? `<div class="o2-queuedsub">
        <div class="o2-qhdr">${label} · ${tasks.length}</div>
        <ul class="o2-donelist">
          ${tasks.slice(0, 6).map((task) => `<li>
            <span class="o2-ti ${kind}" aria-hidden="true"></span>
            <div class="o2-donem"><b>${escapeHtml(task.title)}</b></div>
            ${workerChipMarkup(task.memberId, memberMap, task.state)}
          </li>`).join('')}
        </ul>
      </div>`
    : '';

  const progHtml = `
    <section class="o2-prog ${openProg ? 'open' : ''}">
      <button type="button" class="o2-progh" data-action="toggle-progress" aria-expanded="${openProg}">
        ${progressRingSvg(tot)}
        <span class="o2-progt"><b>${tot.done} / ${totalCount}</b> 项任务完成</span>
        <span class="o2-progr">${chips.join('')}<span class="o2-chev" aria-hidden="true"></span></span>
      </button>
      ${
        openProg
          ? `<div class="o2-progb">
              ${
                doneTasks.length
                  ? `<ul class="o2-donelist">
                      ${doneTasks
                        .slice(0, 8)
                        .map(
                          (task) => `
                        <li>
                          <span class="o2-ti done" aria-label="已完成">✓</span>
                          <div class="o2-donem">
                            <b>${escapeHtml(task.title)}</b>
                            ${task.summary ? `<span>${escapeHtml(task.summary)}</span>` : ''}
                          </div>
                          ${workerChipMarkup(task.memberId, memberMap, task.state)}
                        </li>`
                        )
                        .join('')}
                    </ul>`
                  : '<p class="o2-doneempty">暂无已完成任务。</p>'
              }
              ${renderOpenTasks(pausedTasks, '已暂停', 'paused')}
              ${renderOpenTasks(pendingTasks, '待办队列', 'queued')}
            </div>`
          : ''
      }
    </section>
  `;

  const taskMap = new Map(visibleTasks.map((t) => [t.id, t]));
  const assignedIds = new Set<string>();
  const threadList = snapshot.threads
    .map((th) => {
      const linked = th.taskIds
        .map((id) => taskMap.get(id))
        .filter((t): t is SwarmTask => Boolean(t));
      for (const t of linked) assignedIds.add(t.id);
      return { thread: th, linked };
    })
    .filter((entry) => !filterWho || entry.linked.length > 0);

  const unassigned = visibleTasks.filter((t) => !assignedIds.has(t.id));
  if (unassigned.length > 0) {
    threadList.push({
      thread: {
        id: '__auto__',
        title: snapshot.threads.length ? '其他自动采集任务' : '执行线程',
        goal: '由工具调用自动记录生成',
        taskIds: unassigned.map((t) => t.id),
      },
      linked: unassigned,
    });
  }

  const threadLabels = { stuck: '阻塞', running: '进行中', paused: '已暂停', planned: '待开始', done: '已完成' };
  const threadStats = { running: 0, stuck: 0, paused: 0, planned: 0, done: 0 };
  const threadEntries = threadList.map(({ thread, linked }) => {
    const n = emptyTaskCounts();
    for (const t of linked) n[normalizeTaskState(t.state)]++;
    const thState = n.error ? 'stuck' : n.working ? 'running' : n.paused ? 'paused' : n.pending ? 'planned' : 'done';
    threadStats[thState] += 1;
    const thStateLabel = threadLabels[thState];
    return { thread, linked, n, thState, thStateLabel };
  });

  const threadsSectionOpen = state.threadsSectionOpen;
  const threadSummaryChips = [
    threadStats.stuck > 0 ? `<span class="o2-pchip bad"><i></i>${threadStats.stuck} 阻塞</span>` : '',
    threadStats.running > 0 ? `<span class="o2-pchip info"><i></i>${threadStats.running} 进行中</span>` : '',
    threadStats.paused > 0 ? `<span class="o2-pchip paused"><i aria-hidden="true"></i>${threadStats.paused} 已暂停</span>` : '',
    threadStats.done > 0 && !threadsSectionOpen
      ? `<span class="o2-pchip"><i></i>${threadStats.done} 已完成</span>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  const threadsHtml = `
    <section class="o2-threads ${threadsSectionOpen ? 'is-open' : 'is-collapsed'}">
      <button
        type="button"
        class="o2-sec-toggle"
        data-action="toggle-threads-section"
        aria-expanded="${threadsSectionOpen}"
        title="${threadsSectionOpen ? '收起工作线程列表' : '展开工作线程列表'}"
      >
        <span class="o2-sec-title">工作线程 <em>${threadList.length}</em></span>
        <span class="o2-sec-meta">
          ${threadSummaryChips}
          <span class="o2-chev" aria-hidden="true"></span>
        </span>
      </button>
      ${
        !threadsSectionOpen
          ? ''
          : threadEntries.length === 0
            ? '<p class="o2-none">暂无工作线程分组。</p>'
            : threadEntries
                .map(({ thread, linked, n, thState, thStateLabel }) => {
                  // 用户显式点击优先（可任意收起/展开）；未点过时仅默认展开正在进行中的线程，避免历史采集列表撑满概览
                  const defaultOpen = n.working > 0;
                  const open = state.threadOpenOverrides.has(thread.id)
                    ? Boolean(state.threadOpenOverrides.get(thread.id))
                    : defaultOpen;
                  const sum = linked.length;
                  const hasBody = sum > 0 || Boolean(thread.goal);
                  return `
                    <section class="o2-th ${thState} ${open ? 'open' : ''}">
                      ${
                        hasBody
                          ? `<button type="button" class="o2-thh" data-action="toggle-thread" data-thread-id="${escapeHtml(thread.id)}" aria-expanded="${open}">
                              <span class="o2-thd ${thState}" aria-hidden="true"></span>
                              <span class="o2-tht"><b>${escapeHtml(thread.title)}</b><em>${escapeHtml(thStateLabel)}</em></span>
                              <span class="o2-thc">${miniThreadBar(n)}<span>${n.done}/${sum}</span></span>
                              <span class="o2-chev" aria-hidden="true"></span>
                            </button>`
                          : `<div class="o2-thh"><span class="o2-thd ${thState}" aria-hidden="true"></span><span class="o2-tht"><b>${escapeHtml(thread.title)}</b></span></div>`
                      }
                      ${open && thread.goal ? `<p class="o2-thg">${escapeHtml(thread.goal)}</p>` : ''}
                      ${
                        open && linked.length > 0
                          ? `<ul class="o2-tasks">
                              ${linked
                                .map((task) => {
                                  const st = normalizeTaskState(task.state);
                                  const tiCls = getTaskIndicatorClass(task.state);
                                  return `
                                    <li class="${st === 'done' ? 'done' : ''}">
                                      <span class="o2-ti ${tiCls}" aria-hidden="true">${st === 'done' ? '✓' : ''}</span>
                                      <button type="button" class="o2-tt-btn" data-action="jump-task" data-task-id="${escapeHtml(task.id)}">${escapeHtml(task.title)}</button>
                                      ${st === 'paused' ? '<span class="o2-mstat paused">已暂停</span>' : ''}
                                      ${workerChipMarkup(task.memberId, memberMap, task.state)}
                                    </li>
                                  `;
                                })
                                .join('')}
                            </ul>`
                          : ''
                      }
                    </section>
                  `;
                })
                .join('')
      }
    </section>
  `;

  const coordMember = resolveCoordinator(snapshot.members, snapshot.updatedAt || '');
  const workers = snapshot.members.filter(
    (m) => m.id !== coordMember.id && !isRetiredOrStaleIssue(m, snapshot)
  );
  const coordWorking = getMemberRosterKind(coordMember.status) === 'working';
  const trio = workers.slice(0, 3);

  const teamHtml = `
    <section class="o2-team">
      <h3 class="o2-h">团队成员 <em>${workers.length + 1}</em></h3>
      <div class="o2-lead">
        ${dogTileMarkup(coordMember, 'lg', coordWorking ? 'working' : 'done')}
        <div class="o2-lb">
          <b>${escapeHtml(getCleanMemberName(coordMember))} · ${escapeHtml(coordMember.role || '总控协调')}</b>
          <p>${escapeHtml(coordMember.model)} · ${coordWorking && coordMember.activity ? shimmerText(coordMember.activity) : '负责任务拆解与跨 Harness 调度'}</p>
        </div>
      </div>
      ${
        workers.length > 0
          ? `<div class="o2-crew" role="group" aria-label="按成员筛选概览">
              <button type="button" class="o2-m all ${!filterWho ? 'on' : ''}" data-action="filter-overview-member" data-member-id="">
                <span class="o2-tile sm all">
                  <span class="o2-swarm">
                    ${trio
                      .map((m, i) => `<span class="o2-sb s${i}">${dogSpriteMarkup(m.id, normalizeDogState(m.status), getCleanMemberName(m), m.model, m.harness)}</span>`)
                      .join('')}
                  </span>
                </span>
                <span>全部</span>
              </button>
              ${workers
                .map((m) => {
                  const st = normalizeMemberStatus(m.status);
                  const dotCls = st === 'working' ? 'working' : st === 'error' ? 'needs_you' : '';
                  const cleanName = getCleanMemberName(m);
                  return `
                    <button type="button" class="o2-m ${dotCls} ${filterWho === m.id ? 'on' : ''}" data-action="filter-overview-member" data-member-id="${escapeHtml(m.id)}" aria-label="${escapeHtml(cleanName)}" title="${escapeHtml(cleanName)} (${escapeHtml(m.model)})">
                      ${dogTileMarkup(m, 'sm')}
                      <i class="o2-st" aria-hidden="true"></i>
                      <span>${escapeHtml(cleanName)}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>`
          : ''
      }
    </section>
  `;

  const totalBoardMessages = snapshot.feed.length > 0 ? snapshot.feed.length : snapshot.tasks.length;
  const boardLinkHtml =
    totalBoardMessages > 0
      ? `<div class="o2-board-jump">
          <button type="button" class="o2-board-link" data-tab="board">查看全部 ${totalBoardMessages} 条动态 →</button>
        </div>`
      : '';

  return `<div class="o2">${goalHtml}${runningHtml}${progHtml}${threadsHtml}${teamHtml}${boardLinkHtml}</div>`;
}

function renderBoard(
  snapshot: SwarmSnapshot,
  state: UiViewState,
  memberMap: Map<string, SwarmMember>
): string {
  const allMessages = buildBoardMessages(snapshot, memberMap);

  // 统计每个成员参与的消息数
  const msgCountByMember = new Map<string, number>();
  for (const m of snapshot.members) {
    msgCountByMember.set(m.id, 0);
  }
  for (const msg of allMessages) {
    if (msg.from) msgCountByMember.set(msg.from, (msgCountByMember.get(msg.from) || 0) + 1);
  }

  const query = state.boardQuery.trim().toLowerCase();
  const hasActiveFilter = Boolean(state.boardFromFilter || state.boardToFilter || state.boardChipFilter);

  // 看板按时间倒序展示（最新消息置顶）
  const filteredMessages = allMessages
    .filter((msg) => {
      if (state.boardFromFilter && msg.from !== state.boardFromFilter) return false;
      if (state.boardToFilter && msg.to !== state.boardToFilter) return false;
      if (state.boardChipFilter && msg.from !== state.boardChipFilter && msg.to !== state.boardChipFilter) {
        return false;
      }
      if (query) {
        const fromName = resolveMemberName(msg.from, memberMap);
        const toName = resolveMemberName(msg.to, memberMap);
        const hay = `${msg.bodyText} ${msg.detailText || ''} ${msg.toolTag || ''} ${msg.model} ${fromName} ${toName} #${msg.seq}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .reverse();

  const memberOptions = snapshot.members.map((m) => ({
    id: m.id,
    label: getCleanMemberName(m),
    count: msgCountByMember.get(m.id) || 0,
  }));

  return `
    <div class="toolbar">
      <div class="searchbar">
        <label class="search">
          <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>
          <input id="b-search" type="search" placeholder="搜索消息、成员或模型" aria-label="搜索看板动态" value="${escapeHtml(state.boardQuery)}" data-action="board-search" autocomplete="off">
        </label>
        <button id="f-toggle" type="button" class="icon-btn filter-toggle ${hasActiveFilter ? 'active' : ''}" data-action="toggle-board-filters" aria-expanded="${state.boardFiltersOpen}" aria-controls="filters" title="筛选">
          <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>
          <span class="filter-dot" aria-hidden="true"></span>
        </button>
      </div>

      ${
        state.boardFiltersOpen
          ? `<div id="filters" class="filters">
              <div class="toolbar-row">
                <span class="select">
                  <select id="f-agent" data-action="board-from" aria-label="按发送者筛选" class="${state.boardFromFilter ? 'set' : ''}">
                    <option value="">来自任何人</option>
                    ${memberOptions
                      .map((o) => `<option value="${escapeHtml(o.id)}" ${state.boardFromFilter === o.id ? 'selected' : ''}>@${escapeHtml(o.label)}</option>`)
                      .join('')}
                  </select>
                </span>
                <span class="select">
                  <select id="f-mention" data-action="board-to" aria-label="按接收者筛选" class="${state.boardToFilter ? 'set' : ''}">
                    <option value="">发往任何人</option>
                    ${memberOptions
                      .map((o) => `<option value="${escapeHtml(o.id)}" ${state.boardToFilter === o.id ? 'selected' : ''}>→ @${escapeHtml(o.label)}</option>`)
                      .join('')}
                  </select>
                </span>
                <span class="spacer"></span>
                <label class="switch" title="自动保持最新消息在视野中">
                  <input type="checkbox" data-action="toggle-board-follow" ${state.boardFollowLatest ? 'checked' : ''}>
                  <span class="switch-track" aria-hidden="true"></span>
                  <span>跟随最新消息</span>
                </label>
              </div>
              <div class="agents" role="group" aria-label="按成员交互筛选">
                ${memberOptions
                  .map((o) => {
                    const active = state.boardChipFilter === o.id;
                    const m = memberMap.get(o.id);
                    const avSrc = m ? getDogImageSrc(m.id, o.label, m.model, m.harness, normalizeDogState(m.status)) : '';
                    return `
                      <button type="button" class="chip ${state.boardChipFilter && !active ? 'dim' : ''}" data-action="board-chip" data-member-id="${escapeHtml(o.id)}">
                        ${avSrc ? `<img class="chip-dog" src="${avSrc}" alt="" width="16" height="16">` : ''}
                        <span class="chip-name">@${escapeHtml(o.label)}</span>
                        <span class="chip-count">${o.count}</span>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }
    </div>

    <div id="feed" class="feed board-feed ${filteredMessages.length ? 'has-jump' : ''}">
      ${
        filteredMessages.length === 0
          ? `<div class="feed-empty">
              <div class="feed-empty-title">${allMessages.length ? '无匹配筛选结果' : '暂无动态'}</div>
              ${allMessages.length && (hasActiveFilter || query) ? '<button type="button" class="ghost-btn sm" data-action="reset-board-filters">清除筛选条件</button>' : ''}
            </div>`
          : filteredMessages
              .map((msg) => {
                const fromM = memberMap.get(msg.from);
                const fromName = resolveMemberName(msg.from, memberMap);
                const toName = resolveMemberName(msg.to, memberMap);
                const sp = resolveDogSpec(msg.from, fromName, fromM?.model || msg.model, fromM?.harness);
                const avSrc = getDogImageSrc(msg.from, fromName, fromM?.model || msg.model, fromM?.harness, 'done');
                const expanded =
                  state.expandedFeedIds.has(msg.id) ||
                  Boolean(msg.taskId && state.expandedFeedIds.has(msg.taskId));
                const fullText = msg.detailText || msg.bodyText;
                const displayText = expanded ? fullText : msg.bodyText;
                const hasMoreText =
                  fullText.length > 140 ||
                  fullText.split('\n').length > 4 ||
                  Boolean(msg.detailText && msg.detailText !== msg.bodyText);
                const isExpandable = hasMoreText || Boolean(msg.metaLine);
                const stateBadge = msg.taskState
                  ? `<span class="badge msg-state-${normalizeTaskState(msg.taskState)}">${escapeHtml(formatTaskStateLabel(msg.taskState))}${msg.durationMs !== undefined ? ` · ${escapeHtml(formatDuration(msg.durationMs))}` : ''}</span>`
                  : '';

                return `
                  <article class="msg ${isExpandable ? 'is-expandable' : ''} ${expanded ? 'is-open' : ''}" data-msg-id="${escapeHtml(msg.id)}" ${isExpandable ? `data-action="toggle-feed-expand" role="button" tabindex="0" aria-expanded="${expanded}"` : ''}>
                    <span class="msg-av dog" style="${dogTileBgStyle(sp)}" aria-hidden="true">
                      ${avSrc ? `<img src="${avSrc}" alt="" width="24" height="24">` : ''}
                    </span>
                    <div class="msg-head">
                      <span class="msg-who">
                        <span class="msg-author">@${escapeHtml(fromName)}</span>
                        ${msg.model ? `<span class="msg-model-gray" title="${escapeHtml(msg.model)}">${escapeHtml(msg.model)}</span>` : ''}
                      </span>
                      <span class="ts">#${msg.seq} · ${escapeHtml(formatTime(msg.at))}</span>
                    </div>
                    <div class="msg-subline">
                      <span class="msg-to">→ @${escapeHtml(toName)}</span>
                      ${msg.toolTag ? `<span class="badge msg-tool-tag">${escapeHtml(msg.toolTag)}</span>` : ''}
                      ${stateBadge}
                    </div>
                    <div class="msg-body ${hasMoreText && !expanded ? 'clamped' : ''} ${expanded ? 'open' : ''}">
                      <p>${escapeHtml(displayText)}</p>
                      ${
                        expanded && msg.metaLine
                          ? `<div class="msg-meta-foot mono">${escapeHtml(msg.metaLine)}</div>`
                          : ''
                      }
                    </div>
                  </article>
                `;
              })
              .join('')
      }
    </div>

    ${
      filteredMessages.length > 0
        ? `<button type="button" class="jump" data-action="jump-latest" title="回到顶部最新消息">
            <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.5M4 7l4-4 4 4"/></svg>最新消息
          </button>`
        : ''
    }
  `;
}

function getMemberRosterKind(status?: string): 'working' | 'error' | 'blocked' | 'idle' {
  const s = (status || '').toLowerCase().trim();
  if (s === 'working' || s === 'busy' || s === 'running' || s === 'in_progress') return 'working';
  if (s === 'blocked') return 'blocked';
  if (s === 'error' || s === 'failed' || s === 'offline') return 'error';
  return 'idle';
}

/**
 * 对齐原生 Swarm（hive.js）异常收敛规则：
 * 判断某个报错/归档成员是否属于历史旧记录（已被后续成功任务覆盖，或已被用户归档），
 * 避免全队已完成时仍把几小时前的旧异常挂在「活跃成员」顶部造成卡死错觉。
 */
function isRetiredOrStaleIssue(m: SwarmMember, snapshot: SwarmSnapshot): boolean {
  if (m.id === 'coordinator') return false;
  const kind = getMemberRosterKind(m.status);
  if (kind === 'working') return false;
  if (m.archived) return true;
  if (kind !== 'error' && kind !== 'blocked') return false;

  const memberTs = Date.parse(m.lastActiveAt || '');
  if (Number.isNaN(memberTs)) return false;

  // 若存在比该异常更晚完成的成功任务（团队已切人或继续推进成功），则自动收敛为历史异常
  return snapshot.tasks.some((t) => {
    if (normalizeTaskState(t.state) !== 'done') return false;
    const tTs = Date.parse(t.finishedAt || t.startedAt || '');
    return !Number.isNaN(tTs) && tTs > memberTs;
  });
}

/**
 * 对只读会话流里的自然语言段落做轻量安全排版（先做 HTML 转义，再识别行内代码与加粗）。
 */
function formatSessionRichText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  return paragraphs
    .map((para) => {
      let safe = escapeHtml(para.trim());
      safe = safe.replace(/`([^`\n]{1,120})`/g, '<code class="o2-cs-code">$1</code>');
      safe = safe.replace(/\*\*([^*\n]{1,120})\*\*/g, '<strong>$1</strong>');
      safe = safe.replace(/\n/g, '<br>');
      return `<p>${safe}</p>`;
    })
    .join('');
}

/**
 * 将单条工具摘要美化为更顺眼的中文前缀（兼容 Claude CLI 原生 Read/Edit/Bash/Grep 等名称）。
 */
function formatSingleToolAction(act: string): string {
  const s = act.trim();
  if (/^(?:Read|View|NotebookRead)\s*:\s*/i.test(s)) return `读 ${s.replace(/^(?:Read|View|NotebookRead)\s*:\s*/i, '')}`;
  if (/^(?:Edit|MultiEdit|Write|NotebookEdit)\s*:\s*/i.test(s)) return `改 ${s.replace(/^(?:Edit|MultiEdit|Write|NotebookEdit)\s*:\s*/i, '')}`;
  if (/^(?:Bash|PowerShell|Shell)\s*:\s*/i.test(s)) return `跑 ${s.replace(/^(?:Bash|PowerShell|Shell)\s*:\s*/i, '')}`;
  if (/^(?:Grep|Glob|LS|Search|WebSearch|WebFetch)\s*:\s*/i.test(s)) return `查 ${s.replace(/^(?:Grep|Glob|LS|Search|WebSearch|WebFetch)\s*:\s*/i, '')}`;
  return s;
}

/**
 * 将连续的工具调用列表聚合为一行易读的胶囊摘要（点击后再展开每条具体动作）。
 */
function summarizeToolGroup(actions: string[]): string {
  if (actions.length === 0) return '执行工具操作';
  if (actions.length === 1) return truncateEnd(formatSingleToolAction(actions[0]), 44);
  let reads = 0;
  let edits = 0;
  let runs = 0;
  let searches = 0;
  let others = 0;
  for (const act of actions) {
    if (/^(读取|读\s|查看文件|Read\b|View\b|NotebookRead\b)/i.test(act)) reads += 1;
    else if (/^(编辑|修改|写入|新建|删除|改\s|Edit\b|MultiEdit\b|Write\b|NotebookEdit\b)/i.test(act)) edits += 1;
    else if (/^(运行命令|执行命令|运行|跑\s|终端|Bash\b|PowerShell\b|Shell\b)/i.test(act)) runs += 1;
    else if (/^(搜索|查找|检索|列出|查\s|Grep\b|Glob\b|LS\b|Search\b|WebSearch\b|WebFetch\b)/i.test(act)) searches += 1;
    else others += 1;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`读 ${reads} 个文件`);
  if (edits > 0) parts.push(`改 ${edits} 处`);
  if (runs > 0) parts.push(`跑 ${runs} 次命令`);
  if (searches > 0) parts.push(`查 ${searches} 次`);
  if (others > 0) parts.push(`${others} 项操作`);
  return parts.length > 0 ? parts.join(' · ') : `执行 ${actions.length} 项工具操作`;
}

/**
 * 兼容尚未采集到 sessionLog 的老成员或总控节点，用既有任务数据拼出可读的兜底会话流。
 */
function buildFallbackSessionLog(
  m: SwarmMember,
  isCoord: boolean,
  kind: 'working' | 'error' | 'blocked' | 'paused' | 'idle',
  latestTask: SwarmTask | undefined,
  pausedActivity: string
): SwarmMemberLogItem[] {
  const items: SwarmMemberLogItem[] = [];
  if (isCoord) {
    if (m.activity) {
      items.push({ kind: 'say', at: m.lastActiveAt || '', text: m.activity });
    }
    return items;
  }
  const promptText = (latestTask?.promptPreview || latestTask?.title || '').trim();
  if (promptText) {
    items.push({ kind: 'task', at: latestTask?.startedAt || m.lastActiveAt || '', text: promptText });
  }
  if (kind === 'paused') {
    const pauseText = [pausedActivity, latestTask?.summary].filter(Boolean).join('\n');
    if (pauseText) {
      items.push({ kind: 'status', at: latestTask?.finishedAt || m.lastActiveAt || '', text: pauseText });
    }
  } else if (latestTask?.summary) {
    items.push({
      kind: kind === 'error' || kind === 'blocked' ? 'status' : 'result',
      at: latestTask.finishedAt || m.lastActiveAt || '',
      text: latestTask.summary,
    });
  }
  return items;
}

function renderRoster(snapshot: SwarmSnapshot, state: UiViewState): string {
  const q = state.rosterQuery.trim().toLowerCase();
  const matches = (m: SwarmMember) => {
    if (!q) return true;
    const cleanName = getCleanMemberName(m);
    const hay = `${m.id} ${cleanName} ${m.name} ${m.role} ${m.harness} ${m.model} ${m.activity || ''}`.toLowerCase();
    return hay.includes(q);
  };

  const coord = snapshot.members.find(
    (m) => m.id === 'coordinator' || m.harness.toLowerCase() === 'antigravity'
  );
  const workers = snapshot.members.filter((m) => m.id !== coord?.id);
  const tasksByMember = new Map<string, SwarmTask[]>();
  const orderedTasks = [...snapshot.tasks].sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  for (const task of orderedTasks) {
    const tasks = tasksByMember.get(task.memberId) ?? [];
    tasks.push(task);
    tasksByMember.set(task.memberId, tasks);
  }
  const getRosterKind = (m: SwarmMember) => {
    const kind = getMemberRosterKind(m.status);
    const latestTask = tasksByMember.get(m.id)?.[0];
    return kind !== 'working' && normalizeTaskState(latestTask?.state) === 'paused' ? 'paused' : kind;
  };
  const isRetired = (m: SwarmMember) => m.archived || (getRosterKind(m) !== 'paused' && isRetiredOrStaleIssue(m, snapshot));
  const mutationDisabled = state.isMutating || state.demoMode || !snapshot.currentProject?.key;

  // 方案 B：若已点进某只小狗，整个成员页切换为该小狗的专属只读 Claude 会话视图
  const inspectedMember = state.inspectMemberId
    ? snapshot.members.find((m) => m.id === state.inspectMemberId) || null
    : null;
  if (inspectedMember) {
    const m = inspectedMember;
    const isCoord = m.id === coord?.id;
    const retired = isRetired(m);
    const rawKind = getRosterKind(m);
    const kind = retired ? 'idle' : rawKind;
    const isPaused = kind === 'paused';
    const cleanName = getCleanMemberName(m);
    const sp = resolveDogSpec(m.id, cleanName, m.model, m.harness);
    const dotCls = kind === 'error' ? 'needs_you' : kind === 'idle' ? '' : kind;
    const labels = { working: '工作中', error: '异常', blocked: '阻塞', paused: '已暂停', idle: '待命' };
    const classes = { working: 'info', error: 'bad', blocked: 'warn', paused: 'paused', idle: 'idle' };
    const statLabel = retired ? (rawKind === 'error' ? '历史异常' : '已归档') : labels[kind];
    const statCls = classes[kind];

    const memberTasks = tasksByMember.get(m.id) ?? [];
    const latestTask =
      kind === 'working'
        ? memberTasks.find((task) => normalizeTaskState(task.state) === 'working') || memberTasks[0]
        : memberTasks[0];
    const todoList = m.todos ?? [];
    const pausedTask = isPaused ? latestTask : undefined;
    const resumeCommand = pausedTask ? getResumeCommand(pausedTask, m, memberTasks, snapshot.currentProject?.cwd) : '';
    const liveActivity = !retired && kind === 'working' ? (m.activity || '').trim() : '';
    const hasTodoSteps =
      !retired &&
      typeof m.stepTotal === 'number' &&
      m.stepTotal > 0 &&
      typeof m.stepIndex === 'number' &&
      m.stepIndex > 0;
    const allStepsDone = todoList.length > 0 && todoList.every((t) => t.status === 'completed');
    const activeTodo = todoList.find((t) => t.status === 'in_progress');
    const pausedTodoIndex = todoList.findIndex((todo) => todo.status === 'in_progress');
    const pausedStep = pausedTodoIndex >= 0 ? todoList[pausedTodoIndex].text : todoList[(m.stepIndex ?? 0) - 1]?.text;
    const pausedPosition = hasTodoSteps
      ? `停在步骤 ${m.stepIndex}/${m.stepTotal}`
      : pausedTodoIndex >= 0
        ? `停在第 ${pausedTodoIndex + 1} 步`
        : '已暂停任务';
    const pausedActivity = pausedStep ? `${pausedPosition} · ${pausedStep}` : pausedPosition;
    const canInlinePause = !isCoord && !retired && kind === 'working';

    // 顶部可折叠工作步骤栏
    const stepsPreview = allStepsDone
      ? '已全部完成'
      : activeTodo
        ? truncateEnd(activeTodo.text, 34)
        : todoList[0]
          ? truncateEnd(todoList[0].text, 34)
          : '';
    const stepsCountText = hasTodoSteps
      ? `${m.stepIndex}/${m.stepTotal}`
      : `${todoList.filter((t) => t.status === 'completed').length}/${todoList.length}`;
    const stepsCardHtml =
      todoList.length > 0
        ? `<section class="o2-cs-steps ${state.memberStepsOpen ? 'open' : ''} ${allStepsDone ? 'all-done' : ''}">
            <button type="button" class="o2-cs-steps-toggle" data-action="toggle-member-steps" aria-expanded="${state.memberStepsOpen}">
              <span class="o2-cs-steps-dot ${allStepsDone ? 'done' : kind === 'working' ? 'working' : 'idle'}" aria-hidden="true">${allStepsDone ? '✓' : ''}</span>
              <span class="o2-cs-steps-title">工作步骤</span>
              <em class="o2-cs-steps-count">${escapeHtml(stepsCountText)}</em>
              ${!state.memberStepsOpen && stepsPreview ? `<span class="o2-cs-steps-prev">${escapeHtml(stepsPreview)}</span>` : ''}
              <span class="o2-chev" aria-hidden="true"></span>
            </button>
            ${
              state.memberStepsOpen
                ? `<ol class="o2-md-steps o2-cs-steps-list ${todoList.length > 6 ? 'scrollable' : ''}" data-member-id="${escapeHtml(m.id)}" ${todoList.length > 6 ? 'tabindex="0" aria-label="工作步骤"' : ''}>
                    ${todoList
                      .map((t, i) => {
                        const st =
                          t.status === 'completed'
                            ? 'done'
                            : t.status === 'in_progress'
                              ? 'active'
                              : 'pending';
                        const mark = st === 'done' ? '✓' : st === 'active' ? '▶' : '○';
                        return `<li class="o2-md-step ${st}"><span class="o2-md-mark" aria-hidden="true">${mark}</span><span class="o2-md-stxt">${i + 1}. ${escapeHtml(t.text)}</span></li>`;
                      })
                      .join('')}
                  </ol>`
                : ''
            }
          </section>`
        : '';

    // 核心只读会话流（优先使用实时采集的 sessionLog，老数据自动优雅回退）
    const logEntries: SwarmMemberLogItem[] =
      m.sessionLog && m.sessionLog.length > 0
        ? m.sessionLog
        : buildFallbackSessionLog(m, isCoord, kind, latestTask, pausedActivity);

    const streamItemsHtml = logEntries
      .map((entry, idx) => {
        const timeStr = entry.at ? formatTime(entry.at) : '';
        if (entry.kind === 'task') {
          const text = (entry.text || '').trim();
          const isLongTask = text.length > 150 || text.split('\n').length > 3;
          const expandedTask = state.expandedTaskPrompt || !isLongTask;
          return `<div class="o2-cs-msg is-task">
            <div class="o2-cs-task-card">
              <div class="o2-cs-meta">
                <span class="o2-cs-tag">本轮任务</span>
                ${timeStr ? `<span class="o2-cs-time">${escapeHtml(timeStr)}</span>` : ''}
              </div>
              <div class="o2-cs-task-body ${expandedTask ? 'open' : 'clamped'}">${formatSessionRichText(text)}</div>
              ${
                isLongTask
                  ? `<button type="button" class="o2-cs-more" data-action="toggle-task-prompt">${expandedTask ? '收起' : '展开全部'}</button>`
                  : ''
              }
            </div>
          </div>`;
        }

        if (entry.kind === 'tool') {
          const actions = entry.actions ?? [];
          if (!actions.length) return '';
          const toolKey = `${m.id}:${idx}`;
          const isToolOpen = state.expandedToolKeys.has(toolKey);
          const summary = summarizeToolGroup(actions);
          return `<div class="o2-cs-msg is-tool">
            <div class="o2-cs-tool ${isToolOpen ? 'open' : ''}">
              <button type="button" class="o2-cs-tool-pill" data-action="toggle-tool-group" data-tool-key="${escapeHtml(toolKey)}" aria-expanded="${isToolOpen}">
                <svg class="o2-cs-tool-ico" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5 2 8l3.5 4.5M10.5 3.5 14 8l-3.5 4.5"/></svg>
                <span class="o2-cs-tool-sum">${escapeHtml(summary)}</span>
                ${actions.length > 1 ? `<span class="o2-cs-tool-cnt">${actions.length}</span>` : ''}
                <span class="o2-cs-tool-chev" aria-hidden="true"></span>
              </button>
              ${
                isToolOpen
                  ? `<ul class="o2-cs-tool-list">${actions.map((act) => `<li>${escapeHtml(formatSingleToolAction(act))}</li>`).join('')}</ul>`
                  : ''
              }
            </div>
          </div>`;
        }

        if (entry.kind === 'say') {
          return `<div class="o2-cs-msg is-say">
            <div class="o2-cs-say-body">${formatSessionRichText(entry.text || '')}</div>
            ${timeStr ? `<div class="o2-cs-say-foot"><span class="o2-cs-time">${escapeHtml(timeStr)}</span></div>` : ''}
          </div>`;
        }

        if (entry.kind === 'result') {
          const dur = latestTask?.durationMs ? formatDuration(latestTask.durationMs) : '';
          return `<div class="o2-cs-msg is-result">
            <div class="o2-cs-result-card">
              <div class="o2-cs-meta">
                <span class="o2-cs-tag done">本轮汇报</span>
                <span class="o2-cs-time">${escapeHtml([dur, timeStr].filter(Boolean).join(' · '))}</span>
              </div>
              <div class="o2-cs-say-body">${formatSessionRichText(entry.text || '')}</div>
            </div>
          </div>`;
        }

        const statusText = entry.text || '';
        const isRetryStatus = /重试|压缩整理/.test(statusText);
        const isErrorStatus = !isRetryStatus && (kind === 'error' || /失败|异常|错误/.test(statusText));
        const statusTagLabel = isRetryStatus
          ? /重试/.test(statusText)
            ? '接口重试中'
            : '系统状态'
          : isErrorStatus
            ? '执行异常'
            : '任务状态';
        return `<div class="o2-cs-msg is-status">
          <div class="o2-cs-status-card ${isErrorStatus ? 'error' : 'paused'}">
            <div class="o2-cs-meta">
              <span class="o2-cs-tag ${isErrorStatus ? 'error' : 'paused'}">${statusTagLabel}</span>
              ${timeStr ? `<span class="o2-cs-time">${escapeHtml(timeStr)}</span>` : ''}
            </div>
            <div class="o2-cs-say-body">${formatSessionRichText(statusText)}</div>
          </div>
        </div>`;
      })
      .filter(Boolean)
      .join('');

    const emptyStreamHtml = !streamItemsHtml && kind !== 'working'
      ? `<div class="o2-cs-empty">
          ${
            isCoord
              ? '总控协调中：负责拆解任务、调度成员与汇总交付。'
              : '等待分配本轮任务。小狗开始干活后，这里的只读会话流会实时显示它的思考话语与操作胶囊。'
          }
        </div>`
      : '';

    const livePulseHtml =
      kind === 'working'
        ? `<div class="o2-cs-live" role="status" aria-live="polite">
            <span class="o2-cs-live-dot" aria-hidden="true"></span>
            <span class="o2-cs-live-txt">${shimmerText(liveActivity || (isCoord ? '正在思考与协调调度…' : '正在思考下一步…'))}</span>
          </div>`
        : '';

    const pauseResumeHtml = isPaused
      ? `<div class="o2-cs-resume">
          ${
            resumeCommand && state.manualCopyMemberId === m.id
              ? `<textarea class="resume-command" data-member-id="${escapeHtml(m.id)}" aria-label="续跑命令" rows="3" readonly>${escapeHtml(resumeCommand)}</textarea>`
              : ''
          }
          ${
            resumeCommand
              ? `<button type="button" class="o2-mpause" data-action="copy-resume" data-member-id="${escapeHtml(m.id)}" data-command="${escapeHtml(resumeCommand)}">复制续跑命令</button>`
              : '<span class="o2-cs-resume-hint">缺少可确认的断点信息，无法生成续跑命令。</span>'
          }
        </div>`
      : '';

    // 底部默认折叠的「历史任务 (N)」
    const historyHtml =
      memberTasks.length > 0
        ? `<section class="o2-cs-hist ${state.memberHistoryOpen ? 'open' : ''}">
            <button type="button" class="o2-cs-hist-toggle" data-action="toggle-member-history" aria-expanded="${state.memberHistoryOpen}">
              <span>历史任务</span>
              <em>${memberTasks.length}</em>
              <span class="o2-chev" aria-hidden="true"></span>
            </button>
            ${
              state.memberHistoryOpen
                ? `<ul class="o2-md-tasks o2-cs-hist-list">
                    ${memberTasks
                      .map((task) => {
                        const tst = normalizeTaskState(task.state);
                        const dur = formatDuration(task.durationMs);
                        return `<li class="o2-md-tli ${tst}">
                          <button type="button" class="o2-cs-hist-item" data-action="jump-task" data-task-id="${escapeHtml(task.id)}">
                            <span class="o2-ti ${getTaskIndicatorClass(task.state)}" aria-hidden="true">${tst === 'done' ? '✓' : ''}</span>
                            <span class="o2-md-ttitle">${escapeHtml(task.title)}</span>
                            <span class="o2-md-tmeta">${escapeHtml(formatTaskStateLabel(task.state))}${dur ? ` · ${escapeHtml(dur)}` : ''}</span>
                          </button>
                        </li>`;
                      })
                      .join('')}
                  </ul>`
                : ''
            }
          </section>`
        : '';

    return `
      <div class="o2 o2-cs-page">
        <header class="o2-cs-head">
          <button type="button" class="o2-cs-back" data-action="close-member-session" aria-label="返回成员列表" title="返回成员列表 (Esc)">
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5"/></svg>
            <span>返回</span>
          </button>
          <span class="o2-cs-av dog" style="${dogTileBgStyle(sp)}" aria-hidden="true">
            ${dogSpriteMarkup(m.id, retired ? 'idle' : normalizeDogState(kind), cleanName, m.model, m.harness)}
            ${dotCls ? `<i class="o2-mavd ${dotCls}" aria-hidden="true"></i>` : ''}
          </span>
          <div class="o2-cs-id">
            <div class="o2-cs-title-row">
              <span class="o2-cs-name" title="${escapeHtml(cleanName)}">${escapeHtml(cleanName)}</span>
              ${statLabel ? `<span class="o2-mstat ${statCls}">${statLabel}</span>` : ''}
            </div>
            <div class="o2-cs-sub">
              ${renderModelBadge(m.model, m.harness)}
            </div>
          </div>
          <div class="o2-cs-acts">
            ${
              canInlinePause
                ? `<button type="button" class="o2-mpause" data-action="pause-member" data-member-id="${escapeHtml(m.id)}" aria-label="暂停${escapeHtml(cleanName)}的任务" title="暂停并终止该成员的后台进程" ${mutationDisabled ? 'disabled' : ''}>暂停</button>`
                : ''
            }
            <button type="button" class="o2-cs-iconbtn" data-action="inspect-member-graph" data-node-id="${escapeHtml(m.id)}" aria-label="在关系图中定位" title="在关系图中定位">
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="8" r="2"/><circle cx="12" cy="4" r="2"/><circle cx="12" cy="12" r="2"/><path d="M5.8 7.1 10.2 4.9M5.8 8.9 10.2 11.1"/></svg>
            </button>
          </div>
        </header>
        ${stepsCardHtml}
        <section class="o2-cs-stream" aria-label="${escapeHtml(`${cleanName}的工作会话`)}">
          ${streamItemsHtml}
          ${emptyStreamHtml}
          ${livePulseHtml}
          ${pauseResumeHtml}
        </section>
        ${historyHtml}
      </div>
    `;
  }

  const retiredWorkers = workers.filter((m) => isRetired(m) && matches(m));
  const liveWorkers = workers.filter((m) => !isRetired(m) && matches(m));
  const pausedWorkers = liveWorkers.filter((m) => getRosterKind(m) === 'paused');
  const activeWorkers = liveWorkers.filter((m) => getRosterKind(m) !== 'idle' && getRosterKind(m) !== 'paused');
  const idleWorkers = liveWorkers.filter((m) => getRosterKind(m) === 'idle');
  const hasCurrentIssues = activeWorkers.some((m) => {
    const k = getMemberRosterKind(m.status);
    return k === 'error' || k === 'blocked';
  });
  const hasAnyWorkingMember = getWorkingMembers(snapshot).length > 0;

  const renderMemberRow = (m: SwarmMember, retired = false) => {
    const isCoord = m.id === coord?.id;
    const rawKind = getRosterKind(m);
    const kind = retired ? 'idle' : rawKind;
    const isPaused = kind === 'paused';
    const cleanName = getCleanMemberName(m);
    const sp = resolveDogSpec(m.id, cleanName, m.model, m.harness);
    const dotCls = kind === 'error' ? 'needs_you' : kind === 'idle' ? '' : kind;
    const labels = { working: '工作中', error: '异常', blocked: '阻塞', paused: '已暂停', idle: '' };
    const classes = { working: 'info', error: 'bad', blocked: 'warn', paused: 'paused', idle: '' };
    const statLabel = retired ? (rawKind === 'error' ? '历史异常' : '已归档') : labels[kind];
    const statCls = classes[kind];

    const memberTasks = tasksByMember.get(m.id) ?? [];
    const latestTask = kind === 'working'
      ? memberTasks.find((task) => normalizeTaskState(task.state) === 'working') || memberTasks[0]
      : memberTasks[0];
    const todoList = m.todos ?? [];

    const roleSubtitle = m.role && m.role !== cleanName ? m.role : isCoord ? '总控协调' : '协同节点';
    const liveActivity = !retired && kind === 'working' ? (m.activity || '').trim() : '';
    const hasTodoSteps =
      !retired &&
      typeof m.stepTotal === 'number' &&
      m.stepTotal > 0 &&
      typeof m.stepIndex === 'number' &&
      m.stepIndex > 0;
    const stepPrefix = hasTodoSteps ? `步骤 ${m.stepIndex}/${m.stepTotal} · ` : '';
    const pausedTodoIndex = todoList.findIndex((todo) => todo.status === 'in_progress');
    const pausedStep = pausedTodoIndex >= 0 ? todoList[pausedTodoIndex].text : todoList[(m.stepIndex ?? 0) - 1]?.text;
    const pausedPosition = hasTodoSteps ? `停在步骤 ${m.stepIndex}/${m.stepTotal}`
      : pausedTodoIndex >= 0 ? `停在第 ${pausedTodoIndex + 1} 步` : '未记录暂停步骤';
    const pausedActivity = pausedStep ? `${pausedPosition} · ${pausedStep}` : pausedPosition;
    const todoTooltip =
      hasTodoSteps && todoList.length > 0
        ? todoList
            .map((t, i) => {
              const icon = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▶' : '○';
              return `${icon} ${i + 1}. ${t.text}`;
            })
            .join('\n')
        : '';

    const activityLine = isCoord
      ? kind === 'working'
        ? liveActivity || '正在思考与协调调度...'
        : '负责任务拆解与跨 Harness 调度'
      : kind === 'working'
        ? liveActivity
          ? `${stepPrefix}${liveActivity}`
          : `正在执行 · ${latestTask?.title || roleSubtitle}`
        : isPaused ? pausedActivity
        : !retired && (kind === 'error' || kind === 'blocked')
          ? `${kind === 'blocked' ? '等待阻塞' : '执行异常'} · ${latestTask?.summary || latestTask?.title || roleSubtitle}`
          : latestTask
            ? `${latestTask.title}${latestTask.summary ? ` — ${latestTask.summary}` : ''}`
            : '';

    const metaParts: string[] = [];
    if (!isCoord && hasTodoSteps) {
      metaParts.push(`步骤 ${m.stepIndex}/${m.stepTotal}`);
    }
    metaParts.push(`调用 ${m.calls} 次`);
    if (m.lastActiveAt) {
      metaParts.push(formatTime(m.lastActiveAt));
    }

    const canInlinePause = !isCoord && !retired && kind === 'working';

    return `
      <article class="o2-mrow dogs ${kind} ${retired ? 'retired' : ''} ${isCoord ? 'coord' : ''}">
        <div class="o2-mrow-main">
          <button type="button" class="o2-detail-toggle" data-action="open-member-session"
            data-member-id="${escapeHtml(m.id)}"
            aria-label="${escapeHtml(`查看${cleanName}的工作会话${statLabel ? ` · ${statLabel}` : ''}`)}"></button>
          <span class="o2-mav dog" style="${dogTileBgStyle(sp)}" aria-hidden="true">
            ${dogSpriteMarkup(m.id, retired ? 'idle' : normalizeDogState(kind), cleanName, m.model, m.harness)}
            ${dotCls ? `<i class="o2-mavd ${dotCls}" aria-hidden="true"></i>` : ''}
          </span>
          <div class="o2-mcol">
            <header class="o2-mhead">
              <span class="o2-mwho">
                <span class="o2-mauth" title="${escapeHtml(cleanName)}">${escapeHtml(cleanName)}</span>
              </span>
              <span class="o2-mright">
                ${
                  canInlinePause
                    ? `<button type="button" class="o2-mpause inline" data-action="pause-member" data-member-id="${escapeHtml(m.id)}" aria-label="暂停${escapeHtml(cleanName)}的任务" title="暂停并终止该成员的后台进程" ${mutationDisabled ? 'disabled' : ''}>暂停</button>`
                    : ''
                }
                ${statLabel ? `<span class="o2-mstat ${statCls}">${statLabel}</span>` : ''}
                <span class="o2-mchev" aria-hidden="true"></span>
              </span>
            </header>
            <div class="o2-mmeta-row">
              <span class="o2-mrole">${escapeHtml(roleSubtitle)}</span>
              <span class="o2-mts">${escapeHtml(metaParts.join(' · '))}</span>
            </div>
            <div class="o2-mtags">
              ${renderModelBadge(m.model, m.harness)}
              ${renderHarnessTag(m.harness)}
            </div>
            ${
              activityLine
                ? `<div class="o2-mnow ${kind === 'working' ? 'o2-mact' : ''}" ${todoTooltip ? `title="${escapeHtml(todoTooltip)}"` : ''}>
                    ${kind === 'working' ? shimmerText(activityLine) : escapeHtml(activityLine)}
                  </div>`
                : ''
            }
          </div>
        </div>
      </article>
    `;
  };

  const searchBar = `
    <div class="o2-mtop">
      <label class="o2-msearch">
        <svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>
        <input id="m-search" type="search" class="o2-msin" placeholder="搜索成员" aria-label="搜索成员" value="${escapeHtml(state.rosterQuery)}" data-action="roster-search" autocomplete="off">
      </label>
    </div>
  `;

  const groupBlock = (label: string, list: SwarmMember[]) =>
    list.length
      ? `<section class="o2-mgroup"><h3 class="o2-msec"><span>${escapeHtml(label)}</span><em>${list.length}</em></h3><div class="o2-mlist">${list.map((m) => renderMemberRow(m, false)).join('')}</div></section>`
      : '';

  const groupActions = [
    hasAnyWorkingMember
      ? `<button type="button" class="o2-msec-act warn" data-action="pause-all" ${mutationDisabled ? 'disabled' : ''} aria-expanded="${state.confirmation === 'pause-all'}">全部暂停</button>`
      : '',
    hasCurrentIssues
      ? `<button type="button" class="o2-msec-act" data-action="archive-errors" ${mutationDisabled ? 'disabled' : ''}>归档异常</button>`
      : '',
  ].join('');

  const groupsHtml = groupBlock('活跃成员', activeWorkers) + groupBlock('已暂停成员', pausedWorkers) + groupBlock('待命成员', idleWorkers);

  const retiredOpen = state.rosterRetiredOpen || Boolean(q);
  const retiredHtml = retiredWorkers.length
    ? `<section class="o2-mgroup o2-mretgrp ${retiredOpen ? 'open' : ''}">
        <button type="button" class="o2-mret" data-action="toggle-roster-retired" aria-expanded="${retiredOpen}">
          <span>历史异常 / 已归档</span><em>${retiredWorkers.length}</em><span class="o2-chev" aria-hidden="true"></span>
        </button>
        ${retiredOpen ? `<div class="o2-mlist">${retiredWorkers.map((m) => renderMemberRow(m, true)).join('')}</div>` : ''}
      </section>`
    : '';

  return `
    <div class="o2 o2-members">
      ${searchBar}
      ${groupActions ? `<div class="o2-msec-acts roster-actions">${groupActions}</div>` : ''}
      ${state.confirmation === 'pause-all' ? renderConfirmation(snapshot, 'pause-all') : ''}
      ${coord && matches(coord) ? `<section class="o2-mgroup o2-mcoord">${renderMemberRow(coord, false)}</section>` : ''}
      ${groupsHtml}
      ${retiredHtml}
      ${
        snapshot.members.length === 0 || (q && !activeWorkers.length && !pausedWorkers.length && !idleWorkers.length && !retiredWorkers.length && !(coord && matches(coord)))
          ? '<p class="o2-none">没有匹配的成员记录。</p>'
          : ''
      }
    </div>
  `;
}

interface GraphFrame {
  replaying: boolean;
  chronoFeed: SwarmFeedItem[];
  upto: number;
  currentFeed: SwarmFeedItem | null;
  statusByMember: Map<string, string>;
  activeMembers: Set<string>;
  activeEdges: SwarmEdge[];
  activePairs: Set<string>;
  broadcastCounts: Map<string, number>;
}

function buildGraphFrame(snapshot: SwarmSnapshot, state: UiViewState): GraphFrame {
  const replaying = state.replayIdx !== null;
  const chronoFeed = replaying ? snapshot.feed : getChronoFeed(snapshot.feed);
  const total = chronoFeed.length;
  const upto = replaying ? Math.max(0, Math.min(state.replayIdx ?? total, total)) : total;
  const currentFeed = replaying && upto > 0 ? chronoFeed[upto - 1] : null;

  const broadcastCounts = new Map<string, number>();
  for (let i = 0; i < upto; i++) {
    const f = chronoFeed[i];
    if (f.to === 'all' && f.from) {
      broadcastCounts.set(f.from, (broadcastCounts.get(f.from) || 0) + 1);
    }
  }

  if (!replaying) {
    const statusByMember = new Map<string, string>();
    const activeMembers = new Set<string>();
    for (const m of snapshot.members) {
      statusByMember.set(m.id, normalizeMemberStatus(m.status));
      activeMembers.add(m.id);
    }

    const activeEdges = [...snapshot.edges];
    if (state.graphExpandAll) {
      for (const f of chronoFeed) {
        if (f.to === 'all' && f.from) {
          for (const m of snapshot.members) {
            if (m.id !== f.from) {
              const ex = activeEdges.find((e) => e.from === f.from && e.to === m.id);
              if (!ex) {
                activeEdges.push({ from: f.from, to: m.id, count: 1, lastLabel: 'all', lastAt: f.at });
              }
            }
          }
        }
      }
    }

    const activePairs = new Set<string>();
    for (const edge of activeEdges) {
      const fs = statusByMember.get(edge.from);
      const ts = statusByMember.get(edge.to);
      if (fs === 'working' || ts === 'working') {
        activePairs.add(`${edge.from}>${edge.to}`);
      }
    }
    const latest = chronoFeed[chronoFeed.length - 1];
    if (latest) {
      activePairs.add(`${latest.from}>${latest.to}`);
    }

    return {
      replaying: false,
      chronoFeed,
      upto,
      currentFeed: null,
      statusByMember,
      activeMembers,
      activeEdges,
      activePairs,
      broadcastCounts,
    };
  }

  const statusByMember = new Map<string, string>();
  const activeMembers = new Set<string>(['coordinator']);
  for (const m of snapshot.members) {
    statusByMember.set(m.id, 'idle');
  }
  const tasksById = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const edgeMap = new Map<string, SwarmEdge>();
  for (let i = 0; i < upto; i++) {
    const f = chronoFeed[i];
    if (f.from) activeMembers.add(f.from);
    if (f.to && f.to !== 'all') activeMembers.add(f.to);

    const t = (f.type || '').toLowerCase();
    if (t === 'dispatch' || t === 'assign' || t === 'start') {
      if (f.to && f.to !== 'all') statusByMember.set(f.to, 'working');
      if (f.from) statusByMember.set(f.from, 'working');
    } else if (t === 'status') {
      const task = f.taskId ? tasksById.get(f.taskId) : undefined;
      if (f.summary.includes('暂停') || normalizeTaskState(task?.state) === 'paused') {
        const memberId = task?.memberId && task.memberId !== 'unknown' ? task.memberId : f.from;
        if (memberId && statusByMember.get(memberId) === 'working') statusByMember.set(memberId, 'idle');
      }
    } else if (t === 'error' || t === 'fail' || t === 'blocked') {
      if (f.from) statusByMember.set(f.from, 'error');
    } else if (t === 'report' || t === 'done' || t === 'result') {
      if (f.from && f.from !== 'coordinator') statusByMember.set(f.from, 'idle');
    }

    const targets =
      f.to === 'all'
        ? state.graphExpandAll
          ? snapshot.members.map((m) => m.id).filter((id) => id !== f.from)
          : []
        : f.to
          ? [f.to]
          : [];

    for (const dest of targets) {
      if (!f.from) continue;
      const k = `${f.from}>${dest}`;
      const existing = edgeMap.get(k);
      const label = f.to === 'all' ? 'all' : formatFeedType(f.type).label;
      if (existing) {
        existing.count += 1;
        existing.lastLabel = label;
        existing.lastAt = f.at;
      } else {
        edgeMap.set(k, { from: f.from, to: dest, count: 1, lastLabel: label, lastAt: f.at });
      }
    }
  }

  const activePairs = new Set<string>();
  if (currentFeed && currentFeed.from && currentFeed.to && currentFeed.to !== 'all') {
    activePairs.add(`${currentFeed.from}>${currentFeed.to}`);
  }

  return {
    replaying: true,
    chronoFeed,
    upto,
    currentFeed,
    statusByMember,
    activeMembers,
    activeEdges: Array.from(edgeMap.values()),
    activePairs,
    broadcastCounts,
  };
}

function renderZoomToolbar(zoom: number): string {
  const pct = Math.round(zoom * 100);
  const isFit = Math.abs(zoom - 1) < 0.02;
  return `
    <div class="hv-zoom" role="group" aria-label="缩放控制">
      <button type="button" class="icon-btn sm" data-action="graph-zoom" data-zoom="out" title="缩小" aria-label="缩小" ${zoom <= 1.01 ? 'disabled' : ''}>
        <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg>
      </button>
      <button type="button" class="ghost-btn sm hv-zoom-fit" data-action="graph-zoom" data-zoom="fit" title="适应窗口宽度" ${isFit ? 'disabled' : ''}>
        ${isFit ? '适应' : `${pct}%`}
      </button>
      <button type="button" class="icon-btn sm" data-action="graph-zoom" data-zoom="in" title="放大" aria-label="放大" ${zoom >= 2.4 ? 'disabled' : ''}>
        <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9"/></svg>
      </button>
    </div>
  `;
}

function renderParkGraph(
  snapshot: SwarmSnapshot,
  state: UiViewState,
  memberMap: Map<string, SwarmMember>,
  frame: GraphFrame
): string {
  // 容器净宽 Fit-to-View（不超出容器一像素，消除右边缘裁切）
  const baseW = Math.max(300, Math.min(728, Math.floor(state.containerWidth || 380)));
  const zoom = Math.max(1, Math.min(2.5, state.graphZoom || 1));
  const W = Math.round(baseW * zoom);

  const coord = resolveCoordinator(snapshot.members, snapshot.updatedAt || '');
  const workers = filterVisibleWorkers(
    snapshot.members.filter((m) => m.id !== coord.id && (frame.replaying || !m.archived)),
    frame,
    state.graphHideInactive
  );

  const taskMap = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const assignedIds = new Set<string>();
  const workerIdSet = new Set(workers.map((w) => w.id));

  const getWorkerStatus = (id: string): string => {
    const m = memberMap.get(id);
    if (m && !frame.replaying && isRetiredOrStaleIssue(m, snapshot)) {
      return 'idle';
    }
    return frame.statusByMember.get(id) || normalizeMemberStatus(m?.status);
  };

  const rankDog = (m: SwarmMember): number => {
    const st = getWorkerStatus(m.id);
    if (st === 'error') return 0;
    if (st === 'working') return 1;
    return 2;
  };

  interface Zone {
    id: string;
    title: string;
    dogs: SwarmMember[];
    done: number;
    total: number;
    hasError: boolean;
    hasWorking: boolean;
    tasks?: SwarmTask[];
  }

  // 1:1 复刻原生 hiveCells 分格与唯一落位策略：
  // - 有工作线程时：一线程一格；每只小狗唯一落位于「仍有未完成任务的第一个线程，否则其参与的第一个线程」
  //   → 同线程多名成员自然共处一格协作，独立负责一条线程的成员独享一格；
  // - 无工作线程时：按实时状态分格（干活中 / 异常阻塞 / 待命休息 / 已完成），同状态小狗自然聚在一起。
  const zones: Zone[] = [];
  if (snapshot.threads.length > 0) {
    const rawZones: Array<Zone & { tasks: SwarmTask[] }> = [];
    for (const th of snapshot.threads) {
      const linked = th.taskIds
        .map((id) => taskMap.get(id))
        .filter((t): t is SwarmTask => Boolean(t));
      for (const t of linked) assignedIds.add(t.id);
      const done = linked.filter((t) => normalizeTaskState(t.state) === 'done').length;
      rawZones.push({
        id: th.id,
        title: th.title,
        dogs: [],
        done,
        total: linked.length,
        hasError: linked.some((t) => normalizeTaskState(t.state) === 'error'),
        hasWorking: linked.some((t) => normalizeTaskState(t.state) === 'working'),
        tasks: linked,
      });
    }

    const homed = new Set<string>();
    for (const w of workers) {
      const mine = rawZones.filter((z) => z.tasks.some((t) => t.memberId === w.id));
      if (mine.length === 0) continue;
      const openZone = mine.find((z) =>
        z.tasks.some((t) => t.memberId === w.id && normalizeTaskState(t.state) !== 'done')
      );
      (openZone || mine[0]).dogs.push(w);
      homed.add(w.id);
    }

    for (const rz of rawZones) {
      // 过滤既无任务又无成员的 0/0 空工位
      if (rz.total === 0 && rz.dogs.length === 0) continue;
      rz.dogs.sort((a, b) => rankDog(a) - rankDog(b));
      zones.push(rz);
    }

    const unhomedDogs = workers
      .filter((w) => !homed.has(w.id))
      .sort((a, b) => rankDog(a) - rankDog(b));
    const unhomedTasks = snapshot.tasks.filter((t) => !assignedIds.has(t.id));
    if (unhomedDogs.length > 0 || unhomedTasks.length > 0) {
      const done = unhomedTasks.filter((t) => normalizeTaskState(t.state) === 'done').length;
      zones.push({
        id: '__park_rest__',
        title: zones.length ? '协同工位' : '小狗协作广场',
        dogs: unhomedDogs,
        done,
        total: unhomedTasks.length,
        hasError:
          unhomedTasks.some((t) => normalizeTaskState(t.state) === 'error') ||
          unhomedDogs.some((d) => getWorkerStatus(d.id) === 'error'),
        hasWorking:
          unhomedTasks.some((t) => normalizeTaskState(t.state) === 'working') ||
          unhomedDogs.some((d) => getWorkerStatus(d.id) === 'working'),
      });
    }
  } else {
    const groups: Array<{ id: string; title: string; pick: (w: SwarmMember) => boolean; isDone?: boolean; isBusy?: boolean; isErr?: boolean }> = [
      { id: '__st_working__', title: '干活中', pick: (w) => getWorkerStatus(w.id) === 'working', isBusy: true },
      { id: '__st_error__', title: '阻塞异常', pick: (w) => getWorkerStatus(w.id) === 'error', isErr: true },
      {
        id: '__st_idle__',
        title: '待命休息',
        pick: (w) => {
          const st = getWorkerStatus(w.id);
          if (st !== 'idle') return false;
          const ownTasks = snapshot.tasks.filter((t) => t.memberId === w.id);
          return ownTasks.length === 0 || ownTasks.some((t) => normalizeTaskState(t.state) !== 'done');
        },
      },
      {
        id: '__st_done__',
        title: '已完工',
        pick: (w) => {
          const st = getWorkerStatus(w.id);
          if (st !== 'idle') return false;
          const ownTasks = snapshot.tasks.filter((t) => t.memberId === w.id);
          return ownTasks.length > 0 && ownTasks.every((t) => normalizeTaskState(t.state) === 'done');
        },
        isDone: true,
      },
    ];
    for (const g of groups) {
      const dogs = workers.filter(g.pick);
      if (dogs.length === 0) continue;
      zones.push({
        id: g.id,
        title: g.title,
        dogs,
        done: g.isDone ? dogs.length : 0,
        total: dogs.length,
        hasError: Boolean(g.isErr),
        hasWorking: Boolean(g.isBusy),
      });
    }
  }

  const outerPad = 8;
  // 九宫格优先级：中心 (1,1) 固定为汪汪队办公室（总控）；工位按 下→上→左→右→左上→右上→左下→右下 填入
  const NINE_GRID_SLOTS: Array<[number, number]> = [
    [2, 1], // 下
    [0, 1], // 上
    [1, 0], // 左
    [1, 2], // 右
    [0, 0], // 左上
    [0, 2], // 右上
    [2, 0], // 左下
    [2, 2], // 右下
  ];

  const getSlotForIndex = (idx: number): [number, number] => {
    if (idx < NINE_GRID_SLOTS.length) {
      return NINE_GRID_SLOTS[idx];
    }
    const extra = idx - NINE_GRID_SLOTS.length;
    const extraRow = 3 + Math.floor(extra / 3);
    const colOrder = [1, 0, 2];
    return [extraRow, colOrder[extra % 3]];
  };

  interface PlacedCell {
    row: number;
    col: number;
    isCenter: boolean;
    zone?: Zone;
  }

  const placedCells: PlacedCell[] = [{ row: 1, col: 1, isCenter: true }];
  zones.forEach((zone, idx) => {
    const [row, col] = getSlotForIndex(idx);
    placedCells.push({ row, col, isCenter: false, zone });
  });

  let minRow = 1;
  let maxRow = 1;
  let minCol = 1;
  let maxCol = 1;
  for (const { row, col } of placedCells) {
    minRow = Math.min(minRow, row);
    maxRow = Math.max(maxRow, row);
    minCol = Math.min(minCol, col);
    maxCol = Math.max(maxCol, col);
  }

  const rowsUsed = maxRow - minRow + 1;
  const colsUsed = maxCol - minCol + 1;
  const gap = colsUsed >= 3 ? 10 : 12;
  const maxCellFromW = Math.floor((W - outerPad * 2 - (colsUsed - 1) * gap) / colsUsed);
  // 每个工位均为严格正方形（cellSize × cellSize），并适配窄侧栏零横向滚动条
  const maxCap = colsUsed === 1 ? 152 : 168;
  const cellSize = Math.min(Math.round(maxCap * zoom), Math.max(88, maxCellFromW));

  const gridW = colsUsed * cellSize + (colsUsed - 1) * gap;
  const gridH = rowsUsed * cellSize + (rowsUsed - 1) * gap;
  const startX = Math.max(outerPad, Math.floor((W - gridW) / 2));
  const startY = 10;

  const dogPosMap = new Map<string, { x: number; y: number; size: 'q' | 'm' | 'xs'; tucked?: boolean }>();
  const cellRects: Array<{ cell: PlacedCell; x: number; y: number; size: number; overflowCount: number; overflowPos?: { x: number; y: number } }> = [];

  for (const cell of placedCells) {
    const cxIdx = cell.col - minCol;
    const cyIdx = cell.row - minRow;
    const x = startX + cxIdx * (cellSize + gap);
    const y = startY + cyIdx * (cellSize + gap);
    let overflowCount = 0;
    let overflowPos: { x: number; y: number } | undefined;

    if (cell.isCenter) {
      // 顶部留给「汪汪队办公室」，底部留给总控名称，中间舒展放置戴皇冠雪纳瑞
      const coordSize: 'q' | 'm' = cellSize >= 146 ? 'q' : 'm';
      const topReserve = 22;
      const botReserve = cellSize >= 102 ? 28 : 18;
      const midY = y + topReserve + (cellSize - topReserve - botReserve) / 2;
      dogPosMap.set(coord.id, {
        x: x + cellSize / 2,
        y: midY,
        size: coordSize,
      });
    } else if (cell.zone) {
      const dogs = cell.zone.dogs;
      const count = dogs.length;
      if (count > 0) {
        const useMedium = cellSize >= 108 && count === 1;
        const dogSize: 'm' | 'xs' = useMedium ? 'm' : 'xs';
        const maxSlots = cellSize >= 136 ? 6 : 4;
        const showDogs = count > maxSlots ? dogs.slice(0, maxSlots - 1) : dogs;
        overflowCount = count - showDogs.length;
        const slotTotal = showDogs.length + (overflowCount > 0 ? 1 : 0);
        const perRow = slotTotal <= 2 ? slotTotal : Math.min(3, Math.ceil(slotTotal / 2));
        const dogRows = Math.ceil(slotTotal / perRow);
        const bodyTop = y + 36;
        const bodyBot = y + cellSize - 14;
        const availH = Math.max(34, bodyBot - bodyTop);
        const rowH = availH / dogRows;

        showDogs.forEach((d, di) => {
          const dr = Math.floor(di / perRow);
          const dc = di % perRow;
          const itemsInRow = dr === dogRows - 1 ? slotTotal - dr * perRow : perRow;
          const slotW = (cellSize - 14) / itemsInRow;
          const dx = x + 7 + slotW * (dc + 0.5);
          const dy = bodyTop + rowH * (dr + (dogRows === 1 ? 0.44 : 0.42));
          dogPosMap.set(d.id, { x: dx, y: dy, size: dogSize });
        });

        if (overflowCount > 0) {
          const di = showDogs.length;
          const dr = Math.floor(di / perRow);
          const dc = di % perRow;
          const itemsInRow = dr === dogRows - 1 ? slotTotal - dr * perRow : perRow;
          const slotW = (cellSize - 14) / itemsInRow;
          const ox = x + 7 + slotW * (dc + 0.5);
          const oy = bodyTop + rowH * (dr + 0.46);
          overflowPos = { x: ox, y: oy };
          dogs.slice(showDogs.length).forEach((d) => {
            dogPosMap.set(d.id, { x: ox, y: oy, size: 'xs', tucked: true });
          });
        }
      }
    }

    cellRects.push({ cell, x, y, size: cellSize, overflowCount, overflowPos });
  }

  const H = Math.max(188, startY + gridH + 12);
  const selectedId = state.selectedNodeId;

  // 严格按原生 hive.js 图层顺序拆分：
  // 1) cellBgSvg（工位底板 + 进度框） -> 2) selRingSvg（选中工位外圈环） -> 3) edgeSvg（合并轻盈连线） -> 4) dotsSvg（飞点） -> 5) textSvg（所有文字永远在最上层！）
  let cellBgSvg = '';
  let selRingSvg = '';
  let textSvg = '';

  for (const { cell, x, y, size, overflowCount, overflowPos } of cellRects) {
    if (cell.isCenter) {
      const isCenterSelected = selectedId === coord.id;
      const officeTitle = size < 98 ? '汪汪队' : '汪汪队办公室';
      const showSubLabel = size >= 102;
      cellBgSvg += `
        <g class="pk-center">
          <rect
            x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${size}" height="${size}" rx="14"
            class="pk-cell hub ${isCenterSelected ? 'sel' : ''}"
            data-action="select-node" data-node-id="${escapeHtml(coord.id)}"
          />
        </g>
      `;
      if (isCenterSelected) {
        selRingSvg += `<rect x="${(x - 2).toFixed(1)}" y="${(y - 2).toFixed(1)}" width="${size + 4}" height="${size + 4}" rx="16" class="pk-selring" />`;
      }
      textSvg += `
        <text x="${(x + size / 2).toFixed(1)}" y="${(y + 15.5).toFixed(1)}" class="pk-t pk-office">${escapeHtml(officeTitle)}</text>
        <text x="${(x + size / 2).toFixed(1)}" y="${(y + size - (showSubLabel ? 15.5 : 7)).toFixed(1)}" class="pk-t pk-lead-nm">${escapeHtml(truncateEnd(getCleanMemberName(coord), 10))}</text>
        ${showSubLabel ? `<text x="${(x + size / 2).toFixed(1)}" y="${(y + size - 5).toFixed(1)}" class="pk-n"><title>${escapeHtml(coord.model)}</title>${escapeHtml(truncateEnd(coord.model, 12))}</text>` : ''}
      `;
      continue;
    }

    const zone = cell.zone!;
    const pct = zone.total > 0 ? zone.done / zone.total : 0;
    const inner = size - 4;
    const perim = 4 * (inner - 24) + 2 * Math.PI * 12;
    const dashLen = (pct * perim).toFixed(1);
    const isZoneSelected = Boolean(selectedId && zone.dogs.some((d) => d.id === selectedId));
    const leadDogId = zone.dogs[0]?.id || '';
    const cls = zone.hasError
      ? 'bad'
      : zone.hasWorking
        ? 'busy'
        : pct >= 1 && zone.total > 0
          ? 'full'
          : '';
    const maxTitleChars = size < 104 ? 6 : size < 134 ? 9 : 12;

    cellBgSvg += `
      <g class="pk-zone">
        <rect
          x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${size}" height="${size}" rx="14"
          class="pk-cell ${cls} ${isZoneSelected ? 'sel' : ''}"
          ${leadDogId ? `data-action="select-node" data-node-id="${escapeHtml(leadDogId)}"` : ''}
        />
        ${
          pct > 0
            ? `<rect x="${(x + 2).toFixed(1)}" y="${(y + 2).toFixed(1)}" width="${inner}" height="${inner}" rx="12" class="pk-prog" stroke-dasharray="${dashLen} ${perim.toFixed(1)}" />`
            : ''
        }
      </g>
    `;
    if (isZoneSelected) {
      selRingSvg += `<rect x="${(x - 2).toFixed(1)}" y="${(y - 2).toFixed(1)}" width="${size + 4}" height="${size + 4}" rx="16" class="pk-selring" />`;
    }
    textSvg += `
      <text x="${(x + size / 2).toFixed(1)}" y="${(y + 16.5).toFixed(1)}" class="pk-t">${escapeHtml(truncateEnd(zone.title, maxTitleChars))}</text>
      <text x="${(x + size / 2).toFixed(1)}" y="${(y + 29).toFixed(1)}" class="pk-n">${zone.done}/${zone.total}</text>
    `;
    if (overflowCount > 0 && overflowPos) {
      textSvg += `<text x="${overflowPos.x.toFixed(1)}" y="${(overflowPos.y + 4).toFixed(1)}" class="pk-n pk-more">+${overflowCount}</text>`;
    }
  }

  let edgeSvg = '';
  let dotsSvg = '';
  let edgeIdx = 0;

  const isEndpointWorking = (id: string) => {
    const st = frame.statusByMember.get(id) || normalizeMemberStatus(memberMap.get(id)?.status);
    return st === 'working';
  };
  const isEndpointIssue = (id: string) => {
    const mem = memberMap.get(id);
    if (mem && isRetiredOrStaleIssue(mem, snapshot)) {
      return false;
    }
    const st = frame.statusByMember.get(id);
    if (st === 'error') return true;
    const rawKind = getMemberRosterKind(mem?.status);
    return rawKind === 'error' || rawKind === 'blocked';
  };

  // 将同一对节点间的双向通信边合并为 1 条干净曲线，彻底消除「双弧胖椭圆」遮挡文字与层叠混乱
  interface MergedParkEdge {
    from: string;
    to: string;
    isSelectedEdge: boolean;
    isActiveBeam: boolean;
    isError: boolean;
    isBidirectional: boolean;
  }
  const mergedEdgeMap = new Map<string, MergedParkEdge>();

  for (const edge of frame.activeEdges) {
    const fromPos = dogPosMap.get(edge.from);
    const toPos = dogPosMap.get(edge.to);
    if (!fromPos || !toPos || edge.from === edge.to) continue;

    const isSelectedEdge = Boolean(selectedId && (edge.from === selectedId || edge.to === selectedId));
    const isReplayCurrent =
      frame.replaying &&
      Boolean(
        frame.currentFeed &&
          frame.currentFeed.from === edge.from &&
          (frame.currentFeed.to === edge.to || (frame.currentFeed.to === 'all' && state.graphExpandAll))
      );

    const checkIds =
      edge.from === coord.id
        ? [edge.to]
        : edge.to === coord.id
          ? [edge.from]
          : [edge.from, edge.to];
    const liveWorking = !frame.replaying && checkIds.some(isEndpointWorking);
    const liveIssue = !frame.replaying && checkIds.some(isEndpointIssue);

    const shouldDraw = frame.replaying
      ? isReplayCurrent || isSelectedEdge
      : liveWorking || liveIssue || isSelectedEdge;
    if (!shouldDraw) continue;

    const isError = isReplayCurrent ? false : liveIssue;
    const isActiveBeam = frame.replaying ? isReplayCurrent : liveWorking;
    const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    const existing = mergedEdgeMap.get(pairKey);

    if (!existing) {
      mergedEdgeMap.set(pairKey, {
        from: edge.from,
        to: edge.to,
        isSelectedEdge,
        isActiveBeam,
        isError,
        isBidirectional: false,
      });
    } else {
      existing.isBidirectional = true;
      existing.isSelectedEdge = existing.isSelectedEdge || isSelectedEdge;
      existing.isError = existing.isError || isError;
      // 若当前边为活跃光束方向，优先以该方向发射动态飞点
      if (isActiveBeam && !existing.isActiveBeam) {
        existing.from = edge.from;
        existing.to = edge.to;
        existing.isActiveBeam = true;
      } else if (isReplayCurrent) {
        existing.from = edge.from;
        existing.to = edge.to;
        existing.isActiveBeam = true;
      }
    }
  }

  for (const me of mergedEdgeMap.values()) {
    const fromPos = dogPosMap.get(me.from);
    const toPos = dogPosMap.get(me.to);
    if (!fromPos || !toPos) continue;

    const isRelated = !selectedId || me.isSelectedEdge;
    const dx = toPos.x - fromPos.x;
    const dy = toPos.y - fromPos.y;
    const dist = Math.hypot(dx, dy) || 1;
    const padA = fromPos.size === 'q' ? 38 : fromPos.size === 'm' ? 27 : 15;
    const padB = toPos.size === 'q' ? 38 : toPos.size === 'm' ? 27 : 15;
    // 同格相邻两只小狗距离过短时不画多余连线（对齐原生 hive.js）
    if (dist < padA + padB + 8) continue;

    const ux = dx / dist;
    const uy = dy / dist;
    const bend = me.isBidirectional ? 0 : Math.min(14, (dist - padA - padB) * 0.12);
    const sx = fromPos.x + ux * padA;
    const sy = fromPos.y + uy * padA;
    const ex = toPos.x - ux * padB;
    const ey = toPos.y - uy * padB;
    const mx = (sx + ex) / 2 - uy * bend;
    const my = (sy + ey) / 2 + ux * bend;
    const pathId = `pk-e-${edgeIdx++}`;
    const d =
      bend === 0
        ? `M${sx.toFixed(1)} ${sy.toFixed(1)} L${ex.toFixed(1)} ${ey.toFixed(1)}`
        : `M${sx.toFixed(1)} ${sy.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;

    edgeSvg += `
      <g class="pk-edge ${me.isError ? 'wait' : 'beam'} ${me.isActiveBeam ? 'is-hot' : me.isSelectedEdge ? 'is-sel' : ''} ${selectedId && !isRelated ? 'is-dimmed' : ''}">
        <path id="${pathId}" class="pk-ln ${me.isError ? 'wait' : 'beam'}" d="${d}" />
      </g>
    `;

    if (me.isActiveBeam && (!selectedId || isRelated)) {
      const dotColor = me.isError ? 'var(--sw-error)' : me.from === coord.id ? '#D9A74A' : 'var(--sw-primary)';
      if (frame.replaying) {
        dotsSvg += `<circle r="3.2" fill="${dotColor}" class="pk-fly-dot"><animateMotion class="dot-anim" dur="0.75s" begin="indefinite" fill="freeze"><mpath href="#${pathId}"/></animateMotion></circle>`;
      } else {
        dotsSvg += `<circle r="2.8" fill="${dotColor}" class="pk-live-dot"><animateMotion dur="1.7s" repeatCount="indefinite" calcMode="spline" keyTimes="0;1" keySplines="0.3 0 0.2 1"><mpath href="#${pathId}"/></animateMotion></circle>`;
      }
    }
  }

  const allDogs = [coord, ...workers];
  const dogOverlays = allDogs
    .map((m) => {
      const p = dogPosMap.get(m.id);
      if (!p || p.tucked) return '';
      const isCoord = m.id === coord.id;
      const cleanName = getCleanMemberName(m);
      const isStaleRetired = !frame.replaying && isRetiredOrStaleIssue(m, snapshot);
      const effectiveSt = isStaleRetired ? 'idle' : frame.statusByMember.get(m.id) || normalizeMemberStatus(m.status);
      const resolvedSt = effectiveSt;
      const dogSt = normalizeDogState(resolvedSt);
      const [w, h] = p.size === 'q' ? [72, 72] : p.size === 'm' ? [48, 48] : [24, 24];
      const isSelected = selectedId === m.id;
      const isConnected =
        !selectedId ||
        isSelected ||
        frame.activeEdges.some(
          (e) => (e.from === selectedId && e.to === m.id) || (e.to === selectedId && e.from === m.id)
        );
      const badgeCls = resolvedSt === 'working' ? 'working' : resolvedSt === 'error' ? 'issue' : '';
      return `
        <button
          type="button"
          class="pk-dog sz-${p.size} ${isCoord ? 'q' : ''} ${badgeCls} ${isSelected ? 'is-selected' : ''} ${!isConnected ? 'is-dimmed' : ''}"
          style="transform:translate(${Math.round(p.x - w / 2)}px,${Math.round(p.y - h / 2)}px)"
          data-action="select-node"
          data-node-id="${escapeHtml(m.id)}"
          title="${escapeHtml(cleanName)} · ${escapeHtml(m.model)}"
        >
          ${dogSpriteMarkup(m.id, dogSt, cleanName, m.model, m.harness)}
          <i class="pk-dot" aria-hidden="true"></i>
          ${!isCoord ? `<span class="pk-nm">${escapeHtml(truncateEnd(cleanName, 6))}</span>` : ''}
        </button>
      `;
    })
    .join('');

  const zoomed = zoom > 1.01;
  return `
    <div class="hv-bar">
      <div class="spacer"></div>
      ${renderZoomToolbar(zoom)}
    </div>
    <div class="hv-view ${zoomed ? 'zoomed' : ''}" id="hv-view">
      <div class="pk-stage" style="width:${W}px;height:${H}px">
        <svg class="pk-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="小狗乐园九宫格协同视图">
          ${cellBgSvg}
          ${selRingSvg}
          <g>${edgeSvg}</g>
          <g>${dotsSvg}</g>
          <g class="pk-texts">${textSvg}</g>
        </svg>
        <div class="pk-dogs">${dogOverlays}</div>
      </div>
    </div>
    <div class="hv-key" aria-hidden="true">
      <span><i class="hv-kd"></i>工位进度</span>
      <span><i class="hv-km"></i>派工/回报流</span>
      <span><i class="hv-kw"></i>异常/阻塞连线</span>
    </div>
  `;
}

function renderMentionsGraph(
  snapshot: SwarmSnapshot,
  state: UiViewState,
  frame: GraphFrame
): string {
  // 1:1 复刻原生 Swarm 提及视图（椭圆白色圆角胶囊 + Coordinator 虚线环 + 线宽代表次数 + 底部极简图例）
  const baseW = Math.max(300, Math.min(728, Math.floor(state.containerWidth || 380)));
  const zoom = Math.max(1, Math.min(2.5, state.graphZoom || 1));
  const width = Math.round(baseW * zoom);

  const members = [...snapshot.members];
  const retiredIds = new Set(
    members.filter((m) => isRetiredOrStaleIssue(m, snapshot)).map((m) => m.id)
  );
  const coord = resolveCoordinator(members, snapshot.updatedAt || '');
  const workers = filterVisibleWorkers(
    members.filter((m) => m.id !== coord.id && (frame.replaying || !retiredIds.has(m.id))),
    frame,
    state.graphHideInactive
  );

  const known = new Set([coord.id, ...workers.map((w) => w.id)]);
  for (const e of frame.activeEdges) {
    for (const id of [e.from, e.to]) {
      // 实时视图中跳过已归档/清退成员，不再从历史边重新回填到提及视图
      if (!frame.replaying && retiredIds.has(id)) continue;
      if (id && !known.has(id) && !state.graphHideInactive) {
        known.add(id);
        workers.push({
          id,
          name: getCleanMemberName({ id, name: id }),
          role: '协作节点',
          harness: 'unknown',
          model: '',
          status: 'idle',
          calls: e.count || 1,
          lastActiveAt: e.lastAt || '',
        });
      }
    }
  }

  const allNodes = [coord, ...workers];
  const n = allNodes.length;
  const nodeH = 30;
  const maxCapW = Math.min(156, Math.max(102, Math.floor(width / Math.max(3, Math.ceil(n / 2) + 0.5)) - 10));

  const pillWidth = (m: SwarmMember) => {
    const label = getCleanMemberName(m);
    const est = Math.max(78, 52 + Math.ceil(label.length * 10.5));
    return m.id === coord.id ? Math.min(width - 28, Math.max(122, est)) : Math.min(maxCapW, est);
  };

  interface PosNode {
    member: SwarmMember;
    x: number;
    y: number;
    w: number;
    h: number;
    isCoordinator: boolean;
  }

  const posMap = new Map<string, PosNode>();
  let height = 260;

  if (n <= 16) {
    const rx = Math.max(46, width / 2 - maxCapW / 2 - 14);
    const ry = n <= 2 ? 56 : Math.min(180, Math.max(88, n * 20));
    const cx = width / 2;
    const cy = ry + nodeH / 2 + 20;
    height = Math.round(cy + ry + nodeH / 2 + 22);

    allNodes.forEach((m, idx) => {
      const a = n === 1 ? -Math.PI / 2 : -Math.PI / 2 + (2 * Math.PI * idx) / n;
      posMap.set(m.id, {
        member: m,
        x: cx + rx * Math.cos(a),
        y: cy + ry * Math.sin(a),
        w: pillWidth(m),
        h: nodeH,
        isCoordinator: m.id === coord.id,
      });
    });
  } else {
    const minNodeW = 104;
    const perLine = Math.max(1, Math.floor(width / (minNodeW + 10)));
    const rowGap = 68;
    allNodes.forEach((m, idx) => {
      const r = Math.floor(idx / perLine);
      const c = idx % perLine;
      const lineLen = r === Math.ceil(n / perLine) - 1 ? n - r * perLine : perLine;
      const gap = width / (lineLen + 1);
      posMap.set(m.id, {
        member: m,
        x: gap * (c + 1),
        y: 30 + r * rowGap + (lineLen > 3 && c % 2 === 1 ? 14 : 0),
        w: Math.min(pillWidth(m), gap - 8),
        h: nodeH,
        isCoordinator: m.id === coord.id,
      });
    });
    height = Math.ceil(n / perLine) * rowGap + 44;
  }

  const selectedId = state.selectedNodeId && posMap.has(state.selectedNodeId) ? state.selectedNodeId : null;
  let maxCount = 1;
  for (const edge of frame.activeEdges) maxCount = Math.max(maxCount, edge.count);

  const trimToBorder = (
    p: { x: number; y: number; w: number; h: number },
    q: { x: number; y: number }
  ) => {
    const tx = q.x - p.x;
    const ty = q.y - p.y;
    const len = Math.hypot(tx, ty) || 1;
    const ux = tx / len;
    const uy = ty / len;
    const toBorder = Math.min(
      ux ? p.w / 2 / Math.abs(ux) : Infinity,
      uy ? p.h / 2 / Math.abs(uy) : Infinity
    );
    const t = Math.min(0.45 * len, toBorder + 4);
    return { x: p.x + ux * t, y: p.y + uy * t };
  };

  let edgesSvg = '';
  let countsSvg = '';
  let dotsSvg = '';
  let edgeIdx = 0;

  for (const edge of frame.activeEdges) {
    const a = posMap.get(edge.from);
    const b = posMap.get(edge.to);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const bend = 22;
    const mx = (a.x + b.x) / 2 + nx * bend;
    const my = (a.y + b.y) / 2 + ny * bend;
    const s1 = trimToBorder(a, { x: mx, y: my });
    const e1 = trimToBorder(b, { x: mx, y: my });

    const count = edge.count || 1;
    const sw = 1 + (3 * count) / maxCount;
    const isViaAll = edge.lastLabel === 'all';
    const isError = /异常|阻塞|fail|error|block/i.test(edge.lastLabel || '');
    const isRelated = !selectedId || edge.from === selectedId || edge.to === selectedId;
    const isCur = frame.activePairs.has(`${edge.from}>${edge.to}`) || (selectedId && isRelated);
    const pathId = `mg-e-${edgeIdx++}`;
    const d = `M${s1.x.toFixed(1)},${s1.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${e1.x.toFixed(1)},${e1.y.toFixed(1)}`;

    edgesSvg += `
      <path id="${pathId}" class="edge ${isViaAll ? 'via-all' : ''} ${isCur ? 'cur' : ''} ${isError ? 'err' : ''} ${selectedId && !isRelated ? 'past' : ''}" d="${d}" stroke-width="${sw.toFixed(2)}" marker-end="url(#mg-arr)">
        <title>${escapeHtml(edge.from)} → ${escapeHtml(edge.to)} · ${count} 次</title>
      </path>
    `;

    // 交互次数大于 1 时在线中点标注数字（原生 paint-order 描边清晰可读）
    if (count > 1) {
      countsSvg += `<text class="count ${selectedId && !isRelated ? 'dim' : ''}" x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle">${count}</text>`;
    }

    if (frame.activePairs.has(`${edge.from}>${edge.to}`) && (!selectedId || isRelated)) {
      if (frame.replaying) {
        dotsSvg += `<circle class="msg-dot" r="4"><animateMotion class="dot-anim" dur="0.8s" begin="indefinite" fill="freeze"><mpath href="#${pathId}"/></animateMotion></circle>`;
      } else {
        dotsSvg += `<circle class="msg-dot" r="3.5"><animateMotion dur="1.8s" repeatCount="indefinite" calcMode="spline" keyTimes="0;1" keySplines="0.3 0 0.2 1"><mpath href="#${pathId}"/></animateMotion></circle>`;
      }
    }
  }

  let nodesSvg = '';
  for (const item of posMap.values()) {
    const m = item.member;
    const cleanName = getCleanMemberName(m);
    const st = frame.statusByMember.get(m.id) || normalizeMemberStatus(m.status);
    const rx = item.x - item.w / 2;
    const ry = item.y - item.h / 2;
    const dogX = rx + 6;
    const dotX = dogX + 24;
    const dotY = item.y - 7;
    const labelX = dogX + 29;
    const maxChars = Math.max(3, Math.floor((rx + item.w - 8 - labelX) / 10));
    const label = truncateEnd(cleanName, maxChars);
    const imgSrc = getDogImageSrc(m.id, cleanName, m.model, m.harness, normalizeDogState(st));
    const isHot = selectedId === m.id;
    const isConn =
      !selectedId ||
      isHot ||
      frame.activeEdges.some((e) => (e.from === selectedId && e.to === m.id) || (e.to === selectedId && e.from === m.id));
    const bcast = state.graphExpandAll ? 0 : frame.broadcastCounts.get(m.id) || 0;
    const bw = 32 + 6 * String(bcast).length;

    nodesSvg += `
      <g class="node ${isHot ? 'hot' : ''} ${!isConn ? 'inactive' : ''}" data-action="select-node" data-node-id="${escapeHtml(m.id)}" role="button" tabindex="0">
        <title>${escapeHtml(cleanName)}${m.model ? ` · ${escapeHtml(m.model)}` : ''}</title>
        ${item.isCoordinator ? `<rect class="ring" x="${(rx - 4).toFixed(1)}" y="${(ry - 4).toFixed(1)}" width="${(item.w + 8).toFixed(1)}" height="${(item.h + 8).toFixed(1)}" rx="${(item.h / 2 + 4).toFixed(1)}" />` : ''}
        <rect class="node-box" x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${item.w.toFixed(1)}" height="${item.h}" rx="${(item.h / 2).toFixed(1)}" />
        ${imgSrc ? `<image class="node-dog" href="${imgSrc}" x="${dogX.toFixed(1)}" y="${(item.y - 10).toFixed(1)}" width="20" height="20" />` : ''}
        <circle class="status-dot ${st}" cx="${dotX.toFixed(1)}" cy="${dotY.toFixed(1)}" r="3" />
        <text class="node-label" x="${labelX.toFixed(1)}" y="${(item.y + 4).toFixed(1)}">${escapeHtml(label)}</text>
        ${
          bcast > 0
            ? `<g class="bcast"><rect x="${(rx + item.w - bw + 6).toFixed(1)}" y="${(ry - 7).toFixed(1)}" width="${bw}" height="14" rx="7" /><text x="${(rx + item.w - bw / 2 + 6).toFixed(1)}" y="${(ry + 3).toFixed(1)}" text-anchor="middle">@all ${bcast}</text></g>`
            : ''
        }
      </g>
    `;
  }

  const zoomed = zoom > 1.01;
  return `
    <div class="hv-bar">
      <div class="spacer"></div>
      ${renderZoomToolbar(zoom)}
    </div>
    <div class="hv-view ${zoomed ? 'zoomed' : ''}" id="hv-view">
      <svg class="graph" viewBox="0 0 ${width} ${height}" width="${zoomed ? width : '100%'}" style="height:${height}px" role="img" aria-label="成员提及与调用关系图">
        <defs>
          <marker id="mg-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path class="arrowhead" d="M1,1.2 L9,5 L1,8.8 Q2.6,5 1,1.2 z" />
          </marker>
        </defs>
        <rect x="0" y="0" width="${width}" height="${height}" fill="transparent" data-action="clear-node" />
        ${edgesSvg}
        ${nodesSvg}
        ${countsSvg}
        ${dotsSvg}
      </svg>
    </div>
    <div class="graph-legend" aria-hidden="true">
      <span class="legend-item"><svg width="22" height="8" viewBox="0 0 24 8"><path d="M1 4h18" class="lg-solid"/><path d="M17 1l5 3-5 3z" class="lg-head"/></svg>派工/回报，线宽 = 次数</span>
      <span class="legend-item"><svg width="22" height="8" viewBox="0 0 24 8"><path d="M1 4h18" class="lg-dash"/><path d="M17 1l5 3-5 3z" class="lg-head"/></svg>via @all</span>
      <span class="legend-item"><svg width="16" height="10" viewBox="0 0 16 10"><rect x="1" y="1" width="14" height="8" rx="4" class="lg-ring"/></svg>${escapeHtml(getCleanMemberName(coord).includes('总控') ? getCleanMemberName(coord) : `${getCleanMemberName(coord)}（总控）`)}</span>
      <span class="legend-item"><span class="lg-bcast">@all N</span>广播统计</span>
    </div>
  `;
}

function renderGraph(
  snapshot: SwarmSnapshot,
  state: UiViewState,
  memberMap: Map<string, SwarmMember>
): string {
  const isEmpty = !state.demoMode && isSnapshotEmpty(snapshot);
  if (isEmpty) {
    return `<div class="o2">${renderOnboardingEmpty(state)}</div>`;
  }

  const frame = buildGraphFrame(snapshot, state);
  const totalFeed = frame.chronoFeed.length;
  const shownUpto = frame.upto;
  const pct = totalFeed > 0 ? Math.round((shownUpto / totalFeed) * 100) : 100;

  const replaySelectsHtml = `
    <span class="select sm">
      <select data-action="replay-timing" aria-label="回放间隔">
        <option value="even" ${state.replayTiming === 'even' ? 'selected' : ''}>均匀间隔</option>
        <option value="real" ${state.replayTiming === 'real' ? 'selected' : ''}>真实间隔</option>
      </select>
    </span>
    <span class="select sm">
      <select data-action="replay-speed" aria-label="回放倍速">
        ${[0.5, 1, 2, 4]
          .map((spd) => `<option value="${spd}" ${state.replaySpeed === spd ? 'selected' : ''}>${spd}×</option>`)
          .join('')}
      </select>
    </span>
  `;

  // 严格复刻原生 Swarm 回放与控制栏（不含导出 GIF）
  const playerBar = `
    <div class="player">
      <div class="player-row">
        <div class="btn-group" role="group" aria-label="回放控制">
          <button type="button" class="icon-btn" data-action="replay-start" title="回到起点" aria-label="回到起点" ${totalFeed === 0 || (frame.replaying && shownUpto === 0) ? 'disabled' : ''}>
            <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.5v9"/><path class="fill" d="M12.5 3.8v8.4a.4.4 0 0 1-.62.33L6.3 8.33a.4.4 0 0 1 0-.66l5.58-4.2a.4.4 0 0 1 .62.33z"/></svg>
          </button>
          <button type="button" class="icon-btn" data-action="replay-back" title="上一步" aria-label="上一步" ${totalFeed === 0 || shownUpto <= 0 ? 'disabled' : ''}>
            <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>
          </button>
          <button type="button" class="icon-btn play" data-action="replay-play" title="${state.replayPlaying ? '暂停回放' : '播放回放'}" aria-label="${state.replayPlaying ? '暂停回放' : '播放回放'}" ${totalFeed === 0 ? 'disabled' : ''}>
            ${
              state.replayPlaying
                ? '<svg class="icon" width="14" height="14" viewBox="0 0 16 16"><path d="M5.5 3.5v9M10.5 3.5v9"/></svg>'
                : '<svg class="icon" width="14" height="14" viewBox="0 0 16 16"><path class="fill" d="M4.5 3.5v9l8-4.5z"/></svg>'
            }
          </button>
          <button type="button" class="icon-btn" data-action="replay-fwd" title="下一步" aria-label="下一步" ${!frame.replaying || shownUpto >= totalFeed ? 'disabled' : ''}>
            <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>
          </button>
        </div>
        <input type="range" class="slider" min="0" max="${totalFeed}" value="${shownUpto}" style="--pct:${pct}%" data-action="replay-seek" aria-label="回放进度" ${totalFeed === 0 ? 'disabled' : ''}>
        <button type="button" class="pill-btn ${!frame.replaying ? 'on' : ''}" data-action="replay-live" aria-pressed="${!frame.replaying}" title="切回实时跟随">
          <span class="live-dot" aria-hidden="true"></span>实时
        </button>
      </div>

      <div class="player-row sub">
        <span class="replay-label">
          ${
            frame.replaying
              ? `历史快照 · <b>${shownUpto} / ${totalFeed}</b>${frame.currentFeed ? ` · #${shownUpto} · ${escapeHtml(formatTime(frame.currentFeed.at))}` : ''}`
              : `<b>${totalFeed} 条动态</b>`
          }
        </span>
      </div>

      ${
        state.graphView === 'park'
          ? `<div class="player-row sub">
              <div class="segmented" role="group" aria-label="关系图子视图">
                <button type="button" class="gview-btn on" data-action="switch-gview" data-gview="park" aria-pressed="true">小狗乐园</button>
                <button type="button" class="gview-btn" data-action="switch-gview" data-gview="mentions" aria-pressed="false">提及视图</button>
              </div>
              ${replaySelectsHtml}
            </div>`
          : `<div class="player-row sub">
              <div class="segmented" role="group" aria-label="关系图子视图">
                <button type="button" class="gview-btn" data-action="switch-gview" data-gview="park" aria-pressed="false">小狗乐园</button>
                <button type="button" class="gview-btn on" data-action="switch-gview" data-gview="mentions" aria-pressed="true">提及视图</button>
              </div>
              <label class="switch" title="隐藏当前待命成员">
                <input type="checkbox" data-action="toggle-graph-hide-inactive" ${state.graphHideInactive ? 'checked' : ''}>
                <span class="switch-track" aria-hidden="true"></span>
                <span>隐藏不活跃成员</span>
              </label>
            </div>

            <div class="player-row sub">
              <label class="switch" title="将 @all 广播展开为连线">
                <input type="checkbox" data-action="toggle-graph-expand-all" ${state.graphExpandAll ? 'checked' : ''}>
                <span class="switch-track" aria-hidden="true"></span>
                <span>展开全部</span>
              </label>
              ${replaySelectsHtml}
            </div>`
      }
    </div>
  `;

  const replayCaption = frame.currentFeed
    ? `<div class="replay-caption" aria-live="polite">
        <div class="msg-head">
          <span class="msg-who">
            <span class="msg-author">@${escapeHtml(resolveMemberName(frame.currentFeed.from, memberMap))}</span>
            <span class="msg-to">→ @${escapeHtml(resolveMemberName(frame.currentFeed.to, memberMap))}</span>
            <span class="badge ${formatFeedType(frame.currentFeed.type).cls}">${escapeHtml(formatFeedType(frame.currentFeed.type).label)}</span>
          </span>
          <span class="ts">${escapeHtml(formatTime(frame.currentFeed.at))}</span>
        </div>
        <div class="msg-body">${escapeHtml(frame.currentFeed.summary || '—')}</div>
      </div>`
    : '';

  const selectedMember = state.selectedNodeId ? memberMap.get(state.selectedNodeId) || null : null;
  const relatedTasks = selectedMember
    ? selectedMember.id === 'coordinator'
      ? snapshot.tasks
      : snapshot.tasks.filter((t) => t.memberId === selectedMember.id)
    : [];
  const relatedFeed = selectedMember
    ? frame.chronoFeed.slice(0, shownUpto).filter((f) => f.from === selectedMember.id || f.to === selectedMember.id).reverse()
    : [];

  return `
    <div class="o2">
      ${playerBar}

      ${
        state.graphView === 'park'
          ? renderParkGraph(snapshot, state, memberMap, frame)
          : renderMentionsGraph(snapshot, state, frame)
      }

      ${replayCaption}

      <section class="hv-card" aria-live="polite">
        ${
          !selectedMember
            ? `<p class="hv-re">点击上方任意小狗或胶囊节点，即可高亮相关连线并查看职能、模型、关联任务与消息流水。</p>`
            : `
              <div class="hv-ch">
                ${dogTileMarkup(selectedMember, 'sm', normalizeDogState(frame.statusByMember.get(selectedMember.id) || selectedMember.status))}
                <div class="hv-cht">
                  <b>${escapeHtml(getCleanMemberName(selectedMember))}</b>
                  <span>${escapeHtml(selectedMember.role || '协作节点')} · ${escapeHtml(formatHarnessLabel(selectedMember.harness))} · ${escapeHtml(selectedMember.model)}</span>
                </div>
                <span class="hv-cc">调用 ${selectedMember.calls} 次 · ${escapeHtml(formatTime(selectedMember.lastActiveAt))}</span>
                <button type="button" class="icon-btn" data-action="clear-node" title="关闭详情" aria-label="关闭详情">✕</button>
              </div>
              <div class="hv-detail-grid">
                <div>
                  <h4 class="hv-subh">关联任务 (${relatedTasks.length})</h4>
                  ${
                    relatedTasks.length === 0
                      ? '<p class="hv-re">暂无关联任务。</p>'
                      : `<ul class="hv-rows-list">
                          ${relatedTasks
                            .map(
                              (t) => `
                            <li class="hv-task-li">
                              <span class="o2-ti ${getTaskIndicatorClass(t.state)}">${normalizeTaskState(t.state) === 'done' ? '✓' : ''}</span>
                              <div class="hv-rb">
                                <span class="hv-rh"><b>${escapeHtml(t.title)}</b><i>${escapeHtml(formatTaskStateLabel(t.state))} · ${escapeHtml(formatDuration(t.durationMs, t.startedAt, t.state))}</i></span>
                                <span class="hv-rl">${escapeHtml(t.summary || '—')}</span>
                              </div>
                            </li>`
                            )
                            .join('')}
                        </ul>`
                  }
                </div>
                <div>
                  <h4 class="hv-subh">消息流水 (${relatedFeed.length})</h4>
                  ${
                    relatedFeed.length === 0
                      ? '<p class="hv-re">暂无往来消息。</p>'
                      : `<ul class="hv-rows-list">
                          ${relatedFeed
                            .slice(0, 12)
                            .map((f) => {
                              const ft = formatFeedType(f.type);
                              return `
                                <li class="hv-task-li">
                                  <span class="badge ${ft.cls}">${escapeHtml(ft.label)}</span>
                                  <div class="hv-rb">
                                    <span class="hv-rh"><b>@${escapeHtml(resolveMemberName(f.from, memberMap))} → @${escapeHtml(resolveMemberName(f.to, memberMap))}</b><i>${escapeHtml(formatTime(f.at))}</i></span>
                                    <span class="hv-rl">${escapeHtml(f.summary || '—')}</span>
                                  </div>
                                </li>
                              `;
                            })
                            .join('')}
                        </ul>`
                  }
                </div>
              </div>
            `
        }
      </section>
    </div>
  `;
}

export function renderApp(snapshot: SwarmSnapshot, state: UiViewState): string {
  const memberMap = new Map<string, SwarmMember>();
  for (const m of snapshot.members) {
    memberMap.set(m.id, m);
  }

  let bodyHtml: string;
  if (state.isSwitchingProject && !state.demoMode) {
    bodyHtml = `<p class="o2-none" role="status">${state.isRefreshing || state.isMutating ? '正在切换项目…' : '所选项目尚未同步。'}</p>`;
  } else {
    switch (state.activeTab) {
      case 'board':
        bodyHtml = renderBoard(snapshot, state, memberMap);
        break;
      case 'roster':
        bodyHtml = renderRoster(snapshot, state);
        break;
      case 'graph':
        bodyHtml = renderGraph(snapshot, state, memberMap);
        break;
      default:
        bodyHtml = renderOverview(snapshot, state, memberMap);
    }
  }

  return `
    <div class="pane embedded">
      ${renderHeader(snapshot, state)}
      <main class="main" id="main-pane">${bodyHtml}</main>
    </div>
  `;
}
