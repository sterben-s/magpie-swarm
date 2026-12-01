export interface SwarmGoal {
  title: string;
  line: string;
}

export interface SwarmThread {
  id: string;
  title: string;
  goal: string;
  taskIds: string[];
}

export interface SwarmTodoItem {
  text: string;
  status: string;
}

export interface SwarmMember {
  id: string;
  name: string;
  role: string;
  harness: string;
  model: string;
  status: string;
  sessionId?: string;
  cwd?: string;
  calls: number;
  stepIndex?: number;
  stepTotal?: number;
  todos?: SwarmTodoItem[];
  activity?: string;
  archived?: boolean;
  lastActiveAt: string;
}

export interface SwarmTask {
  id: string;
  title: string;
  memberId: string;
  model: string;
  harness: string;
  state: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary: string;
  promptPreview?: string;
}

export interface SwarmEdge {
  from: string;
  to: string;
  count: number;
  lastLabel: string;
  lastAt: string;
}

export interface SwarmFeedItem {
  id: string;
  at: string;
  from: string;
  to: string;
  type: string;
  taskId?: string;
  model?: string;
  summary: string;
  detail?: string;
}

export interface SwarmActivationRole {
  name: string;
  model: string;
  sessionId?: string;
}

export interface SwarmActivation {
  cwd: string;
  active: boolean;
  mode: string;
  note?: string;
  roles?: SwarmActivationRole[];
  updatedAt: string;
}

export interface SwarmCurrentProject {
  key: string;
  cwd: string;
  label: string;
}

export interface SwarmProjectInfo {
  key: string;
  cwd: string;
  label: string;
  updatedAt: string;
  active: boolean;
  workingCount: number;
  memberCount: number;
}

export interface SwarmSnapshot {
  updatedAt: string;
  goal: SwarmGoal;
  threads: SwarmThread[];
  members: SwarmMember[];
  tasks: SwarmTask[];
  edges: SwarmEdge[];
  feed: SwarmFeedItem[];
  activations: SwarmActivation[];
  currentProject?: SwarmCurrentProject;
  projects?: SwarmProjectInfo[];
}

export type TabId = 'overview' | 'board' | 'roster' | 'graph';

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 规范化后端或示例传入的 Swarm 状态快照，确保所有字段与数组安全可用。
 */
export function normalizeSnapshot(raw: unknown): SwarmSnapshot {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawGoal = data.goal && typeof data.goal === 'object' ? (data.goal as Record<string, unknown>) : {};

  const threads: SwarmThread[] = Array.isArray(data.threads)
    ? data.threads
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: asString(item.id, `thread-${idx + 1}`),
          title: asString(item.title, '未命名线程'),
          goal: asString(item.goal, ''),
          taskIds: Array.isArray(item.taskIds) ? item.taskIds.map((t) => asString(t)).filter(Boolean) : [],
        }))
    : [];

  const members: SwarmMember[] = Array.isArray(data.members)
    ? data.members
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: asString(item.id, `member-${idx + 1}`),
          name: asString(item.name, asString(item.id, '未命名成员')),
          role: asString(item.role, '协作节点'),
          harness: asString(item.harness, 'unknown'),
          model: asString(item.model, 'unknown'),
          status: asString(item.status, 'idle'),
          sessionId: typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : undefined,
          cwd: typeof item.cwd === 'string' && item.cwd ? item.cwd : undefined,
          calls: asNumber(item.calls, 0),
          stepIndex: asOptionalNumber(item.stepIndex),
          stepTotal: asOptionalNumber(item.stepTotal),
          todos: Array.isArray(item.todos)
            ? item.todos
                .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
                .map((t) => ({
                  text: asString(t.text, ''),
                  status: asString(t.status, 'pending'),
                }))
                .filter((t) => t.text)
            : undefined,
          activity: typeof item.activity === 'string' && item.activity ? item.activity : undefined,
          archived: item.archived === true ? true : undefined,
          lastActiveAt: asString(item.lastActiveAt, ''),
        }))
    : [];

  const tasks: SwarmTask[] = Array.isArray(data.tasks)
    ? data.tasks
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: asString(item.id, `task-${idx + 1}`),
          title: asString(item.title, '未命名任务'),
          memberId: asString(item.memberId, 'unknown'),
          model: asString(item.model, ''),
          harness: asString(item.harness, ''),
          state: asString(item.state, 'pending'),
          startedAt: asString(item.startedAt, ''),
          finishedAt: typeof item.finishedAt === 'string' && item.finishedAt ? item.finishedAt : undefined,
          durationMs: asOptionalNumber(item.durationMs),
          summary: asString(item.summary, ''),
          promptPreview: typeof item.promptPreview === 'string' && item.promptPreview ? item.promptPreview : undefined,
        }))
    : [];

  const edges: SwarmEdge[] = Array.isArray(data.edges)
    ? data.edges
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          from: asString(item.from, ''),
          to: asString(item.to, ''),
          count: asNumber(item.count, 1),
          lastLabel: asString(item.lastLabel, ''),
          lastAt: asString(item.lastAt, ''),
        }))
        .filter((e) => e.from && e.to)
    : [];

  const feed: SwarmFeedItem[] = Array.isArray(data.feed)
    ? data.feed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: asString(item.id, `feed-${idx + 1}`),
          at: asString(item.at, ''),
          from: asString(item.from, 'system'),
          to: asString(item.to, 'all'),
          type: asString(item.type, 'info'),
          taskId: typeof item.taskId === 'string' && item.taskId ? item.taskId : undefined,
          model: typeof item.model === 'string' && item.model ? item.model : undefined,
          summary: asString(item.summary, ''),
          detail: typeof item.detail === 'string' && item.detail ? item.detail : undefined,
        }))
    : [];

  const activations: SwarmActivation[] = Array.isArray(data.activations)
    ? data.activations
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          cwd: asString(item.cwd, ''),
          active: Boolean(item.active),
          mode: asString(item.mode, 'default'),
          note: typeof item.note === 'string' && item.note ? item.note : undefined,
          roles: Array.isArray(item.roles)
            ? item.roles
                .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
                .map((r) => ({
                  name: asString(r.name, ''),
                  model: asString(r.model, ''),
                  sessionId: typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : undefined,
                }))
            : undefined,
          updatedAt: asString(item.updatedAt, ''),
        }))
        .filter((a) => a.cwd)
    : [];

  const rawCurrent =
    data.currentProject && typeof data.currentProject === 'object'
      ? (data.currentProject as Record<string, unknown>)
      : null;
  const currentProject: SwarmCurrentProject | undefined = rawCurrent
    ? {
        key: asString(rawCurrent.key, ''),
        cwd: asString(rawCurrent.cwd, ''),
        label: asString(rawCurrent.label, '默认工作区'),
      }
    : undefined;

  const projects: SwarmProjectInfo[] = Array.isArray(data.projects)
    ? data.projects
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          key: asString(item.key, ''),
          cwd: asString(item.cwd, ''),
          label: asString(item.label, '默认工作区'),
          updatedAt: asString(item.updatedAt, ''),
          active: Boolean(item.active),
          workingCount: asNumber(item.workingCount, 0),
          memberCount: asNumber(item.memberCount, 1),
        }))
        .filter((p) => p.key)
    : [];

  return {
    updatedAt: asString(data.updatedAt, ''),
    goal: {
      title: asString(rawGoal.title, ''),
      line: asString(rawGoal.line, ''),
    },
    threads,
    members,
    tasks,
    edges,
    feed,
    activations,
    currentProject,
    projects,
  };
}

export function isSnapshotEmpty(snapshot: SwarmSnapshot): boolean {
  const nonCoordinatorMembers = snapshot.members.filter((m) => m.id !== 'coordinator');
  return (
    snapshot.tasks.length === 0 &&
    snapshot.feed.length === 0 &&
    snapshot.threads.length === 0 &&
    nonCoordinatorMembers.length === 0
  );
}
