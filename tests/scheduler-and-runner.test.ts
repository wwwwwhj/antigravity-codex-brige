import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildCodexArgs,
  findNewestCodexInDir,
  parseCodexJsonlLine,
} from '../src/server/codex-runner.ts';
import type {
  AgentRunner,
  RunnerExecutionOptions,
  RunnerExecutionResult,
  RunningHandle,
} from '../src/server/codex-runner.ts';
import { canonicalizeCwd, type GitHelper } from '../src/server/git-utils.ts';
import { BridgeScheduler } from '../src/server/scheduler.ts';
import { BridgeStore } from '../src/server/store.ts';
import type { CodexBinaryInfo, VerifyResult } from '../src/shared/types.ts';

class FakeGitHelper implements GitHelper {
  async inspectRepoMeta(cwd: string) {
    return { project: path.basename(cwd), branch: 'main', isGitRepo: true };
  }
  async collectDiffs() {
    return [
      {
        path: 'src/demo.test.ts',
        absPath: path.resolve('src/demo.test.ts'),
        status: 'M',
        additions: 10,
        deletions: 2,
        diff: '+ test',
      },
    ];
  }
  async runVerifyCommand(
    _cwd: string,
    command: string,
    _timeoutMs = 1000,
    _signal?: AbortSignal,
  ): Promise<VerifyResult> {
    return { command, passed: true, exitCode: 0, output: 'ok', durationMs: 12 };
  }
}

class ControllableRunner implements AgentRunner {
  readonly runs: Array<{
    options: RunnerExecutionOptions;
    finish: (res: Partial<RunnerExecutionResult>) => void;
    aborted: boolean;
  }> = [];

  detectBinary(): CodexBinaryInfo {
    return { found: true, path: 'codex.exe', source: 'codex-desktop', version: 'codex-cli test' };
  }

  run(options: RunnerExecutionOptions): RunningHandle {
    let resolveFn!: (v: RunnerExecutionResult) => void;
    const promise = new Promise<RunnerExecutionResult>((resolve) => {
      resolveFn = resolve;
    });
    const fakePid = 42000 + this.runs.length;
    options.onSpawn?.(fakePid);
    const record = {
      options,
      aborted: false,
      finish: (partial: Partial<RunnerExecutionResult>) => {
        const result: RunnerExecutionResult = {
          success: true,
          aborted: false,
          timedOut: false,
          pid: fakePid,
          exitCode: 0,
          exitSignal: null,
          cleanExit: true,
          sessionId: `sess_test_${fakePid}`,
          lastMessage: 'done',
          errorMessage: null,
          ...partial,
        };
        options.onExit?.({
          pid: result.pid,
          exitCode: result.exitCode,
          exitSignal: result.exitSignal,
          cleanExit: result.cleanExit,
        });
        resolveFn(result);
      },
    };
    this.runs.push(record);
    return {
      promise,
      abort: () => {
        record.aborted = true;
        record.finish({
          success: false,
          aborted: true,
          exitCode: null,
          exitSignal: 'SIGTERM',
          cleanExit: false,
          errorMessage: 'aborted',
        });
      },
    };
  }
}

function makeTempDirs(): { dataDir: string; repoA: string; repoB: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
  const dataDir = path.join(base, 'data');
  const repoA = path.join(base, 'repo-a');
  const repoB = path.join(base, 'repo-b');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  return { dataDir, repoA, repoB };
}

describe('Codex JSONL parser and CLI arg builder', () => {
  it('parses thread.started, agent_message, and turn.failed', () => {
    const started = parseCodexJsonlLine('{"type":"thread.started","thread_id":"thr_123"}');
    assert.equal(started.threadId, 'thr_123');

    const msg = parseCodexJsonlLine(
      '{"type":"item.completed","item":{"id":"1","type":"agent_message","text":"All tests pass"}}',
    );
    assert.equal(msg.agentMessage, 'All tests pass');

    const fail = parseCodexJsonlLine(
      '{"type":"turn.failed","error":{"message":"sandbox denied"}}',
    );
    assert.equal(fail.failedMessage, 'sandbox denied');
  });

  it('builds official exec CLI args using stdin prompt', () => {
    const execArgs = buildCodexArgs({
      sandbox: 'workspace-write',
      cwd: 'E:\\repo',
      ephemeral: true,
      outputFile: 'C:\\tmp\\out.txt',
    });
    assert.deepEqual(execArgs, [
      'exec',
      '--sandbox',
      'workspace-write',
      '--json',
      '--skip-git-repo-check',
      '-C',
      'E:\\repo',
      '-o',
      'C:\\tmp\\out.txt',
      '--ephemeral',
      '-',
    ]);

    const customExecArgs = buildCodexArgs({
      sandbox: 'read-only',
      cwd: 'E:\\repo',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      ephemeral: false,
      outputFile: 'C:\\tmp\\out.txt',
    });
    assert.deepEqual(customExecArgs, [
      'exec',
      '--sandbox',
      'read-only',
      '--json',
      '--skip-git-repo-check',
      '-C',
      'E:\\repo',
      '-o',
      'C:\\tmp\\out.txt',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=high',
      '-',
    ]);

  });

  it('prefers the newest versioned Codex Desktop binary in bin subdirectories', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bin-'));
    try {
      const legacy = path.join(binDir, 'codex.exe');
      const newerDir = path.join(binDir, '05cc0fd428644ef6');
      const newer = path.join(newerDir, 'codex.exe');
      fs.mkdirSync(newerDir, { recursive: true });
      fs.writeFileSync(legacy, 'old');
      fs.writeFileSync(newer, 'new');
      fs.utimesSync(legacy, new Date('2026-05-09T00:00:00Z'), new Date('2026-05-09T00:00:00Z'));
      fs.utimesSync(newer, new Date('2026-11-25T00:00:00Z'), new Date('2026-11-25T00:00:00Z'));
      assert.equal(findNewestCodexInDir(binDir, 'codex.exe'), newer);
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe('BridgeScheduler concurrency, queue, and workspace write lock', () => {
  it('blocks second dispatch when maxConcurrent=1 and overflowPolicy=block', async () => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ maxConcurrent: 1, overflowPolicy: 'block' });

    const t1 = await scheduler.pushDraft({
      title: 'Task A',
      prompt: 'Do A',
      cwd: repoA,
      conversationId: 'conv_1',
      conversationTitle: 'Conv 1',
      sandbox: 'workspace-write',
    });
    const t2 = await scheduler.pushDraft({
      title: 'Task B',
      prompt: 'Do B',
      cwd: repoB,
      conversationId: 'conv_2',
      conversationTitle: 'Conv 2',
      sandbox: 'workspace-write',
    });

    assert.equal(t1.status, 'waiting_approval');
    assert.equal(scheduler.dispatchTask(t1.id).status, 'started');

    const res2 = scheduler.dispatchTask(t2.id);
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 'blocked');
    assert.equal(runner.runs.length, 1);

    runner.runs[0].finish({ lastMessage: 'A finished' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(scheduler.getTask(t1.id)?.status, 'done');
    assert.equal(scheduler.dispatchTask(t2.id).status, 'started');
  });

  it('queues overflow tasks when overflowPolicy=queue and auto-pumps on completion', async () => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ maxConcurrent: 1, overflowPolicy: 'queue' });

    const t1 = await scheduler.pushDraft({
      title: 'Task A',
      prompt: 'Do A',
      cwd: repoA,
      conversationId: 'conv_1',
      conversationTitle: 'Conv 1',
      sandbox: 'read-only',
    });
    const t2 = await scheduler.pushDraft({
      title: 'Task B',
      prompt: 'Do B',
      cwd: repoB,
      conversationId: 'conv_2',
      conversationTitle: 'Conv 2',
      sandbox: 'read-only',
    });

    assert.equal(scheduler.dispatchTask(t1.id).status, 'started');
    assert.equal(scheduler.dispatchTask(t2.id).status, 'queued');
    assert.equal(scheduler.getTask(t2.id)?.status, 'queued');

    runner.runs[0].finish({ lastMessage: 'done 1' });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(runner.runs.length, 2);
    assert.equal(scheduler.getTask(t2.id)?.status, 'working');
  });

  it('runs the approved prompt and never reuses a cancelled queued prompt', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ maxConcurrent: 1, overflowPolicy: 'queue' });
    const draft = { title: 'Task', prompt: 'OLD', cwd: repoA, conversationId: 'conv', conversationTitle: 'Conv' };
    const task = await scheduler.pushDraft({ ...draft, ephemeral: false });
    const blocker = await scheduler.pushDraft(draft);

    assert.equal(scheduler.dispatchTask(task.id, { draftPrompt: 'NEW' }).status, 'started');
    assert.equal(runner.runs[0].options.prompt, 'NEW');
    const savedTasks = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
    assert.equal(savedTasks.find(({ id }: { id: string }) => id === task.id).draftPrompt, 'NEW');
    runner.runs[0].finish({ sessionId: 'previous-session' });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(scheduler.dispatchTask(blocker.id).status, 'started');
    assert.equal(scheduler.dispatchTask(task.id, { draftPrompt: 'CANCELLED' }).status, 'queued');
    assert.equal(scheduler.cancelTask(task.id).ok, true);
    assert.equal(scheduler.getTask(task.id)?.status, 'done');
    await scheduler.updateDraft({ taskId: task.id, ephemeral: true });
    assert.equal(scheduler.dispatchTask(task.id, { draftPrompt: '  FRESH  ' }).status, 'queued');
    runner.runs[1].finish({});
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(runner.runs.length, 3);
    assert.equal(runner.runs[2].options.prompt, 'FRESH');
    assert.equal(runner.runs[2].options.ephemeral, true);
  });

  it('starts re-dispatch with current settings and persists logs for both sessions', async (t) => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new FakeGitHelper());
    const task = await scheduler.pushDraft({
      title: 'Task', prompt: 'First', cwd: repoA, sandbox: 'workspace-write', conversationId: 'conv', conversationTitle: 'Conv',
    });
    assert.equal(scheduler.dispatchTask(task.id).status, 'started');
    runner.runs[0].options.onLogLine?.('a'.repeat(12_000) + 'first output');
    runner.runs[0].finish({ sessionId: 'first-session' });
    await new Promise((resolve) => setImmediate(resolve));

    await scheduler.updateDraft({ taskId: task.id, cwd: repoB, sandbox: 'read-only' });
    assert.equal(scheduler.dispatchTask(task.id, { draftPrompt: 'Second' }).status, 'started');
    assert.equal(scheduler.getTask(task.id)?.codexSessionId, null);
    assert.equal(runner.runs[1].options.cwd, repoB);
    assert.equal(runner.runs[1].options.sandbox, 'read-only');
    assert.equal(runner.runs[1].options.prompt, 'Second');
    runner.runs[1].options.onSessionId?.('second-session');
    runner.runs[1].options.onLogLine?.('b'.repeat(12_000) + 'second output');
    const live = scheduler.getTask(task.id)!.events.filter((event) => event.kind === 'run');
    assert.equal(live.length, 2);
    assert.notEqual(live[0].id, live[1].id);
    assert.deepEqual(live.map(({ sessionId }) => sessionId), ['first-session', 'second-session']);
    assert.match(live[0].text, /first output$/);
    assert.match(live[1].text, /^b+second output$/);
    assert.equal(live[0].text.length + live[1].text.length, 24_000);
    runner.runs[1].finish({ sessionId: 'second-session' });
    await new Promise((resolve) => setImmediate(resolve));

    const persisted = new BridgeStore(dataDir).getTask(task.id)!.events.filter((event) => event.kind === 'run');
    assert.deepEqual(persisted, live);
  });

  it('enforces same-workspace write lock even when maxConcurrent=2', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({
      maxConcurrent: 2,
      overflowPolicy: 'block',
      workspaceWriteLock: true,
    });

    fs.mkdirSync(path.join(repoA, '.git'));
    const nested = path.join(repoA, 'src');
    fs.mkdirSync(nested);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const git = new FakeGitHelper();
    git.runVerifyCommand = async (_cwd, command) => {
      await gate;
      return { command, passed: true, exitCode: 0, output: 'ok', durationMs: 1 };
    };
    const guarded = new BridgeScheduler(store, runner, git);
    const t1 = await guarded.pushDraft({
      verifyCommand: 'npm test',
      title: 'Write 1',
      prompt: 'Edit 1',
      cwd: repoA,
      conversationId: 'conv_1',
      conversationTitle: 'Conv 1',
      sandbox: 'workspace-write',
    });
    const t2 = await scheduler.pushDraft({
      title: 'Write 2',
      prompt: 'Edit 2',
      cwd: nested,
      conversationId: 'conv_2',
      conversationTitle: 'Conv 2',
      sandbox: 'workspace-write',
    });

    assert.equal(guarded.dispatchTask(t1.id).status, 'blocked');
    assert.equal(guarded.dispatchTask(t1.id, { approvedCommand: 'npm test', approvedCwd: repoA }).status, 'started');
    runner.runs[0].finish({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(guarded.deleteTask(t1.id), false);
    const blocked = guarded.dispatchTask(t2.id);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, /同目录写保护/);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(guarded.dispatchTask(t2.id).status, 'started');
  });

  it('retains active tasks and newly completed task when history reaches capacity', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const scheduler = new BridgeScheduler(store, new ControllableRunner(), new FakeGitHelper());
    const task = await scheduler.pushDraft({ title: 'A', prompt: 'P', cwd: repoA, conversationId: 'a', conversationTitle: 'A' });
    scheduler.dispatchTask(task.id);
    for (let i = 0; i < 100; i++) {
      store.upsertTask({ ...task, id: String(i), status: 'waiting_approval' });
    }
    assert.equal(store.getTasks().length, 101);
    assert.equal(store.getTask(task.id)?.status, 'working');
    // Completing '0' must NOT evict '0' itself
    store.upsertTask({
      ...task,
      id: '0',
      status: 'done',
      finishedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(store.getTasks().length, 101);
    assert.equal(store.getTask('0')?.status, 'done');
    // Completing newer task '1' evicts the older terminal task '0' while retaining '1'
    store.upsertTask({
      ...task,
      id: '1',
      status: 'done',
      finishedAt: '2026-11-27T00:00:00.000Z',
    });
    assert.equal(store.getTasks().length, 100);
    assert.equal(store.getTask('1')?.status, 'done');
    assert.equal(store.getTask('0'), undefined);
  });

  it('enforces local hourly soft cap', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ hourlyCap: 1, maxConcurrent: 2 });

    const t1 = await scheduler.pushDraft({
      title: 'T1',
      prompt: 'P1',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
      sandbox: 'read-only',
    });
    const t2 = await scheduler.pushDraft({
      title: 'T2',
      prompt: 'P2',
      cwd: repoA,
      conversationId: 'c2',
      conversationTitle: 'C2',
      sandbox: 'read-only',
    });

    assert.equal(scheduler.dispatchTask(t1.id).status, 'started');
    const capped = scheduler.dispatchTask(t2.id);
    assert.equal(capped.ok, false);
    assert.match(capped.message, /每小时派发上限/);

    scheduler.resetHourlyCounter();
    assert.equal(scheduler.dispatchTask(t2.id).status, 'started');
  });

  it('inherits default model/reasoning effort and allows per-task override', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({
      modelOptions: [' gpt-5.4 ', 'gpt-5.3-codex', 'gpt-5.4', ''],
      defaultModel: 'gpt-5.4',
      defaultReasoningEffort: 'medium',
    });
    assert.deepEqual(store.getSettings().modelOptions, ['gpt-5.4', 'gpt-5.3-codex']);
    const reloaded = new BridgeStore(dataDir);
    assert.deepEqual(reloaded.getSettings().modelOptions, ['gpt-5.4', 'gpt-5.3-codex']);

    const inherited = await scheduler.pushDraft({
      title: 'Inherited',
      prompt: 'Check defaults',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
      sandbox: 'read-only',
    });
    assert.equal(inherited.model, 'gpt-5.4');
    assert.equal(inherited.reasoningEffort, 'medium');

    await scheduler.updateDraft({
      taskId: inherited.id,
      model: 'gpt-5.3-codex',
      reasoningEffort: 'xhigh',
    });
    assert.equal(scheduler.dispatchTask(inherited.id).status, 'started');
    assert.equal(runner.runs[0].options.model, 'gpt-5.3-codex');
    assert.equal(runner.runs[0].options.reasoningEffort, 'xhigh');
    runner.runs[0].finish({});
    await new Promise((r) => setTimeout(r, 20));
    const finished = scheduler.getTask(inherited.id);
    assert.equal(finished?.process?.cleanExit, true);
    assert.equal(finished?.process?.exitCode, 0);
    assert.equal(finished?.process?.phase, 'exited');
    assert.ok(finished?.process?.pid);
  });

  it('allows cancelling during host verification and recovers if verify throws', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    let verifySignalAborted = false;
    const git = new FakeGitHelper();
    git.runVerifyCommand = async (
      _cwd: string,
      command: string,
      _timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<VerifyResult> =>
      new Promise<VerifyResult>((resolve) => {
        signal?.addEventListener(
          'abort',
          () => {
            verifySignalAborted = true;
            resolve({ command, passed: false, exitCode: null, output: 'aborted', durationMs: 1 });
          },
          { once: true },
        );
      });
    const scheduler = new BridgeScheduler(store, runner, git);
    const t1 = await scheduler.pushDraft({
      title: 'Verify cancel',
      prompt: 'Run',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
      sandbox: 'workspace-write',
      verifyCommand: 'npm test',
    });

    assert.equal(scheduler.dispatchTask(t1.id, { approvedCommand: 'npm test', approvedCwd: repoA }).status, 'started');
    runner.runs[0].finish({});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(scheduler.getTask(t1.id)?.status, 'working');
    assert.equal(scheduler.getTask(t1.id)?.process?.phase, 'verifying');
    const cancelRes = scheduler.cancelTask(t1.id);
    assert.equal(cancelRes.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(verifySignalAborted, true);
    assert.equal(scheduler.getTask(t1.id)?.status, 'aborted');

    // Throwing runVerifyCommand must not wedge status in working
    git.runVerifyCommand = async () => {
      throw new Error('boom');
    };
    assert.equal(scheduler.dispatchTask(t1.id, { approvedCommand: 'npm test', approvedCwd: repoA }).status, 'started');
    runner.runs[1].finish({});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(scheduler.getTask(t1.id)?.status, 'done');
    assert.equal(scheduler.getTask(t1.id)?.verifyResult?.passed, false);
    assert.match(scheduler.getTask(t1.id)?.verifyResult?.output || '', /boom/);
  });

  it('does not partially mutate task when updateDraft races with dispatch', async () => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((r) => {
      releaseInspect = r;
    });
    const git = new FakeGitHelper();
    const scheduler = new BridgeScheduler(store, runner, git);
    const task = await scheduler.pushDraft({
      title: 'Original Title',
      prompt: 'Original Prompt',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
      sandbox: 'read-only',
    });

    git.inspectRepoMeta = async (cwd) => {
      await inspectGate;
      return { project: path.basename(cwd), branch: 'main', isGitRepo: true };
    };
    const updatePromise = scheduler.updateDraft({
      taskId: task.id,
      title: 'Mutated Title',
      prompt: 'Mutated Prompt',
      sandbox: 'workspace-write',
      cwd: repoB,
    });
    assert.equal(scheduler.dispatchTask(task.id).status, 'started');
    releaseInspect();
    await assert.rejects(updatePromise, /任务状态已改变/);
    const live = scheduler.getTask(task.id)!;
    assert.equal(live.title, 'Original Title');
    assert.equal(live.draftPrompt, 'Original Prompt');
    assert.equal(live.sandbox, 'read-only');
  });

  it('invokes orphan PID recovery on restart and aborts active tasks on shutdown', async () => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    const task = await scheduler.pushDraft({
      title: 'Crash test',
      prompt: 'Work',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
    });
    assert.equal(scheduler.dispatchTask(task.id).status, 'started');
    const activePid = scheduler.getTask(task.id)?.process?.pid;
    assert.ok(activePid);

    // Simulate abrupt crash recovery in a fresh BridgeStore
    const recoveredPids: number[] = [];
    const recoveredStore = new BridgeStore(dataDir, {
      onRecoverActivePid: (pid) => recoveredPids.push(pid),
    });
    assert.deepEqual(recoveredPids, [activePid]);
    assert.equal(recoveredStore.getTask(task.id)?.status, 'aborted');
    assert.equal(recoveredStore.getTask(task.id)?.process?.cleanExit, false);

    // Verify clean shutdown aborts running handles
    scheduler.shutdown(true);
    assert.equal(runner.runs[0].aborted, true);
    assert.equal(store.getTask(task.id)?.status, 'aborted');
  });

  it('dispatches autonomously using panel presets and template inheritance without manual approval', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({
      defaultModel: 'gpt-5.4',
      defaultReasoningEffort: 'high',
      defaultSandbox: 'workspace-write',
      allowAutoVerify: true,
      timeoutMinutes: 0,
      hourlyCap: 0,
    });
    assert.equal(new BridgeStore(dataDir).getSettings().timeoutMinutes, 0);

    // 1. Direct dispatch using template_id inherits template rules, sandbox, verifyCommand, and panel model presets
    const res1 = await scheduler.dispatchAutonomousTask({
      title: 'Auto unit tests',
      cwd: repoA,
      templateId: 'fe-unit-test',
      prompt: 'Target file: src/date.ts',
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'started');
    assert.ok(res1.task);
    assert.equal(runner.runs.length, 1);
    assert.equal(runner.runs[0].options.timeoutMs, 0);
    assert.equal(runner.runs[0].options.sandbox, 'workspace-write');
    assert.equal(runner.runs[0].options.model, 'gpt-5.4');
    assert.equal(runner.runs[0].options.reasoningEffort, 'high');
    assert.match(runner.runs[0].options.prompt, /预设模板规范: 补齐边界单测/);
    assert.match(runner.runs[0].options.prompt, /Target file: src\/date\.ts/);

    runner.runs[0].finish({ lastMessage: 'tests added' });
    const waited = await scheduler.waitForTasks([res1.task.id], { mode: 'all', timeoutMs: 2000 });
    assert.equal(waited.completed, true);
    assert.equal(waited.timedOut, false);
    assert.equal(waited.tasks[0]?.status, 'done');
    assert.equal(waited.tasks[0]?.verifyResult?.passed, true);

    // 2. When allowAutoVerify is disabled, verifyCommand is blocked
    scheduler.saveSettings({ allowAutoVerify: false });
    const blocked = await scheduler.dispatchAutonomousTask({
      title: 'Blocked verify',
      cwd: repoA,
      prompt: 'Run check',
      verifyCommand: 'npm test',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, /允许自动执行验收命令/);

    // 3. Re-dispatch an existing task via taskId
    scheduler.saveSettings({ allowAutoVerify: true });
    const retry = await scheduler.dispatchAutonomousTask({
      taskId: res1.task.id,
      prompt: 'Fix edge case for leap year',
      verifyCommand: '',
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.status, 'started');
    assert.equal(runner.runs.length, 2);
    assert.equal(runner.runs[1].options.prompt, 'Fix edge case for leap year');
    runner.runs[1].finish({ lastMessage: 'leap year fixed' });
    await scheduler.waitForTasks([res1.task.id], { timeoutMs: 2000 });
    assert.equal(scheduler.getTask(res1.task.id)?.status, 'done');
  });

  it('supports event-driven waitForTasks in any/all modes and timeout slices', async (t) => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ maxConcurrent: 2, overflowPolicy: 'queue' });

    const r1 = await scheduler.dispatchAutonomousTask({
      title: 'Long A',
      cwd: repoA,
      prompt: 'Work A',
      sandbox: 'read-only',
    });
    const r2 = await scheduler.dispatchAutonomousTask({
      title: 'Long B',
      cwd: repoB,
      prompt: 'Work B',
      sandbox: 'read-only',
    });
    assert.equal(r1.status, 'started');
    assert.equal(r2.status, 'started');

    // Timeout slice returns pendingIds cleanly without blocking forever
    const slice = await scheduler.waitForTasks([r1.task!.id, r2.task!.id], {
      mode: 'any',
      timeoutMs: 120,
    });
    assert.equal(slice.completed, false);
    assert.equal(slice.timedOut, true);
    assert.deepEqual(slice.pendingIds.sort(), [r1.task!.id, r2.task!.id].sort());

    // mode='any' wakes immediately when first task finishes
    const waitAny = scheduler.waitForTasks([r1.task!.id, r2.task!.id], {
      mode: 'any',
      timeoutMs: 2000,
    });
    setTimeout(() => runner.runs[0].finish({ lastMessage: 'A done' }), 20);
    const anyRes = await waitAny;
    assert.equal(anyRes.completed, true);
    assert.equal(anyRes.timedOut, false);
    assert.deepEqual(anyRes.pendingIds, [r2.task!.id]);

    // mode='all' waits for remaining task
    const waitAll = scheduler.waitForTasks([r1.task!.id, r2.task!.id], {
      mode: 'all',
      timeoutMs: 2000,
    });
    setTimeout(() => runner.runs[1].finish({ lastMessage: 'B done' }), 20);
    const allRes = await waitAll;
    assert.equal(allRes.completed, true);
    assert.equal(allRes.timedOut, false);
    assert.deepEqual(allRes.pendingIds, []);
  });

  it('canonicalizes Windows drive letters and real paths across draft, update, dispatch, and store reload', async (t) => {
    const { dataDir, repoA, repoB } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));

    const expectedA = canonicalizeCwd(repoA);
    const expectedB = canonicalizeCwd(repoB);
    const lowerA =
      process.platform === 'win32' && /^[A-Za-z]:/.test(expectedA)
        ? expectedA[0].toLowerCase() + expectedA.slice(1)
        : expectedA;
    const lowerB =
      process.platform === 'win32' && /^[A-Za-z]:/.test(expectedB)
        ? expectedB[0].toLowerCase() + expectedB.slice(1)
        : expectedB;

    if (process.platform === 'win32') {
      assert.match(expectedA, /^[A-Z]:\\/);
      assert.equal(canonicalizeCwd(lowerA), expectedA);
      assert.equal(canonicalizeCwd(lowerA.replace(/\\/g, '/')), expectedA);
      const missingLower = lowerA.replace(/repo-a$/, 'not-created-yet');
      assert.match(canonicalizeCwd(missingLower), /^[A-Z]:\\/);
    }

    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());

    const draft = await scheduler.pushDraft({
      title: 'Lower drive draft',
      prompt: 'Check cwd',
      cwd: lowerA,
      conversationId: 'conv_cwd',
      conversationTitle: 'Conv CWD',
      sandbox: 'workspace-write',
      verifyCommand: 'npm test',
    });
    assert.equal(draft.cwd, expectedA);

    // Lowercase approvedCwd still matches canonicalized task.cwd
    const started = scheduler.dispatchTask(draft.id, {
      approvedCommand: 'npm test',
      approvedCwd: lowerA,
    });
    assert.equal(started.status, 'started');
    assert.equal(runner.runs[0].options.cwd, expectedA);
    runner.runs[0].finish({ lastMessage: 'ok' });
    await new Promise((resolve) => setImmediate(resolve));

    const updated = await scheduler.updateDraft({ taskId: draft.id, cwd: lowerB });
    assert.equal(updated.cwd, expectedB);

    // Persisted legacy tasks with lowercase Windows drive letter are normalized on reload
    const tasksPath = path.join(dataDir, 'tasks.json');
    const persisted = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
    persisted[0].cwd = lowerB;
    fs.writeFileSync(tasksPath, JSON.stringify(persisted, null, 2), 'utf8');

    const reloaded = new BridgeStore(dataDir);
    assert.equal(reloaded.getTask(draft.id)?.cwd, expectedB);
  });
});
