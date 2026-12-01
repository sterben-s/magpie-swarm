import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { createDemoSnapshot } from './demo-data';
import { paintDogSprites, snapDogs } from './pixel-dogs';
import { SwarmSnapshot, TabId, normalizeSnapshot } from './types';
import { GraphSubView, ReplayTiming, UiViewState, renderApp } from './views';

const AUTO_REFRESH_INTERVAL_MS = 1500;

const app = new App({ name: 'Magpie Swarm', version: '1.0.0' }, {});

let backendSnapshot: SwarmSnapshot = normalizeSnapshot({});
let lastBackendSignature = '';

function buildSnapshotSignature(snap: SwarmSnapshot): string {
  const projKey = snap.currentProject?.key || '';
  const projListSig = (snap.projects || [])
    .map((p) => `${p.key}:${p.active ? 1 : 0}:${p.workingCount}:${p.memberCount}`)
    .join(',');
  const memberSig = snap.members
    .map(
      (m) =>
        `${m.id}:${m.name}:${m.status}:${m.calls}:${m.stepIndex ?? 0}/${m.stepTotal ?? 0}:${m.activity || ''}:${m.archived ? 1 : 0}:${m.sessionId || ''}:${m.lastActiveAt || ''}`
    )
    .join(',');
  const taskSig = snap.tasks.map((t) => `${t.id}:${t.state}:${t.summary || ''}`).join(',');
  const headFeed = snap.feed[0]?.id || '';
  return `${projKey}|${projListSig}|${snap.updatedAt}|${snap.feed.length}|${headFeed}|${memberSig}|${taskSig}`;
}
let demoSnapshot: SwarmSnapshot = createDemoSnapshot();
let hasReceivedResult = false;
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
  isClearing: false,
  statusNote: '',
  errorMessage: '',
  expandedFeedIds: new Set<string>(),
  expandedMemberIds: new Set<string>(),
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
      uiState.statusNote = '';
      render();
    }, autoHideMs);
  }
}

function getActiveSnapshot(): SwarmSnapshot {
  return uiState.demoMode ? demoSnapshot : backendSnapshot;
}

function stopReplayPlayback(): void {
  uiState.replayPlaying = false;
  if (replayTimer !== null) {
    window.clearTimeout(replayTimer);
    replayTimer = null;
  }
}

function resetTransientFilters(clearExpanded: boolean): void {
  stopReplayPlayback();
  uiState.replayIdx = null;
  uiState.selectedNodeId = null;
  uiState.overviewMemberFilter = null;
  uiState.boardChipFilter = '';
  if (clearExpanded) {
    uiState.expandedFeedIds.clear();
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
  const delay = computeReplayDelay(current + 1);
  replayTimer = window.setTimeout(() => {
    if (!uiState.replayPlaying) return;
    const next = Math.min(total, (uiState.replayIdx ?? 0) + 1);
    uiState.replayIdx = next;
    render();
    if (next < total) {
      scheduleReplayStep();
    } else {
      uiState.replayPlaying = false;
      render();
    }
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
  if (!root) return;

  const active = document.activeElement as HTMLInputElement | null;
  const searchFocus =
    active && (active.id === 'b-search' || active.id === 'm-search') && root.contains(active)
      ? {
          id: active.id,
          start: active.selectionStart ?? active.value.length,
          end: active.selectionEnd ?? active.value.length,
        }
      : null;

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
    window.requestAnimationFrame(() => snapDogs(root));
  }

  if (searchFocus) {
    const inp = document.getElementById(searchFocus.id) as HTMLInputElement | null;
    if (inp) {
      inp.focus({ preventScroll: true });
      inp.setSelectionRange(searchFocus.start, searchFocus.end);
    }
  }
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

const TOOL_CALL_TIMEOUT_MS = 12000;

async function callSwarmState(
  action: 'refresh' | 'clear' | 'archive_errors' | 'cancel_task',
  options: {
    silent?: boolean;
    extraArgs?: Record<string, string | boolean>;
    noteText?: string;
  } = {}
): Promise<void> {
  if (!uiState.connected) {
    if (!options.silent) {
      uiState.errorMessage = '当前处于独立预览模式，未连接到 MCP 宿主服务。';
      render();
    }
    return;
  }

  if (action === 'refresh') {
    if (uiState.isRefreshing || uiState.isClearing) return;
    uiState.isRefreshing = true;
  } else {
    if (uiState.isClearing) return;
    uiState.isClearing = true;
  }

  if (!options.silent) {
    uiState.errorMessage = '';
    render();
  }

  const prevFeedCount = backendSnapshot.feed.length;
  const prevErrorMessage = uiState.errorMessage;
  let shouldRender = !options.silent;
  let timeoutId: number | null = null;

  try {
    const toolArgs: Record<string, string | boolean> = {
      action,
      ...(options.extraArgs || {}),
    };
    if (uiState.selectedProjectKey) {
      toolArgs.project_key = uiState.selectedProjectKey;
    }
    const result = await Promise.race([
      app.callServerTool({
        name: 'magpie_swarm_state',
        arguments: toolArgs,
      }),
      new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(
          () => reject(new Error(`调用 magpie_swarm_state(${action}) 超时`)),
          TOOL_CALL_TIMEOUT_MS
        );
      }),
    ]);

    if (result?.isError) {
      const msg =
        result.content
          ?.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join(' ') || `调用 magpie_swarm_state(${action}) 失败`;
      uiState.errorMessage = msg;
      if (msg !== prevErrorMessage) {
        shouldRender = true;
      }
    } else {
      if (prevErrorMessage) {
        uiState.errorMessage = '';
        shouldRender = true;
      }
      if (result?.structuredContent) {
        const nextSnapshot = normalizeSnapshot(result.structuredContent);
        if (nextSnapshot.currentProject?.key) {
          uiState.selectedProjectKey = nextSnapshot.currentProject.key;
        }
        const nextSig = buildSnapshotSignature(nextSnapshot);
        backendSnapshot = nextSnapshot;
        hasReceivedResult = true;
        if (nextSig !== lastBackendSignature) {
          lastBackendSignature = nextSig;
          shouldRender = true;
        }
      }
      if (action === 'clear') {
        resetTransientFilters(true);
        uiState.demoMode = false;
        setStatusNote('已清空记录');
        shouldRender = true;
      } else if (action === 'archive_errors') {
        uiState.demoMode = false;
        setStatusNote('已收敛历史异常', 1800);
        shouldRender = true;
      } else if (action === 'cancel_task') {
        uiState.demoMode = false;
        setStatusNote(options.noteText || '已暂停后台任务（可随时续跑）', 2600);
        shouldRender = true;
      } else if (!options.silent) {
        uiState.demoMode = false;
        setStatusNote('已同步最新状态', 1800);
        shouldRender = true;
      }
    }
  } catch (err) {
    if (!options.silent) {
      uiState.errorMessage = err instanceof Error ? err.message : String(err);
      shouldRender = true;
    }
  } finally {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
    }
    uiState.isRefreshing = false;
    uiState.isClearing = false;
    if (shouldRender) {
      render();
    }
    if (
      uiState.activeTab === 'board' &&
      uiState.boardFollowLatest &&
      backendSnapshot.feed.length > prevFeedCount
    ) {
      scrollToBoardTop();
    }
  }
}

function startPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
  }
  pollTimer = window.setInterval(() => {
    if (
      uiState.autoRefresh &&
      !uiState.demoMode &&
      uiState.connected &&
      !uiState.isRefreshing &&
      !uiState.isClearing
    ) {
      void callSwarmState('refresh', { silent: true });
    }
  }, AUTO_REFRESH_INTERVAL_MS);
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

function bindEvents(): void {
  const root = document.getElementById('app');
  if (!root) return;

  setupResizeObserver(root);

  root.addEventListener('click', (event) => {
    if (draggedDuringPan) {
      draggedDuringPan = false;
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!target) return;

    const tabBtn = target.closest<HTMLElement>('[data-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.tab as TabId | undefined;
      if (nextTab && nextTab !== uiState.activeTab) {
        uiState.activeTab = nextTab;
        if (nextTab !== 'graph') {
          stopReplayPlayback();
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

    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (!actionEl) return;

    const action = actionEl.dataset.action;
    switch (action) {
      case 'toggle-autorefresh-btn':
        uiState.autoRefresh = !uiState.autoRefresh;
        setStatusNote(uiState.autoRefresh ? '已开启实时同步 (1.5s)' : '已暂停实时同步', 1800);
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
        const memberId = actionEl.dataset.memberId || '';
        const roleName = actionEl.dataset.roleName || '';
        if (memberId || roleName) {
          const extraArgs: Record<string, string | boolean> = {};
          if (memberId) extraArgs.member_id = memberId;
          if (roleName) extraArgs.role_name = roleName;
          void callSwarmState('cancel_task', {
            extraArgs,
            noteText: `已暂停 ${roleName || memberId}（进程已终止，可随时续跑）`,
          });
        }
        break;
      }
      case 'pause-all':
        void callSwarmState('cancel_task', {
          extraArgs: { all: true },
          noteText: '已暂停当前项目全部运行中成员（断点已保留）',
        });
        break;
      case 'refresh':
        void callSwarmState('refresh');
        break;
      case 'clear':
        void callSwarmState('clear');
        break;
      case 'toggle-demo':
        resetTransientFilters(false);
        uiState.graphZoom = 1;
        uiState.demoMode = !uiState.demoMode;
        if (uiState.demoMode) {
          demoSnapshot = createDemoSnapshot();
          uiState.errorMessage = '';
          setStatusNote('已切换至示例布局', 2000);
        } else {
          setStatusNote('已切回实时状态', 1800);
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
        if (sel && sel.length > 0) break;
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
        uiState.selectedNodeId = nodeId;
        render();
        break;
      }
      case 'replay-start':
        stopReplayPlayback();
        uiState.replayIdx = 0;
        render();
        break;
      case 'replay-back': {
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
        const next = Math.min(total, cur + 1);
        uiState.replayIdx = next >= total ? null : next;
        render();
        break;
      }
      case 'replay-play': {
        const total = getActiveSnapshot().feed.length;
        if (total === 0) break;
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
        stopReplayPlayback();
        uiState.replayIdx = null;
        render();
        break;
      default:
        break;
    }
  });

  root.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target) return;
    if (target.dataset.action === 'board-search') {
      uiState.boardQuery = target.value;
      render();
    } else if (target.dataset.action === 'roster-search') {
      uiState.rosterQuery = target.value;
      render();
    } else if (target.dataset.action === 'replay-seek') {
      stopReplayPlayback();
      const total = getActiveSnapshot().feed.length;
      const val = Number(target.value);
      uiState.replayIdx = Number.isFinite(val) && val < total ? Math.max(0, val) : null;
      render();
    }
  });

  root.addEventListener('change', (event) => {
    const target = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!target) return;
    switch (target.dataset.action) {
      case 'select-project': {
        const nextKey = target.value || null;
        if (nextKey !== uiState.selectedProjectKey) {
          uiState.selectedProjectKey = nextKey;
          lastBackendSignature = '';
          resetTransientFilters(true);
          void callSwarmState('refresh');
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
      case 'replay-timing':
        uiState.replayTiming = target.value === 'real' ? 'real' : 'even';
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
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement | null;
    const actionEl = target?.closest<HTMLElement>(
      '[data-action="select-node"], [data-action="inspect-member-graph"], [data-action="toggle-feed-expand"]'
    );
    if (actionEl) {
      event.preventDefault();
      actionEl.click();
    }
  });

  window.addEventListener('resize', () => {
    if (snapQueued) return;
    snapQueued = true;
    window.requestAnimationFrame(() => {
      snapQueued = false;
      const r = document.getElementById('app');
      if (r) snapDogs(r);
      const nextW = measureAvailableWidth();
      if (Math.abs(nextW - uiState.containerWidth) >= 4 && uiState.activeTab === 'graph') {
        uiState.containerWidth = nextW;
        render();
      }
    });
  });
}

async function init(): Promise<void> {
  // 严格遵守 MCP App 生命周期：先注册事件处理，再调用 app.connect()
  app.ontoolinput = () => {
    uiState.isRefreshing = true;
    render();
  };

  app.ontoolresult = (result) => {
    uiState.isRefreshing = false;
    if (result?.structuredContent) {
      backendSnapshot = normalizeSnapshot(result.structuredContent);
      if (backendSnapshot.currentProject?.key) {
        uiState.selectedProjectKey = backendSnapshot.currentProject.key;
      }
      lastBackendSignature = buildSnapshotSignature(backendSnapshot);
      hasReceivedResult = true;
      uiState.demoMode = false;
      uiState.errorMessage = '';
    }
    render();
  };

  app.ontoolcancelled = () => {
    uiState.isRefreshing = false;
    render();
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  bindEvents();
  render();

  try {
    if (uiState.isStandalone) {
      const timeoutGuard = new Promise<never>((_, reject) =>
        window.setTimeout(() => reject(new Error('standalone-preview')), 350)
      );
      await Promise.race([app.connect(), timeoutGuard]);
    } else {
      await app.connect();
    }

    uiState.connected = true;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
    startPolling();

    const caps = app.getHostCapabilities();
    if (!hasReceivedResult && caps?.serverTools) {
      void callSwarmState('refresh', { silent: true });
    } else {
      render();
    }
  } catch {
    uiState.connected = false;
    render();
  }
}

void init();
