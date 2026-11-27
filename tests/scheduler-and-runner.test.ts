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
import type { GitHelper } from '../src/server/git-utils.ts';
import { BridgeScheduler } from '../src/server/scheduler.ts';
import { BridgeStore } from '../src/server/store.ts';
import type { CodexBinaryInfo } from '../src/shared/types.ts';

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
  async runVerifyCommand(_cwd: string, command: string) {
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
    const record = {
      options,
      aborted: false,
      finish: (partial: Partial<RunnerExecutionResult>) => {
        resolveFn({
          success: true,
          aborted: false,
          timedOut: false,
          exitCode: 0,
          sessionId: options.resumeSessionId || 'sess_test_1',
          lastMessage: 'done',
          errorMessage: null,
          ...partial,
        });
      },
    };
    this.runs.push(record);
    return {
      promise,
      abort: () => {
        record.aborted = true;
        record.finish({ success: false, aborted: true, errorMessage: 'aborted' });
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

  it('builds official exec and resume CLI args using stdin prompt', () => {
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

    const resumeArgs = buildCodexArgs({
      sandbox: 'workspace-write',
      cwd: 'E:\\repo',
      ephemeral: false,
      outputFile: 'C:\\tmp\\out.txt',
      resumeSessionId: 'thr_123',
    });
    assert.deepEqual(resumeArgs, [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-o',
      'C:\\tmp\\out.txt',
      'thr_123',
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

    const customResumeArgs = buildCodexArgs({
      sandbox: 'workspace-write',
      cwd: 'E:\\repo',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'xhigh',
      ephemeral: true,
      outputFile: 'C:\\tmp\\out.txt',
      resumeSessionId: 'thr_456',
    });
    assert.deepEqual(customResumeArgs, [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-o',
      'C:\\tmp\\out.txt',
      '-m',
      'gpt-5.3-codex',
      '-c',
      'model_reasoning_effort=xhigh',
      '--ephemeral',
      'thr_456',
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
    assert.equal(guarded.dispatchTask(t1.id, undefined, 'npm test', repoA).status, 'started');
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

  it('retains active tasks when history reaches capacity', async () => {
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
    store.upsertTask({ ...task, id: '0', status: 'done' });
    assert.equal(store.getTasks().length, 100);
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
  });
});
