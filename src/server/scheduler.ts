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
import type { GitHelper } from './git-utils.ts';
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
  private cachedBinary: CodexBinaryInfo;
  private logFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  constructor(store: BridgeStore, runner: AgentRunner, git: GitHelper) {
    this.store = store;
    this.runner = runner;
    this.git = git;
    this.cachedBinary = this.runner.detectBinary(this.store.getSettings().codexPath);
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
    const resolvedCwd = path.resolve(input.cwd);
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
      sandbox: input.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only',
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
      const resolvedCwd = path.resolve(input.cwd.trim());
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
    return task;
  }

  deleteTask(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (task.status === 'working') {
      return false;
    } else if (task.status === 'queued') {
      this.queue.delete(taskId);
    }
    return this.store.deleteTask(taskId);
  }

  evaluateGuard(task: BridgeTask): GuardResult {
    const settings = this.store.getSettings();
    const hourly = this.store.getHourlyCounter();

    if (hourly.count >= settings.hourlyCap) {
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

    if (task.verifyCommand && (approvedCommand !== task.verifyCommand || approvedCwd !== task.cwd)) {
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
      timeoutMs: settings.timeoutMinutes * 60 * 1000,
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
                Math.min(5 * 60 * 1000, settings.timeoutMinutes * 60 * 1000),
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
