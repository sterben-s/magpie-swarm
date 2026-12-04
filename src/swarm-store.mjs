/**
 * 跨 Harness 多模型 Swarm 调度状态存储与自动埋点模块（零第三方依赖）。
 *
 * 职责：
 * - 维护统一的状态快照结构（goal、threads、members、tasks、edges、feed），与前端 MCP App 契约严格对齐。
 * - 原子持久化到 `.swarm-state.json`（临时文件 + rename），并限制 tasks 与 feed 条数防止膨胀。
 * - 提供任务开始/完成自动埋点、协调者计划更新（goal/threads/tasks）与清空重置能力。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPidAlive, withFileTransaction, writeJsonAtomically } from './file-transaction.mjs';
import { readAuthEnvEntries, sanitizeSecret } from './magpie-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 默认状态持久化文件 */
export const DEFAULT_SWARM_STATE_FILE = path.resolve(__dirname, '../.swarm-state.json');
/** 最大保留任务卡条数 */
export const MAX_SWARM_TASKS = 80;
/** 最大保留动态流水条数 */
export const MAX_SWARM_FEED = 120;

/**
 * 构造默认总控协调者节点。
 */
export function createDefaultCoordinator(nowIso = new Date().toISOString()) {
  return {
    id: 'coordinator',
    name: 'Coordinator',
    role: '总控协调',
    harness: 'antigravity',
    model: 'Gemini',
    status: 'idle',
    calls: 0,
    lastActiveAt: nowIso,
  };
}

/** 默认未指定项目目录时的兜底分仓键 */
export const DEFAULT_PROJECT_KEY = '__default__';

/**
 * 构造初始空状态结构（单个项目分仓）。
 */
export function createEmptySwarmState(nowIso = new Date().toISOString()) {
  return {
    updatedAt: nowIso,
    goal: {
      title: 'Magpie 跨 Harness 多模型协同',
      line: '由 Antigravity 总控协调 Claude Code CLI 与 Magpie 网关多模型协同执行任务。',
    },
    threads: [],
    members: [createDefaultCoordinator(nowIso)],
    tasks: [],
    edges: [],
    feed: [],
    activations: [],
  };
}

/**
 * 规范化项目路径，用于激活态匹配（Windows 统一转小写对比）。
 */
export function normalizeProjectCwd(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    return '';
  }
  return path.resolve(rawCwd.trim());
}

/**
 * 根据项目目录生成稳定分仓键（Windows 下小写归一化，避免大小写分裂成两个仓）。
 */
export function getProjectKey(rawCwd) {
  const norm = normalizeProjectCwd(rawCwd);
  if (!norm) return DEFAULT_PROJECT_KEY;
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * 根据项目目录提取可读短名（目录基名）。
 */
export function getProjectLabel(rawCwd) {
  const norm = normalizeProjectCwd(rawCwd);
  if (!norm) return '默认工作区';
  return path.basename(norm) || norm;
}

/**
 * 判断候选文件路径是否位于某项目目录下（用于无 cwd 的 magpie_ask/review_files 自动归仓）。
 */
function isPathInsideCwd(filePath, projectCwd) {
  const normFile = normalizeProjectCwd(filePath);
  const normProj = normalizeProjectCwd(projectCwd);
  if (!normFile || !normProj) return false;
  const f = process.platform === 'win32' ? normFile.toLowerCase() : normFile;
  const p = process.platform === 'win32' ? normProj.toLowerCase() : normProj;
  if (f === p) return true;
  const prefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return f.startsWith(prefix);
}

export function isSameCwd(cwdA, cwdB) {
  const normA = normalizeProjectCwd(cwdA);
  const normB = normalizeProjectCwd(cwdB);
  if (!normA || !normB) return false;
  return process.platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

/**
 * 规范化激活记录中的角色数组。
 */
function normalizeActivationRoles(rawRoles) {
  if (!Array.isArray(rawRoles)) {
    return undefined;
  }
  return rawRoles
    .filter((r) => r && typeof r === 'object' && (typeof r.name === 'string' || typeof r.model === 'string'))
    .map((r) => {
      const item = {
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : String(r.model).trim(),
        model: typeof r.model === 'string' && r.model.trim() ? r.model.trim() : String(r.name).trim(),
      };
      if (typeof r.sessionId === 'string' && r.sessionId.trim()) {
        item.sessionId = r.sessionId.trim();
      }
      return item;
    });
}

function redactBoardText(text) {
  return readAuthEnvEntries().reduce((safe, [, key]) => sanitizeSecret(safe, key), sanitizeSecret(text));
}

/**
 * 截断预览文本，避免超长 prompt 或输出撑爆状态文件。
 */
export function truncateText(text, maxLen = 160) {
  const cleaned = redactBoardText(text)
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * 保留换行与段落格式的长文安全截断（用于看板消息展开查看全文，默认保留 6000 字）。
 */
export function truncateDetailText(text, maxLen = 6000) {
  const cleaned = redactBoardText(text)
    .replace(/\r\n/g, '\n')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}\n...(内容较长已截断)` : cleaned;
}

/**
 * 生成短随机 ID。
 */
function nextId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * 根据工具类型与模型家族推导干净的中文职能名称（绝不包含模型厂商前缀）。
 */
function inferDefaultRoleName({ harness, model, toolName }) {
  const normalized = String(model || '').toLowerCase();
  if (toolName === 'magpie_review_files') {
    return '代码评审';
  }
  if (harness === 'claude-cli' || toolName === 'claude_run' || toolName === 'claude_resume') {
    if (normalized.includes('deepseek')) return '批量工程执行';
    return '工程开发';
  }
  if (normalized.includes('codex') || normalized.includes('gpt')) {
    return '架构顾问';
  }
  if (normalized.includes('deepseek')) {
    return '文档分析';
  }
  if (normalized.includes('gemini') || normalized.includes('claude')) {
    return '前端助手';
  }
  return '协同助手';
}

/**
 * 清理自定义或历史遗留名称中的模型前缀（如 codex/、workbuddy/、trae-cn/ 等）。
 */
function sanitizeDisplayRoleName(rawName, fallbackName) {
  const cleaned = typeof rawName === 'string' ? rawName.trim() : '';
  if (!cleaned) return fallbackName;
  if (/^(codex|workbuddy|trae-cn|zcode|cursor|claude-cli|magpie-api)[/:]/i.test(cleaned)) {
    return fallbackName;
  }
  if (/^[a-z0-9_-]+\/[a-z0-9._-]+$/i.test(cleaned)) {
    return fallbackName;
  }
  return cleaned;
}

/**
 * 生成成员稳定 ID 与展示信息（主名称始终为干净中文职能名，完整模型名放在 model 字段）。
 * @param {object} params
 * @param {'antigravity' | 'claude-cli' | 'magpie-api'} params.harness
 * @param {string} [params.model]
 * @param {string} [params.roleName]
 * @param {string} [params.toolName]
 * @param {Array<object>} [params.existingMembers]
 */
export function resolveMemberIdentity({
  harness,
  model,
  roleName,
  toolName,
  existingMembers = [],
}) {
  const cleanModel = typeof model === 'string' && model.trim() ? model.trim() : 'default';
  const defaultRole = inferDefaultRoleName({ harness, model: cleanModel, toolName });
  const explicitRole = typeof roleName === 'string' ? roleName.trim() : '';
  const displayRole = sanitizeDisplayRoleName(explicitRole, defaultRole);

  if (explicitRole) {
    // 显式指定职能名时，按 harness + roleName 生成独立成员 ID，支持同模型分饰多角
    const id = `${harness}:role:${displayRole}`;
    const existing = existingMembers.find((m) => m.id === id);
    return {
      id,
      name: existing ? existing.name : displayRole,
      role: displayRole,
      harness,
      model: cleanModel,
    };
  }

  // 未指定 roleName 时，按 harness + model 复用同模型成员；若默认职能名与其他匿名成员撞名则自动加清晰序号
  const id = `${harness}:${cleanModel}`;
  const existing = existingMembers.find((m) => m.id === id);
  if (existing) {
    const cleanExistingName = sanitizeDisplayRoleName(existing.name, displayRole);
    return {
      id,
      name: cleanExistingName,
      role: sanitizeDisplayRoleName(existing.role, defaultRole),
      harness,
      model: cleanModel,
    };
  }

  const usedNames = new Set(existingMembers.map((m) => m.name));
  let uniqueName = displayRole;
  if (usedNames.has(uniqueName)) {
    let seq = 2;
    while (usedNames.has(`${displayRole} ${seq}`)) {
      seq += 1;
    }
    uniqueName = `${displayRole} ${seq}`;
  }

  return {
    id,
    name: uniqueName,
    role: displayRole,
    harness,
    model: cleanModel,
  };
}

/**
 * 规范化状态结构，确保所有必需字段与默认 coordinator 始终存在。
 */
export function normalizeSwarmState(raw) {
  const nowIso = new Date().toISOString();
  const base = createEmptySwarmState(nowIso);
  if (!raw || typeof raw !== 'object') {
    return base;
  }

  const state = {
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
    goal: {
      title:
        typeof raw.goal?.title === 'string' && raw.goal.title.trim()
          ? raw.goal.title.trim()
          : base.goal.title,
      line:
        typeof raw.goal?.line === 'string' && raw.goal.line.trim()
          ? raw.goal.line.trim()
          : base.goal.line,
    },
    threads: Array.isArray(raw.threads)
      ? raw.threads
          .filter((t) => t && typeof t.id === 'string')
          .map((t) => ({
            id: t.id,
            title: String(t.title || t.id),
            goal: String(t.goal || ''),
            taskIds: Array.isArray(t.taskIds) ? t.taskIds.filter((x) => typeof x === 'string') : [],
          }))
      : [],
    members: Array.isArray(raw.members)
      ? raw.members
          .filter((m) => m && typeof m.id === 'string')
          .map((m) => {
            const fallbackRole = inferDefaultRoleName({
              harness: m.harness,
              model: m.model,
            });
            const cleanRole =
              m.id === 'coordinator'
                ? m.role || '总控协调'
                : sanitizeDisplayRoleName(m.role, fallbackRole);
            const cleanName =
              m.id === 'coordinator'
                ? m.name || 'Coordinator'
                : sanitizeDisplayRoleName(m.name, cleanRole);
            return {
              ...m,
              name: cleanName,
              role: cleanRole,
            };
          })
      : [],
    tasks: Array.isArray(raw.tasks)
      ? raw.tasks.filter((t) => t && typeof t.id === 'string')
      : [],
    edges: Array.isArray(raw.edges)
      ? raw.edges.filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string')
      : [],
    feed: Array.isArray(raw.feed)
      ? raw.feed.filter((f) => f && typeof f.id === 'string').slice(0, MAX_SWARM_FEED)
      : [],
    activations: Array.isArray(raw.activations)
      ? raw.activations
          .filter((a) => a && typeof a.cwd === 'string' && a.cwd.trim())
          .map((a) => {
            const roles = normalizeActivationRoles(a.roles);
            return {
              cwd: normalizeProjectCwd(a.cwd),
              active: Boolean(a.active),
              mode: a.mode === 'heavy-swarm' ? 'heavy-swarm' : 'default',
              ...(typeof a.note === 'string' && a.note.trim() ? { note: a.note.trim() } : {}),
              ...(roles ? { roles } : {}),
              updatedAt: typeof a.updatedAt === 'string' && a.updatedAt ? a.updatedAt : nowIso,
            };
          })
      : [],
  };

  if (!state.members.some((m) => m.id === 'coordinator')) {
    state.members.unshift(createDefaultCoordinator(state.updatedAt));
  }

  // 协调者状态严格跟随自身实际状态，不因存在 working 子成员而被动伪装为 working
  const coord = state.members.find((m) => m.id === 'coordinator');
  if (coord && !coord.status) {
    coord.status = 'idle';
  }

  return state;
}

/**
 * 判断某个项目分仓是否为空占位仓（仅默认总控、无任务、无动态流水）。
 */
function isProjectBucketEmpty(bucket) {
  if (!bucket || typeof bucket !== 'object') return true;
  const hasWorkers = Array.isArray(bucket.members) && bucket.members.some((m) => m.id !== 'coordinator');
  const hasTasks = Array.isArray(bucket.tasks) && bucket.tasks.length > 0;
  const hasFeed = Array.isArray(bucket.feed) && bucket.feed.length > 0;
  return !hasWorkers && !hasTasks && !hasFeed;
}

/**
 * 规范化单个项目分仓数据。
 */
function normalizeProjectBucket(raw, { cwd = '', key = DEFAULT_PROJECT_KEY } = {}) {
  const normalized = normalizeSwarmState(raw);
  const resolvedCwd = normalizeProjectCwd(raw?.cwd || cwd);
  const resolvedKey = key && key !== DEFAULT_PROJECT_KEY ? key : getProjectKey(resolvedCwd);
  return {
    key: resolvedKey,
    cwd: resolvedCwd,
    label:
      typeof raw?.label === 'string' && raw.label.trim()
        ? raw.label.trim()
        : getProjectLabel(resolvedCwd),
    ...(typeof raw?.coordinatorConversationId === 'string' && raw.coordinatorConversationId.trim()
      ? { coordinatorConversationId: raw.coordinatorConversationId.trim() }
      : {}),
    boardGeneration: Number.isSafeInteger(raw?.boardGeneration) ? raw.boardGeneration : 0,
    updatedAt: normalized.updatedAt,
    goal: normalized.goal,
    threads: normalized.threads,
    members: normalized.members,
    tasks: normalized.tasks,
    edges: normalized.edges,
    feed: normalized.feed,
  };
}

/**
 * 构造初始空 v2 根状态（支持多项目独立分仓）。
 */
function createEmptyRootState(nowIso = new Date().toISOString()) {
  const defaultBucket = normalizeProjectBucket(createEmptySwarmState(nowIso), {
    cwd: '',
    key: DEFAULT_PROJECT_KEY,
  });
  return {
    version: 2,
    boardGeneration: 0,
    activeProject: DEFAULT_PROJECT_KEY,
    projects: {
      [DEFAULT_PROJECT_KEY]: defaultBucket,
    },
    activations: [],
  };
}

/**
 * 规范化 v2 多项目根状态，并无损自动迁移旧版 v1 单仓 .swarm-state.json。
 */
export function normalizeRootState(raw) {
  const nowIso = new Date().toISOString();
  if (!raw || typeof raw !== 'object') {
    return createEmptyRootState(nowIso);
  }

  // 规范化全局项目激活记录
  const rawActivations = Array.isArray(raw.activations) ? raw.activations : [];
  const activations = rawActivations
    .filter((a) => a && typeof a.cwd === 'string' && a.cwd.trim())
    .map((a) => {
      const roles = normalizeActivationRoles(a.roles);
      return {
        cwd: normalizeProjectCwd(a.cwd),
        active: Boolean(a.active),
        mode: a.mode === 'heavy-swarm' ? 'heavy-swarm' : 'default',
        ...(typeof a.note === 'string' && a.note.trim() ? { note: a.note.trim() } : {}),
        ...(roles ? { roles } : {}),
        updatedAt: typeof a.updatedAt === 'string' && a.updatedAt ? a.updatedAt : nowIso,
      };
    });

  // v2 格式：projects 字典按项目分仓
  if (raw.version === 2 && raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
    const projects = {};
    for (const [rawKey, rawBucket] of Object.entries(raw.projects)) {
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const bucket = normalizeProjectBucket(rawBucket, {
        cwd: rawBucket.cwd || (rawKey === DEFAULT_PROJECT_KEY ? '' : rawKey),
        key: rawKey,
      });
      projects[bucket.key] = bucket;
    }
    const keys = Object.keys(projects);
    if (keys.length === 0) {
      return { ...createEmptyRootState(nowIso), activations };
    }
    const activeProject =
      typeof raw.activeProject === 'string' && projects[raw.activeProject]
        ? raw.activeProject
        : keys[0];
    return {
      version: 2,
      boardGeneration: Math.max(0, Number.isSafeInteger(raw.boardGeneration) ? raw.boardGeneration : 0,
        ...Object.values(projects).map((bucket) => bucket.boardGeneration)),
      activeProject,
      projects,
      activations,
    };
  }

  // 兼容迁移旧版 v1 单仓文件：自动归入第一个激活项目或成员 cwd，历史记录零丢失
  const v1 = normalizeSwarmState(raw);
  const inferredCwd =
    activations.find((a) => a.active)?.cwd ||
    activations[0]?.cwd ||
    v1.members.find((m) => typeof m.cwd === 'string' && m.cwd.trim())?.cwd ||
    '';
  const key = getProjectKey(inferredCwd);
  const bucket = normalizeProjectBucket(v1, { cwd: inferredCwd, key });
  return {
    version: 2,
    boardGeneration: bucket.boardGeneration,
    activeProject: key,
    projects: {
      [key]: bucket,
    },
    activations,
  };
}

/**
 * 创建跨 Harness Swarm 状态管理器（按项目目录 cwd 自动分仓 + 单进程内串行写队列防并发冲突）。
 */
export function createSwarmStore(options = {}) {
  const stateFile =
    options.stateFile ||
    (process.env.MAGPIE_SWARM_STATE_FILE && process.env.MAGPIE_SWARM_STATE_FILE.trim()
      ? path.resolve(process.env.MAGPIE_SWARM_STATE_FILE.trim())
      : DEFAULT_SWARM_STATE_FILE);
  const maxTasks = options.maxTasks ?? MAX_SWARM_TASKS;
  const maxFeed = options.maxFeed ?? MAX_SWARM_FEED;

  let writeChain = Promise.resolve();

  async function readRootFromDisk(file = stateFile) {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return createEmptyRootState();
      }
      throw new Error(`读取 Swarm 状态文件失败（${stateFile}）：${err?.message || String(err)}`);
    }

    if (!raw.trim()) {
      return createEmptyRootState();
    }

    try {
      return normalizeRootState(JSON.parse(raw));
    } catch {
      return createEmptyRootState();
    }
  }

  function withRootMutation(mutator) {
    const task = withFileTransaction(stateFile, async (file) => {
      let root = await readRootFromDisk(file);
      const extra = mutator(root);
      if (extra !== false) {
        root = normalizeRootState(root);
        for (const bucket of Object.values(root.projects)) {
          let historyCount = 0;
          const evicted = new Set();
          bucket.tasks = bucket.tasks.filter((task) => {
            if (task.state === 'working' || historyCount++ < maxTasks) return true;
            evicted.add(task.id);
            return false;
          });
          for (const thread of bucket.threads) {
            thread.taskIds = thread.taskIds.filter((id) => !evicted.has(id));
          }
          bucket.feed = bucket.feed.slice(0, maxFeed);
        }
        await writeJsonAtomically(file, root);
      }
      return { root, extra };
    });
    writeChain = task.catch(() => {});
    return task;
  }

  /**
   * 根据 cwd / projectKey / filePaths 定位或创建目标项目分仓。
   */
  function resolveProjectBucket(root, { cwd, projectKey, filePaths, createIfMissing = true, setActive = false, requireExisting = false } = {}) {
    const nowIso = new Date().toISOString();
    const explicitKey = typeof projectKey === 'string' ? projectKey.trim() : '';
    const cwdKey = typeof cwd === 'string' && cwd.trim() ? getProjectKey(cwd) : '';
    let targetKey = '';

    if (explicitKey && cwdKey && explicitKey !== cwdKey) {
      throw new Error('项目选择器冲突：project_key 与 cwd 指向不同分仓。');
    }
    if (explicitKey) {
      if (!Object.hasOwn(root.projects, explicitKey)) throw new Error(`项目分仓不存在：${explicitKey}`);
      targetKey = explicitKey;
    } else if (cwdKey) {
      const normCwd = normalizeProjectCwd(cwd);
      const key = getProjectKey(normCwd);
      if (!root.projects[key] && createIfMissing) {
        const existingKeys = Object.keys(root.projects);
        // 若此前仅存在未绑定的 __default__ 占位仓，首次绑定真实 cwd 时原地升级为首个项目仓，避免暂存记录孤立
        if (existingKeys.length === 1 && existingKeys[0] === DEFAULT_PROJECT_KEY) {
          const promoted = normalizeProjectBucket(root.projects[DEFAULT_PROJECT_KEY], {
            cwd: normCwd,
            key,
          });
          promoted.key = key;
          promoted.cwd = normCwd;
          promoted.label = getProjectLabel(normCwd);
          delete root.projects[DEFAULT_PROJECT_KEY];
          root.projects[key] = promoted;
          root.activeProject = key;
        } else {
          root.projects[key] = normalizeProjectBucket({
            ...createEmptySwarmState(nowIso),
            boardGeneration: root.boardGeneration,
          }, { cwd: normCwd, key });
        }
      }
      if (root.projects[key]) {
        targetKey = key;
      } else if (requireExisting) {
        throw new Error(`项目分仓不存在：${key}`);
      }
    } else if (Array.isArray(filePaths) && filePaths.length > 0) {
      // 未显式传 cwd 时，尝试按文件路径前缀自动归入对应已有项目仓
      let bestKey = '';
      let bestLen = -1;
      for (const bucket of Object.values(root.projects)) {
        if (!bucket.cwd) continue;
        if (filePaths.some((fp) => isPathInsideCwd(fp, bucket.cwd))) {
          if (bucket.cwd.length > bestLen) {
            bestLen = bucket.cwd.length;
            bestKey = bucket.key;
          }
        }
      }
      if (bestKey) {
        targetKey = bestKey;
      }
    }

    if (!targetKey) {
      if (root.activeProject && root.projects[root.activeProject]) {
        targetKey = root.activeProject;
      } else {
        const realKeys = Object.keys(root.projects).filter((k) => k !== DEFAULT_PROJECT_KEY);
        targetKey = realKeys[0] || Object.keys(root.projects)[0] || DEFAULT_PROJECT_KEY;
      }
    }

    if (!root.projects[targetKey]) {
      root.projects[targetKey] = normalizeProjectBucket(createEmptySwarmState(nowIso), {
        cwd: '',
        key: DEFAULT_PROJECT_KEY,
      });
      targetKey = DEFAULT_PROJECT_KEY;
    }

    if (setActive && targetKey) {
      root.activeProject = targetKey;
    }

    return root.projects[targetKey];
  }

  /**
   * 组装某个项目分仓的对外兼容快照（含 currentProject 与所有项目分仓摘要 projects 列表）。
   */
  function buildProjectSnapshot(root, { cwd, projectKey, requireExisting } = {}) {
    const cwdKey = typeof cwd === 'string' && cwd.trim() ? getProjectKey(cwd) : '';
    const requestedKey = projectKey?.trim() || cwdKey;
    const missingCwd = !requireExisting && !projectKey?.trim() && cwdKey && !Object.hasOwn(root.projects, cwdKey);
    const bucket = missingCwd
      ? normalizeProjectBucket({ boardGeneration: root.boardGeneration }, { cwd, key: requestedKey })
      : resolveProjectBucket(root, { cwd, projectKey, createIfMissing: false, requireExisting: true });

    const allBuckets = missingCwd ? [bucket] : Object.values(root.projects);
    const hasRealProjects = allBuckets.some((b) => b.key !== DEFAULT_PROJECT_KEY);
    const visibleBuckets = allBuckets.filter((b) => {
      if (b.key === bucket.key) return true;
      if (b.key === DEFAULT_PROJECT_KEY && hasRealProjects && isProjectBucketEmpty(b)) {
        return false;
      }
      return true;
    });

    // 若不同路径的项目存在同名目录，自动附带上一级目录名消除歧义
    const labelCount = new Map();
    for (const b of visibleBuckets) {
      labelCount.set(b.label, (labelCount.get(b.label) || 0) + 1);
    }

    const projects = visibleBuckets
      .map((b) => {
        let displayLabel = b.label;
        if ((labelCount.get(b.label) || 0) > 1 && b.cwd) {
          const parentName = path.basename(path.dirname(b.cwd));
          if (parentName) {
            displayLabel = `${parentName}/${b.label}`;
          }
        }
        const act = b.cwd ? root.activations.find((a) => isSameCwd(a.cwd, b.cwd)) : null;
        const workingCount = b.tasks.filter((t) => t.state === 'working').length;
        const memberCount = b.members.filter((m) => m.id === 'coordinator' || !m.archived).length;
        return {
          key: b.key,
          cwd: b.cwd,
          label: displayLabel,
          updatedAt: b.updatedAt,
          active: Boolean(act?.active),
          workingCount,
          memberCount,
        };
      })
      .sort((a, b) => Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''));

    const currentMeta = projects.find((p) => p.key === bucket.key) || {
      key: bucket.key,
      cwd: bucket.cwd,
      label: bucket.label,
    };

    return {
      boardGeneration: bucket.boardGeneration,
      updatedAt: bucket.updatedAt,
      goal: bucket.goal,
      threads: bucket.threads,
      members: bucket.members,
      tasks: bucket.tasks,
      edges: bucket.edges,
      feed: bucket.feed,
      activations: missingCwd ? [] : root.activations,
      currentProject: {
        key: currentMeta.key,
        cwd: currentMeta.cwd,
        label: currentMeta.label,
        ...(bucket.coordinatorConversationId
          ? { coordinatorConversationId: bucket.coordinatorConversationId }
          : {}),
      },
      projects,
    };
  }

  /**
   * 内部辅助：更新或插入边记录。
   */
  function upsertEdge(state, { from, to, label, at }) {
    const existing = state.edges.find((e) => e.from === from && e.to === to);
    if (existing) {
      existing.count = (existing.count || 0) + 1;
      existing.lastLabel = label;
      existing.lastAt = at;
    } else {
      state.edges.push({
        from,
        to,
        count: 1,
        lastLabel: label,
        lastAt: at,
      });
    }
  }

  /**
   * 内部辅助：插入置顶动态流水（限制上限）。
   */
  function pushFeed(state, entry) {
    state.feed.unshift({
      id: nextId('feed'),
      ...entry,
    });
    if (state.feed.length > maxFeed) {
      state.feed.length = maxFeed;
    }
  }

  /**
   * 获取指定项目分仓（或当前默认活跃仓）的完整状态快照。
   */
  async function getSnapshot({ cwd, projectKey, requireExisting } = {}) {
    await writeChain;
    const root = await readRootFromDisk();
    return buildProjectSnapshot(root, { cwd, projectKey, requireExisting });
  }

  /**
   * 清空指定项目分仓的任务/边/动态并恢复默认总控节点。
   * 默认仅清空当前目标项目仓并保留项目级 activations 与其他项目仓；仅 clearAll: true 时清空全部项目仓与激活态。
   */
  async function clear({ clearAll = false, cwd, projectKey } = {}) {
    let targetKey = projectKey;
    const { root } = await withRootMutation((rootDraft) => {
      if (clearAll) {
        resolveProjectBucket(rootDraft, { cwd, projectKey, createIfMissing: false, requireExisting: true });
        const emptyRoot = createEmptyRootState();
        rootDraft.boardGeneration += 1;
        emptyRoot.projects[DEFAULT_PROJECT_KEY].boardGeneration = rootDraft.boardGeneration;
        rootDraft.version = 2;
        rootDraft.activeProject = emptyRoot.activeProject;
        rootDraft.projects = emptyRoot.projects;
        rootDraft.activations = [];
        targetKey = emptyRoot.activeProject;
        return;
      }
      const bucket = resolveProjectBucket(rootDraft, {
        cwd,
        projectKey,
        createIfMissing: false,
        requireExisting: true,
      });
      targetKey = bucket.key;
      const empty = createEmptySwarmState();
      bucket.boardGeneration += 1;
      bucket.updatedAt = empty.updatedAt;
      bucket.goal = empty.goal;
      bucket.threads = [];
      bucket.members = empty.members;
      bucket.tasks = [];
      bucket.edges = [];
      bucket.feed = [];
    });
    return buildProjectSnapshot(root, { projectKey: targetKey });
  }

  /**
   * 工具执行前自动埋点：按 cwd / filePaths 定位所属项目分仓，置成员为 working、生成任务卡、记录派工边与流水。
   * 返回 { taskId, memberId, projectKey, startedAtMs } 供进度上报与 finishDispatch 精准回写同一项目仓。
   */
  async function startDispatch({
    toolName,
    harness,
    model,
    roleName,
    threadId,
    title,
    promptPreview,
    sessionId,
    cwd,
    filePaths,
  }) {
    const nowIso = new Date().toISOString();
    const taskId = nextId('task');
    let assignedMemberId = '';
    let assignedProjectKey = DEFAULT_PROJECT_KEY;
    let boardGeneration;

    await withRootMutation((root) => {
      const state = resolveProjectBucket(root, {
        cwd,
        filePaths,
        createIfMissing: true,
        setActive: Boolean(cwd && cwd.trim()),
      });
      assignedProjectKey = state.key;
      boardGeneration = state.boardGeneration;
      state.updatedAt = nowIso;
      const identity = resolveMemberIdentity({
        harness,
        model,
        roleName,
        toolName,
        existingMembers: state.members,
      });
      assignedMemberId = identity.id;

      // 更新总控活跃时间与调用统计
      const coord = state.members.find((m) => m.id === 'coordinator');
      if (coord) {
        coord.calls = (coord.calls || 0) + 1;
        coord.lastActiveAt = nowIso;
      }

      // 更新或插入目标成员
      let member = state.members.find((m) => m.id === identity.id);
      if (!member) {
        member = {
          ...identity,
          status: 'working',
          calls: 1,
          activity: '正在启动...',
          archived: false,
          lastActiveAt: nowIso,
          ...(sessionId ? { sessionId } : {}),
          ...(cwd ? { cwd } : {}),
        };
        state.members.push(member);
      } else {
        member.name = identity.name;
        member.role = identity.role;
        member.model = identity.model;
        member.status = 'working';
        member.calls = (member.calls || 0) + 1;
        delete member.steps;
        delete member.stepIndex;
        delete member.stepTotal;
        delete member.todos;
        member.activity = '正在启动...';
        member.archived = false;
        member.lastActiveAt = nowIso;
        if (sessionId) member.sessionId = sessionId;
        if (cwd) member.cwd = cwd;
      }

      // 置顶任务卡
      const cleanTitle = truncateText(title || toolName, 80);
      const preview = truncateText(promptPreview || '', 180);
      const taskOpeningText = truncateDetailText(promptPreview || title || toolName, 600);
      member.sessionLog = taskOpeningText
        ? [{ kind: 'task', at: nowIso, text: taskOpeningText }]
        : [];
      state.tasks.unshift({
        id: taskId,
        title: cleanTitle,
        memberId: member.id,
        model: member.model,
        harness: member.harness,
        state: 'working',
        ownerPid: process.pid,
        dispatchTool: toolName,
        ...(sessionId ? { sessionId } : {}),
        ...(cwd || state.cwd ? { cwd: normalizeProjectCwd(cwd || state.cwd) } : {}),
        startedAt: nowIso,
        summary: `正在通过 ${toolName} 执行中...`,
        ...(preview ? { promptPreview: preview } : {}),
      });

      // 若指定 threadId 且存在于 threads 中，自动将新任务归入该工作线
      const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
      if (cleanThreadId) {
        const targetThread = state.threads.find((th) => th.id === cleanThreadId);
        if (targetThread) {
          if (!Array.isArray(targetThread.taskIds)) {
            targetThread.taskIds = [];
          }
          if (!targetThread.taskIds.includes(taskId)) {
            targetThread.taskIds.push(taskId);
          }
        }
      }

      upsertEdge(state, {
        from: 'coordinator',
        to: member.id,
        label: toolName,
        at: nowIso,
      });

      const fullPromptDetail = truncateDetailText(promptPreview || title || '', 6000);
      pushFeed(state, {
        at: nowIso,
        from: 'coordinator',
        to: member.id,
        type: 'dispatch',
        taskId,
        model: member.model,
        summary: `派发 ${toolName}（${member.name}）：${cleanTitle}`,
        ...(fullPromptDetail ? { detail: fullPromptDetail } : {}),
      });
    });

    return {
      taskId,
      memberId: assignedMemberId,
      projectKey: assignedProjectKey,
      boardGeneration,
      roleName,
      startedAtMs: Date.now(),
    };
  }

  function findWorkingDispatch(root, context) {
    let state = root.projects[context.projectKey];
    // The initial default bucket can be promoted while its first task is running.
    if (context.projectKey === DEFAULT_PROJECT_KEY && !state) {
      state = Object.values(root.projects).find((bucket) =>
        bucket.tasks.some((task) => task.id === context.taskId));
    }
    if (!state || state.boardGeneration !== context.boardGeneration) return null;
    const task = state.tasks.find((item) => item.id === context.taskId && item.state === 'working');
    return task ? { state, task } : null;
  }

  /**
   * 运行中增量进度上报（对齐 Claude 自带宏观清单步骤）：
   * 仅在目标任务仍处于 working 时精准更新所属项目分仓的成员 stepIndex / stepTotal / todos / activity / sessionId。
   */
  async function updateDispatchProgress(
    dispatchCtx,
    { stepIndex, stepTotal, todos, activity, sessionId, cwd, streamLog } = {}
  ) {
    if (!dispatchCtx || !dispatchCtx.taskId) {
      return;
    }
    const nowIso = new Date().toISOString();
    await withRootMutation((root) => {
      const dispatch = findWorkingDispatch(root, dispatchCtx);
      if (!dispatch) return false;
      const { state, task } = dispatch;
      state.updatedAt = nowIso;
      if (typeof sessionId === 'string' && sessionId.trim()) task.sessionId = sessionId.trim();
      if (typeof cwd === 'string' && cwd.trim()) task.cwd = normalizeProjectCwd(cwd);
      const cleanAct = typeof activity === 'string' && activity.trim() ? truncateText(activity, 120) : '';
      const validTotal =
        typeof stepTotal === 'number' && Number.isFinite(stepTotal) && stepTotal > 0
          ? Math.floor(stepTotal)
          : undefined;
      const validIndex =
        typeof stepIndex === 'number' && Number.isFinite(stepIndex) && stepIndex > 0
          ? Math.floor(stepIndex)
          : undefined;

      if (cleanAct) {
        task.summary =
          validIndex && validTotal
            ? `步骤 ${validIndex}/${validTotal} · ${cleanAct}`
            : cleanAct;
      }

      const member = state.members.find((m) => m.id === dispatchCtx.memberId);
      if (member) {
        member.status = 'working';
        member.archived = false;
        member.lastActiveAt = nowIso;
        if (validTotal !== undefined) {
          member.stepTotal = validTotal;
          if (validIndex !== undefined) member.stepIndex = validIndex;
        }
        if (Array.isArray(todos)) {
          member.todos = todos.slice(0, 20).map((item) => ({
            text: truncateText(String(item?.text || ''), 80),
            status: String(item?.status || 'pending'),
          }));
        }
        if (Array.isArray(streamLog) && streamLog.length > 0) {
          const opening =
            Array.isArray(member.sessionLog) && member.sessionLog[0]?.kind === 'task'
              ? [member.sessionLog[0]]
              : [];
          const normalized = [];
          for (const raw of streamLog.slice(-30)) {
            if (!raw || typeof raw !== 'object') continue;
            const kind = raw.kind === 'tool' ? 'tool' : raw.kind === 'say' ? 'say' : '';
            if (!kind) continue;
            const at = typeof raw.at === 'string' && raw.at.trim() ? raw.at.trim() : nowIso;
            if (kind === 'tool') {
              const actions = Array.isArray(raw.actions)
                ? raw.actions
                    .map((a) => truncateText(String(a || ''), 100))
                    .filter(Boolean)
                    .slice(0, 16)
                : [];
              if (actions.length > 0) {
                normalized.push({ kind: 'tool', at, actions });
              }
            } else {
              const text = truncateDetailText(String(raw.text || ''), 900);
              if (text) {
                normalized.push({ kind: 'say', at, text });
              }
            }
          }
          if (normalized.length > 0) {
            member.sessionLog = [...opening, ...normalized].slice(-32);
          }
        }
        if (cleanAct) member.activity = cleanAct;
        if (sessionId && typeof sessionId === 'string' && sessionId.trim()) {
          member.sessionId = sessionId.trim();
        }
        if (cwd && typeof cwd === 'string' && cwd.trim()) {
          member.cwd = cwd.trim();
        }
      }
    });
  }

  /**
   * 进程启动自愈（对齐原生 Swarm 重启收敛）：
   * 遍历全部项目分仓，将来自旧进程意外中断的孤立 working 任务与成员收敛为已中断/idle，避免面板永久卡在假活跃态。
   */
  async function reconcileStaleWorking() {
    const { root } = await withRootMutation((rootDraft) => {
      const nowIso = new Date().toISOString();
      let changed = false;
      for (const bucket of Object.values(rootDraft.projects)) {
        let bucketChanged = false;
        for (const task of bucket.tasks) {
          if (task.state === 'working' && !isPidAlive(task.ownerPid)) {
            task.state = 'error';
            task.finishedAt = nowIso;
            task.summary = 'MCP 服务重启，任务已中断';
            bucketChanged = true;
          }
        }
        const workingMembers = new Set(bucket.tasks.filter((t) => t.state === 'working').map((t) => t.memberId));
        for (const member of bucket.members) {
          if (member.id !== 'coordinator' && member.status === 'working' && !workingMembers.has(member.id)) {
            member.status = 'idle';
            delete member.activity;
            bucketChanged = true;
          }
        }
        if (bucketChanged) {
          bucket.updatedAt = nowIso;
          changed = true;
        }
      }
      return changed;
    });
    return buildProjectSnapshot(root);
  }

  /**
   * 归档指定项目分仓的成员（标为 archived 并恢复 idle，对齐原生 Swarm 的 Retired 折叠区）。
   */
  async function archiveMember(memberId, { cwd, projectKey } = {}) {
    const targetId = typeof memberId === 'string' ? memberId.trim() : '';
    if (!targetId || targetId === 'coordinator') {
      return getSnapshot({ cwd, projectKey, requireExisting: true });
    }
    const nowIso = new Date().toISOString();
    let resolvedKey = projectKey;
    const { root } = await withRootMutation((rootDraft) => {
      const bucket = resolveProjectBucket(rootDraft, {
        cwd,
        projectKey,
        createIfMissing: false,
        requireExisting: true,
      });
      resolvedKey = bucket.key;
      const m = bucket.members.find((item) => item.id === targetId);
      if (!m) return;
      bucket.updatedAt = nowIso;
      m.archived = true;
      if (m.status !== 'working') {
        m.status = 'idle';
      }
      delete m.activity;
    });
    return buildProjectSnapshot(root, { projectKey: resolvedKey });
  }

  /**
   * 一键收敛当前项目分仓的所有历史异常成员：将其恢复为待命并归档，消除过时红点。
   */
  async function archiveErrors({ cwd, projectKey } = {}) {
    const nowIso = new Date().toISOString();
    let resolvedKey = projectKey;
    const { root } = await withRootMutation((rootDraft) => {
      const bucket = resolveProjectBucket(rootDraft, {
        cwd,
        projectKey,
        createIfMissing: false,
        requireExisting: true,
      });
      resolvedKey = bucket.key;
      let changed = false;
      for (const m of bucket.members) {
        if (m.id !== 'coordinator' && (m.status === 'error' || m.status === 'blocked')) {
          m.status = 'idle';
          m.archived = true;
          delete m.activity;
          changed = true;
        }
      }
      if (changed) {
        bucket.updatedAt = nowIso;
      }
    });
    return buildProjectSnapshot(root, { projectKey: resolvedKey });
  }

  /**
   * 工具执行完成后自动埋点：更新所属项目分仓的任务卡状态与耗时、恢复成员 idle/error、记录回报边与流水。
   */
  async function finishDispatch(dispatchCtx, { ok, paused = false, summary, detail, sessionId, cwd, model }) {
    if (!dispatchCtx || !dispatchCtx.taskId) {
      return;
    }
    const nowIso = new Date().toISOString();
    const durationMs =
      typeof dispatchCtx.startedAtMs === 'number'
        ? Math.max(0, Date.now() - dispatchCtx.startedAtMs)
        : undefined;

    await withRootMutation((root) => {
      const dispatch = findWorkingDispatch(root, dispatchCtx);
      if (!dispatch) return false;
      const { state, task } = dispatch;
      state.updatedAt = nowIso;
      const targetState = paused ? 'paused' : ok ? 'done' : 'error';
      const cleanSummary = truncateText(
        summary || (paused ? '任务已暂停（可按 session_id 续跑）' : ok ? '执行完成' : '执行失败'),
        220
      );

      task.state = targetState;
      if (sessionId) task.sessionId = sessionId;
      if (cwd || task.cwd || state.cwd) task.cwd = normalizeProjectCwd(cwd || task.cwd || state.cwd);
      delete task.ownerPid;
      task.finishedAt = nowIso;
      if (durationMs !== undefined) task.durationMs = durationMs;
      if (model && model.trim()) task.model = model.trim();
      task.summary = cleanSummary;

      const member = state.members.find((m) => m.id === dispatchCtx.memberId);
      const fullReportDetail = truncateDetailText(detail || summary || cleanSummary, 6000);
      if (member) {
        // 若该成员下仍有其他进行中任务，保持 working；否则恢复为 idle/error 并清空实时活动行
        const hasOtherWorking = state.tasks.some(
          (t) => t.memberId === member.id && t.id !== dispatchCtx.taskId && t.state === 'working'
        );
        member.status = hasOtherWorking ? 'working' : paused || ok ? 'idle' : 'error';
        member.archived = false;
        if (!hasOtherWorking) {
          delete member.activity;
          // 正常完工时将残留进行中/待执行步骤统一收敛为已完成，避免完工后还停在蓝色进行中箭头
          if (ok && !paused && Array.isArray(member.todos) && member.todos.length > 0) {
            member.todos = member.todos.map((item) =>
              item.status === 'deleted' ? item : { ...item, status: 'completed' }
            );
            const activeCount = member.todos.filter((item) => item.status !== 'deleted').length;
            if (activeCount > 0) {
              member.stepTotal = activeCount;
              member.stepIndex = activeCount;
            }
          }
        }
        // 将本轮最终结果/暂停状态写入成员只读会话流末尾（避免与最后一条 say 重复）
        if (!Array.isArray(member.sessionLog)) {
          member.sessionLog = [];
        }
        const finalLogText = truncateDetailText(
          paused || !ok ? cleanSummary : fullReportDetail || cleanSummary,
          1600
        );
        if (finalLogText) {
          const finalEntry = {
            kind: paused || !ok ? 'status' : 'result',
            at: nowIso,
            text: finalLogText,
          };
          const prev = member.sessionLog[member.sessionLog.length - 1];
          if (
            prev &&
            prev.kind === 'say' &&
            prev.text &&
            (finalLogText.startsWith(prev.text.slice(0, 60)) || prev.text.startsWith(finalLogText.slice(0, 60)))
          ) {
            member.sessionLog[member.sessionLog.length - 1] = finalEntry;
          } else {
            member.sessionLog.push(finalEntry);
          }
          if (member.sessionLog.length > 32) {
            member.sessionLog = member.sessionLog.slice(-32);
          }
        }
        member.lastActiveAt = nowIso;
        if (sessionId) member.sessionId = sessionId;
        if (cwd) member.cwd = cwd;
      }

      // 若 claude_run / claude_resume 返回了 sessionId 且该 cwd 已有激活记录，同步记录最新 sessionId 便于恢复记忆
      if ((ok || paused) && sessionId && state.cwd) {
        const effectiveModel = (model && model.trim()) || member?.model || 'default';
        const activation = root.activations.find((a) => isSameCwd(a.cwd, state.cwd));
        if (activation) {
          activation.updatedAt = nowIso;
          if (!Array.isArray(activation.roles)) {
            activation.roles = [];
          }
          const roleName = dispatchCtx.roleName?.trim();
          const sameModel = activation.roles.filter((r) => r.model === effectiveModel);
          const matchedRole = activation.roles.find((r) => r.name === roleName) ||
            activation.roles.find((r) => r.name === member?.name) ||
            (!roleName && (activation.roles.find((r) => r.sessionId === sessionId) ||
              (sameModel.length === 1 ? sameModel[0] : undefined)));
          if (matchedRole) {
            matchedRole.sessionId = sessionId;
            if (effectiveModel !== 'default') {
              matchedRole.model = effectiveModel;
            }
          } else {
            activation.roles.push({
              name: member?.name || effectiveModel,
              model: effectiveModel,
              sessionId,
            });
          }
        }
      }

      upsertEdge(state, {
        from: dispatchCtx.memberId,
        to: 'coordinator',
        label: paused ? 'paused' : ok ? 'result' : 'error',
        at: nowIso,
      });

      pushFeed(state, {
        at: nowIso,
        from: dispatchCtx.memberId,
        to: 'coordinator',
        type: paused ? 'status' : ok ? 'report' : 'error',
        taskId: dispatchCtx.taskId,
        model: member?.model,
        summary: cleanSummary,
        ...(fullReportDetail ? { detail: fullReportDetail } : {}),
      });
    });
  }

  /**
   * 兜底将指定项目分仓内匹配成员/全部残留 working 任务收敛为 paused + idle（配合前端/总控一键暂停）。
   * 说明：默认仅直接收敛非托管的手工任务；对已确认无活跃/未确认后台进程对应的托管僵尸任务，须经 orphanTaskIds 显式授权才收敛。
   */
  async function pauseWorkingTasks({
    cwd,
    projectKey,
    memberId,
    roleName,
    taskId,
    taskIds,
    orphanTaskIds,
    boardGeneration,
    all = false,
    reason,
  } = {}) {
    const cleanMemberId = memberId?.trim();
    const cleanRole = roleName?.trim();
    const wantedIds = taskIds ? new Set(taskIds) : null;
    const allowedOrphanIds = orphanTaskIds ? new Set(orphanTaskIds) : null;
    const pausedTaskIds = [];
    const nowIso = new Date().toISOString();
    let resolvedKey;

    const { root } = await withRootMutation((rootDraft) => {
      const bucket = resolveProjectBucket(rootDraft, { cwd, projectKey, createIfMissing: false, requireExisting: true });
      resolvedKey = bucket.key;
      if (boardGeneration !== undefined && bucket.boardGeneration !== boardGeneration) return false;
      const memberIds = new Set(bucket.members.filter((member) =>
        cleanMemberId ? member.id === cleanMemberId : cleanRole && member.name === cleanRole
      ).map((member) => member.id));
      const affectedMembers = new Set();
      for (const task of bucket.tasks) {
        if (task.state !== 'working' || (wantedIds && !wantedIds.has(task.id))) continue;
        if (taskId && task.id !== taskId) continue;
        if (!wantedIds && !taskId && !all && !memberIds.has(task.memberId)) continue;
        // 托管任务通常由执行回调收敛；仅当调用方确认其已无对应活跃/未确认后台进程并列入 orphanTaskIds 时，才允许兜底收敛。
        const managed = task.dispatchTool || ['claude-cli', 'magpie-api'].includes(task.harness);
        if (managed && !allowedOrphanIds?.has(task.id)) continue;
        task.state = 'paused';
        if (!task.cwd && bucket.cwd) task.cwd = bucket.cwd;
        delete task.ownerPid;
        task.finishedAt = nowIso;
        task.summary = truncateText(
          reason || (managed ? '残留任务已标为暂停（后台无活跃进程）' : '手工任务记录已标为暂停'),
          220
        );
        pausedTaskIds.push(task.id);
        affectedMembers.add(task.memberId);
      }
      if (pausedTaskIds.length === 0) return false;
      for (const member of bucket.members) {
        if (member.id === 'coordinator' || !affectedMembers.has(member.id)) continue;
        if (bucket.tasks.some((task) => task.memberId === member.id && task.state === 'working')) continue;
        member.status = 'idle';
        delete member.activity;
        member.lastActiveAt = nowIso;
      }
      bucket.updatedAt = nowIso;
      return true;
    });

    return { ...buildProjectSnapshot(root, { projectKey: resolvedKey }), pausedTaskIds };
  }

  /**
   * 协调者主动更新指定项目分仓的总目标、工作线程分组、手动登记/更新任务卡、清退成员/重置看板，或管理项目级协同激活态。
   */
  async function updatePlan({
    goal,
    threads,
    task,
    cwd,
    active,
    mode,
    activationNote,
    roles,
    leaderName,
    conversationId,
    retireMembers,
    resetBoard,
  } = {}) {
    const nowIso = new Date().toISOString();
    let targetProjectKey = '';
    const { root } = await withRootMutation((rootDraft) => {
      const canCreate = (resetBoard !== true && !retireMembers?.length) || active === true;
      const draft = resolveProjectBucket(rootDraft, {
        cwd,
        createIfMissing: canCreate,
        requireExisting: !canCreate,
        setActive: Boolean(cwd && cwd.trim()),
      });
      targetProjectKey = draft.key;
      draft.updatedAt = nowIso;

      if (typeof conversationId === 'string' && conversationId.trim()) {
        draft.coordinatorConversationId = conversationId.trim();
      }

      // 1. 若请求 resetBoard: true，先清空当前项目分仓的任务/成员/连线/流水（保留项目级 activations 与其他项目仓），随后再应用本次传入的字段
      if (resetBoard === true) {
        const empty = createEmptySwarmState(nowIso);
        draft.boardGeneration += 1;
        draft.goal = empty.goal;
        draft.threads = [];
        draft.members = empty.members;
        draft.tasks = [];
        draft.edges = [];
        draft.feed = [];
      }

      // 1.5 若传入 leaderName，更新当前项目分仓的总控显示名（内部 id 保持 coordinator 稳定不断链）
      if (typeof leaderName === 'string' && leaderName.trim()) {
        const cleanLeaderName = truncateText(leaderName.trim(), 32);
        let coord = draft.members.find((m) => m.id === 'coordinator');
        if (!coord) {
          coord = createDefaultCoordinator(nowIso);
          draft.members.unshift(coord);
        }
        coord.name = cleanLeaderName;
      }

      // 2. 若请求 retireMembers（角色名/ID 数组或 ["*"] 全部清退），将目标非总控成员归档退场（保留历史审计消息）
      if (Array.isArray(retireMembers) && retireMembers.length > 0 && resetBoard !== true) {
        const targets = retireMembers.map((x) => String(x || '').trim()).filter(Boolean);
        const retireAll = targets.some((t) => t === '*' || t.toLowerCase() === 'all');
        const targetSet = new Set(targets.map((t) => t.toLowerCase()));
        const retiredNames = [];

        for (const m of draft.members) {
          if (m.id === 'coordinator') continue;
          const matched =
            retireAll ||
            targetSet.has(m.id.toLowerCase()) ||
            targetSet.has(String(m.name || '').toLowerCase()) ||
            targetSet.has(String(m.role || '').toLowerCase());
          if (matched && !m.archived) {
            m.archived = true;
            if (m.status !== 'working') {
              m.status = 'idle';
            }
            delete m.activity;
            retiredNames.push(m.name || m.id);
          }
        }

        if (retiredNames.length > 0) {
          // 同步清理项目激活记录中已清退的角色映射
          const retiredLower = new Set(retiredNames.map((n) => n.toLowerCase()));
          for (const act of rootDraft.activations) {
            if (!Array.isArray(act.roles)) continue;
            if (!isSameCwd(act.cwd, draft.cwd)) continue;
            act.roles = retireAll
              ? []
              : act.roles.filter((r) => !retiredLower.has(String(r.name || '').toLowerCase()));
          }
          pushFeed(draft, {
            at: nowIso,
            from: 'coordinator',
            to: 'coordinator',
            type: 'plan',
            model: 'Gemini',
            summary: `清退归档成员（${retiredNames.length} 名）：${retiredNames.join('、')}`,
          });
        }
      }

      const hasActivationUpdate =
        typeof cwd === 'string' &&
        cwd.trim() !== '' &&
        (active !== undefined ||
          mode !== undefined ||
          activationNote !== undefined ||
          roles !== undefined);

      if (hasActivationUpdate) {
        const normalizedCwd = normalizeProjectCwd(cwd);
        const existingIdx = rootDraft.activations.findIndex((a) => isSameCwd(a.cwd, normalizedCwd));
        const existing = existingIdx >= 0 ? rootDraft.activations[existingIdx] : null;

        const nextActive = active !== undefined ? Boolean(active) : existing ? existing.active : true;
        const nextMode =
          mode === 'heavy-swarm' || mode === 'default'
            ? mode
            : existing?.mode || 'default';
        const nextNote =
          typeof activationNote === 'string'
            ? redactBoardText(activationNote).trim() || undefined
            : existing?.note;
        const normalizedRoles =
          roles !== undefined ? normalizeActivationRoles(roles) : existing?.roles;

        const nextRecord = {
          cwd: normalizedCwd,
          active: nextActive,
          mode: nextMode,
          ...(nextNote ? { note: nextNote } : {}),
          ...(normalizedRoles ? { roles: normalizedRoles } : {}),
          updatedAt: nowIso,
        };

        if (existingIdx >= 0) {
          rootDraft.activations[existingIdx] = nextRecord;
        } else {
          rootDraft.activations.unshift(nextRecord);
        }

        pushFeed(draft, {
          at: nowIso,
          from: 'coordinator',
          to: 'coordinator',
          type: 'plan',
          model: 'Gemini',
          summary: nextActive
            ? `激活项目协同（${nextMode}）：${normalizedCwd}`
            : `关闭项目协同：${normalizedCwd}`,
        });
      }

      if (goal && typeof goal === 'object') {
        if (typeof goal.title === 'string' && goal.title.trim()) {
          draft.goal.title = redactBoardText(goal.title).trim();
        }
        if (typeof goal.line === 'string' && goal.line.trim()) {
          draft.goal.line = redactBoardText(goal.line).trim();
        }
      }

      if (Array.isArray(threads)) {
        draft.threads = threads
          .filter((t) => t && typeof t.id === 'string' && t.id.trim())
          .map((t) => ({
            id: t.id.trim(),
            title: String(t.title || t.id).trim(),
            goal: String(t.goal || '').trim(),
            taskIds: Array.isArray(t.taskIds)
              ? t.taskIds.filter((x) => typeof x === 'string')
              : [],
          }));
      }

      if (task && typeof task === 'object') {
        const taskId =
          typeof task.id === 'string' && task.id.trim() ? task.id.trim() : nextId('task');
        const existing = draft.tasks.find((item) => item.id === taskId);
        const roleName =
          typeof task.role_name === 'string' && task.role_name.trim()
            ? task.role_name.trim()
            : typeof task.roleName === 'string' && task.roleName.trim()
              ? task.roleName.trim()
              : '';
        const explicitMemberId =
          typeof task.memberId === 'string' && task.memberId.trim() ? task.memberId.trim() : '';
        const harness =
          typeof task.harness === 'string' && task.harness.trim()
            ? task.harness.trim()
            : existing?.harness || 'antigravity';
        const model =
          typeof task.model === 'string' && task.model.trim()
            ? task.model.trim()
            : existing?.model || 'Gemini';
        const validStates = new Set(['pending', 'working', 'done', 'error', 'blocked', 'paused']);
        const nextState = validStates.has(task.state) ? task.state : existing?.state || 'pending';
        const terminal = ['done', 'error', 'paused'].includes(nextState);
        const taskSession = typeof task.sessionId === 'string' ? task.sessionId.trim() : '';
        const taskCwd = normalizeProjectCwd(task.cwd) || existing?.cwd || draft.cwd;

        let memberId = explicitMemberId || existing?.memberId || '';
        let resolvedIdentity = null;
        if (!memberId) {
          if (roleName || harness !== 'antigravity' || model !== 'Gemini') {
            resolvedIdentity = resolveMemberIdentity({
              harness,
              model,
              roleName,
              existingMembers: draft.members,
            });
            memberId = resolvedIdentity.id;
          } else {
            memberId = 'coordinator';
          }
        } else if (memberId !== 'coordinator' && roleName) {
          resolvedIdentity = resolveMemberIdentity({
            harness,
            model,
            roleName,
            existingMembers: draft.members,
          });
        }

        const isExternalTask = memberId !== 'coordinator' || Boolean(roleName);
        const isNewOrRestart = !existing || (existing.state !== 'working' && nextState === 'working');
        const cleanTitle = truncateText(
          typeof task.title === 'string' && task.title.trim()
            ? task.title.trim()
            : existing?.title || '协同任务',
          80
        );
        const cleanSummary =
          typeof task.summary === 'string' ? truncateText(task.summary, 220) : existing?.summary || '';

        if (existing) {
          existing.title = cleanTitle;
          existing.memberId = memberId;
          existing.model = model;
          existing.harness = harness;
          existing.state = nextState;
          if (taskSession) existing.sessionId = taskSession;
          if (taskCwd) existing.cwd = taskCwd;
          if (nextState === 'working' && isNewOrRestart) {
            existing.ownerPid = process.pid;
            existing.startedAt = nowIso;
            delete existing.finishedAt;
            delete existing.durationMs;
          }
          if (nextState !== 'working') delete existing.ownerPid;
          if (typeof task.summary === 'string') {
            existing.summary = cleanSummary;
          }
          if (terminal) {
            existing.finishedAt ||= nowIso;
            if (existing.durationMs === undefined && existing.startedAt) {
              const startedMs = Date.parse(existing.startedAt);
              if (Number.isFinite(startedMs)) {
                existing.durationMs = Math.max(0, Date.now() - startedMs);
              }
            }
          }
        } else {
          draft.tasks.unshift({
            id: taskId,
            title: cleanTitle,
            memberId,
            model,
            harness,
            state: nextState,
            startedAt: nowIso,
            ...(nextState === 'working' ? { ownerPid: process.pid } : {}),
            ...(terminal ? { finishedAt: nowIso } : {}),
            ...(taskSession ? { sessionId: taskSession } : {}),
            ...(taskCwd ? { cwd: taskCwd } : {}),
            summary: cleanSummary || (nextState === 'working' ? '正在执行中...' : ''),
          });
        }

        // 若指定 thread_id / threadId 且存在于 threads 中，自动将任务归入该工作线
        const threadId =
          typeof task.thread_id === 'string' && task.thread_id.trim()
            ? task.thread_id.trim()
            : typeof task.threadId === 'string' && task.threadId.trim()
              ? task.threadId.trim()
              : '';
        if (threadId) {
          const targetThread = draft.threads.find((th) => th.id === threadId);
          if (targetThread) {
            if (!Array.isArray(targetThread.taskIds)) {
              targetThread.taskIds = [];
            }
            if (!targetThread.taskIds.includes(taskId)) {
              targetThread.taskIds.push(taskId);
            }
          }
        }

        // 同步更新或创建成员状态、调用次数、关系连线与看板流水
        let targetMember = draft.members.find((m) => m.id === memberId);
        if (isExternalTask) {
          const hasOtherWorking = draft.tasks.some(
            (t) => t.memberId === memberId && t.id !== taskId && t.state === 'working'
          );
          const nextMemberStatus =
            nextState === 'working' || hasOtherWorking
              ? 'working'
              : nextState === 'error'
                ? 'error'
                : nextState === 'blocked'
                  ? 'blocked'
                  : 'idle';

          const cleanDisplayName = resolvedIdentity
            ? resolvedIdentity.name
            : sanitizeDisplayRoleName(roleName || targetMember?.name || memberId, model || '协同成员');
          const cleanDisplayRole = resolvedIdentity
            ? resolvedIdentity.role
            : sanitizeDisplayRoleName(roleName || targetMember?.role || memberId, '协同成员');

          if (!targetMember) {
            targetMember = {
              id: memberId,
              name: cleanDisplayName,
              role: cleanDisplayRole,
              harness,
              model,
              status: nextMemberStatus,
              calls: 1,
              lastActiveAt: nowIso,
            };
            draft.members.push(targetMember);
          } else {
            if (roleName) {
              targetMember.name = cleanDisplayName;
              targetMember.role = cleanDisplayRole;
            }
            targetMember.harness = harness;
            targetMember.model = model;
            targetMember.status = nextMemberStatus;
            targetMember.lastActiveAt = nowIso;
            if (isNewOrRestart) {
              targetMember.calls = (targetMember.calls || 0) + 1;
            }
          }

          if (isNewOrRestart) {
            const coord = draft.members.find((m) => m.id === 'coordinator');
            if (coord) {
              coord.calls = (coord.calls || 0) + 1;
              coord.lastActiveAt = nowIso;
            }
          }

          if (nextState === 'working' || nextState === 'pending') {
            upsertEdge(draft, {
              from: 'coordinator',
              to: memberId,
              label: 'plan',
              at: nowIso,
            });
            pushFeed(draft, {
              at: nowIso,
              from: 'coordinator',
              to: memberId,
              type: 'dispatch',
              model,
              summary: `派发任务（${targetMember.name}）：${cleanTitle}`,
            });
          } else {
            // 若直接一步登记为 done/error/blocked（未经历 working），补齐派工边以便关系图展示完整双向连线
            if (!existing) {
              upsertEdge(draft, {
                from: 'coordinator',
                to: memberId,
                label: 'plan',
                at: nowIso,
              });
            }
            upsertEdge(draft, {
              from: memberId,
              to: 'coordinator',
              label: nextState === 'error' ? 'error' : 'result',
              at: nowIso,
            });
            pushFeed(draft, {
              at: nowIso,
              from: memberId,
              to: 'coordinator',
              type: nextState === 'error' ? 'error' : 'report',
              model,
              summary: cleanSummary || `${cleanTitle}（${nextState}）`,
            });
          }
        } else {
          pushFeed(draft, {
            at: nowIso,
            from: 'coordinator',
            to: memberId,
            type: 'plan',
            model,
            summary: `计划更新：${cleanTitle} (${nextState})`,
          });
        }
      } else if (goal || threads) {
        pushFeed(draft, {
          at: nowIso,
          from: 'coordinator',
          to: 'coordinator',
          type: 'plan',
          model: 'Gemini',
          summary: `更新协同目标：${draft.goal.title}`,
        });
      }
    });

    return buildProjectSnapshot(root, { projectKey: targetProjectKey });
  }

  return {
    stateFile,
    getSnapshot,
    clear,
    startDispatch,
    updateDispatchProgress,
    finishDispatch,
    reconcileStaleWorking,
    archiveMember,
    archiveErrors,
    pauseWorkingTasks,
    updatePlan,
  };
}

/**
 * 格式化状态快照的简洁中文摘要（用于 tool response content）。
 */
export function formatSwarmSnapshotText(snapshot) {
  const counts = {
    working: 0,
    pending: 0,
    done: 0,
    error: 0,
    blocked: 0,
    paused: 0,
  };
  for (const t of snapshot.tasks || []) {
    if (Object.hasOwn(counts, t.state)) {
      counts[t.state] += 1;
    }
  }
  const activeProjects = (snapshot.activations || []).filter((a) => a && a.active);
  const allMembers = snapshot.members || [];
  const coordMember = allMembers.find((m) => m.id === 'coordinator');
  const leaderLabel = coordMember?.name || 'Coordinator';
  const activeMembersCount = allMembers.filter((m) => m.id === 'coordinator' || !m.archived).length;
  const archivedCount = allMembers.length - activeMembersCount;
  const memberText =
    archivedCount > 0 ? `${activeMembersCount}（已归档 ${archivedCount}）` : `${activeMembersCount}`;
  const projectTag = snapshot.currentProject?.label
    ? `［${snapshot.currentProject.label}］`
    : '';
  const lines = [
    `Magpie Swarm 调度台状态${projectTag}（更新时间：${snapshot.updatedAt}）`,
    `项目总控：${leaderLabel} | 总目标：${snapshot.goal?.title || '未设置'} — ${snapshot.goal?.line || ''}`,
    `在岗成员：${memberText} | 任务总计：${snapshot.tasks?.length || 0}（进行中 ${counts.working} / 待办 ${counts.pending} / 已完成 ${counts.done} / 已暂停 ${counts.paused} / 异常 ${counts.error + counts.blocked}）| 连线数：${snapshot.edges?.length || 0}`,
  ];

  if (activeProjects.length === 0) {
    lines.push('当前无激活的 Magpie 协同项目。');
  } else {
    lines.push(`已激活的 Magpie 协同项目（共 ${activeProjects.length} 个）：`);
    for (const act of activeProjects) {
      const roleSummary =
        Array.isArray(act.roles) && act.roles.length > 0
          ? act.roles
              .map(
                (r) =>
                  `${r.name}(${r.model}${r.sessionId ? `, session_id: ${r.sessionId}` : ''})`
              )
              .join('；')
          : '尚未记录角色 session_id';
      const noteText = act.note ? ` | 备注: ${act.note}` : '';
      lines.push(
        `- ${act.cwd} | 模式: ${act.mode}${noteText} | 角色: ${roleSummary}`
      );
    }
  }

  if (snapshot.feed && snapshot.feed.length > 0) {
    lines.push(`最新动态：${snapshot.feed[0].summary}`);
  }
  return lines.join('\n');
}
