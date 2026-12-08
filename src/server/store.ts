import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  BridgeSettings,
  BridgeTask,
  HourlyCounterState,
  ProcessState,
  RunUsage,
  TaskLimitInfo,
  TaskWorktree,
  TemplateSuite,
} from '../shared/types.ts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SUITES,
  ROLE_SUITE,
  DEFAULT_REVIEW_PROMPT,
  normalizeDelegationLoopMode,
  normalizeModelOptions,
  normalizeReasoningEffort,
} from '../shared/default-presets.ts';
import { normalizeTokenUsageCounts, tokenCount } from '../shared/usage.ts';
import { canonicalizeCwd } from './git-utils.ts';
import { desktopDelivery } from './desktop-wake.ts';

const MAX_STORED_TASKS = 100;
const HOUR_MS = 60 * 60 * 1000;
const ATOMIC_RENAME_RETRY_DELAYS_MS = [15, 30, 50, 80, 120, 180, 250] as const;
const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleepSignal = new Int32Array(new SharedArrayBuffer(4));
let atomicWriteSeq = 0;

function normalizeConversationSessionIdleMinutes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1440, Math.round(value)))
    : DEFAULT_SETTINGS.conversationSessionIdleMinutes;
}

function normalizeConversationSessionContextLimitPercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : DEFAULT_SETTINGS.conversationSessionContextLimitPercent;
}

function normalizeReusableWorktree(value: unknown): TaskWorktree | undefined {
  if (!value || typeof value !== 'object') return;
  const { root, dir, cwd, branch, target } = value as Partial<TaskWorktree>;
  const isAbsolute = (p: unknown): p is string => typeof p === 'string' && path.isAbsolute(p);
  if (!isAbsolute(root) || !isAbsolute(dir) || !isAbsolute(cwd) ||
      typeof branch !== 'string' || !branch.trim() || typeof target !== 'string' || !target.trim()) return;
  const relative = path.relative(dir, cwd);
  if (!path.relative(root, dir) || relative === '..' ||
      relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
  return { root, dir, cwd, branch, target };
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(sleepSignal, 0, 0, ms);
}

export function createIdleProcessState(): ProcessState {
  return {
    pid: null,
    pidStartTime: null,
    phase: 'idle',
    exitCode: null,
    exitSignal: null,
    cleanExit: null,
    lastEventAt: null,
    exitedAt: null,
  };
}

function normalizeProcessState(raw: unknown): ProcessState {
  const base = createIdleProcessState();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<ProcessState>;
  const validPhases = new Set(['idle', 'spawning', 'running', 'exiting', 'verifying', 'exited']);
  return {
    pid: typeof obj.pid === 'number' && Number.isInteger(obj.pid) && obj.pid > 0 ? obj.pid : null,
    pidStartTime: typeof obj.pidStartTime === 'string' && obj.pidStartTime.trim() ? obj.pidStartTime : null,
    ...(typeof obj.launcherName === 'string' && /^(?:node|cmd)$/.test(obj.launcherName) ? { launcherName: obj.launcherName } : {}),
    phase: typeof obj.phase === 'string' && validPhases.has(obj.phase) ? obj.phase : 'idle',
    exitCode: typeof obj.exitCode === 'number' ? obj.exitCode : null,
    exitSignal: typeof obj.exitSignal === 'string' ? obj.exitSignal : null,
    cleanExit: typeof obj.cleanExit === 'boolean' ? obj.cleanExit : null,
    lastEventAt: typeof obj.lastEventAt === 'string' ? obj.lastEventAt : null,
    exitedAt: typeof obj.exitedAt === 'string' ? obj.exitedAt : null,
  };
}

function normalizeLimitInfo(raw: unknown): TaskLimitInfo | null | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<TaskLimitInfo>;
  if (obj.kind !== 'usage_limit' && obj.kind !== 'rate_limit' && obj.kind !== 'auth') {
    return undefined;
  }
  const retryAfterSource =
    obj.retryAfterSource === 'rollout' || obj.retryAfterSource === 'message'
      ? obj.retryAfterSource
      : null;
  return {
    kind: obj.kind,
    retryAfterIso: typeof obj.retryAfterIso === 'string' ? obj.retryAfterIso : null,
    retryAfterSource,
    ...(typeof obj.codexErrorInfo === 'string' && obj.codexErrorInfo
      ? { codexErrorInfo: obj.codexErrorInfo }
      : {}),
    ...(obj.rateLimits && typeof obj.rateLimits === 'object' ? { rateLimits: obj.rateLimits } : {}),
  };
}

function normalizeRunUsage(raw: unknown): RunUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<RunUsage>;
  if (obj.source !== 'rollout' && obj.source !== 'stdout') return undefined;
  const counts = normalizeTokenUsageCounts(raw);
  if (!counts) return undefined;
  const steps = tokenCount(obj.steps);
  const firstStepInputTokens = tokenCount(obj.firstStepInputTokens);
  const firstStepCachedInputTokens = tokenCount(obj.firstStepCachedInputTokens);
  const contextTokens = tokenCount(obj.contextTokens);
  const contextWindow = tokenCount(obj.contextWindow);
  const sessionTotal = normalizeTokenUsageCounts(obj.sessionTotal);
  return {
    ...counts,
    source: obj.source,
    ...(steps !== undefined ? { steps } : {}),
    ...(firstStepInputTokens !== undefined ? { firstStepInputTokens } : {}),
    ...(firstStepInputTokens !== undefined && firstStepCachedInputTokens !== undefined
      ? { firstStepCachedInputTokens: Math.min(firstStepCachedInputTokens, firstStepInputTokens) } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(typeof obj.resolvedModel === 'string' && obj.resolvedModel.trim() ? { resolvedModel: obj.resolvedModel.trim() } : {}),
    ...(typeof obj.resolvedEffort === 'string' && obj.resolvedEffort.trim() ? { resolvedEffort: obj.resolvedEffort.trim() } : {}),
    ...(sessionTotal ? { sessionTotal } : {}),
  };
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(fallback)) {
      throw new Error('unexpected JSON structure');
    }
    return value as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(fallback);
    const reason = err instanceof SyntaxError ? 'invalid JSON' : (err as Error).message;
    throw new Error(`Failed to load bridge data: ${filePath} (${reason})`, { cause: err });
  }
}

export interface AtomicWriteHooks {
  renameSync?: typeof fs.renameSync;
  sleepMs?: (ms: number) => void;
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  hooks: AtomicWriteHooks = {},
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  const doRename = hooks.renameSync ?? fs.renameSync;
  const doSleep = hooks.sleepMs ?? sleepSync;
  const maxAttempts = ATOMIC_RENAME_RETRY_DELAYS_MS.length + 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      doRename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !TRANSIENT_LOCK_CODES.has(code) || attempt >= ATOMIC_RENAME_RETRY_DELAYS_MS.length) {
        break;
      }
      doSleep(ATOMIC_RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore
  }
  throw lastErr;
}

export interface BridgeStoreOptions {
  onRecoverActivePid?: (pid: number, taskId: string, pidStartTime: string | null, launcherName?: string) => boolean | void;
}

export class BridgeStore {
  readonly dataDir: string;
  private tasks: BridgeTask[];
  private readonly taskVersions = new WeakMap<BridgeTask, string>();
  private suites: TemplateSuite[];
  private settings: BridgeSettings;
  private hourlyCounter: HourlyCounterState;

  constructor(dataDir: string, options: BridgeStoreOptions = {}) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });

    const loadedSettings = readJson<Partial<BridgeSettings>>(
      this.settingsPath,
      DEFAULT_SETTINGS,
    );
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...loadedSettings,
      defaultSandbox:
        loadedSettings.defaultSandbox === 'read-only' ? 'read-only' : 'workspace-write',
      allowAutoVerify:
        typeof loadedSettings.allowAutoVerify === 'boolean'
          ? loadedSettings.allowAutoVerify
          : DEFAULT_SETTINGS.allowAutoVerify,
      delegationLoopMode: normalizeDelegationLoopMode(loadedSettings.delegationLoopMode),
      autoResumeRework:
        typeof loadedSettings.autoResumeRework === 'boolean'
          ? loadedSettings.autoResumeRework
          : DEFAULT_SETTINGS.autoResumeRework,
      conversationSessionReuse: loadedSettings.conversationSessionReuse === true,
      conversationSessionIdleMinutes: normalizeConversationSessionIdleMinutes(loadedSettings.conversationSessionIdleMinutes),
      conversationSessionContextLimitPercent: normalizeConversationSessionContextLimitPercent(loadedSettings.conversationSessionContextLimitPercent),
      modelOptions: normalizeModelOptions(loadedSettings.modelOptions),
      reviewDefaultModel: typeof (loadedSettings.reviewDefaultModel ?? loadedSettings.defaultModel) === 'string'
        ? (loadedSettings.reviewDefaultModel ?? loadedSettings.defaultModel ?? '').trim() : '',
      reviewDefaultReasoningEffort: normalizeReasoningEffort(loadedSettings.reviewDefaultReasoningEffort ?? loadedSettings.defaultReasoningEffort),
      defaultModel:
        typeof loadedSettings.defaultModel === 'string' ? loadedSettings.defaultModel.trim() : '',
      defaultReasoningEffort: normalizeReasoningEffort(loadedSettings.defaultReasoningEffort),
      worktreeMode: loadedSettings.worktreeMode === true,
      observeLocalQuota:
        typeof loadedSettings.observeLocalQuota === 'boolean'
          ? loadedSettings.observeLocalQuota
          : DEFAULT_SETTINGS.observeLocalQuota,
    };

    this.suites = readJson(this.templatesPath, DEFAULT_SUITES);
    // 仅为旧配置补一次，用户随后删除套装时应保留其选择。
    if (!loadedSettings.rolePresetsInitialized && !this.suites.some(suite => suite.id === ROLE_SUITE.id)) {
      this.suites = [structuredClone(ROLE_SUITE), ...this.suites];
    }
    const review = this.suites.find(suite => suite.id === ROLE_SUITE.id)
      ?.templates.find(template => template.id === 'codex-review');
    // 只更新旧版内置文案，保留用户编辑过的提示词和模型配置。
    if (review?.prompt === '只读审核指定改动。对照需求检查正确性、回归风险和测试覆盖，按严重程度列出问题、位置和依据。未发现问题时说明检查范围。') {
      review.prompt = DEFAULT_REVIEW_PROMPT;
    }
    this.settings.rolePresetsInitialized = true;

    this.hourlyCounter = readJson<HourlyCounterState>(this.hourlyPath, {
      windowStartIso: new Date().toISOString(),
      count: 0,
    });

    const loadedTasks = readJson<BridgeTask[]>(this.tasksPath, []);
    const now = new Date().toISOString();
    // Clean up any stale in-flight tasks from a previous server crash/restart
    this.tasks = loadedTasks.map((t) => {
      const proc = normalizeProcessState(t.process);
      const normalizedLimitInfo = normalizeLimitInfo(t.limitInfo);
      const normalized: BridgeTask = {
        ...t,
        cwd: typeof t.cwd === 'string' && t.cwd.trim() ? canonicalizeCwd(t.cwd) : '',
        reusableWorktree: normalizeReusableWorktree(t.reusableWorktree),
        model: typeof t.model === 'string' ? t.model.trim() : '',
        reasoningEffort: normalizeReasoningEffort(t.reasoningEffort),
        events: (Array.isArray(t.events) ? t.events : []).map(({ usage, ...event }) => {
          const normalizedUsage = normalizeRunUsage(usage);
          return normalizedUsage ? { ...event, usage: normalizedUsage } : event;
        }),
        process: proc,
        ...(normalizedLimitInfo ? { limitInfo: normalizedLimitInfo } : {}),
        consecutiveFailures: Number.isSafeInteger(t.consecutiveFailures) && t.consecutiveFailures! >= 0
          ? t.consecutiveFailures
          : t.status === 'failed' || t.verifyResult?.passed === false ? 1 : 0,
      };
      if (normalized.status === 'working' || normalized.status === 'queued') {
        let restartText = '服务重启，仅将任务标记为中断。';
        if (normalized.status === 'working' && proc.pid) {
          if (proc.pidStartTime) {
            let terminated = false;
            try {
              terminated = options.onRecoverActivePid?.(proc.pid, normalized.id, proc.pidStartTime, proc.launcherName) === true;
            } catch {
              // ignore orphan cleanup failure
            }
            restartText = terminated
              ? `服务重启，已核对身份并请求终止残留进程树（原 PID ${proc.pid}），任务已标记为中断。`
              : `服务重启，未验证残留进程终止（原 PID ${proc.pid}），仅将任务标记为中断。`;
          } else {
            restartText = `服务重启，缺少进程身份凭据（原 PID ${proc.pid}），仅将任务标记为中断。`;
          }
        }
        return {
          ...normalized,
          status: 'aborted' as const,
          finishedAt: now,
          updatedAt: now,
          errorMessage: 'MCP server restarted while task was active.',
          process: {
            ...proc,
            phase: 'exited',
            cleanExit: false,
            exitedAt: proc.exitedAt ?? now,
          },
          events: [
            ...normalized.events,
            {
              id: `ev_${Date.now()}_restart`,
              kind: 'system' as const,
              timestamp: now,
              text: restartText,
            },
          ],
        };
      }
      return normalized;
    });

    this.normalizeHourlyWindow();
    this.persistAll();
  }

  private get tasksPath(): string {
    return path.join(this.dataDir, 'tasks.json');
  }

  private get templatesPath(): string {
    return path.join(this.dataDir, 'templates.json');
  }

  private get settingsPath(): string {
    return path.join(this.dataDir, 'settings.json');
  }

  private get hourlyPath(): string {
    return path.join(this.dataDir, 'hourly.json');
  }

  private persistAll(): void {
    this.saveTasks();
    this.saveSuites(this.suites);
    this.saveSettings(this.settings);
    this.saveHourly();
  }

  private normalizeHourlyWindow(nowMs = Date.now()): boolean {
    const startMs = Date.parse(this.hourlyCounter.windowStartIso);
    if (!Number.isFinite(startMs) || nowMs - startMs >= HOUR_MS) {
      this.hourlyCounter = {
        windowStartIso: new Date(nowMs).toISOString(),
        count: 0,
      };
      return true;
    }
    return false;
  }

  getTasks(): BridgeTask[] {
    return this.tasks;
  }

  getTask(id: string): BridgeTask | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  taskVersion(task: BridgeTask): string {
    let version = this.taskVersions.get(task);
    if (!version) {
      version = randomUUID();
      this.taskVersions.set(task, version);
    }
    return version;
  }

  upsertTask(task: BridgeTask, candidate = task): BridgeTask[] {
    let next = this.tasks.slice();
    let evicted: BridgeTask[] = [];
    const idx = this.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      next[idx] = candidate;
    } else {
      next.unshift(candidate);
    }
    if (next.length > MAX_STORED_TASKS) {
      const excess = next.length - MAX_STORED_TASKS;
      // Never evict the task currently being upserted; evict oldest terminal tasks first.
      const evictCandidates = next
        .map((t, index) => ({
          id: t.id,
          index,
          ts: Date.parse(t.finishedAt || t.updatedAt || t.createdAt) || 0,
          terminal: t.status === 'aborted' || ((t.status === 'done' || t.status === 'failed') &&
            (!t.desktopWake || desktopDelivery(this.dataDir, t.desktopWake.runId) !== 'pending')),
        }))
        .filter((item) => item.terminal && item.id !== task.id)
        .sort((a, b) => a.ts - b.ts || b.index - a.index)
        .slice(0, excess);

      if (evictCandidates.length > 0) {
        const dropIds = new Set(evictCandidates.map((c) => c.id));
        evicted = next.filter(t => dropIds.has(t.id));
        next = next.filter((t) => !dropIds.has(t.id));
      }
    }
    this.saveTasks(next);
    if (candidate !== task) {
      Object.assign(task, candidate);
      next[next.indexOf(candidate)] = task;
    }
    this.tasks = next;
    this.taskVersions.delete(task);
    return evicted;
  }

  cancelQueuedTask(task: BridgeTask): void {
    const now = new Date().toISOString();
    const cancelled: BridgeTask = { ...task, status: 'aborted', updatedAt: now, finishedAt: now,
      errorMessage: '用户取消了排队任务。' };
    writeJsonAtomic(this.tasksPath, this.tasks.map(item => item === task ? cancelled : item));
    Object.assign(task, cancelled);
    this.taskVersions.delete(task);
  }

  deleteTask(id: string): boolean {
    const next = this.tasks.filter(task => task.id !== id);
    if (next.length === this.tasks.length) return false;
    writeJsonAtomic(this.tasksPath, next);
    this.tasks = next;
    return true;
  }

  saveTasks(tasks = this.tasks): void {
    writeJsonAtomic(this.tasksPath, tasks);
  }

  getSuites(): TemplateSuite[] {
    return this.suites;
  }

  saveSuites(suites: TemplateSuite[]): TemplateSuite[] {
    const next = suites.length > 0 ? suites : structuredClone(DEFAULT_SUITES);
    writeJsonAtomic(this.templatesPath, next);
    this.suites = next;
    return this.suites;
  }

  getSettings(): BridgeSettings {
    return this.settings;
  }

  saveSettings(patch: Partial<BridgeSettings>): BridgeSettings {
    const next: BridgeSettings = {
      ...this.settings,
      ...patch,
    };
    next.maxConcurrent = Math.max(1, Math.min(8, Math.round(Number(next.maxConcurrent) || 1)));
    const rawTimeout = Number(next.timeoutMinutes);
    next.timeoutMinutes = Number.isFinite(rawTimeout)
      ? Math.max(0, Math.min(240, Math.round(rawTimeout)))
      : 0;
    const rawCap = Number(next.hourlyCap);
    next.hourlyCap = Number.isFinite(rawCap)
      ? Math.max(0, Math.min(500, Math.round(rawCap)))
      : 0;
    next.overflowPolicy = next.overflowPolicy === 'block' ? 'block' : 'queue';
    next.worktreeMode = next.worktreeMode === true;
    next.workspaceWriteLock = Boolean(next.workspaceWriteLock);
    next.defaultSandbox = next.defaultSandbox === 'read-only' ? 'read-only' : 'workspace-write';
    next.allowAutoVerify = Boolean(next.allowAutoVerify);
    next.defaultEphemeral = Boolean(next.defaultEphemeral);
    next.delegationLoopMode = normalizeDelegationLoopMode(next.delegationLoopMode);
    next.autoResumeRework =
      typeof next.autoResumeRework === 'boolean'
        ? next.autoResumeRework
        : DEFAULT_SETTINGS.autoResumeRework;
    next.conversationSessionReuse = next.conversationSessionReuse === true;
    next.conversationSessionIdleMinutes = normalizeConversationSessionIdleMinutes(next.conversationSessionIdleMinutes);
    next.conversationSessionContextLimitPercent = normalizeConversationSessionContextLimitPercent(next.conversationSessionContextLimitPercent);
    next.modelOptions = normalizeModelOptions(next.modelOptions, this.settings.modelOptions);
    next.reviewDefaultModel = typeof next.reviewDefaultModel === 'string' ? next.reviewDefaultModel.trim() : '';
    next.reviewDefaultReasoningEffort = normalizeReasoningEffort(next.reviewDefaultReasoningEffort);
    next.defaultModel = typeof next.defaultModel === 'string' ? next.defaultModel.trim() : '';
    next.defaultReasoningEffort = normalizeReasoningEffort(next.defaultReasoningEffort);
    next.codexPath = typeof next.codexPath === 'string' ? next.codexPath.trim() : '';
    next.observeLocalQuota =
      typeof next.observeLocalQuota === 'boolean'
        ? next.observeLocalQuota
        : DEFAULT_SETTINGS.observeLocalQuota;
    writeJsonAtomic(this.settingsPath, next);
    this.settings = next;
    return this.settings;
  }

  getHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    if (this.normalizeHourlyWindow(nowMs)) this.saveHourly();
    return this.hourlyCounter;
  }

  incrementHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    this.normalizeHourlyWindow(nowMs);
    const next = { ...this.hourlyCounter, count: this.hourlyCounter.count + 1 };
    writeJsonAtomic(this.hourlyPath, next);
    this.hourlyCounter = next;
    return this.hourlyCounter;
  }

  resetHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    this.hourlyCounter = {
      windowStartIso: new Date(nowMs).toISOString(),
      count: 0,
    };
    this.saveHourly();
    return this.hourlyCounter;
  }

  private saveHourly(): void {
    writeJsonAtomic(this.hourlyPath, this.hourlyCounter);
  }
}
