import fs from 'node:fs';
import path from 'node:path';
import type {
  BridgeSettings,
  BridgeSnapshot,
  BridgeTask,
  CodexBinaryInfo,
  ReasoningEffort,
  SandboxMode,
  TemplateSuite,
} from '../shared/types.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';
import type { AgentRunner, RunningHandle } from './codex-runner.ts';
import type { GitHelper } from './git-utils.ts';
import type { BridgeStore } from './store.ts';

const MAX_LOG_CHARS = 24_000;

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
  private readonly activeHandles = new Map<string, RunningHandle>();
  private readonly queueOrder: string[] = [];
  private cachedBinary: CodexBinaryInfo;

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
    };

    this.store.upsertTask(task);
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
    if (typeof input.cwd === 'string' && input.cwd.trim()) {
      const resolvedCwd = path.resolve(input.cwd.trim());
      const repo = await this.git.inspectRepoMeta(resolvedCwd);
      if (this.store.getTask(task.id) !== task || ['working', 'queued'].includes(task.status)) throw new Error('任务状态已改变，请刷新');
      task.cwd = resolvedCwd;
      task.project = repo.project;
      task.branch = repo.branch;
    }
    task.updatedAt = new Date().toISOString();
    this.store.upsertTask(task);
    return task;
  }

  deleteTask(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (task.status === 'working') {
      return false;
    } else if (task.status === 'queued') {
      this.removeFromQueue(taskId);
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

  dispatchTask(taskId: string, followupPrompt?: string, approvedCommand?: string, approvedCwd?: string): DispatchResponse {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, status: 'error', message: `未找到任务: ${taskId}` };
    }
    if (task.status === 'working') {
      return { ok: false, status: 'error', message: '任务已在执行中', task };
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

    const isResume = Boolean(followupPrompt && followupPrompt.trim() && task.codexSessionId);
    const promptToRun = isResume ? followupPrompt!.trim() : task.draftPrompt.trim();
    if (!promptToRun) {
      return { ok: false, status: 'error', message: '指令内容不能为空', task };
    }

    // Store pending followup on task if queued
    if (isResume) {
      task.events.push({
        id: `ev_${Date.now()}_fu`,
        kind: 'followup',
        timestamp: new Date().toISOString(),
        text: promptToRun,
      });
    }

    const guard = this.evaluateGuard(task);
    if (guard.blocked) {
      if (guard.canQueue) {
        task.status = 'queued';
        task.updatedAt = new Date().toISOString();
        if (!this.queueOrder.includes(task.id)) {
          this.queueOrder.push(task.id);
        }
        this.store.upsertTask(task);
        return {
          ok: true,
          status: 'queued',
          message: `${guard.reason} 已加入本地等待队列。`,
          task,
        };
      }
      if (isResume) task.events.pop();
      return {
        ok: false,
        status: 'blocked',
        message: guard.reason,
        task,
      };
    }

    this.startExecution(task, promptToRun, isResume);
    return {
      ok: true,
      status: 'started',
      message: isResume ? '已启动 Codex resume 返工任务' : '已派发给本地官方 Codex CLI',
      task,
    };
  }

  cancelTask(taskId: string): DispatchResponse {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, status: 'error', message: `未找到任务: ${taskId}` };
    }

    if (task.status === 'queued') {
      this.removeFromQueue(taskId);
      task.status = task.codexSessionId ? 'done' : 'waiting_approval';
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      return { ok: true, status: 'started', message: '已移出等待队列', task };
    }

    const handle = this.activeHandles.get(taskId);
    if (handle) {
      handle.abort();
      return { ok: true, status: 'started', message: '正在中止 Codex 子进程...', task };
    }

    return { ok: false, status: 'error', message: '任务当前未在运行或排队', task };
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

  private removeFromQueue(taskId: string): void {
    const idx = this.queueOrder.indexOf(taskId);
    if (idx >= 0) this.queueOrder.splice(idx, 1);
  }

  private startExecution(task: BridgeTask, prompt: string, isResume: boolean): void {
    this.removeFromQueue(task.id);
    const settings = this.store.getSettings();
    const now = new Date().toISOString();

    this.store.incrementHourlyCounter();
    task.status = 'working';
    task.startedAt = now;
    task.finishedAt = null;
    task.elapsedMs = 0;
    task.errorMessage = null;
    task.verifyResult = null;
    task.updatedAt = now;
    this.appendLog(task, `--- ${isResume ? 'resume' : 'exec'} (${now}) ---`);
    this.store.upsertTask(task);

    const handle = this.runner.run({
      cwd: task.cwd,
      prompt,
      sandbox: task.sandbox,
      model: task.model || undefined,
      reasoningEffort: task.reasoningEffort || undefined,
      ephemeral: task.ephemeral,
      resumeSessionId: isResume ? task.codexSessionId : null,
      timeoutMs: settings.timeoutMinutes * 60 * 1000,
      customCodexPath: settings.codexPath,
      onSessionId: (sid) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        current.codexSessionId = sid;
        current.updatedAt = new Date().toISOString();
        this.store.upsertTask(current);
      },
      onLogLine: (line) => {
        const current = this.store.getTask(task.id);
        if (!current) return;
        this.appendLog(current, line);
        this.store.saveTasks();
      },
    });

    this.activeHandles.set(task.id, handle);

    void handle.promise.then(async (res) => {
      this.activeHandles.delete(task.id);
      const current = this.store.getTask(task.id);
      if (!current) {
        this.pumpQueue();
        return;
      }

      const endTime = new Date().toISOString();
      if (res.sessionId) current.codexSessionId = res.sessionId;
      current.lastMessage = res.lastMessage || current.lastMessage;
      current.errorMessage = res.errorMessage;
      let status: BridgeTask['status'];

      if (res.aborted) {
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

        if (current.verifyCommand) {
          this.appendLog(current, `[verify] running: ${current.verifyCommand}`);
          current.verifyResult = await this.git.runVerifyCommand(
            current.cwd,
            current.verifyCommand,
            Math.min(5 * 60 * 1000, settings.timeoutMinutes * 60 * 1000),
          );
          this.appendLog(
            current,
            `[verify] ${current.verifyResult.passed ? 'PASS' : 'FAIL'} (exit ${current.verifyResult.exitCode})`,
          );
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
      current.elapsedMs = Date.now() - Date.parse(current.startedAt!);
      this.store.upsertTask(current);
      this.pumpQueue();
    });
  }

  private appendLog(task: BridgeTask, line: string): void {
    const next = task.logs ? `${task.logs}\n${line}` : line;
    task.logs = next.length > MAX_LOG_CHARS ? next.slice(-MAX_LOG_CHARS) : next;
  }

  pumpQueue(): void {
    if (this.queueOrder.length === 0) return;
    const candidates = [...this.queueOrder];
    for (const taskId of candidates) {
      const task = this.store.getTask(taskId);
      if (!task || task.status !== 'queued') {
        this.removeFromQueue(taskId);
        continue;
      }
      const guard = this.evaluateGuard(task);
      if (!guard.blocked) {
        const lastEvent = task.events[task.events.length - 1];
        const isResume = Boolean(
          lastEvent && lastEvent.kind === 'followup' && task.codexSessionId,
        );
        const prompt = isResume ? lastEvent.text : task.draftPrompt;
        this.startExecution(task, prompt, isResume);
      }
    }
  }
}
