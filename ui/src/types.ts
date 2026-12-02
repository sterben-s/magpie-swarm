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

export interface SwarmMemberLogItem {
  kind: 'task' | 'say' | 'tool' | 'result' | 'status';
  at: string;
  text?: string;
  actions?: string[];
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
  sessionLog?: SwarmMemberLogItem[];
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
  sessionId?: string;
  cwd?: string;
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return asOptionalNumber(value) ?? fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * 规范化后端或示例传入的 Swarm 状态快照，确保所有字段与数组安全可用。
 */
export function normalizeSnapshot(raw: unknown): SwarmSnapshot {
  const data = isRecord(raw) ? raw : {};
  const rawGoal = isRecord(data.goal) ? data.goal : {};

  const threads: SwarmThread[] = Array.isArray(data.threads)
    ? data.threads
        .filter(isRecord)
        .map((item, idx) => ({
          id: asString(item.id, `thread-${idx + 1}`),
          title: asString(item.title, '未命名线程'),
          goal: asString(item.goal, ''),
          taskIds: Array.isArray(item.taskIds) ? item.taskIds.map((t) => asString(t)).filter(Boolean) : [],
        }))
    : [];

  const members: SwarmMember[] = Array.isArray(data.members)
    ? data.members
        .filter(isRecord)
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
                .filter(isRecord)
                .map((t) => ({
                  text: asString(t.text, ''),
                  status: asString(t.status, 'pending'),
                }))
                .filter((t) => t.text)
                .slice(0, 20)
            : undefined,
          sessionLog: Array.isArray(item.sessionLog)
            ? item.sessionLog
                .filter(isRecord)
                .map((entry): SwarmMemberLogItem | null => {
                  const kind = asString(entry.kind, '');
                  if (
                    kind !== 'task' &&
                    kind !== 'say' &&
                    kind !== 'tool' &&
                    kind !== 'result' &&
                    kind !== 'status'
                  ) {
                    return null;
                  }
                  const at = asString(entry.at, '');
                  if (kind === 'tool') {
                    const actions = Array.isArray(entry.actions)
                      ? entry.actions
                          .map((act) => (typeof act === 'string' ? act.trim() : ''))
                          .filter(Boolean)
                          .slice(0, 20)
                      : [];
                    return actions.length > 0 ? { kind: 'tool', at, actions } : null;
                  }
                  const text = typeof entry.text === 'string' ? entry.text.trim() : '';
                  return text ? { kind, at, text } : null;
                })
                .filter((entry): entry is SwarmMemberLogItem => entry !== null)
                .slice(-32)
            : undefined,
          activity: typeof item.activity === 'string' && item.activity ? item.activity : undefined,
          archived: item.archived === true ? true : undefined,
          lastActiveAt: asString(item.lastActiveAt, ''),
        }))
    : [];

  const tasks: SwarmTask[] = Array.isArray(data.tasks)
    ? data.tasks
        .filter(isRecord)
        .map((item, idx) => ({
          id: asString(item.id, `task-${idx + 1}`),
          title: asString(item.title, '未命名任务'),
          memberId: asString(item.memberId, 'unknown'),
          model: asString(item.model, ''),
          harness: asString(item.harness, ''),
          state: asString(item.state, 'pending'),
          sessionId: typeof item.sessionId === 'string' ? item.sessionId.trim() || undefined : undefined,
          cwd: typeof item.cwd === 'string' ? item.cwd.trim() || undefined : undefined,
          startedAt: asString(item.startedAt, ''),
          finishedAt: typeof item.finishedAt === 'string' && item.finishedAt ? item.finishedAt : undefined,
          durationMs: asOptionalNumber(item.durationMs),
          summary: asString(item.summary, ''),
          promptPreview: typeof item.promptPreview === 'string' && item.promptPreview ? item.promptPreview : undefined,
        }))
    : [];

  const edges: SwarmEdge[] = Array.isArray(data.edges)
    ? data.edges
        .filter(isRecord)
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
        .filter(isRecord)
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
        .filter(isRecord)
        .map((item) => ({
          cwd: asString(item.cwd, ''),
          active: item.active === true,
          mode: asString(item.mode, 'default'),
          note: typeof item.note === 'string' && item.note ? item.note : undefined,
          roles: Array.isArray(item.roles)
            ? item.roles
                .filter(isRecord)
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

  const rawCurrent = isRecord(data.currentProject) ? data.currentProject : null;
  const currentProject: SwarmCurrentProject | undefined = rawCurrent
    ? {
        key: asString(rawCurrent.key, ''),
        cwd: asString(rawCurrent.cwd, ''),
        label: asString(rawCurrent.label, '默认工作区'),
      }
    : undefined;

  const projects: SwarmProjectInfo[] = Array.isArray(data.projects)
    ? data.projects
        .filter(isRecord)
        .map((item) => ({
          key: asString(item.key, ''),
          cwd: asString(item.cwd, ''),
          label: asString(item.label, '默认工作区'),
          updatedAt: asString(item.updatedAt, ''),
          active: item.active === true,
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
