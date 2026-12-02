import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { createDemoSnapshot } from './demo-data';
import { paintDogSprites, snapDogs } from './pixel-dogs';
import { SwarmSnapshot, TabId, isRecord, normalizeSnapshot } from './types';
import { normalizeTaskState } from './utils';
import { GraphSubView, UiViewState, getChronoFeed, getWorkingMembers, renderApp } from './views';

const AUTO_REFRESH_INTERVAL_MS = 1500;
const TOOL_CALL_TIMEOUT_MS = 12000;
const app = new App({ name: 'Magpie Swarm', version: '2.0.1' }, {});

let backendSnapshot: SwarmSnapshot = normalizeSnapshot({});
let lastBackendSignature = '';
let demoSnapshot: SwarmSnapshot = createDemoSnapshot();
let replaySnapshot: SwarmSnapshot | null = null;
let hasReceivedResult = false;
let requestSeq = 0;
let hostInputSeq: number | null = null;
let refreshRequest: AbortController | null = null;
let mutationRequest: AbortController | null = null;
let refreshQueued = false;
let disposed = false;
const windowEvents = new AbortController();
let pollTimer: number | null = null;
let noteTimer: number | null = null;
let replayTimer: number | null = null;
let snapQueued = false;
let resizeObserver: ResizeObserver | null = null;
let draggedDuringPan = false;

function measureAvailableWidth(): number {
  if (typeof window === 'undefined') return 380;
  const hvView = document.getElementById('hv-view');
  if (hvView && hvView.clientWidth > 0) {
    return Math.max(300, Math.min(728, Math.floor(hvView.clientWidth)));
  }
  const mainPane = document.getElementById('main-pane');
  if (mainPane && mainPane.clientWidth > 0) {
    const cs = window.getComputedStyle(mainPane);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const inner = Math.floor(mainPane.clientWidth - pad - 4);
    return Math.max(300, Math.min(728, inner));
  }
  const root = document.getElementById('app');
  const raw = root && root.clientWidth > 0 ? root.clientWidth - 36 : window.innerWidth - 36;
  return Math.max(300, Math.min(728, Math.floor(raw)));
}

const uiState: UiViewState = {
  activeTab: 'overview',
  graphView: 'park',
  autoRefresh: true,
  demoMode: false,
  connected: false,
  isStandalone: typeof window !== 'undefined' && window.parent === window,
  isRefreshing: false,
  isMutating: false,
  isSwitchingProject: false,
  confirmation: null,
  statusNote: '',
  manualCopyMemberId: null,
  errorMessage: '',
  expandedFeedIds: new Set<string>(),
  expandedMemberIds: new Set<string>(),
  inspectMemberId: null,
  memberStepsOpen: true,
  memberHistoryOpen: false,
  expandedToolKeys: new Set<string>(),
  expandedTaskPrompt: false,
  threadOpenOverrides: new Map<string, boolean>(),
  threadsSectionOpen: true,
  runningExpanded: true,
  progressExpanded: false,
  selectedNodeId: null,
  overviewMemberFilter: null,
  boardFiltersOpen: false,
  boardFromFilter: '',
  boardToFilter: '',
  boardChipFilter: '',
  boardFollowLatest: true,
  boardQuery: '',
  rosterQuery: '',
  rosterRetiredOpen: false,
  selectedProjectKey: null,
  containerWidth: measureAvailableWidth(),
  graphZoom: 1,
  graphHideInactive: false,
  graphExpandAll: false,
  replayIdx: null,
  replayPlaying: false,
  replayTiming: 'even',
  replaySpeed: 1,
};

function setStatusNote(text: string, autoHideMs = 2500): void {
  uiState.statusNote = text;
  if (noteTimer !== null) {
    window.clearTimeout(noteTimer);
    noteTimer = null;
  }
  if (text && autoHideMs > 0) {
    noteTimer = window.setTimeout(() => {
      noteTimer = null;
      uiState.statusNote = '';
      render();
    }, autoHideMs);
  }
}

function getActiveSnapshot(): SwarmSnapshot {
  return replaySnapshot ?? (uiState.demoMode ? demoSnapshot : backendSnapshot);
}

function invalidateRefresh(): void {
  requestSeq++;
  refreshRequest?.abort();
  refreshRequest = null;
  uiState.isRefreshing = false;
}

function beginReplay(): void {
  if (replaySnapshot) return;
  const snapshot = getActiveSnapshot();
  replaySnapshot = { ...snapshot, feed: getChronoFeed(snapshot.feed) };
  uiState.confirmation = null;
  invalidateRefresh();
  stopPolling();
}

function endReplay(): void {
  stopReplayPlayback();
  replaySnapshot = null;
  uiState.replayIdx = null;
}

function stopReplayPlayback(): void {
  uiState.replayPlaying = false;
  if (replayTimer !== null) {
    window.clearTimeout(replayTimer);
    replayTimer = null;
  }
}

function resetTransientFilters(clearExpanded: boolean): void {
  endReplay();
  uiState.confirmation = null;
  uiState.manualCopyMemberId = null;
  uiState.selectedNodeId = null;
  uiState.overviewMemberFilter = null;
  uiState.boardChipFilter = '';
  uiState.inspectMemberId = null;
  uiState.memberStepsOpen = true;
  uiState.memberHistoryOpen = false;
  uiState.expandedToolKeys.clear();
  uiState.expandedTaskPrompt = false;
  if (clearExpanded) {
    uiState.expandedFeedIds.clear();
    uiState.expandedMemberIds.clear();
    uiState.threadOpenOverrides.clear();
    uiState.boardFromFilter = '';
    uiState.boardToFilter = '';
  }
}

function computeReplayDelay(idx: number): number {
  const feed = getActiveSnapshot().feed;
  const speed = uiState.replaySpeed || 1;
  if (uiState.replayTiming === 'even' || idx <= 0 || idx >= feed.length) {
    return Math.max(240, Math.round(1100 / speed));
  }
  const tPrev = Date.parse(feed[idx - 1]?.at || '');
  const tCur = Date.parse(feed[idx]?.at || '');
  if (Number.isNaN(tPrev) || Number.isNaN(tCur)) {
    return Math.max(240, Math.round(1100 / speed));
  }
  const gap = Math.max(0, tCur - tPrev);
  return Math.min(4000, Math.max(250, Math.round(gap / 60 / speed)));
}

function scheduleReplayStep(): void {
  if (replayTimer !== null) {
    window.clearTimeout(replayTimer);
    replayTimer = null;
  }
  if (!uiState.replayPlaying) return;
  const total = getActiveSnapshot().feed.length;
  const current = uiState.replayIdx ?? 0;
  if (current >= total) {
    uiState.replayPlaying = false;
    render();
    return;
  }
  const delay = computeReplayDelay(current);
  replayTimer = window.setTimeout(() => {
    replayTimer = null;
    if (!uiState.replayPlaying) return;
    const next = Math.min(total, (uiState.replayIdx ?? 0) + 1);
    uiState.replayIdx = next;
    if (next === total) uiState.replayPlaying = false;
    render();
    if (uiState.replayPlaying) scheduleReplayStep();
  }, delay);
}

function scrollToBoardTop(): void {
  const feedEl = document.getElementById('feed');
  if (!feedEl) return;
  const first = feedEl.firstElementChild as HTMLElement | null;
  if (first && typeof first.scrollIntoView === 'function') {
    first.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

/**
 * 长消息收起后，若该条消息的顶部已经滚出吸顶栏上方，平滑滚回该条消息顶部，避免视线留在页面底部。
 */
function scrollMessageIntoViewAfterCollapse(msgId: string): void {
  window.requestAnimationFrame(() => {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(msgId)
        : msgId.replace(/"/g, '\\"');
    const el = document.querySelector<HTMLElement>(`article.msg[data-msg-id="${escaped}"]`);
    if (!el) return;
    const header = document.querySelector<HTMLElement>('.header');
    const toolbar = document.querySelector<HTMLElement>('.toolbar');
    const stickyOffset = (header?.offsetHeight || 0) + (toolbar?.offsetHeight || 0) + 10;
    const rect = el.getBoundingClientRect();
    if (rect.top < stickyOffset || rect.top > window.innerHeight - 60) {
      const targetTop = Math.max(0, window.scrollY + rect.top - stickyOffset);
      window.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  });
}

function render(): void {
  const root = document.getElementById('app');
  if (!root || disposed) return;

  const active = document.activeElement;
  const selector = active && root.contains(active) ? getFocusSelector(active) : '';
  const selection = active instanceof HTMLInputElement && active.type === 'search'
    ? [active.selectionStart, active.selectionEnd] as const : null;
  const stepScroll = new Map(
    Array.from(root.querySelectorAll<HTMLElement>('.o2-md-steps.scrollable'))
      .map((list) => [list.dataset.memberId, list.scrollTop] as const)
  );
  const graphViewport = root.querySelector('#hv-view');
  const graphScroll = graphViewport ? [graphViewport.scrollLeft, graphViewport.scrollTop] as const : null;
  const hadMemberSession = Boolean(root.querySelector('.o2-cs-page'));
  const prevPageScrollY = typeof window !== 'undefined' ? window.scrollY : 0;

  uiState.containerWidth = measureAvailableWidth();
  root.innerHTML = renderApp(getActiveSnapshot(), uiState);
  paintDogSprites(root);

  root.querySelectorAll<SVGAnimateMotionElement>('.dot-anim').forEach((anim) => {
    if (typeof anim.beginElement === 'function') {
      try {
        anim.beginElement();
      } catch {
        // 忽略未挂载动画报错
      }
    }
  });

  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => { if (!disposed) snapDogs(root); });
  }

  root.querySelectorAll<HTMLElement>('.o2-md-steps.scrollable').forEach((list) => {
    list.scrollTop = stepScroll.get(list.dataset.memberId) ?? 0;
  });
  if (graphScroll) root.querySelector('#hv-view')?.scrollTo(...graphScroll);
  if (hadMemberSession && root.querySelector('.o2-cs-page') && typeof window !== 'undefined') {
    window.scrollTo({ top: prevPageScrollY });
  }
  const nextFocus = selector ? root.querySelector<HTMLElement | SVGElement>(selector) : null;
  nextFocus?.focus({ preventScroll: true });
  if (nextFocus instanceof HTMLInputElement && selection) nextFocus.setSelectionRange(...selection);
}

function getFocusSelector(element: Element): string {
  if (element.id) return `#${CSS.escape(element.id)}`;
  const attrs = Array.from(element.attributes).filter(({ name }) => name.startsWith('data-') && name !== 'data-command');
  if (!attrs.length) return '';
  return CSS.escape(element.localName) + attrs.map(({ name, value }) => `[${name}="${CSS.escape(value)}"]`).join('');
}

function applyHostContext(ctx: ReturnType<App['getHostContext']>): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

type ToolResult = Awaited<ReturnType<App['callServerTool']>>;
type StateAction = 'refresh' | 'clear' | 'archive_errors' | 'cancel_task';

function getToolText(result: ToolResult): string {
  return result.content?.map((item) => item.type === 'text' ? item.text : '').filter(Boolean).join('\n') || '';
}

function getResultSnapshot(result: ToolResult): SwarmSnapshot | null {
  const data = result.structuredContent;
  if (!isRecord(data)) return null;
  const raw = data.snapshot ?? data;
  if (!isRecord(raw) || !Array.isArray(raw.members) || !Array.isArray(raw.tasks) || !Array.isArray(raw.feed)) return null;
  return normalizeSnapshot(raw);
}

function applySnapshot(snapshot: SwarmSnapshot, projectKey: string | null): boolean {
  if (projectKey && snapshot.currentProject?.key !== projectKey) {
    throw new Error('返回的项目与当前选择不一致，请重试。');
  }
  const signature = JSON.stringify(snapshot);
  const changed = signature !== lastBackendSignature || uiState.isSwitchingProject || Boolean(uiState.errorMessage);
  backendSnapshot = snapshot;
  lastBackendSignature = signature;
  hasReceivedResult = true;
  uiState.isSwitchingProject = false;
  uiState.errorMessage = '';
  return changed;
}

function getPauseReceipt(result: ToolResult, before: SwarmSnapshot, after: SwarmSnapshot, memberId?: string): string {
  const text = getToolText(result);
  const data = result.structuredContent;
  const cancel = isRecord(data?.cancelResult) ? data.cancelResult : data;
  const confirmed = cancel?.cancelledCount ?? cancel?.cancelled_count;
  const alreadyFinished = cancel?.alreadyFinishedCount ?? cancel?.already_finished_count;
  const unconfirmed = cancel?.unconfirmedCount ?? cancel?.unconfirmed_count;
  const unconfirmedBoard = cancel?.unconfirmedBoardCount;
  const boardPaused = cancel?.boardPausedCount;
  const hasUnconfirmedStatus = cancel?.status === 'unconfirmed' || cancel?.unconfirmed === true
    || (Array.isArray(cancel?.tasks) && cancel.tasks.some((task) =>
      isRecord(task) && (task.status === 'unconfirmed' || task.termination_unconfirmed === true)
    ));
  const noMatch = '未找到运行中任务（可能已结束）';
  const pendingExit = '已发送终止信号，部分进程尚未确认退出';
  const finishedNote = (count: number) => `${count > 1 ? `${count} 个` : ''}任务已先一步完成（无需暂停）`;
  const receipt: string[] = [];
  if (typeof confirmed === 'number' && confirmed > 0) receipt.push(`已暂停 ${confirmed} 个后台任务`);
  if (typeof alreadyFinished === 'number' && alreadyFinished > 0) receipt.push(finishedNote(alreadyFinished));
  if (typeof unconfirmed === 'number' && unconfirmed > 0) receipt.push(`${pendingExit}（${unconfirmed} 个任务）`);
  else if (hasUnconfirmedStatus || /未确认退出\s*[1-9]/.test(text)) receipt.push(pendingExit);
  if (typeof unconfirmedBoard === 'number' && unconfirmedBoard > 0) receipt.push(`${unconfirmedBoard} 条看板任务未确认可暂停`);
  if (typeof boardPaused === 'number' && boardPaused > 0) {
    if (!receipt.length && confirmed === 0) receipt.push(noMatch);
    receipt.push(`${boardPaused} 条看板记录已标为暂停`);
  }
  if (receipt.length) return receipt.join(' · ');
  if (/无法确认|未能终止|取消失败/.test(text)) return '未能确认后台任务已停止，请查看最新状态。';

  const isTarget = (id: string) => memberId ? id === memberId : id !== 'coordinator';
  const runningBefore = new Set(before.tasks.filter((t) => isTarget(t.memberId) && normalizeTaskState(t.state) === 'working').map((t) => t.id));
  const changedTasks = after.tasks.filter((t) => runningBefore.has(t.id));
  const finished = changedTasks.filter((t) => normalizeTaskState(t.state) === 'done').length;
  if (finished > 0) return finishedNote(finished);
  if (confirmed === 0 || /未找到[^\n]*(?:运行中|后台|匹配)|(?:没有|无)[^\n]*匹配[^\n]*运行|没有(?:正在)?运行中的?(?:后台)?任务/.test(text)) return noMatch;
  const paused = changedTasks.filter((t) => normalizeTaskState(t.state) === 'paused').length;
  const stillWorking = after.tasks.some((t) => isTarget(t.memberId) && normalizeTaskState(t.state) === 'working')
    || getWorkingMembers(after).some((m) => isTarget(m.id));
  if (paused) return `看板显示 ${paused} 个任务已暂停，后端未确认进程退出。`;
  return stillWorking ? '任务仍显示运行中，后端未确认暂停。' : noMatch;
}

function canMutate(): boolean {
  return uiState.connected && !uiState.isMutating && !uiState.isSwitchingProject && !uiState.demoMode && !replaySnapshot
    && Boolean(backendSnapshot.currentProject?.key);
}

async function callSwarmState(
  action: StateAction,
  options: { silent?: boolean; extraArgs?: Record<string, string | boolean> } = {}
): Promise<void> {
  if (disposed || replaySnapshot) return;
  if (!uiState.connected) {
    if (!options.silent) {
      uiState.errorMessage = '当前处于独立预览模式，未连接到 MCP 宿主服务。';
      render();
    }
    return;
  }

  const refreshing = action === 'refresh';
  if (refreshing && (uiState.isRefreshing || uiState.isMutating)) return;
  if (!refreshing && !canMutate()) return;
  if (!refreshing) invalidateRefresh();

  const seq = ++requestSeq;
  const request = new AbortController();
  const before = backendSnapshot;
  const projectKey = uiState.selectedProjectKey || before.currentProject?.key || null;
  if (refreshing) {
    refreshRequest = request;
    uiState.isRefreshing = true;
  } else {
    mutationRequest = request;
    uiState.isMutating = true;
  }
  const previousError = uiState.errorMessage;
  let shouldRender = !options.silent;
  let followLatest = false;
  if (shouldRender) render();

  try {
    const result = await app.callServerTool({
      name: 'magpie_swarm_state',
      arguments: { action, ...(projectKey ? { project_key: projectKey } : {}), ...options.extraArgs },
    }, { signal: request.signal, timeout: TOOL_CALL_TIMEOUT_MS });

    if (seq !== requestSeq || disposed) return;
    if (result.isError) throw new Error(getToolText(result) || '状态请求失败。');
    const next = getResultSnapshot(result);
    if (!next) throw new Error('服务未返回有效的项目快照。');
    shouldRender = applySnapshot(next, projectKey) || shouldRender;
    followLatest = before.currentProject?.key === next.currentProject?.key
      && Boolean(next.feed[0] && next.feed[0].id !== before.feed[0]?.id);
    if (action === 'clear') {
      resetTransientFilters(true);
      setStatusNote('已清空记录');
    } else if (action === 'archive_errors') {
      setStatusNote('已归档历史异常', 1800);
    } else if (action === 'cancel_task') {
      const memberId = options.extraArgs?.member_id;
      setStatusNote(getPauseReceipt(result, before, next, typeof memberId === 'string' ? memberId : undefined), 6000);
    } else if (!options.silent) {
      uiState.demoMode = false;
      setStatusNote('已同步最新状态', 1800);
    }
  } catch (err) {
    if (seq !== requestSeq || disposed) return;
    uiState.errorMessage = err instanceof Error ? err.message : '状态请求失败。';
    shouldRender = shouldRender || previousError !== uiState.errorMessage;
  } finally {
    if (refreshRequest === request) {
      refreshRequest = null;
      uiState.isRefreshing = false;
    }
    if (mutationRequest === request) {
      mutationRequest = null;
      uiState.isMutating = false;
    }
    if (!disposed && refreshQueued && !uiState.isMutating) {
      refreshQueued = false;
      void callSwarmState('refresh');
    } else if (!disposed && seq === requestSeq && shouldRender) {
      render();
      if (followLatest && uiState.activeTab === 'board' && uiState.boardFollowLatest && window.scrollY < 80) scrollToBoardTop();
    }
  }
}

function stopPolling(): void {
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = null;
}

function startPolling(immediate = false): void {
  if (disposed || !uiState.connected || !uiState.autoRefresh || uiState.demoMode || replaySnapshot) return;
  if (pollTimer === null) {
    pollTimer = window.setInterval(() => void callSwarmState('refresh', { silent: true }), AUTO_REFRESH_INTERVAL_MS);
  }
  if (immediate) void callSwarmState('refresh', { silent: true });
}

function setupResizeObserver(root: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') return;
  if (resizeObserver) resizeObserver.disconnect();
  resizeObserver = new ResizeObserver(() => {
    const nextW = measureAvailableWidth();
    if (Math.abs(nextW - uiState.containerWidth) >= 4) {
      uiState.containerWidth = nextW;
      if (uiState.activeTab === 'graph') {
        render();
      }
    }
  });
  resizeObserver.observe(root);
}

function updateZoom(nextZoom: number): void {
  const clamped = Math.max(1, Math.min(2.4, Number(nextZoom.toFixed(2))));
  if (clamped === uiState.graphZoom) return;
  uiState.graphZoom = clamped;
  render();
}

function openConfirmation(action: 'clear' | 'pause-all'): void {
  if (!canMutate()) return;
  uiState.confirmation = action;
  render();
  document.querySelector<HTMLElement>('[data-action="dismiss-confirmation"]')?.focus({ preventScroll: true });
}

function dismissConfirmation(): void {
  const action = uiState.confirmation;
  if (!action) return;
  uiState.confirmation = null;
  render();
  document.querySelector<HTMLElement>(`[data-action="${action}"]`)?.focus({ preventScroll: true });
}

async function copyResumeCommand(button: HTMLElement): Promise<void> {
  const { command, memberId } = button.dataset;
  if (!command || !memberId) return;
  const projectKey = backendSnapshot.currentProject?.key;
  let copied = false;
  try {
    await navigator.clipboard.writeText(command);
    copied = true;
  } catch {
    if (disposed || projectKey !== backendSnapshot.currentProject?.key) return;
    // 某些 MCP 宿主会禁用 iframe 的 Clipboard API。
    const input = document.createElement('textarea');
    input.className = 'clipboard-fallback';
    input.value = command;
    document.body.append(input);
    input.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      // 展开可手动复制的命令。
    } finally {
      input.remove();
      button.focus({ preventScroll: true });
    }
  }
  if (disposed || uiState.isSwitchingProject || projectKey !== backendSnapshot.currentProject?.key) return;
  uiState.manualCopyMemberId = copied ? null : memberId;
  setStatusNote(copied ? '已复制续跑命令' : '请选择并手动复制续跑命令。', 4500);
  render();
  if (!copied) {
    const input = document.querySelector<HTMLTextAreaElement>('.resume-command');
    input?.focus({ preventScroll: true });
    input?.select();
  }
}

function bindEvents(): void {
  const root = document.getElementById('app');
  if (!root) return;

  setupResizeObserver(root);

  root.addEventListener('click', (event) => {
    if (disposed) return;
    if (draggedDuringPan) {
      draggedDuringPan = false;
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!target) return;

    const tabBtn = target.closest<HTMLElement>('[data-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.tab as TabId | undefined;
      if (nextTab === 'roster' && uiState.activeTab === 'roster' && uiState.inspectMemberId) {
        uiState.inspectMemberId = null;
        uiState.manualCopyMemberId = null;
        render();
        return;
      }
      if (nextTab && nextTab !== uiState.activeTab) {
        uiState.activeTab = nextTab;
        uiState.confirmation = null;
        if (nextTab !== 'graph' && replaySnapshot) {
          endReplay();
          startPolling(true);
        }
        render();
        if (nextTab === 'graph') {
          // 切换到关系图后以实际可见容器重测一次宽度，确保 Fit-to-View 精确贴合
          const measured = measureAvailableWidth();
          if (Math.abs(measured - uiState.containerWidth) >= 2) {
            uiState.containerWidth = measured;
            render();
          }
        }
      }
      return;
    }

    const actionEl = target.closest<HTMLElement | SVGElement>('[data-action]');
    if (actionEl) runAction(actionEl);
  });

  function runAction(actionEl: HTMLElement | SVGElement): void {
    const action = actionEl.dataset.action;
    switch (action) {
      case 'toggle-autorefresh-btn':
        if (replaySnapshot) {
          endReplay();
          uiState.autoRefresh = true;
        } else {
          uiState.autoRefresh = !uiState.autoRefresh;
        }
        if (uiState.autoRefresh) startPolling(true);
        else stopPolling();
        setStatusNote(uiState.autoRefresh ? '面板自动刷新已开启' : '面板自动刷新已关闭', 1800);
        render();
        break;
      case 'toggle-roster-retired':
        uiState.rosterRetiredOpen = !uiState.rosterRetiredOpen;
        render();
        break;
      case 'archive-errors':
        void callSwarmState('archive_errors');
        break;
      case 'pause-member': {
        const memberId = actionEl.dataset.memberId;
        if (memberId) {
          uiState.confirmation = null;
          void callSwarmState('cancel_task', { extraArgs: { member_id: memberId } });
        }
        break;
      }
      case 'copy-resume':
        if (actionEl instanceof HTMLElement) void copyResumeCommand(actionEl);
        break;
      case 'pause-all':
      case 'clear':
        openConfirmation(action);
        break;
      case 'dismiss-confirmation':
        dismissConfirmation();
        break;
      case 'confirm-mutation': {
        const confirmed = uiState.confirmation;
        if (!confirmed || !canMutate()) break;
        uiState.confirmation = null;
        if (confirmed === 'clear') void callSwarmState('clear');
        else if (getWorkingMembers(backendSnapshot).length) void callSwarmState('cancel_task', { extraArgs: { all: true } });
        else {
          setStatusNote('未找到运行中任务（可能已结束）');
          render();
        }
        break;
      }
      case 'refresh':
        void callSwarmState('refresh');
        break;
      case 'dismiss-error':
        uiState.errorMessage = '';
        render();
        break;
      case 'toggle-demo':
        if (uiState.isMutating) break;
        resetTransientFilters(false);
        uiState.graphZoom = 1;
        uiState.demoMode = !uiState.demoMode;
        if (uiState.demoMode) {
          stopPolling();
          invalidateRefresh();
          demoSnapshot = createDemoSnapshot();
          uiState.errorMessage = '';
          setStatusNote('已切换至示例布局', 2000);
        } else {
          startPolling(true);
          setStatusNote('已退出示例布局', 1800);
        }
        render();
        break;
      case 'toggle-running':
        uiState.runningExpanded = !uiState.runningExpanded;
        render();
        break;
      case 'toggle-progress':
        uiState.progressExpanded = !uiState.progressExpanded;
        render();
        break;
      case 'toggle-threads-section':
        uiState.threadsSectionOpen = !uiState.threadsSectionOpen;
        render();
        break;
      case 'toggle-thread': {
        const threadId = actionEl.dataset.threadId;
        if (threadId) {
          const wasOpen = actionEl.getAttribute('aria-expanded') === 'true';
          uiState.threadOpenOverrides.set(threadId, !wasOpen);
          render();
        }
        break;
      }
      case 'filter-overview-member': {
        const memberId = actionEl.dataset.memberId || '';
        uiState.overviewMemberFilter =
          memberId && uiState.overviewMemberFilter !== memberId ? memberId : null;
        render();
        break;
      }
      case 'jump-task': {
        const taskId = actionEl.dataset.taskId;
        uiState.activeTab = 'board';
        uiState.confirmation = null;
        uiState.boardFromFilter = '';
        uiState.boardToFilter = '';
        uiState.boardChipFilter = '';
        uiState.boardQuery = '';
        if (taskId) {
          uiState.expandedFeedIds.add(taskId);
        }
        render();
        break;
      }
      case 'toggle-board-filters':
        uiState.boardFiltersOpen = !uiState.boardFiltersOpen;
        render();
        break;
      case 'board-chip': {
        const memberId = actionEl.dataset.memberId || '';
        uiState.boardChipFilter = uiState.boardChipFilter === memberId ? '' : memberId;
        render();
        break;
      }
      case 'reset-board-filters':
        uiState.boardFromFilter = '';
        uiState.boardToFilter = '';
        uiState.boardChipFilter = '';
        uiState.boardQuery = '';
        render();
        break;
      case 'toggle-feed-expand': {
        // 拖拽选中文字时不误触折叠/展开
        const sel = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '';
        if (sel && sel.length > 0 && document.activeElement !== actionEl) break;
        const msgId = actionEl.dataset.msgId;
        if (msgId) {
          const wasExpanded = uiState.expandedFeedIds.has(msgId);
          if (wasExpanded) {
            uiState.expandedFeedIds.delete(msgId);
          } else {
            uiState.expandedFeedIds.add(msgId);
          }
          render();
          if (wasExpanded) {
            scrollMessageIntoViewAfterCollapse(msgId);
          }
        }
        break;
      }
      case 'jump-latest':
        scrollToBoardTop();
        break;
      case 'switch-gview': {
        const gview = actionEl.dataset.gview as GraphSubView | undefined;
        if (gview && gview !== uiState.graphView) {
          uiState.graphView = gview;
          uiState.graphZoom = 1;
          render();
        }
        break;
      }
      case 'graph-zoom': {
        const mode = actionEl.dataset.zoom;
        if (mode === 'fit') updateZoom(1);
        else if (mode === 'in') updateZoom(uiState.graphZoom * 1.35);
        else if (mode === 'out') updateZoom(uiState.graphZoom / 1.35);
        break;
      }
      case 'select-node': {
        const nodeId = actionEl.dataset.nodeId || null;
        uiState.selectedNodeId = uiState.selectedNodeId === nodeId ? null : nodeId;
        render();
        break;
      }
      case 'clear-node':
        if (uiState.selectedNodeId !== null) {
          uiState.selectedNodeId = null;
          render();
        }
        break;
      case 'open-member-session': {
        const memberId = actionEl.dataset.memberId;
        if (memberId) {
          uiState.inspectMemberId = memberId;
          uiState.memberStepsOpen = true;
          uiState.memberHistoryOpen = false;
          uiState.expandedTaskPrompt = false;
          uiState.expandedToolKeys.clear();
          uiState.manualCopyMemberId = null;
          render();
          if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
        }
        break;
      }
      case 'close-member-session':
        if (uiState.inspectMemberId !== null) {
          uiState.inspectMemberId = null;
          uiState.manualCopyMemberId = null;
          render();
        }
        break;
      case 'toggle-member-steps':
        uiState.memberStepsOpen = !uiState.memberStepsOpen;
        render();
        break;
      case 'toggle-member-history':
        uiState.memberHistoryOpen = !uiState.memberHistoryOpen;
        render();
        break;
      case 'toggle-task-prompt':
        uiState.expandedTaskPrompt = !uiState.expandedTaskPrompt;
        render();
        break;
      case 'toggle-tool-group': {
        const toolKey = actionEl.dataset.toolKey;
        if (toolKey) {
          if (uiState.expandedToolKeys.has(toolKey)) {
            uiState.expandedToolKeys.delete(toolKey);
          } else {
            uiState.expandedToolKeys.add(toolKey);
          }
          render();
        }
        break;
      }
      case 'toggle-member-detail': {
        const memberId = actionEl.dataset.memberId;
        if (memberId) {
          if (uiState.expandedMemberIds.has(memberId)) {
            uiState.expandedMemberIds.delete(memberId);
          } else {
            uiState.expandedMemberIds.add(memberId);
          }
          render();
        }
        break;
      }
      case 'inspect-member-graph': {
        const nodeId = actionEl.dataset.nodeId || null;
        uiState.activeTab = 'graph';
        uiState.confirmation = null;
        uiState.selectedNodeId = nodeId;
        render();
        break;
      }
      case 'replay-start':
        if (uiState.isMutating) break;
        beginReplay();
        stopReplayPlayback();
        uiState.replayIdx = 0;
        render();
        break;
      case 'replay-back': {
        if (uiState.isMutating) break;
        beginReplay();
        stopReplayPlayback();
        const total = getActiveSnapshot().feed.length;
        const cur = uiState.replayIdx ?? total;
        uiState.replayIdx = Math.max(0, cur - 1);
        render();
        break;
      }
      case 'replay-fwd': {
        stopReplayPlayback();
        const total = getActiveSnapshot().feed.length;
        const cur = uiState.replayIdx ?? total;
        uiState.replayIdx = Math.min(total, cur + 1);
        render();
        break;
      }
      case 'replay-play': {
        const total = getActiveSnapshot().feed.length;
        if (total === 0 || uiState.isMutating) break;
        beginReplay();
        if (uiState.replayPlaying) {
          stopReplayPlayback();
          render();
        } else {
          if (uiState.replayIdx === null || uiState.replayIdx >= total) {
            uiState.replayIdx = 0;
          }
          uiState.replayPlaying = true;
          render();
          scheduleReplayStep();
        }
        break;
      }
      case 'replay-live':
        endReplay();
        uiState.autoRefresh = true;
        startPolling(true);
        render();
        break;
      default:
        break;
    }
  }

  root.addEventListener('input', (event) => {
    if (disposed || (event as InputEvent).isComposing) return;
    const target = event.target as HTMLInputElement | null;
    if (!target) return;
    if (target.dataset.action === 'board-search') {
      uiState.boardQuery = target.value;
      render();
    } else if (target.dataset.action === 'roster-search') {
      uiState.rosterQuery = target.value;
      render();
    }
  });

  root.addEventListener('change', (event) => {
    if (disposed) return;
    const target = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!target) return;
    switch (target.dataset.action) {
      case 'select-project': {
        const nextKey = target.value || null;
        if (nextKey !== (uiState.selectedProjectKey || backendSnapshot.currentProject?.key)) {
          uiState.selectedProjectKey = nextKey;
          uiState.isSwitchingProject = true;
          uiState.errorMessage = '';
          setStatusNote('');
          resetTransientFilters(true);
          invalidateRefresh();
          startPolling();
          if (uiState.isMutating) {
            refreshQueued = true;
            render();
          } else {
            void callSwarmState('refresh');
          }
        }
        break;
      }
      case 'board-from':
        uiState.boardFromFilter = target.value;
        render();
        break;
      case 'board-to':
        uiState.boardToFilter = target.value;
        render();
        break;
      case 'toggle-board-follow':
        uiState.boardFollowLatest = Boolean((target as HTMLInputElement).checked);
        render();
        break;
      case 'toggle-graph-hide-inactive':
        uiState.graphHideInactive = Boolean((target as HTMLInputElement).checked);
        render();
        break;
      case 'toggle-graph-expand-all':
        uiState.graphExpandAll = Boolean((target as HTMLInputElement).checked);
        render();
        break;
      case 'replay-seek': {
        if (uiState.isMutating) break;
        const total = getActiveSnapshot().feed.length;
        const next = Number(target.value);
        if (!Number.isFinite(next) || !total || (!replaySnapshot && next >= total)) break;
        beginReplay();
        stopReplayPlayback();
        uiState.replayIdx = Math.max(0, Math.min(total, next));
        render();
        break;
      }
      case 'replay-timing':
        uiState.replayTiming = target.value === 'real' ? 'real' : 'even';
        if (uiState.replayPlaying) scheduleReplayStep();
        render();
        break;
      case 'replay-speed': {
        const spd = Number(target.value);
        uiState.replaySpeed = Number.isFinite(spd) && spd > 0 ? spd : 1;
        if (uiState.replayPlaying) {
          scheduleReplayStep();
        } else {
          render();
        }
        break;
      }
      default:
        break;
    }
  });

  // 放大状态下支持拖拽平移（.hv-view.zoomed）与 Ctrl/Meta + 滚轮缩放
  root.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      const hvView = (event.target as HTMLElement | null)?.closest('#hv-view');
      if (!hvView) return;
      event.preventDefault();
      updateZoom(uiState.graphZoom * Math.exp(-event.deltaY * 0.008));
    },
    { passive: false }
  );

  root.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const hvView = (event.target as HTMLElement | null)?.closest<HTMLElement>('#hv-view.zoomed');
    if (!hvView) return;
    const x0 = event.clientX;
    const y0 = event.clientY;
    const sl = hvView.scrollLeft;
    const st = hvView.scrollTop;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      hvView.classList.add('panning');
      hvView.scrollLeft = sl - dx;
      hvView.scrollTop = st - dy;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      hvView.classList.remove('panning');
      if (moved) {
        draggedDuringPan = true;
        window.setTimeout(() => {
          draggedDuringPan = false;
        }, 0);
      }
    };
    const options = { signal: windowEvents.signal };
    window.addEventListener('pointermove', onMove, options);
    window.addEventListener('pointerup', onUp, options);
    window.addEventListener('pointercancel', onUp, options);
  });

  root.addEventListener('keydown', (event) => {
    if (disposed) return;
    if (event.key === 'Escape') {
      if (uiState.confirmation) {
        event.preventDefault();
        dismissConfirmation();
        return;
      }
      if (uiState.activeTab === 'roster' && uiState.inspectMemberId) {
        event.preventDefault();
        uiState.inspectMemberId = null;
        uiState.manualCopyMemberId = null;
        render();
        return;
      }
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as Element | null;
    const actionEl = target?.closest<HTMLElement | SVGElement>(
      '[data-action="select-node"], [data-action="toggle-member-detail"], [data-action="toggle-feed-expand"]'
    );
    if (!actionEl || actionEl instanceof HTMLButtonElement) return;
    event.preventDefault();
    if (!event.repeat) runAction(actionEl);
  });

  window.addEventListener('resize', () => {
    if (snapQueued) return;
    snapQueued = true;
    window.requestAnimationFrame(() => {
      snapQueued = false;
      if (disposed) return;
      const r = document.getElementById('app');
      if (r) snapDogs(r);
      const nextW = measureAvailableWidth();
      if (Math.abs(nextW - uiState.containerWidth) >= 4 && uiState.activeTab === 'graph') {
        uiState.containerWidth = nextW;
        render();
      }
    });
  }, { signal: windowEvents.signal });
}

function teardown(): void {
  if (disposed) return;
  disposed = true;
  stopPolling();
  setStatusNote('');
  endReplay();
  invalidateRefresh();
  mutationRequest?.abort();
  resizeObserver?.disconnect();
  resizeObserver = null;
  windowEvents.abort();
}

async function init(): Promise<void> {
  app.ontoolinput = () => {
    hostInputSeq = uiState.isRefreshing || uiState.isMutating || replaySnapshot ? null : requestSeq;
  };

  app.ontoolresult = (result) => {
    const current = hostInputSeq === requestSeq || (hostInputSeq === null && !hasReceivedResult && !uiState.selectedProjectKey);
    hostInputSeq = null;
    if (!current || disposed || uiState.isSwitchingProject || uiState.isMutating || replaySnapshot) return;
    try {
      if (result.isError) throw new Error(getToolText(result) || '宿主状态请求失败。');
      const next = getResultSnapshot(result);
      if (!next) return;
      if (uiState.selectedProjectKey && next.currentProject?.key !== uiState.selectedProjectKey) return;
      if (next.currentProject?.key !== backendSnapshot.currentProject?.key) {
        resetTransientFilters(true);
        setStatusNote('');
      }
      invalidateRefresh();
      applySnapshot(next, uiState.selectedProjectKey);
      render();
    } catch (err) {
      uiState.errorMessage = err instanceof Error ? err.message : '宿主状态请求失败。';
      render();
    }
  };

  app.ontoolcancelled = () => { hostInputSeq = null; };
  app.onhostcontextchanged = (ctx) => { if (!disposed) applyHostContext(ctx); };
  app.onteardown = () => {
    teardown();
    return {};
  };
  window.addEventListener('beforeunload', teardown, { once: true, signal: windowEvents.signal });

  bindEvents();
  render();

  try {
    await app.connect(undefined, { signal: windowEvents.signal, ...(uiState.isStandalone ? { timeout: 350 } : {}) });
    if (disposed) return;
    uiState.connected = true;
    applyHostContext(app.getHostContext());
    render();
    startPolling(!hasReceivedResult && Boolean(app.getHostCapabilities()?.serverTools));
  } catch {
    uiState.connected = false;
    render();
  }
}

void init();
