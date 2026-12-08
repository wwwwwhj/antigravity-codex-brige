import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BridgeSettings,
  BridgeSnapshot,
  BridgeTask,
  CodexBinaryInfo,
  CodexRateLimitsSnapshot,
  ReasoningEffort,
  RunUsage,
  SandboxMode,
  TaskEvent,
  TaskProgress,
  TaskWorktree,
  TemplateSuite,
  TokenUsageCounts,
} from '../shared/types.ts';
import { mergeRunUsages, sumTokenUsage } from '../shared/usage.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';
import {
  classifyFailureKind,
  parseRetryAfterFromMessage,
  pickResetIsoFromRateLimits,
} from '../shared/rate-limit.ts';
import {
  ACCOUNT_OR_RATE_LIMIT_ERROR_RE,
  conversationSessionQueueReason,
  getEffectiveRole,
  getReworkStopReason,
  getWaitStopReason,
  hasResumableSession,
  isReusableConversationId,
  participatesInConversationSession,
} from '../shared/task-guards.ts';
import type { AgentRunner, RunningHandle } from './codex-runner.ts';
import {
  cleanupIdleWorktreeIfClean, cleanupTaskWorktree, checkTaskWorktree, createTaskWorktree,
  integrateTaskWorktree, publishTaskWorktree, syncReusableWorktree, taskHead,
} from './task-worktree.ts';
import { canonicalizeCwd, getProcessIdentityAsync, isPidAlive, type GitHelper } from './git-utils.ts';
import { createIdleProcessState, type BridgeStore } from './store.ts';
import { desktopDelivery, signalDesktopResult } from './desktop-wake.ts';
import { LiveTerminal } from './live-terminal.ts';
import { readLatestLocalRateLimits, readSessionTelemetry } from './session-snapshot.ts';

const MAX_LOG_CHARS = 24_000;
const LOG_FLUSH_INTERVAL_MS = 400;

function selectRunUsage(
  telemetry: Awaited<ReturnType<typeof readSessionTelemetry>>,
  stdout: TokenUsageCounts | undefined,
): RunUsage | null {
  const rollout = telemetry?.usage;
  if (rollout && (telemetry.sawRunStart || !stdout)) return rollout;
  if (!stdout) return null;
  if (!rollout) return { source: 'stdout', ...stdout };
  const { contextTokens, contextWindow, resolvedModel, resolvedEffort, sessionTotal } = rollout;
  return {
    source: 'stdout',
    ...stdout,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(resolvedModel !== undefined ? { resolvedModel } : {}),
    ...(resolvedEffort !== undefined ? { resolvedEffort } : {}),
    ...(sessionTotal !== undefined ? { sessionTotal } : {}),
  };
}

const RESUME_INCOMPATIBLE_ERROR_RE =
  /(?:session|thread|resume|not found|no such|unknown (?:subcommand|argument|option)|unrecognized|cannot find|missing.*rollout|expired|invalid.*id)/i;

export function shouldFallbackAfterResumeFailure(errorMessage: string | null | undefined): boolean {
  const msg = (errorMessage || '').trim();
  if (!msg) return false;
  // Compliance & account safety: NEVER auto-retry on rate-limit, quota, auth, billing, or account errors.
  if (ACCOUNT_OR_RATE_LIMIT_ERROR_RE.test(msg)) return false;
  return RESUME_INCOMPATIBLE_ERROR_RE.test(msg);
}

interface ActiveExecutionControl {
  finished?: Promise<void>;
  runId: string;
  terminal: LiveTerminal;
  abort: (force?: boolean) => boolean;
  isAborted: () => boolean;
}

interface DispatchOptions {
  continueOnly?: boolean;
  draftPrompt?: string;
  approvedCommand?: string;
  approvedCwd?: string;
  resumeSession?: boolean;
  useConversationSession?: boolean;
  desktopConversationId?: string;
}

type SessionOptions = Pick<DispatchOptions, 'continueOnly' | 'resumeSession' | 'useConversationSession'>;

interface ResumeSession {
  id?: string;
  conversation?: boolean;
  worktree?: TaskWorktree;
  ownerTaskId?: string;
  contextReset?: { percent: number; limitPercent: number; previousSessionId: string };
}

export interface PushDraftInput {
  title: string;
  prompt: string;
  cwd: string;
  conversationId: string;
  conversationTitle: string;
  sandbox?: SandboxMode;
  verifyCommand?: string;
  cliRole?: BridgeTask['cliRole'];
  templateId?: string;
  templateName?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
}

export interface AutonomousDispatchInput {
  taskId?: string;
  title?: string;
  prompt?: string;
  cwd?: string;
  conversationId?: string;
  desktopConversationId?: string;
  conversationTitle?: string;
  sandbox?: SandboxMode;
  verifyCommand?: string;
  cliRole?: BridgeTask['cliRole'];
  templateId?: string;
  templateName?: string;
  useTemplatePrompt?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
  resumeSession?: boolean;
}

export interface WaitForTasksResult {
  completed: boolean;
  stopReason: string | null;
  timedOut: boolean;
  tasks: BridgeTask[];
  missingIds: string[];
  pendingIds: string[];
}

export interface UpdateDraftInput {
  taskId: string;
  title?: string;
  prompt?: string;
  cwd?: string;
  sandbox?: SandboxMode;
  verifyCommand?: string;
  cliRole?: BridgeTask['cliRole'];
  templateId?: string;
  templateName?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
}

export interface GuardResult {
  blocked: boolean;
  canQueue: boolean;
  reason: string;
}

export interface DispatchResponse {
  ok: boolean;
  status: 'started' | 'queued' | 'blocked' | 'error';
  message: string;
  task?: BridgeTask;
  resumedSessionId?: string | null;
}

function normalizeCwdKey(cwd: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(cwd);
  } catch {
    resolved = path.resolve(cwd);
  }
  // Linked worktrees use a .git file and keep independent locks.
  for (let dir = resolved; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      resolved = dir;
      break;
    }
    if (dir === path.dirname(dir)) break;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWorkspaceLockConflict(cwdA: string, cwdB: string): boolean {
  const a = normalizeCwdKey(cwdA);
  const b = normalizeCwdKey(cwdB);
  const isAncestor = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  return isAncestor(a, b) || isAncestor(b, a);
}

function getConversationSessionKey(task: BridgeTask): string {
  const cwd = canonicalizeCwd(task.cwd);
  return JSON.stringify([
    task.conversationId.trim(),
    process.platform === 'win32' ? cwd.toLowerCase() : cwd,
    task.sandbox,
    getEffectiveRole(task),
  ]);
}

function canUseConversationSession(task: BridgeTask, settings: BridgeSettings, options: SessionOptions): boolean {
  return settings.conversationSessionReuse && options.useConversationSession !== false &&
    options.resumeSession !== false && !task.ephemeral && isReusableConversationId(task.conversationId);
}

function canUseConversationWorktree(task: BridgeTask, settings: BridgeSettings, options: SessionOptions): boolean {
  return task.isolatedRun === true && task.sandbox === 'workspace-write' && settings.worktreeMode &&
    canUseConversationSession(task, settings, options);
}

function isWithinConversationIdleLimit(task: BridgeTask, settings: BridgeSettings): boolean {
  const finished = Date.parse(task.finishedAt || task.updatedAt || task.createdAt);
  return Number.isFinite(finished) &&
    (settings.conversationSessionIdleMinutes === 0 || Date.now() - finished < settings.conversationSessionIdleMinutes * 60_000);
}

function getContextResetPercent(task: BridgeTask, limitPercent: number): number | undefined {
  if (limitPercent <= 0) return;
  const usage = task.events.filter(event => event.kind === 'run').at(-1)?.usage;
  const { contextTokens, contextWindow } = usage ?? {};
  if (contextTokens !== undefined && contextWindow !== undefined && contextWindow > 0 &&
      contextTokens * 100 >= contextWindow * limitPercent) {
    return Math.round((contextTokens / contextWindow) * 100);
  }
}

export class BridgeScheduler {
  private readonly store: BridgeStore;
  private readonly runner: AgentRunner;
  private readonly git: GitHelper;
  private readonly lookupProcessIdentity: typeof getProcessIdentityAsync;
  private readonly integrations = new Map<string, Promise<void>>();
  private readonly idleCleanups = new Set<Promise<void>>();
  private readonly activeHandles = new Map<string, ActiveExecutionControl>();
  private readonly preparingDispatch = new Set<string>();
  private readonly queue = new Map<string, { prompt: string } & SessionOptions>();
  private readonly stateListeners = new Set<(taskId: string) => void>();
  private cachedBinary: CodexBinaryInfo;
  private logFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private queueWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDesktopSignal = false;
  private pendingDesktopSignalRetries = 0;
  private shuttingDown = false;
  private latestRateLimits: CodexRateLimitsSnapshot | null = null;
  private lastRateLimitsScanMs = 0;
  private rateLimitsRefreshInFlight: Promise<CodexRateLimitsSnapshot | null> | null = null;

  constructor(
    store: BridgeStore,
    runner: AgentRunner,
    git: GitHelper,
    lookupProcessIdentity = getProcessIdentityAsync,
  ) {
    this.store = store;
    this.runner = runner;
    this.git = git;
    this.lookupProcessIdentity = lookupProcessIdentity;
    this.cachedBinary = this.runner.detectBinary(this.store.getSettings().codexPath);
    this.pruneIdleWorktrees();
    if (store.getTasks().some(t => t.desktopWake && (t.status === 'done' || t.status === 'failed'))) {
      this.pendingDesktopSignal = true;
      this.signalSavedResults();
    }
    if (this.store.getSettings().observeLocalQuota) {
      void this.refreshLatestRateLimits(true);
    }
  }

  private enrichRateLimitsSource(snapshot: CodexRateLimitsSnapshot): CodexRateLimitsSnapshot {
    if (snapshot.sourceKind === 'bridge') return snapshot;
    const sessionId = snapshot.sourceSessionId;
    if (sessionId) {
      const matched = this.store.getTasks().find(
        (t) =>
          t.codexSessionId === sessionId ||
          t.events.some((ev) => ev.sessionId === sessionId),
      );
      if (matched) {
        return {
          ...snapshot,
          sourceKind: 'bridge',
          sourceTaskId: matched.id,
          sourceTaskTitle: matched.title,
        };
      }
    }
    return {
      ...snapshot,
      sourceKind: 'local_codex',
    };
  }

  private mergeLatestRateLimits(candidate: CodexRateLimitsSnapshot | null | undefined): void {
    if (!candidate) return;
    if (!this.latestRateLimits || candidate.capturedAt >= this.latestRateLimits.capturedAt) {
      this.latestRateLimits = candidate;
    }
  }

  async refreshLatestRateLimits(
    force = false,
    codexHome?: string,
    options: { manual?: boolean } = {},
  ): Promise<CodexRateLimitsSnapshot | null> {
    if (!options.manual) {
      if (!this.store.getSettings().observeLocalQuota) return this.latestRateLimits;
      if (!force && Date.now() - this.lastRateLimitsScanMs < 15_000) return this.latestRateLimits;
      if (this.rateLimitsRefreshInFlight) return this.rateLimitsRefreshInFlight;
    }
    const scan = readLatestLocalRateLimits(codexHome)
      .catch(() => null)
      .then((latest) => {
        if (!options.manual && (this.rateLimitsRefreshInFlight !== scan || !this.store.getSettings().observeLocalQuota)) {
          return this.latestRateLimits;
        }
        if (latest) {
          this.mergeLatestRateLimits(this.enrichRateLimitsSource(latest));
        }
        if (latest || !options.manual) {
          this.lastRateLimitsScanMs = Date.now();
        }
        return this.latestRateLimits;
      })
      .finally(() => {
        if (this.rateLimitsRefreshInFlight === scan) this.rateLimitsRefreshInFlight = null;
      });
    if (!options.manual) this.rateLimitsRefreshInFlight = scan;
    return scan;
  }

  private notifyStateChange(taskId: string): void {
    for (const listener of this.stateListeners) {
      try {
        listener(taskId);
      } catch {
        // ignore listener errors
      }
    }
  }

  async openLiveTerminal(taskId: string, runId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    const active = this.activeHandles.get(taskId);
    if (task?.status !== 'working' || !active || active.runId !== runId) {
      throw new Error('本轮任务已结束，请刷新面板。');
    }
    await active.terminal.open(task.title);
  }

  private findTemplate(templateId: string) {
    const id = templateId.trim();
    if (!id) return null;
    for (const suite of this.store.getSuites()) {
      const found = suite.templates.find((t) => t.id === id);
      if (found) return found;
    }
    return null;
  }

  refreshCodexBinary(): CodexBinaryInfo {
    this.cachedBinary = this.runner.detectBinary(this.store.getSettings().codexPath);
    return this.cachedBinary;
  }

  getSnapshot(): BridgeSnapshot {
    const tasks = this.store.getTasks().map(t => this.taskView(t));
    const runningCount = tasks.filter((t) => t.status === 'working').length;
    const queuedCount = tasks.filter((t) => t.status === 'queued').length;

    return {
      tasks,
      suites: this.store.getSuites(),
      settings: this.store.getSettings(),
      hourlyCounter: this.store.getHourlyCounter(),
      codexBinary: this.cachedBinary,
      codexRateLimits: this.latestRateLimits,
      runningCount,
      queuedCount,
      serverTime: new Date().toISOString(),
    };
  }

  getTask(id: string): BridgeTask | undefined {
    const t = this.store.getTask(id);
    return t && this.taskView(t);
  }

  getPanelState(known?: Record<string, unknown>) {
    const snapshot = this.getSnapshot();
    const originals = this.store.getTasks();
    const taskVersions: Record<string, string> = {};
    const progress: TaskProgress[] = [];
    const changed = snapshot.tasks.filter((task, index) => {
      // Receipts and verification progress can change between persisted task updates.
      const version = [this.store.taskVersion(originals[index]), task.status, task.events.length,
        task.files.length, task.desktopWake?.delivery].join(':');
      taskVersions[task.id] = version;
      if (known?.[task.id] !== version) return true;
      if (task.status === 'working') progress.push({ id: task.id, elapsedMs: task.elapsedMs, process: task.process });
      return false;
    });
    return known
      ? { delta: { ...snapshot, tasks: changed }, taskVersions, progress }
      : { snapshot, taskVersions };
  }

  private taskView(t: BridgeTask): BridgeTask {
    if (t.status === 'working' && t.startedAt) {
      return { ...t, elapsedMs: Math.max(0, Date.now() - Date.parse(t.startedAt)) };
    }
    if (t.desktopWake && (t.status === 'done' || t.status === 'failed')) {
      return { ...t, desktopWake: { ...t.desktopWake, delivery: desktopDelivery(this.store.dataDir, t.desktopWake.runId) } };
    }
    return t;
  }

  async pushDraft(input: PushDraftInput): Promise<BridgeTask> {
    const resolvedCwd = canonicalizeCwd(input.cwd);
    const repo = await this.git.inspectRepoMeta(resolvedCwd);
    const settings = this.store.getSettings();
    const now = new Date().toISOString();

    const cliRole = getEffectiveRole({ cliRole: input.cliRole, templateId: input.templateId || '' });
    const task: BridgeTask = {
      id: `task_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      conversationId: input.conversationId.trim() || 'manual',
      conversationTitle: input.conversationTitle.trim() || '手动创建',
      project: repo.project,
      cwd: resolvedCwd,
      branch: repo.branch,
      cliRole,
      templateId: input.templateId || '',
      templateName: input.templateName || '自由指令',
      title: input.title.trim() || `${repo.project} Codex 任务`,
      draftPrompt: input.prompt,
      verifyCommand: (input.verifyCommand || '').trim(),
      sandbox:
        input.sandbox === 'read-only' || input.sandbox === 'workspace-write'
          ? input.sandbox
          : settings.defaultSandbox,
      model: (input.model ?? (cliRole === 'review' ? settings.reviewDefaultModel : settings.defaultModel)).trim(),
      reasoningEffort: normalizeReasoningEffort(
        input.reasoningEffort ?? (cliRole === 'review' ? settings.reviewDefaultReasoningEffort : settings.defaultReasoningEffort),
      ),
      ephemeral: input.ephemeral ?? settings.defaultEphemeral,
      codexSessionId: null,
      status: 'waiting_approval',
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      events: [
        {
          id: `ev_${Date.now()}`,
          kind: 'spec',
          timestamp: now,
          text: `已推送草稿（来源：${input.conversationTitle || '手动创建'}），等待人工确认后派发。`,
        },
      ],
      logs: '',
      lastMessage: '',
      errorMessage: null,
      verifyResult: null,
      files: [],
      process: createIdleProcessState(),
    };

    this.flushTaskUpsert(task);
    this.notifyStateChange(task.id);
    return task;
  }

  async updateDraft(input: UpdateDraftInput): Promise<BridgeTask> {
    return this.saveDraft(input);
  }

  private async saveDraft(input: UpdateDraftInput, forDispatch = false): Promise<BridgeTask> {
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    if (!forDispatch && this.preparingDispatch.has(task.id)) throw new Error('任务正在准备派发');
    if (task.status === 'working' || task.status === 'queued') {
      throw new Error('请先取消执行或排队，再修改草稿');
    }

    let nextCwd: { cwd: string; project: string; branch: string } | null = null;
    if (typeof input.cwd === 'string' && input.cwd.trim()) {
      const resolvedCwd = canonicalizeCwd(input.cwd);
      if (task.worktree && resolvedCwd !== task.cwd) throw new Error('请先处理已有工作树，再更换任务目录。');
      const repo = await this.git.inspectRepoMeta(resolvedCwd);
      if (this.store.getTask(task.id) !== task || ['working', 'queued'].includes(task.status) ||
          (!forDispatch && this.preparingDispatch.has(task.id))) {
        throw new Error('任务状态已改变，请刷新');
      }
      nextCwd = { cwd: resolvedCwd, project: repo.project, branch: repo.branch };
    }

    const candidate = { ...task };
    if (typeof input.title === 'string') candidate.title = input.title;
    if (typeof input.prompt === 'string') candidate.draftPrompt = input.prompt;
    if (typeof input.verifyCommand === 'string') candidate.verifyCommand = input.verifyCommand.trim();
    if (input.sandbox === 'read-only' || input.sandbox === 'workspace-write') {
      candidate.sandbox = input.sandbox;
    }
    const previousRole = getEffectiveRole(candidate);
    const nextRole = input.cliRole ?? (input.templateId === undefined ? previousRole
      : input.templateId === 'codex-review' ? 'review' : 'execute');
    if (nextRole !== previousRole) {
      const settings = this.store.getSettings();
      candidate.model = nextRole === 'review' ? settings.reviewDefaultModel : settings.defaultModel;
      candidate.reasoningEffort = nextRole === 'review' ? settings.reviewDefaultReasoningEffort : settings.defaultReasoningEffort;
    }
    candidate.cliRole = nextRole;
    if (typeof input.templateId === 'string') candidate.templateId = input.templateId;
    if (typeof input.templateName === 'string') candidate.templateName = input.templateName;
    if (typeof input.model === 'string') candidate.model = input.model.trim();
    if (typeof input.reasoningEffort === 'string') {
      candidate.reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
    }
    if (typeof input.ephemeral === 'boolean') candidate.ephemeral = input.ephemeral;
    if (nextCwd) {
      candidate.cwd = nextCwd.cwd;
      candidate.project = nextCwd.project;
      candidate.branch = nextCwd.branch;
    }
    candidate.updatedAt = new Date().toISOString();
    const retiredWorktree = candidate.reusableWorktree &&
      (getConversationSessionKey(candidate) !== getConversationSessionKey(task) ||
        candidate.model !== task.model || candidate.ephemeral) ? candidate.reusableWorktree : undefined;
    if (retiredWorktree) delete candidate.reusableWorktree;
    this.flushTaskUpsert(task, candidate);
    if (retiredWorktree) this.removeIdleWorktree(retiredWorktree);
    this.notifyStateChange(task.id);
    return task;
  }

  async dispatchAutonomousTask(input: AutonomousDispatchInput): Promise<DispatchResponse> {
    const id = input.taskId?.trim();
    if (!id) return this.prepareAutonomousTask(input);
    if (this.preparingDispatch.has(id)) return { ok: false, status: 'error', message: '任务正在准备派发' };
    this.preparingDispatch.add(id);
    try {
      return await this.prepareAutonomousTask(input);
    } finally {
      this.preparingDispatch.delete(id);
    }
  }

  private async prepareAutonomousTask(input: AutonomousDispatchInput): Promise<DispatchResponse> {
    const settings = this.store.getSettings();
    const tpl = input.templateId ? this.findTemplate(input.templateId) : null;
    const useTemplatePrompt = input.useTemplatePrompt !== false;

    const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    let resolvedPrompt = rawPrompt;
    if (tpl && useTemplatePrompt && tpl.prompt.trim()) {
      if (!rawPrompt) {
        resolvedPrompt = tpl.prompt.trim();
      } else if (!rawPrompt.includes(tpl.prompt.trim())) {
        resolvedPrompt = `[预设模板规范: ${tpl.name}]\n${tpl.prompt.trim()}\n\n[本次具体任务]\n${rawPrompt}`;
      }
    }

    const resolvedSandbox: SandboxMode | undefined =
      input.sandbox === 'read-only' || input.sandbox === 'workspace-write'
        ? input.sandbox
        : tpl?.sandbox;
    const resolvedVerify =
      typeof input.verifyCommand === 'string'
        ? input.verifyCommand.trim()
        : tpl?.verifyCommand?.trim();
    const resolvedModel =
      typeof input.model === 'string' ? input.model.trim() : tpl?.model?.trim();
    const resolvedEffort =
      input.reasoningEffort !== undefined
        ? normalizeReasoningEffort(input.reasoningEffort)
        : tpl?.reasoningEffort !== undefined
          ? normalizeReasoningEffort(tpl.reasoningEffort)
          : undefined;
    const resolvedEphemeral =
      typeof input.ephemeral === 'boolean'
        ? input.ephemeral
        : typeof tpl?.ephemeral === 'boolean'
          ? tpl.ephemeral
          : undefined;

    let task: BridgeTask;
    let shouldResume = false;
    if (input.taskId && input.taskId.trim()) {
      const existing = this.store.getTask(input.taskId.trim());
      if (!existing) {
        return { ok: false, status: 'error', message: `未找到任务: ${input.taskId}` };
      }
      const stopReason = getReworkStopReason(existing);
      if (stopReason) return { ok: false, status: 'blocked', message: stopReason, task: existing };
      if (existing.status === 'working' || existing.status === 'queued') {
        return {
          ok: false,
          status: 'error',
          message: `任务当前状态为 ${existing.status}，无法重新派发`,
          task: existing,
        };
      }
      const prevSessionId = existing.codexSessionId?.trim() || null;
      const prevMeta = existing.lastSessionMeta ?? {
        cwd: existing.cwd,
        sandbox: existing.sandbox,
        ephemeral: existing.ephemeral,
      };
      task = await this.saveDraft({
        taskId: existing.id,
        title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined,
        prompt: resolvedPrompt || undefined,
        cwd: typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined,
        sandbox: resolvedSandbox,
        verifyCommand: resolvedVerify !== undefined ? resolvedVerify : undefined,
        cliRole: input.cliRole,
        templateId: tpl?.id ?? (typeof input.templateId === 'string' ? input.templateId : undefined),
        templateName: tpl?.name ?? (typeof input.templateName === 'string' ? input.templateName : undefined),
        model: resolvedModel !== undefined ? resolvedModel : undefined,
        reasoningEffort: resolvedEffort,
        ephemeral: resolvedEphemeral,
      }, true);
      const wantResume =
        typeof input.resumeSession === 'boolean' ? input.resumeSession : settings.autoResumeRework;
      shouldResume = Boolean(
        wantResume &&
          prevSessionId &&
          !task.ephemeral &&
          !prevMeta.ephemeral &&
          (task.worktree?.cwd ?? task.reusableWorktree?.cwd ?? task.cwd) === prevMeta.cwd &&
          task.sandbox === prevMeta.sandbox,
      );
    } else {
      const targetCwd = (input.cwd || '').trim();
      if (!targetCwd) {
        return { ok: false, status: 'error', message: '新建任务必须提供绝对路径 cwd' };
      }
      if (!resolvedPrompt) {
        return { ok: false, status: 'error', message: '指令内容不能为空（或指定带默认指令的 template_id）' };
      }
      task = await this.pushDraft({
        title: (input.title || tpl?.name || 'Codex 自动任务').trim(),
        prompt: resolvedPrompt,
        cwd: targetCwd,
        conversationId: (input.conversationId || 'autonomous').trim(),
        conversationTitle: (input.conversationTitle || 'Antigravity 自动编排').trim(),
        sandbox: resolvedSandbox ?? settings.defaultSandbox,
        verifyCommand: resolvedVerify ?? '',
        cliRole: input.cliRole,
        templateId: tpl?.id ?? (input.templateId || ''),
        templateName: tpl?.name ?? (input.templateName || '自动派发'),
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        ephemeral: resolvedEphemeral,
      });
    }

    if (task.verifyCommand && !settings.allowAutoVerify) {
      return {
        ok: false,
        status: 'blocked',
        message: '面板设置已关闭「允许自动执行验收命令」，请移除 verify_command 或在面板设置中开启。',
        task,
      };
    }

    return this.dispatchPreparedTask(task.id, {
      draftPrompt: task.draftPrompt,
      approvedCommand: task.verifyCommand || undefined,
      approvedCwd: task.verifyCommand ? task.cwd : undefined,
      resumeSession: shouldResume ? true : input.resumeSession === false ? false : undefined,
      useConversationSession: settings.conversationSessionReuse && input.resumeSession !== false,
      desktopConversationId: input.desktopConversationId,
    });
  }

  waitForTasks(
    rawTaskIds: string[],
    options: { mode?: 'all' | 'any'; timeoutMs?: number } = {},
  ): Promise<WaitForTasksResult> {
    const taskIds = Array.from(new Set(rawTaskIds.map((id) => id.trim()).filter(Boolean)));
    const mode = options.mode === 'any' ? 'any' : 'all';
    const timeoutMs = Math.max(100, Math.min(300_000, Math.round(options.timeoutMs ?? 300_000)));
    const isTerminal = (status: BridgeTask['status']) =>
      status === 'done' || status === 'failed' || status === 'aborted';
    // 混合列表中的旧结果不能让每一次 any 等待立即返回。
    const initiallyTerminal = new Set(taskIds.filter((id) => {
      const task = this.getTask(id);
      return task && isTerminal(task.status);
    }));

    const evaluate = () => {
      const tasks: BridgeTask[] = [];
      const missingIds: string[] = [];
      const pendingIds: string[] = [];
      let terminalCount = 0;

      for (const id of taskIds) {
        const t = this.getTask(id);
        if (!t) {
          missingIds.push(id);
        } else {
          tasks.push(t);
          if (isTerminal(t.status)) {
            if (!initiallyTerminal.has(id)) terminalCount += 1;
          } else {
            pendingIds.push(id);
          }
        }
      }

      const stopReason = missingIds.length > 0
        ? `任务不存在: ${missingIds.join(', ')}。停止自动等待并核对任务 ID。`
        : getWaitStopReason(tasks, Date.now(), this.store.getTasks());
      const satisfied = !stopReason && (
        taskIds.length === 0 ||
        pendingIds.length === 0 ||
        (mode === 'any' && terminalCount > 0));

      return { satisfied, stopReason, tasks, missingIds, pendingIds };
    };

    const initial = evaluate();
    if (initial.satisfied || initial.stopReason) {
      return Promise.resolve({
        completed: initial.satisfied,
        stopReason: initial.stopReason,
        timedOut: false,
        tasks: initial.tasks,
        missingIds: initial.missingIds,
        pendingIds: initial.pendingIds,
      });
    }

    return new Promise<WaitForTasksResult>((resolve) => {
      let settled = false;
      const done = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stateListeners.delete(onStateChange);
        const snap = evaluate();
        resolve({
          completed: snap.satisfied,
          stopReason: snap.stopReason,
          timedOut,
          tasks: snap.tasks,
          missingIds: snap.missingIds,
          pendingIds: snap.pendingIds,
        });
      };

      const onStateChange = (changedId: string) => {
        if (changedId !== '*' && !taskIds.includes(changedId)) return;
        const snap = evaluate();
        if (snap.satisfied || snap.stopReason) {
          done(false);
        }
      };

      this.stateListeners.add(onStateChange);
      const timer = setTimeout(() => done(true), timeoutMs);
      timer.unref();
    });
  }

  deleteTask(taskId: string): boolean {
    if (this.preparingDispatch.has(taskId)) return false;
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (task.status === 'working') {
      return false;
    }
    const deleted = this.store.deleteTask(taskId);
    if (deleted) {
      if (task.reusableWorktree) this.removeIdleWorktree(task.reusableWorktree);
      this.queue.delete(taskId);
      this.signalSavedResults();
      this.notifyStateChange(taskId);
    }
    return deleted;
  }

  evaluateGuard(task: BridgeTask, options: SessionOptions = {}): GuardResult {
    const settings = this.store.getSettings();
    const hourly = this.store.getHourlyCounter();

    if (settings.hourlyCap > 0 && hourly.count >= settings.hourlyCap) {
      return {
        blocked: true,
        canQueue: false,
        reason: `已达本地每小时派发上限（${hourly.count}/${settings.hourlyCap}），可在「设置」中调整或重置。`,
      };
    }

    const workingTasks = this.store.getTasks().filter((t) => t.status === 'working');
    const isolate = task.status === 'queued'
      ? task.isolatedRun
      : task.worktree || (settings.worktreeMode && task.sandbox === 'workspace-write');

    if (canUseConversationSession(task, settings, options)) {
      const key = getConversationSessionKey(task);
      const matches = (w: BridgeTask) =>
        w.id !== task.id && !w.ephemeral && participatesInConversationSession(w) &&
        (w.model || '') === (task.model || '') && getConversationSessionKey(w) === key;
      let conflict = workingTasks.find(matches);
      if (!conflict) {
        for (const id of this.queue.keys()) {
          if (id === task.id) break;
          const waiting = this.store.getTask(id);
          if (waiting?.status === 'queued' && matches(waiting)) {
            conflict = waiting;
            break;
          }
        }
      }
      if (conflict) {
        return {
          blocked: true,
          canQueue: settings.overflowPolicy === 'queue',
          reason: conversationSessionQueueReason(conflict.title),
        };
      }
    }

    if (settings.workspaceWriteLock && (task.sandbox === 'workspace-write' || task.verifyCommand)) {
      const conflict = workingTasks.find(
        (w) =>
          w.id !== task.id &&
          (w.sandbox === 'workspace-write' || Boolean(w.verifyCommand)) &&
          !(isolate && w.isolatedRun) &&
          isWorkspaceLockConflict(w.cwd, task.cwd),
      );
      if (conflict) {
        return {
          blocked: true,
          canQueue: settings.overflowPolicy === 'queue',
          reason: `同目录写保护：${task.project} 正被「${conflict.conversationTitle}」写入中，禁止并发修改同一仓库。`,
        };
      }
    }

    if (workingTasks.length >= settings.maxConcurrent) {
      const occupants = workingTasks.map((w) => `「${w.conversationTitle}」`).join('、');
      return {
        blocked: true,
        canQueue: settings.overflowPolicy === 'queue',
        reason: `已达全局最大并发上限（${workingTasks.length}/${settings.maxConcurrent}），当前占用：${occupants}。`,
      };
    }

    return { blocked: false, canQueue: false, reason: '' };
  }

  dispatchTask(taskId: string, options: DispatchOptions = {}): DispatchResponse {
    if (this.preparingDispatch.has(taskId)) return { ok: false, status: 'error', message: '任务正在准备派发' };
    return this.dispatchPreparedTask(taskId, options);
  }

  private dispatchPreparedTask(
    taskId: string,
    { draftPrompt, approvedCommand, approvedCwd, resumeSession, useConversationSession, desktopConversationId, continueOnly }: DispatchOptions,
  ): DispatchResponse {
    if (this.shuttingDown) return { ok: false, status: 'error', message: '服务正在关闭' };
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, status: 'error', message: `未找到任务: ${taskId}` };
    }
    if (task.status === 'working') {
      return { ok: false, status: 'error', message: '任务已在执行中', task };
    }
    if (task.status === 'queued') {
      return { ok: false, status: 'error', message: '任务已在排队中', task };
    }
    if (!fs.existsSync(task.cwd)) {
      return {
        ok: false,
        status: 'error',
        message: `工作目录不存在: ${task.cwd}`,
        task,
      };
    }

    const normalizedApprovedCwd =
      typeof approvedCwd === 'string' && approvedCwd.trim()
        ? canonicalizeCwd(approvedCwd)
        : '';
    if (task.verifyCommand && (approvedCommand !== task.verifyCommand || normalizedApprovedCwd !== task.cwd)) {
      return { ok: false, status: 'blocked', message: '请确认在宿主机执行的验收命令及目录', task };
    }

    const settings = this.store.getSettings();
    this.pruneIdleWorktrees();
    if (continueOnly && !hasResumableSession(task)) {
      return { ok: false, status: 'blocked', message: '当前任务没有可继续的原会话', task };
    }
    const promptToRun = continueOnly ? '继续' : (draftPrompt ?? task.draftPrompt).trim();
    if (!promptToRun) {
      return { ok: false, status: 'error', message: '指令内容不能为空', task };
    }

    const isolate = Boolean(task.worktree || (settings.worktreeMode && task.sandbox === 'workspace-write'));
    if (continueOnly && isolate && !task.worktree && !task.reusableWorktree) {
      return { ok: false, status: 'blocked', message: '新工作树需要重新派发任务。', task };
    }
    const sessionOptions: SessionOptions = {
      continueOnly,
      resumeSession,
      useConversationSession: canUseConversationSession(task, settings, {
        resumeSession,
        useConversationSession: useConversationSession ?? (isolate || !task.startedAt || continueOnly === true || resumeSession === true),
      }),
    };
    const guard = this.evaluateGuard(task, sessionOptions);
    const draftChanged = !continueOnly && draftPrompt !== undefined && draftPrompt !== task.draftPrompt;
    if (draftChanged) {
      task.draftPrompt = draftPrompt;
      task.updatedAt = new Date().toISOString();
    }
    if (guard.blocked && !guard.canQueue) {
      if (draftChanged) this.flushTaskUpsert(task);
      return {
        ok: false,
        status: 'blocked',
        message: guard.reason,
        task,
      };
    }

    // Each accepted dispatch owns its callback, including queued rework on a previously reviewed task.
    const beforeDispatch = { ...task, dispatchId: task.dispatchId, desktopWake: task.desktopWake, lastSessionMeta: task.lastSessionMeta };
    task.dispatchId = randomUUID();
    task.isolatedRun = isolate;
    task.useConversationSession = sessionOptions.useConversationSession;
    task.desktopWake = desktopConversationId ? { conversationId: desktopConversationId, runId: task.dispatchId } : undefined;

    let resumedSessionId: string | null;
    try {
      if (guard.blocked) {
        resumedSessionId = this.resolveResumeSession(task, sessionOptions)?.id ?? null;
        task.status = 'queued';
        task.updatedAt = new Date().toISOString();
        this.flushTaskUpsert(task);
      } else {
        resumedSessionId = this.startExecution(task, promptToRun, sessionOptions);
      }
    } catch (err) {
      Object.assign(task, beforeDispatch);
      this.flushTaskUpsertSafe(task, 'dispatch rollback');
      return { ok: false, status: 'error', message: `派发失败：${(err as Error).message}`, task };
    }
    if (guard.blocked) {
      this.queue.set(task.id, { prompt: promptToRun, ...sessionOptions });
      this.pumpQueue();
      return {
        ok: true,
        status: 'queued',
        message: `${guard.reason} 已加入本地等待队列。${resumedSessionId ? `当前预计续跑会话 ${resumedSessionId}，启动时重新确认。` : ''}`,
        task,
        resumedSessionId,
      };
    }

    return {
      ok: true,
      status: 'started',
      message: resumedSessionId
        ? `已派发给本地官方 Codex CLI（${isolate ? '预计' : ''}续跑会话 ${resumedSessionId}）`
        : '已派发给本地官方 Codex CLI',
      task,
      resumedSessionId,
    };
  }

  cancelTask(taskId: string): DispatchResponse {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, status: 'error', message: `未找到任务: ${taskId}` };
    }

    if (task.status === 'queued') {
      try {
        this.store.cancelQueuedTask(task);
      } catch (err) {
        return { ok: false, status: 'error', message: `无法保存取消结果：${err}`, task };
      }
      this.queue.delete(taskId);
      this.signalSavedResults();
      this.notifyStateChange(task.id);
      return { ok: true, status: 'started', message: '已移出等待队列', task };
    }

    const handle = this.activeHandles.get(taskId);
    if (handle) {
      if (!handle.abort(false)) return { ok: false, status: 'error', message: '任务正在合入，已无法取消。', task };
      return { ok: true, status: 'started', message: '正在中止任务与子进程树...', task };
    }

    return { ok: false, status: 'error', message: '任务当前未在运行或排队', task };
  }

  cancelConversationTasks(conversationId: string) {
    conversationId = conversationId.trim();
    const cancelledIds: string[] = [];
    if (!isReusableConversationId(conversationId)) {
      return { ok: false, conversationId, cancelledIds, message: '批量取消需要明确的会话 ID。' };
    }

    const tasks = this.store.getTasks().filter(t =>
      t.conversationId?.trim() === conversationId && (t.status === 'working' || t.status === 'queued'));
    const failures: { taskId: string; message: string }[] = [];
    for (const task of tasks) {
      try {
        const result = this.cancelTask(task.id);
        if (result.ok) cancelledIds.push(task.id);
        else failures.push({ taskId: task.id, message: result.message });
      } catch (err) {
        failures.push({ taskId: task.id, message: String(err) });
      }
    }
    const skipped = tasks.length - cancelledIds.length;
    const message = tasks.length
      ? `已受理 ${cancelledIds.length} 项任务的取消请求。${skipped ? `有 ${skipped} 项任务当前无法取消。` : ''}`
      : '该会话没有运行中或排队的任务。';
    return { ok: !skipped, conversationId, cancelledIds, message, ...(skipped ? { failures } : {}) };
  }

  async shutdown(force = false): Promise<void> {
    this.shuttingDown = true;
    if (this.queueWakeTimer) clearTimeout(this.queueWakeTimer);
    this.clearLogFlushTimer();
    const now = new Date().toISOString();
    for (const [taskId, control] of this.activeHandles.entries()) {
      control.terminal.finish('Bridge 服务已关闭');
      try {
        if (!control.abort(force)) continue;
      } catch {
        // ignore abort failure during shutdown
      }
      const task = this.store.getTask(taskId);
      if (task && task.status === 'working') {
        task.status = 'aborted';
        task.finishedAt = now;
        task.updatedAt = now;
        task.elapsedMs = task.startedAt ? Math.max(0, Date.now() - Date.parse(task.startedAt)) : 0;
        task.errorMessage = 'MCP server shutting down.';
        task.process = {
          ...(task.process ?? createIdleProcessState()),
          phase: 'exited',
          cleanExit: false,
          exitedAt: now,
        };
      }
    }
    const executions = Array.from(this.activeHandles.values(), control => control.finished);
    this.queue.clear();
    try {
      this.store.saveTasks();
      this.signalSavedResults();
    } catch {
      // ignore disk failure on exit
    }
    this.notifyStateChange('*');
    this.stateListeners.clear();
    await Promise.all(executions);
    await Promise.all(this.idleCleanups);
    if (executions.length) {
      this.store.saveTasks();
      this.signalSavedResults();
    }
  }

  saveSuites(suites: TemplateSuite[]): TemplateSuite[] {
    return this.store.saveSuites(suites);
  }

  saveSettings(patch: Partial<BridgeSettings>): BridgeSettings {
    const prevObserve = this.store.getSettings().observeLocalQuota;
    const updated = this.store.saveSettings(patch);
    if (!updated.observeLocalQuota) {
      if (this.latestRateLimits?.sourceKind !== 'bridge') this.latestRateLimits = null;
      // Invalidate the pending automatic scan even if the setting is quickly re-enabled.
      this.rateLimitsRefreshInFlight = null;
      this.lastRateLimitsScanMs = 0;
    } else if (!prevObserve) {
      this.lastRateLimitsScanMs = 0;
    }
    this.refreshCodexBinary();
    this.pumpQueue();
    return updated;
  }

  resetHourlyCounter(): void {
    this.store.resetHourlyCounter();
    this.pumpQueue();
  }

  private clearLogFlushTimer(): void {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = null;
    }
  }

  private scheduleSaveTasks(): void {
    if (this.shuttingDown || this.logFlushTimer) return;
    this.logFlushTimer = setTimeout(() => {
      this.logFlushTimer = null;
      if (this.shuttingDown) return;
      try {
        this.store.saveTasks();
        this.signalSavedResults();
      } catch (err) {
        console.error(
          '[codex-bridge] Deferred tasks.json save failed:',
          err instanceof Error ? err.message : String(err),
        );
        if (this.pendingDesktopSignal && this.pendingDesktopSignalRetries < 5) {
          this.pendingDesktopSignalRetries += 1;
          this.scheduleSaveTasks();
        }
      }
    }, LOG_FLUSH_INTERVAL_MS);
    this.logFlushTimer.unref();
  }

  private flushTaskUpsert(task: BridgeTask, candidate = task): void {
    for (const evicted of this.store.upsertTask(task, candidate)) {
      if (evicted.reusableWorktree) this.removeIdleWorktree(evicted.reusableWorktree);
    }
    this.clearLogFlushTimer();
    this.signalSavedResults();
  }

  private signalSavedResults(): void {
    if (!this.pendingDesktopSignal) return;
    if (signalDesktopResult(this.store.dataDir)) {
      this.pendingDesktopSignal = false;
      this.pendingDesktopSignalRetries = 0;
    } else if (this.pendingDesktopSignalRetries < 5) {
      this.pendingDesktopSignalRetries++;
      this.scheduleSaveTasks();
    }
  }

  private flushTaskUpsertSafe(task: BridgeTask, context: string): void {
    try {
      this.flushTaskUpsert(task);
    } catch (err) {
      console.error(
        `[codex-bridge] Transient tasks.json write failed during ${context}:`,
        err instanceof Error ? err.message : String(err),
      );
      this.scheduleSaveTasks();
    }
  }

  private publishResult(task: BridgeTask): void {
    if (task.desktopWake && (task.status === 'done' || task.status === 'failed')) {
      this.pendingDesktopSignal = true;
      this.pendingDesktopSignalRetries = 0;
    }
    this.flushTaskUpsertSafe(task, 'publishResult');
    this.notifyStateChange(task.id);
  }

  private isWorktreeInUse(w: TaskWorktree): boolean {
    return this.store.getTasks().some(t => t.worktree && path.relative(w.dir, t.worktree.dir) === '');
  }

  private removeIdleWorktree(w: TaskWorktree): void {
    if (this.isWorktreeInUse(w) || this.store.getTasks().some(t =>
      t.reusableWorktree && path.relative(w.dir, t.reusableWorktree.dir) === '')) return;
    const cleanup = cleanupIdleWorktreeIfClean(w)
      .catch(err => { console.error(`[codex-bridge] 空闲工作树清理失败（${w.dir}）：${err}`); })
      .finally(() => this.idleCleanups.delete(cleanup));
    this.idleCleanups.add(cleanup);
  }

  private retireIdleWorktree(owner: BridgeTask): void {
    const w = owner.reusableWorktree;
    if (!w) return;
    delete owner.reusableWorktree;
    this.flushTaskUpsertSafe(owner, 'retire idle worktree');
    this.removeIdleWorktree(w);
  }

  private pruneIdleWorktrees(): void {
    const settings = this.store.getSettings();
    for (const task of this.store.getTasks()) {
      if (task.reusableWorktree && (!settings.worktreeMode || !settings.conversationSessionReuse ||
          (task.status !== 'working' && !isWithinConversationIdleLimit(task, settings)))) this.retireIdleWorktree(task);
    }
  }

  private retireReplacedWorktrees(task: BridgeTask, w: TaskWorktree): void {
    const key = getConversationSessionKey(task);
    for (const other of this.store.getTasks()) {
      if (other.id !== task.id && other.reusableWorktree && other.status !== 'queued' &&
          path.relative(w.root, other.reusableWorktree.root) === '' &&
          (other.model || '') === (task.model || '') && getConversationSessionKey(other) === key) {
        this.retireIdleWorktree(other);
      }
    }
  }

  private resolveResumeSession(
    task: BridgeTask,
    options: SessionOptions,
  ): ResumeSession | undefined {
    const { continueOnly, resumeSession } = options;
    if (task.ephemeral || resumeSession === false) return;

    const ownSessionId = task.codexSessionId?.trim();
    if ((continueOnly || resumeSession === true) && ownSessionId && hasResumableSession(task) &&
        !task.reusableWorktree && (!task.isolatedRun || task.worktree)) {
      return { id: ownSessionId };
    }

    const settings = this.store.getSettings();
    if (!canUseConversationSession(task, settings, options) || task.worktree) return;
    const isolated = task.isolatedRun === true;
    if (isolated && !canUseConversationWorktree(task, settings, options)) return;
    if (continueOnly && !isolated) return;

    const key = getConversationSessionKey(task);
    let candidate: { task: BridgeTask; session: ResumeSession & { id: string } } | undefined;
    let candidateTime = -Infinity;
    for (const t of this.store.getTasks()) {
      const own = t.id === task.id;
      if (own ? !isolated || (t.status !== 'done' && t.status !== 'queued') : continueOnly || t.status !== 'done') continue;
      const w = isolated ? t.reusableWorktree : undefined;
      const id = t.codexSessionId?.trim();
      const meta = t.lastSessionMeta;
      if (!id || !meta || meta.ephemeral || t.ephemeral || meta.sandbox !== task.sandbox ||
          (t.model || '') !== (task.model || '') || getConversationSessionKey(t) !== key ||
          !isWithinConversationIdleLimit(t, settings)) continue;
      if (isolated ? !w || meta.cwd !== w.cwd || this.isWorktreeInUse(w) : t.isolatedRun || meta.cwd !== task.cwd) continue;
      const finished = Date.parse(t.finishedAt || t.updatedAt || t.createdAt);
      const session = w ? { id, conversation: true, worktree: w, ownerTaskId: t.id } : { id, conversation: true };
      if (own && (continueOnly || resumeSession === true)) return session;
      if (finished > candidateTime) {
        candidate = { task: t, session };
        candidateTime = finished;
      }
    }
    if (!candidate) return;
    const limitPercent = settings.conversationSessionContextLimitPercent;
    // Check only the newest match so a full session cannot fall back to an older task.
    const percent = getContextResetPercent(candidate.task, limitPercent);
    return percent === undefined ? candidate.session : {
      ...candidate.session,
      id: undefined,
      contextReset: { percent, limitPercent, previousSessionId: candidate.session.id },
    };
  }

  private startExecution(task: BridgeTask, prompt: string, sessionOptions: SessionOptions): string | null {
    const settings = this.store.getSettings();
    const now = new Date().toISOString();
    const { continueOnly } = sessionOptions;
    const resume = this.resolveResumeSession(task, sessionOptions);
    if (continueOnly && !resume?.id) throw new Error('当前任务没有可继续的原会话。');
    let resumeSessionId = resume?.worktree ? undefined : resume?.id;

    const isolated = task.isolatedRun === true;
    const contextReset = resume?.contextReset;
    const contextResetLog = contextReset
      ? `[session-reset] 上一轮上下文已达 ${contextReset.percent}%（阈值 ${contextReset.limitPercent}%），开启新 Codex 会话`
      : '';
    if (task.worktree && task.sandbox !== 'workspace-write') throw new Error('保留的工作树需要写任务才能继续集成。');
    let executionCwd = task.cwd;
    const previousSummary = task.lastMessage?.trim() || '';
    const previousFiles = task.files.map((f) => f.path).slice(0, 12);

    task.status = 'working';
    task.startedAt = now;
    task.finishedAt = null;
    task.elapsedMs = 0;
    task.codexSessionId = resumeSessionId ?? null;
    if (!resumeSessionId) {
      task.lastSessionMeta = null;
    }
    task.lastMessage = '';
    task.errorMessage = null;
    task.limitInfo = null;
    task.verifyResult = null;
    task.files = [];
    task.updatedAt = now;
    task.process = {
      ...createIdleProcessState(),
      phase: 'spawning',
      lastEventAt: now,
    };
    const launch: NonNullable<TaskEvent['launch']> = {
      role: getEffectiveRole(task),
      model: task.model,
      reasoningEffort: task.reasoningEffort,
      sandbox: task.sandbox,
      resumed: Boolean(resumeSessionId),
    };
    const run: TaskEvent = {
      id: task.dispatchId ?? task.desktopWake?.runId ?? randomUUID(),
      kind: 'run',
      timestamp: now,
      launch,
      text: resumeSessionId ? `[resume] 续跑${resume?.conversation ? '同对话' : '已有'} Codex 会话: ${resumeSessionId}` : isolated ? '' : contextResetLog,
      ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    };
    task.events = [...task.events, run];
    this.flushTaskUpsert(task);
    this.store.incrementHourlyCounter();
    this.queue.delete(task.id);

    const setupAbort = new AbortController();
    let releaseIntegration: (() => void) | undefined;
    let cancelRequested = false;
    let publishing = false;
    let verifyAbort: AbortController | null = null;
    let runnerHandle: RunningHandle | null = null;
    let spawnSeq = 0;
    const attemptsBySession = new Map<string | undefined, {
      stdout?: TokenUsageCounts;
      firstExit: string;
      attempts: number;
    }>();
    const telemetryReads = new Map<string, ReturnType<typeof readSessionTelemetry>>();
    const getRunTelemetry = (sessionId?: string | null) => {
      if (!sessionId) return Promise.resolve(null);
      let telemetryRead = telemetryReads.get(sessionId);
      if (!telemetryRead) {
        const entry = attemptsBySession.get(sessionId);
        telemetryRead = readSessionTelemetry(sessionId, undefined, {
          sinceIso: run.timestamp,
          // 修复进程的启动标记无法证明尾部分片包含此前的主执行。
          startAtOrBeforeIso: entry && entry.attempts > 1 ? entry.firstExit : undefined,
        }).catch(() => null);
        telemetryReads.set(sessionId, telemetryRead);
      }
      return telemetryRead;
    };
    const collectRunUsage = async () => {
      const usages = await Promise.all(Array.from(attemptsBySession, async ([sessionId, { stdout }]) =>
        selectRunUsage(await getRunTelemetry(sessionId), stdout),
      ));
      const usage = mergeRunUsages(usages.filter((value): value is RunUsage =>
        value !== null && (value.inputTokens > 0 || value.outputTokens > 0 || value.totalTokens > 0),
      ));
      if (usage) run.usage = usage;
    };

    const control: ActiveExecutionControl = {
      runId: run.id,
      terminal: new LiveTerminal(),
      abort: (force = false) => {
        if (publishing) return false;
        cancelRequested = true;
        setupAbort.abort();
        runnerHandle?.abort(force);
        verifyAbort?.abort();
        return true;
      },
      isAborted: () => cancelRequested,
    };
    if (run.text) control.terminal.write(run.text);

    const spawnRunner = (targetResumeId?: string, runPrompt = prompt): RunningHandle => {
      let observedSessionId = targetResumeId;
      const spawned = this.runner.run({
        cwd: executionCwd,
        prompt: isolated && !targetResumeId
          ? `使用项目已安装的依赖，保持共享依赖目录不变。仅在任务明确要求时安装、更新或下载依赖。缺少依赖时报告具体缺项。\n\n${runPrompt}`
          : runPrompt,
        sandbox: task.sandbox,
        model: task.model || undefined,
        reasoningEffort: task.reasoningEffort || undefined,
        ephemeral: task.ephemeral,
        resumeSessionId: targetResumeId,
        timeoutMs: settings.timeoutMinutes > 0 ? settings.timeoutMinutes * 60 * 1000 : 0,
        customCodexPath: settings.codexPath,
        onSpawn: (pid, launcherName) => {
          const currentSpawnSeq = ++spawnSeq;
          const current = this.store.getTask(task.id);
          if (!current) return;
          current.process = {
            ...createIdleProcessState(),
            pid,
            phase: 'running',
            lastEventAt: new Date().toISOString(),
          };
          current.updatedAt = current.process.lastEventAt!;
          this.flushTaskUpsertSafe(current, 'onSpawn');
          if (!pid || !isPidAlive(pid)) return;
          void this.lookupProcessIdentity(pid).then((identity) => {
            if (!identity || this.shuttingDown || this.activeHandles.get(task.id) !== control || spawnSeq !== currentSpawnSeq) return;
            const latest = this.store.getTask(task.id);
            if (latest?.status !== 'working' || latest.process?.pid !== pid ||
              latest.process.phase === 'exited' || latest.process.phase === 'verifying') return;
            if (launcherName && identity.name.toLowerCase() !== launcherName) return;
            latest.process.pidStartTime = identity.startTime;
            if (launcherName) latest.process.launcherName = launcherName;
            this.flushTaskUpsertSafe(latest, 'pidStartTime');
          });
        },
        onSessionId: (sid) => {
          observedSessionId = sid;
          const current = this.store.getTask(task.id);
          if (!current) return;
          run.sessionId = sid;
          current.codexSessionId = sid;
          current.updatedAt = new Date().toISOString();
          this.flushTaskUpsertSafe(current, 'onSessionId');
        },
        onActivity: (iso, phase) => {
          const current = this.store.getTask(task.id);
          if (!current) return;
          current.process = {
            ...(current.process ?? createIdleProcessState()),
            phase,
            lastEventAt: iso,
          };
        },
        onLogLine: (line, terminalLine) => {
          const current = this.store.getTask(task.id);
          if (!current) return;
          this.appendLog(current, run, line, terminalLine);
          this.scheduleSaveTasks();
        },
        onExit: (info) => {
          const current = this.store.getTask(task.id);
          if (!current) return;
          const exitedAt = new Date().toISOString();
          current.process = {
            ...(current.process ?? createIdleProcessState()),
            pid: info.pid ?? current.process?.pid ?? null,
            phase: 'exited',
            exitCode: info.exitCode,
            exitSignal: info.exitSignal,
            cleanExit: info.cleanExit,
            exitedAt,
            lastEventAt: exitedAt,
          };
        },
      });
      return {
        abort: (force) => spawned.abort(force),
        promise: spawned.promise.then((result) => {
          const sessionId = result.sessionId || observedSessionId;
          const entry = attemptsBySession.get(sessionId) ?? { firstExit: new Date().toISOString(), attempts: 0 };
          entry.attempts++;
          if (result.usage) {
            entry.stdout = entry.stdout ? sumTokenUsage(entry.stdout, result.usage) : result.usage;
          }
          attemptsBySession.set(sessionId, entry);
          // 同一会话的冲突修复会继续追加 rollout，轮末需要重新读取。
          if (sessionId) telemetryReads.delete(sessionId);
          return result;
        }),
      };
    };

    this.activeHandles.set(task.id, control);
    if (task.reusableWorktree && resume?.ownerTaskId !== task.id) this.retireIdleWorktree(task);
    let handle: RunningHandle | undefined;
    try {
      if (!isolated) handle = spawnRunner(resumeSessionId);
    } catch (err) {
      this.activeHandles.delete(task.id);
      throw err;
    }
    runnerHandle = handle ?? null;

    const executeAndMaybeFallback = async () => {
      if (!handle) {
        let w = task.worktree;
        const owner = resume?.ownerTaskId ? this.store.getTask(resume.ownerTaskId) : undefined;
        const reusable = resume?.worktree;
        if (!w && owner && reusable && owner.reusableWorktree === reusable) {
          // Clear the idle reference before awaiting Git so no other dispatch can claim it.
          delete owner.reusableWorktree;
          this.flushTaskUpsertSafe(owner, 'claim idle worktree');
          if (await syncReusableWorktree(reusable)) {
            w = reusable;
            if (resume.id) {
              resumeSessionId = resume.id;
              task.codexSessionId = resume.id;
              run.sessionId = resume.id;
              launch.resumed = true;
              this.appendLog(task, run, `[resume] 续跑同对话 Codex 会话: ${resume.id}`);
            }
          } else {
            this.removeIdleWorktree(reusable);
          }
        }
        if (!w) {
          if (continueOnly) throw new Error('原会话的工作树无法复用，需要重新派发任务。');
          setupAbort.signal.throwIfAborted();
          w = await createTaskWorktree(task.cwd);
          if (canUseConversationWorktree(task, this.store.getSettings(), sessionOptions)) this.retireReplacedWorktrees(task, w);
        }
        task.worktree = w;
        if (contextResetLog) this.appendLog(task, run, contextResetLog + (w === reusable ? '并复用干净工作树' : ''));
        this.appendLog(task, run, `[worktree] ${w.branch} → ${w.target} · ${w.dir}`);
        this.flushTaskUpsert(task);
        await checkTaskWorktree(w);
        setupAbort.signal.throwIfAborted();
        executionCwd = w.cwd;
        handle = spawnRunner(resumeSessionId);
        runnerHandle = handle;
      }
      const firstRes = await handle.promise;
      if (
        !continueOnly && resumeSessionId &&
        !firstRes.success &&
        !firstRes.aborted &&
        !firstRes.timedOut &&
        !cancelRequested &&
        !this.shuttingDown &&
        shouldFallbackAfterResumeFailure(firstRes.errorMessage)
      ) {
        const current = this.store.getTask(task.id);
        if (!current || this.shuttingDown) return firstRes;
        current.codexSessionId = null;
        current.lastSessionMeta = null;
        run.sessionId = undefined;
        this.appendLog(
          current,
          run,
          `[resume-fallback] 续跑会话 ${resumeSessionId} 不可用 (${firstRes.errorMessage || 'unknown'})，自动回退为全新 codex exec 执行...`,
        );
        this.flushTaskUpsertSafe(current, 'resume-fallback');

        let fallbackPrompt = prompt;
        if (previousFiles.length > 0 || previousSummary) {
          const contextParts = [`[原任务标题] ${current.title}`];
          if (previousFiles.length > 0) {
            contextParts.push(`[上一轮改动文件] ${previousFiles.join(', ')}`);
          }
          if (previousSummary) {
            contextParts.push(`[上一轮 Codex 摘要]\n${previousSummary.slice(0, 1200)}`);
          }
          contextParts.push(`[本次审查修改要求]\n${prompt}`);
          fallbackPrompt = contextParts.join('\n\n');
        }

        const fallbackHandle = spawnRunner(undefined, fallbackPrompt);
        runnerHandle = fallbackHandle;
        return fallbackHandle.promise;
      }
      return firstRes;
    };

    control.finished = executeAndMaybeFallback()
      .then(async (res) => {
        const current = this.store.getTask(task.id);
        if (!current) return;

        const endTime = new Date().toISOString();
        if (res.sessionId) {
          run.sessionId = res.sessionId;
          current.codexSessionId = res.sessionId;
        }
        if (res.success && current.codexSessionId) {
          current.lastSessionMeta = {
            cwd: executionCwd,
            sandbox: current.sandbox,
            ephemeral: current.ephemeral,
          };
        }
        current.lastMessage = res.lastMessage || current.lastMessage;
        current.errorMessage = res.errorMessage;
        const telemetry = await getRunTelemetry(current.codexSessionId);
        const taskRateLimits: CodexRateLimitsSnapshot | null = telemetry?.rateLimits
          ? {
              ...telemetry.rateLimits,
              sourceKind: 'bridge',
              sourceTaskId: current.id,
              sourceTaskTitle: current.title,
            }
          : null;
        if (taskRateLimits) {
          this.mergeLatestRateLimits(taskRateLimits);
          if (this.store.getSettings().observeLocalQuota) {
            this.lastRateLimitsScanMs = Date.now();
          }
        }
        current.process = {
          ...(current.process ?? createIdleProcessState()),
          pid: res.pid ?? current.process?.pid ?? null,
          phase: 'exited',
          exitCode: res.exitCode,
          exitSignal: res.exitSignal ?? null,
          cleanExit: typeof res.cleanExit === 'boolean' ? res.cleanExit : res.success && res.exitCode === 0,
          exitedAt: current.process?.exitedAt ?? endTime,
          lastEventAt: endTime,
        };
        let status: BridgeTask['status'];

        if (res.aborted || cancelRequested) {
          status = 'aborted';
          current.events.push({
            id: `ev_${Date.now()}_abort`,
            kind: 'system',
            timestamp: endTime,
            text: '已手动中止 Codex 进程。',
          });
        } else if (res.success) {
          status = 'done';
          current.events.push({
            id: `ev_${Date.now()}_done`,
            kind: 'codex',
            timestamp: endTime,
            sessionId: current.codexSessionId ?? undefined,
            text: res.lastMessage || 'Codex 已完成执行（未返回附加文本摘要）。',
          });

          const verify = async () => {
            if (cancelRequested || !current.verifyCommand) return;
            current.process = {
              ...(current.process ?? createIdleProcessState()),
              phase: 'verifying',
              lastEventAt: new Date().toISOString(),
            };
            this.appendLog(current, run, `[verify] running: ${current.verifyCommand}`);
            this.scheduleSaveTasks();
            verifyAbort = new AbortController();
            try {
              current.verifyResult = await this.git.runVerifyCommand(
                executionCwd,
                current.verifyCommand,
                settings.timeoutMinutes > 0
                  ? Math.min(15 * 60 * 1000, settings.timeoutMinutes * 60 * 1000)
                  : 0,
                verifyAbort.signal,
              );
              this.appendLog(
                current,
                run,
                `[verify] ${current.verifyResult.passed ? 'PASS' : 'FAIL'} (exit ${current.verifyResult.exitCode})`,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              current.verifyResult = {
                command: current.verifyCommand,
                passed: false,
                exitCode: null,
                output: `Verification runner error: ${msg}`,
                durationMs: 0,
              };
              this.appendLog(current, run, `[verify] ERROR: ${msg}`);
            } finally {
              verifyAbort = null;
              current.process = {
                ...(current.process ?? createIdleProcessState()),
                phase: 'exited',
                lastEventAt: new Date().toISOString(),
              };
            }
            if (cancelRequested) {
              current.errorMessage = '验收命令已被手动中止';
              current.events.push({
                id: `ev_${Date.now()}_verify_abort`,
                kind: 'system',
                timestamp: new Date().toISOString(),
                text: '已手动中止宿主机验收命令。',
              });
            }
          };

          const w = current.worktree;
          if (isolated && w && !cancelRequested) {
            const key = normalizeCwdKey(w.root);
            const previous = this.integrations.get(key);
            let unlock!: () => void;
            const pending = new Promise<void>(resolve => { unlock = resolve; });
            this.integrations.set(key, pending);
            releaseIntegration = () => {
              if (this.integrations.get(key) === pending) this.integrations.delete(key);
              unlock();
            };
            await previous;
            setupAbort.signal.throwIfAborted();
            current.files = await this.git.collectDiffs(executionCwd);
            setupAbort.signal.throwIfAborted();
            for (let attempt = 0; attempt < 2; attempt++) {
              let integration = await integrateTaskWorktree(w);
              if (integration.conflicts) {
                this.appendLog(current, run, '[worktree] 正在处理冲突：' + integration.conflicts);
                setupAbort.signal.throwIfAborted();
                const repair = spawnRunner(current.ephemeral ? undefined : current.codexSessionId ?? undefined,
                  '在当前任务工作树解决下列 Git 合并冲突。保留双方意图，用 git add 标记已解决文件；遇到互斥要求请保留冲突并说明。不要切换分支。原任务：' +
                  prompt + '\n冲突文件：' + integration.conflicts);
                runnerHandle = repair;
                const result = await repair.promise;
                setupAbort.signal.throwIfAborted();
                if (!result.success) throw new Error(result.errorMessage || '合并冲突修复失败');
                integration = await integrateTaskWorktree(w);
                if (integration.conflicts) throw new Error('仍有冲突：' + integration.conflicts);
              }
              const targetHead = integration.targetHead;
              const verifiedHead = await taskHead(w.dir);
              current.files = await this.git.collectDiffs(executionCwd, targetHead);
              setupAbort.signal.throwIfAborted();
              await verify();
              if (cancelRequested || this.shuttingDown) break;
              if (current.verifyResult?.passed === false) {
                status = 'failed';
                current.errorMessage = '验收失败，已保留工作树：' + w.dir;
              } else {
                if (attempt === 0 && await taskHead(w.root) !== targetHead) {
                  this.appendLog(current, run, '[worktree] 目标分支已前进，重新集成并验收');
                  continue;
                }
                await publishTaskWorktree(w, targetHead, verifiedHead, setupAbort.signal, () => { publishing = true; });
                for (const file of current.files) file.absPath = path.join(w.root, file.path);
                delete current.worktree;
                if (canUseConversationWorktree(current, this.store.getSettings(), sessionOptions)) {
                  current.reusableWorktree = w;
                  this.retireReplacedWorktrees(current, w);
                  this.appendLog(current, run, `[worktree] 已合入 ${w.target}，保留同对话工作树供复用`);
                } else {
                  this.appendLog(current, run, '[worktree] 已合入 ' + w.target);
                  try {
                    await cleanupTaskWorktree(w);
                  } catch (err) {
                    this.appendLog(current, run, `[worktree] 清理失败（${w.dir}，${w.branch}）：${err}`);
                  }
                }
              }
              break;
            }
          } else if (!isolated && !this.shuttingDown) {
            await verify();
            // Verification can modify the working tree that the review will show.
            try {
              current.files = await this.git.collectDiffs(current.cwd);
            } catch {
              // keep previous files
            }
          }
          if (cancelRequested) {
            status = 'aborted';
            current.errorMessage ||= '任务在收尾阶段被手动中止';
          }
        } else {
          status = 'failed';
          const failureKind = classifyFailureKind(res.errorMessage, telemetry?.codexErrorInfo);
          if (failureKind !== 'other') {
            const nowMs = Date.now();
            const rolloutReset = pickResetIsoFromRateLimits(taskRateLimits, nowMs);
            const msgReset = rolloutReset
              ? null
              : parseRetryAfterFromMessage(res.errorMessage || '', nowMs);
            current.limitInfo = {
              kind: failureKind,
              retryAfterIso: rolloutReset ?? msgReset,
              retryAfterSource: rolloutReset ? 'rollout' : msgReset ? 'message' : null,
              ...(telemetry?.codexErrorInfo ? { codexErrorInfo: telemetry.codexErrorInfo } : {}),
              ...(taskRateLimits ? { rateLimits: taskRateLimits } : {}),
            };
          } else {
            current.limitInfo = null;
          }
          current.events.push({
            id: `ev_${Date.now()}_err`,
            kind: 'error',
            timestamp: endTime,
            text: res.errorMessage || 'Codex 执行失败',
          });
          try {
            current.files = await this.git.collectDiffs(executionCwd);
          } catch {
            // ignore
          }
        }

        await collectRunUsage();
        current.status = cancelRequested ? 'aborted' : status;
        if (current.status !== 'aborted') {
          current.consecutiveFailures = status === 'failed' || current.verifyResult?.passed === false
            ? (current.consecutiveFailures ?? 0) + 1 : 0;
        }
        current.finishedAt = new Date().toISOString();
        current.updatedAt = current.finishedAt;
        current.elapsedMs = current.startedAt
          ? Math.max(0, Date.now() - Date.parse(current.startedAt))
          : 0;
        this.publishResult(current);
      })
      .catch(async (err) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        await collectRunUsage();
        const errTime = new Date().toISOString();
        const msg = err instanceof Error ? err.message : String(err);
        current.status = cancelRequested ? 'aborted' : 'failed';
        if (!cancelRequested) current.consecutiveFailures = (current.consecutiveFailures ?? 0) + 1;
        current.errorMessage = current.worktree ? `工作树任务失败：${msg}（${current.worktree.dir}）` : `内部执行异常: ${msg}`;
        current.finishedAt = errTime;
        current.updatedAt = errTime;
        current.elapsedMs = current.startedAt
          ? Math.max(0, Date.now() - Date.parse(current.startedAt))
          : 0;
        current.process = {
          ...(current.process ?? createIdleProcessState()),
          phase: 'exited',
          cleanExit: false,
          exitedAt: errTime,
          lastEventAt: errTime,
        };
        this.appendLog(current, run, `[internal-error] ${msg}`);
        this.publishResult(current);
      })
      .finally(() => {
        releaseIntegration?.();
        control.terminal.finish(task.errorMessage || task.status);
        this.activeHandles.delete(task.id);
        if (!this.shuttingDown) {
          this.pumpQueue();
        }
      });
    return resume?.id ?? null;
  }

  private appendLog(task: BridgeTask, run: TaskEvent, line: string, terminalLine = line): void {
    this.activeHandles.get(task.id)?.terminal.write(terminalLine);
    run.text = (run.text ? `${run.text}\n${line}` : line).slice(-MAX_LOG_CHARS);
    let remaining = MAX_LOG_CHARS;
    for (let index = task.events.length - 1; index >= 0; index--) {
      const event = task.events[index];
      if (event.kind !== 'run') continue;
      if (event.text.length > remaining) event.text = event.text.slice(event.text.length - remaining);
      remaining -= event.text.length;
    }
  }

  pumpQueue(): void {
    if (this.queueWakeTimer) clearTimeout(this.queueWakeTimer);
    this.queueWakeTimer = null;
    if (this.shuttingDown) return;
    this.pruneIdleWorktrees();
    for (const [taskId, pending] of this.queue) {
      const task = this.store.getTask(taskId);
      if (!task || task.status !== 'queued') {
        this.queue.delete(taskId);
        continue;
      }
      const guard = this.evaluateGuard(task, pending);
      if (!guard.blocked) {
        const beforeStart = { ...task };
        try {
          this.startExecution(task, pending.prompt, pending);
        } catch (err) {
          this.queue.delete(taskId);
          const now = new Date().toISOString();
          Object.assign(task, beforeStart, {
            status: 'failed', finishedAt: now, updatedAt: now,
            errorMessage: `排队任务启动失败：${(err as Error).message}`,
          });
          this.publishResult(task);
        }
      }
    }
    const cap = this.store.getSettings().hourlyCap;
    const counter = this.store.getHourlyCounter();
    if (this.queue.size > 0 && cap > 0 && counter.count >= cap) {
      const delay = Math.max(1, Date.parse(counter.windowStartIso) + 3_600_000 - Date.now());
      this.queueWakeTimer = setTimeout(() => this.pumpQueue(), delay);
      this.queueWakeTimer.unref();
    }
  }
}
