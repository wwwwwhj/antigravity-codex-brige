import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BridgeSettings,
  BridgeSnapshot,
  BridgeTask,
  CodexBinaryInfo,
  ReasoningEffort,
  SandboxMode,
  TaskEvent,
  TemplateSuite,
} from '../shared/types.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';
import type { AgentRunner, RunningHandle } from './codex-runner.ts';
import { canonicalizeCwd, type GitHelper } from './git-utils.ts';
import { createIdleProcessState, type BridgeStore } from './store.ts';

const MAX_LOG_CHARS = 24_000;
const LOG_FLUSH_INTERVAL_MS = 400;

interface ActiveExecutionControl {
  abort: (force?: boolean) => void;
  isAborted: () => boolean;
}

export interface PushDraftInput {
  title: string;
  prompt: string;
  cwd: string;
  conversationId: string;
  conversationTitle: string;
  sandbox?: SandboxMode;
  verifyCommand?: string;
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
  conversationTitle?: string;
  sandbox?: SandboxMode;
  verifyCommand?: string;
  templateId?: string;
  templateName?: string;
  useTemplatePrompt?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
}

export interface WaitForTasksResult {
  completed: boolean;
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
}

function normalizeCwdKey(cwd: string): string {
  let resolved = fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : path.resolve(cwd);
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

export class BridgeScheduler {
  private readonly store: BridgeStore;
  private readonly runner: AgentRunner;
  private readonly git: GitHelper;
  private readonly activeHandles = new Map<string, ActiveExecutionControl>();
  private readonly queue = new Map<string, { prompt: string; previousStatus: BridgeTask['status'] }>();
  private readonly stateListeners = new Set<(taskId: string) => void>();
  private cachedBinary: CodexBinaryInfo;
  private logFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  constructor(store: BridgeStore, runner: AgentRunner, git: GitHelper) {
    this.store = store;
    this.runner = runner;
    this.git = git;
    this.cachedBinary = this.runner.detectBinary(this.store.getSettings().codexPath);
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
    const tasks = this.store.getTasks().map((t) => {
      if (t.status === 'working' && t.startedAt) {
        return {
          ...t,
          elapsedMs: Math.max(0, Date.now() - Date.parse(t.startedAt)),
        };
      }
      return t;
    });
    const runningCount = tasks.filter((t) => t.status === 'working').length;
    const queuedCount = tasks.filter((t) => t.status === 'queued').length;

    return {
      tasks,
      suites: this.store.getSuites(),
      settings: this.store.getSettings(),
      hourlyCounter: this.store.getHourlyCounter(),
      codexBinary: this.cachedBinary,
      runningCount,
      queuedCount,
      serverTime: new Date().toISOString(),
    };
  }

  getTask(id: string): BridgeTask | undefined {
    const t = this.store.getTask(id);
    if (!t) return undefined;
    if (t.status === 'working' && t.startedAt) {
      return { ...t, elapsedMs: Math.max(0, Date.now() - Date.parse(t.startedAt)) };
    }
    return t;
  }

  async pushDraft(input: PushDraftInput): Promise<BridgeTask> {
    const resolvedCwd = canonicalizeCwd(input.cwd);
    const repo = await this.git.inspectRepoMeta(resolvedCwd);
    const settings = this.store.getSettings();
    const now = new Date().toISOString();

    const task: BridgeTask = {
      id: `task_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      conversationId: input.conversationId.trim() || 'manual',
      conversationTitle: input.conversationTitle.trim() || '手动创建',
      project: repo.project,
      cwd: resolvedCwd,
      branch: repo.branch,
      templateId: input.templateId || '',
      templateName: input.templateName || '自由指令',
      title: input.title.trim() || `${repo.project} Codex 任务`,
      draftPrompt: input.prompt,
      verifyCommand: (input.verifyCommand || '').trim(),
      sandbox:
        input.sandbox === 'read-only' || input.sandbox === 'workspace-write'
          ? input.sandbox
          : settings.defaultSandbox,
      model: (input.model ?? settings.defaultModel ?? '').trim(),
      reasoningEffort: normalizeReasoningEffort(
        input.reasoningEffort !== undefined ? input.reasoningEffort : settings.defaultReasoningEffort,
      ),
      ephemeral: input.ephemeral ?? settings.defaultEphemeral,
      codexSessionId: null,
      status: 'waiting_approval',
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
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    if (task.status === 'working' || task.status === 'queued') {
      throw new Error('请先取消执行或排队，再修改草稿');
    }

    let nextCwd: { cwd: string; project: string; branch: string } | null = null;
    if (typeof input.cwd === 'string' && input.cwd.trim()) {
      const resolvedCwd = canonicalizeCwd(input.cwd);
      const repo = await this.git.inspectRepoMeta(resolvedCwd);
      if (this.store.getTask(task.id) !== task || ['working', 'queued'].includes(task.status)) {
        throw new Error('任务状态已改变，请刷新');
      }
      nextCwd = { cwd: resolvedCwd, project: repo.project, branch: repo.branch };
    }

    if (typeof input.title === 'string') task.title = input.title;
    if (typeof input.prompt === 'string') task.draftPrompt = input.prompt;
    if (typeof input.verifyCommand === 'string') task.verifyCommand = input.verifyCommand.trim();
    if (input.sandbox === 'read-only' || input.sandbox === 'workspace-write') {
      task.sandbox = input.sandbox;
    }
    if (typeof input.templateId === 'string') task.templateId = input.templateId;
    if (typeof input.templateName === 'string') task.templateName = input.templateName;
    if (typeof input.model === 'string') task.model = input.model.trim();
    if (typeof input.reasoningEffort === 'string') {
      task.reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
    }
    if (typeof input.ephemeral === 'boolean') task.ephemeral = input.ephemeral;
    if (nextCwd) {
      task.cwd = nextCwd.cwd;
      task.project = nextCwd.project;
      task.branch = nextCwd.branch;
    }
    task.updatedAt = new Date().toISOString();
    this.flushTaskUpsert(task);
    this.notifyStateChange(task.id);
    return task;
  }

  async dispatchAutonomousTask(input: AutonomousDispatchInput): Promise<DispatchResponse> {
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
    if (input.taskId && input.taskId.trim()) {
      const existing = this.store.getTask(input.taskId.trim());
      if (!existing) {
        return { ok: false, status: 'error', message: `未找到任务: ${input.taskId}` };
      }
      if (existing.status === 'working' || existing.status === 'queued') {
        return {
          ok: false,
          status: 'error',
          message: `任务当前状态为 ${existing.status}，无法重新派发`,
          task: existing,
        };
      }
      task = await this.updateDraft({
        taskId: existing.id,
        title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined,
        prompt: resolvedPrompt || undefined,
        cwd: typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined,
        sandbox: resolvedSandbox,
        verifyCommand: resolvedVerify !== undefined ? resolvedVerify : undefined,
        templateId: tpl?.id ?? (typeof input.templateId === 'string' ? input.templateId : undefined),
        templateName: tpl?.name ?? (typeof input.templateName === 'string' ? input.templateName : undefined),
        model: resolvedModel !== undefined ? resolvedModel : undefined,
        reasoningEffort: resolvedEffort,
        ephemeral: resolvedEphemeral,
      });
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

    return this.dispatchTask(task.id, {
      draftPrompt: task.draftPrompt,
      approvedCommand: task.verifyCommand || undefined,
      approvedCwd: task.verifyCommand ? task.cwd : undefined,
    });
  }

  waitForTasks(
    rawTaskIds: string[],
    options: { mode?: 'all' | 'any'; timeoutMs?: number } = {},
  ): Promise<WaitForTasksResult> {
    const taskIds = Array.from(new Set(rawTaskIds.map((id) => id.trim()).filter(Boolean)));
    const mode = options.mode === 'any' ? 'any' : 'all';
    const timeoutMs = Math.max(100, Math.min(300_000, Math.round(options.timeoutMs ?? 120_000)));
    const isTerminal = (status: BridgeTask['status']) =>
      status === 'done' || status === 'failed' || status === 'aborted';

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
            terminalCount += 1;
          } else {
            pendingIds.push(id);
          }
        }
      }

      const satisfied =
        taskIds.length === 0 ||
        pendingIds.length === 0 ||
        (mode === 'any' && (terminalCount > 0 || missingIds.length > 0));

      return { satisfied, tasks, missingIds, pendingIds };
    };

    const initial = evaluate();
    if (initial.satisfied) {
      return Promise.resolve({
        completed: true,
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
          timedOut,
          tasks: snap.tasks,
          missingIds: snap.missingIds,
          pendingIds: snap.pendingIds,
        });
      };

      const onStateChange = (changedId: string) => {
        if (changedId !== '*' && !taskIds.includes(changedId)) return;
        if (evaluate().satisfied) {
          done(false);
        }
      };

      this.stateListeners.add(onStateChange);
      const timer = setTimeout(() => done(true), timeoutMs);
      timer.unref();
    });
  }

  deleteTask(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (task.status === 'working') {
      return false;
    } else if (task.status === 'queued') {
      this.queue.delete(taskId);
    }
    const deleted = this.store.deleteTask(taskId);
    if (deleted) this.notifyStateChange(taskId);
    return deleted;
  }

  evaluateGuard(task: BridgeTask): GuardResult {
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

    if (settings.workspaceWriteLock && (task.sandbox === 'workspace-write' || task.verifyCommand)) {
      const targetKey = normalizeCwdKey(task.cwd);
      const conflict = workingTasks.find(
        (w) =>
          w.id !== task.id &&
          (w.sandbox === 'workspace-write' || Boolean(w.verifyCommand)) &&
          normalizeCwdKey(w.cwd) === targetKey,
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

  dispatchTask(
    taskId: string,
    { draftPrompt, approvedCommand, approvedCwd }: {
      draftPrompt?: string;
      approvedCommand?: string;
      approvedCwd?: string;
    } = {},
  ): DispatchResponse {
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

    const promptToRun = (draftPrompt ?? task.draftPrompt).trim();
    if (!promptToRun) {
      return { ok: false, status: 'error', message: '指令内容不能为空', task };
    }

    const guard = this.evaluateGuard(task);
    const draftChanged = draftPrompt !== undefined && draftPrompt !== task.draftPrompt;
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

    if (guard.blocked) {
      const previousStatus = task.status;
      task.status = 'queued';
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      this.queue.set(task.id, { prompt: promptToRun, previousStatus });
      return {
        ok: true,
        status: 'queued',
        message: `${guard.reason} 已加入本地等待队列。`,
        task,
      };
    }

    this.startExecution(task, promptToRun);
    return {
      ok: true,
      status: 'started',
      message: '已派发给本地官方 Codex CLI',
      task,
    };
  }

  cancelTask(taskId: string): DispatchResponse {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, status: 'error', message: `未找到任务: ${taskId}` };
    }

    if (task.status === 'queued') {
      task.status = this.queue.get(taskId)?.previousStatus ?? 'waiting_approval';
      this.queue.delete(taskId);
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      this.notifyStateChange(task.id);
      return { ok: true, status: 'started', message: '已移出等待队列', task };
    }

    const handle = this.activeHandles.get(taskId);
    if (handle) {
      handle.abort(false);
      return { ok: true, status: 'started', message: '正在中止任务与子进程树...', task };
    }

    return { ok: false, status: 'error', message: '任务当前未在运行或排队', task };
  }

  shutdown(force = false): void {
    this.shuttingDown = true;
    this.clearLogFlushTimer();
    const now = new Date().toISOString();
    for (const [taskId, control] of this.activeHandles.entries()) {
      try {
        control.abort(force);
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
    this.activeHandles.clear();
    this.queue.clear();
    try {
      this.store.saveTasks();
    } catch {
      // ignore disk failure on exit
    }
    this.notifyStateChange('*');
    this.stateListeners.clear();
  }

  saveSuites(suites: TemplateSuite[]): TemplateSuite[] {
    return this.store.saveSuites(suites);
  }

  saveSettings(patch: Partial<BridgeSettings>): BridgeSettings {
    const updated = this.store.saveSettings(patch);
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
      } catch {
        // ignore transient save error during streaming logs
      }
    }, LOG_FLUSH_INTERVAL_MS);
    this.logFlushTimer.unref();
  }

  private flushTaskUpsert(task: BridgeTask): void {
    this.clearLogFlushTimer();
    this.store.upsertTask(task);
  }

  private startExecution(task: BridgeTask, prompt: string): void {
    this.queue.delete(task.id);
    const settings = this.store.getSettings();
    const now = new Date().toISOString();

    this.store.incrementHourlyCounter();
    task.status = 'working';
    task.startedAt = now;
    task.finishedAt = null;
    task.elapsedMs = 0;
    task.codexSessionId = null;
    task.lastMessage = '';
    task.errorMessage = null;
    task.verifyResult = null;
    task.files = [];
    task.updatedAt = now;
    task.process = {
      pid: null,
      phase: 'spawning',
      exitCode: null,
      exitSignal: null,
      cleanExit: null,
      lastEventAt: now,
      exitedAt: null,
    };
    const run: TaskEvent = {
      id: randomUUID(),
      kind: 'run',
      timestamp: now,
      text: '',
    };
    task.events.push(run);
    this.flushTaskUpsert(task);

    let cancelRequested = false;
    let verifyAbort: AbortController | null = null;
    let runnerHandle: RunningHandle | null = null;

    const control: ActiveExecutionControl = {
      abort: (force = false) => {
        cancelRequested = true;
        runnerHandle?.abort(force);
        verifyAbort?.abort();
      },
      isAborted: () => cancelRequested,
    };

    const handle = this.runner.run({
      cwd: task.cwd,
      prompt,
      sandbox: task.sandbox,
      model: task.model || undefined,
      reasoningEffort: task.reasoningEffort || undefined,
      ephemeral: task.ephemeral,
      timeoutMs: settings.timeoutMinutes > 0 ? settings.timeoutMinutes * 60 * 1000 : 0,
      customCodexPath: settings.codexPath,
      onSpawn: (pid) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        current.process = {
          ...(current.process ?? createIdleProcessState()),
          pid,
          phase: 'running',
          lastEventAt: new Date().toISOString(),
        };
        current.updatedAt = current.process.lastEventAt!;
        this.flushTaskUpsert(current);
      },
      onSessionId: (sid) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        run.sessionId = sid;
        current.codexSessionId = sid;
        current.updatedAt = new Date().toISOString();
        this.flushTaskUpsert(current);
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
      onLogLine: (line) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        this.appendLog(current, run, line);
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
    runnerHandle = handle;

    this.activeHandles.set(task.id, control);

    void handle.promise
      .then(async (res) => {
        const current = this.store.getTask(task.id);
        if (!current) return;

        const endTime = new Date().toISOString();
        if (res.sessionId) {
          run.sessionId = res.sessionId;
          current.codexSessionId = res.sessionId;
        }
        current.lastMessage = res.lastMessage || current.lastMessage;
        current.errorMessage = res.errorMessage;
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

          // Collect real local git diff & optional verify command
          try {
            current.files = await this.git.collectDiffs(current.cwd);
          } catch {
            // keep previous files
          }

          if (cancelRequested) {
            status = 'aborted';
            current.errorMessage = '任务在收尾阶段被手动中止';
          } else if (current.verifyCommand) {
            current.process = {
              ...current.process,
              phase: 'verifying',
              lastEventAt: new Date().toISOString(),
            };
            this.appendLog(current, run, `[verify] running: ${current.verifyCommand}`);
            this.scheduleSaveTasks();
            verifyAbort = new AbortController();
            try {
              current.verifyResult = await this.git.runVerifyCommand(
                current.cwd,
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
                ...current.process,
                phase: 'exited',
                lastEventAt: new Date().toISOString(),
              };
            }
            if (cancelRequested) {
              status = 'aborted';
              current.errorMessage = '验收命令已被手动中止';
              current.events.push({
                id: `ev_${Date.now()}_verify_abort`,
                kind: 'system',
                timestamp: new Date().toISOString(),
                text: '已手动中止宿主机验收命令。',
              });
            }
          }
        } else {
          status = 'failed';
          current.events.push({
            id: `ev_${Date.now()}_err`,
            kind: 'error',
            timestamp: endTime,
            text: res.errorMessage || 'Codex 执行失败',
          });
          try {
            current.files = await this.git.collectDiffs(current.cwd);
          } catch {
            // ignore
          }
        }

        current.status = status;
        current.finishedAt = new Date().toISOString();
        current.updatedAt = current.finishedAt;
        current.elapsedMs = current.startedAt
          ? Math.max(0, Date.now() - Date.parse(current.startedAt))
          : 0;
        this.flushTaskUpsert(current);
        this.notifyStateChange(current.id);
      })
      .catch((err) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        const errTime = new Date().toISOString();
        const msg = err instanceof Error ? err.message : String(err);
        current.status = 'failed';
        current.errorMessage = `内部执行异常: ${msg}`;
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
        this.flushTaskUpsert(current);
        this.notifyStateChange(current.id);
      })
      .finally(() => {
        this.activeHandles.delete(task.id);
        if (!this.shuttingDown) {
          this.pumpQueue();
        }
      });
  }

  private appendLog(task: BridgeTask, run: TaskEvent, line: string): void {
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
    for (const [taskId, pending] of this.queue) {
      const task = this.store.getTask(taskId);
      if (!task || task.status !== 'queued') {
        this.queue.delete(taskId);
        continue;
      }
      const guard = this.evaluateGuard(task);
      if (!guard.blocked) {
        this.startExecution(task, pending.prompt);
      }
    }
  }
}
