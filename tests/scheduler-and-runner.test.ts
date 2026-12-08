import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  buildChildEnv,
  buildCodexArgs,
  CodexCliRunner,
  codexHelpSupportsNoDaemon,
  createCodexLineReader,
  findCodexInWindowsPath,
  findNewestCodexInDir,
  formatWindowsSandboxInitHint,
  PARENT_HOST_ENV_KEYS,
  parseCodexJsonlLine,
  parseWindowsNodeCmdShim,
  probeNoDaemonSupport,
  resolveLaunchTarget,
} from '../src/server/codex-runner.ts';
import type {
  AgentRunner,
  RunnerExecutionOptions,
  RunnerExecutionResult,
  RunningHandle,
} from '../src/server/codex-runner.ts';
import { canonicalizeCwd, getProcessIdentityAsync, LocalGitHelper, type GitHelper, type ProcessIdentity } from '../src/server/git-utils.ts';
import { BridgeScheduler, shouldFallbackAfterResumeFailure, type AutonomousDispatchInput } from '../src/server/scheduler.ts';
import { BridgeStore } from '../src/server/store.ts';
import type { BridgeTask, CodexBinaryInfo, VerifyResult } from '../src/shared/types.ts';
import { aggregateTaskUsage } from '../src/shared/usage.ts';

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
  launcherName?: string;
  pidForRun = (index: number): number | null => 42000 + index;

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
    const fakePid = this.pidForRun(this.runs.length);
    options.onSpawn?.(fakePid, this.launcherName);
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

function initWorktreeRepo(repo: string) {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Bridge Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'result'), 'base\n');
  git(repo, 'add', 'result');
  git(repo, 'commit', '-qm', 'base');
  return git;
}

async function waitForRun(runner: ControllableRunner, index: number) {
  const end = Date.now() + 30_000;
  while (!runner.runs[index] && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15));
  assert.ok(runner.runs[index], 'expected runner invocation ' + index);
  return runner.runs[index];
}

function latestRun(task: BridgeTask) {
  const run = task.events.filter(event => event.kind === 'run').at(-1);
  assert.ok(run);
  return run;
}

function recordContextUsage(task: BridgeTask, contextTokens?: number, contextWindow?: number) {
  latestRun(task).usage = {
    source: 'rollout', inputTokens: 900, cachedInputTokens: 0, outputTokens: 10, totalTokens: 910,
    contextTokens, contextWindow,
  };
}

function conversationWorktreeSetup(t: TestContext) {
  const { dataDir, repoA } = makeTempDirs();
  const git = initWorktreeRepo(repoA);
  const runner = new ControllableRunner();
  const store = new BridgeStore(dataDir);
  const scheduler = new BridgeScheduler(store, runner, new LocalGitHelper());
  scheduler.saveSettings({ worktreeMode: true, maxConcurrent: 4, conversationSessionReuse: true });
  t.after(async () => {
    await scheduler.shutdown(true);
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  });
  const dispatch = (overrides: Partial<AutonomousDispatchInput> = {}) => scheduler.dispatchAutonomousTask({
    title: 'Worktree task', prompt: 'Edit result', cwd: repoA, sandbox: 'workspace-write',
    ephemeral: false, conversationId: 'worktree-conversation', ...overrides,
  });
  const waitForTask = async (id: string) => {
    const result = await scheduler.waitForTasks([id], { timeoutMs: 30_000 });
    assert.equal(result.completed, true);
  };
  return { dataDir, repoA, git, runner, store, scheduler, dispatch, waitForTask };
}

describe('Codex JSONL parser and CLI arg builder', () => {
  it('discards exactly one oversized event and resumes at the next JSONL boundary', () => {
    const received: string[] = [];
    const reader = createCodexLineReader(line => received.push(line.trimEnd()), () => received.push('[truncated]'));
    reader.write('first\r\n' + 'x'.repeat(250_000));
    reader.write('y'.repeat(10_000));
    reader.write('end of oversized event\r\nlast');
    reader.end();
    assert.deepEqual(received, ['first', '[truncated]', 'last']);
  });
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

  it('parses optional turn.completed counts without changing its log line', () => {
    const type = 'turn.completed';
    assert.deepEqual(parseCodexJsonlLine(JSON.stringify({ type })), { completed: true, logLine: '[turn.completed] ok' });
    assert.deepEqual(parseCodexJsonlLine(JSON.stringify({
      type, usage: {
        input_tokens: 100, cached_input_tokens: 130, cache_write_input_tokens: 8,
        output_tokens: 20, reasoning_output_tokens: 6,
      },
    })), {
      completed: true, logLine: '[turn.completed] ok',
      usage: {
        inputTokens: 100, cachedInputTokens: 100, cacheWriteInputTokens: 8,
        outputTokens: 20, reasoningOutputTokens: 6, totalTokens: 120,
      },
    });
  });

  it('accumulates multiple turn.completed events from the same CLI process', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-cli-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const windows = process.platform === 'win32';
    const wrapper = path.join(dir, windows ? 'codex.cmd' : 'codex');
    fs.writeFileSync(wrapper, windows
      ? `@"${process.execPath}" "%~dp0fake-cli.cjs" %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/fake-cli.cjs" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'fake-cli.cjs'), `
      if (process.argv.includes('--version')) console.log('codex-cli usage-fixture');
      else if (process.argv.includes('--help')) console.log('Usage: codex');
      else {
        console.log(JSON.stringify({ type: 'turn.completed', usage: {
          input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, reasoning_output_tokens: 5,
        } }));
        console.log(JSON.stringify({ type: 'turn.completed', usage: {
          input_tokens: 50, cached_input_tokens: 10, output_tokens: 10,
        } }));
      }
    `, 'utf8');
    const result = await new CodexCliRunner().run({
      customCodexPath: wrapper, cwd: dir, prompt: 'fixture', sandbox: 'read-only', ephemeral: true, timeoutMs: 5_000,
    }).promise;
    assert.equal(result.success, true, result.errorMessage ?? '');
    assert.deepEqual(result.usage, {
      inputTokens: 150, cachedInputTokens: 90, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 180,
    });
  });

  it('shows the command result and bounds verbose output while retaining the error at the end', () => {
    const item = { type: 'command_execution', command: 'npm test' };
    assert.equal(parseCodexJsonlLine(JSON.stringify({ type: 'item.started', item })).logLine,
      '[item.started:cmd] npm test');
    const result = parseCodexJsonlLine(JSON.stringify({ type: 'item.completed', item: {
      ...item, exit_code: 1, aggregated_output: 'x'.repeat(6000) + '\n测试失败\n',
    } }));
    assert.ok(result.logLine);
    assert.ok(result.logLine.startsWith('[item.completed:cmd] npm test (exit 1)\n…\n'));
    assert.ok(result.terminalLine?.includes('[输出]\n' + 'x'.repeat(6000) + '\n测试失败'));
    assert.ok(result.logLine.endsWith('\n测试失败'));
    assert.ok(result.logLine.length < 4100);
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

    const resumeArgs = buildCodexArgs({
      sandbox: 'workspace-write',
      cwd: 'E:\\repo',
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      ephemeral: false,
      outputFile: 'C:\\tmp\\out.txt',
      resumeSessionId: 'thr_prev_123',
    });
    assert.deepEqual(resumeArgs, [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-o',
      'C:\\tmp\\out.txt',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=medium',
      'thr_prev_123',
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

describe('Windows Codex launch', () => {
  it('scans directories in PATH order and considers only Windows executable extensions', () => {
    const files = new Set([
      'C:\\unix\\codex',
      'C:\\npm bin\\codex.cmd',
      'C:\\native\\codex.exe',
      'C:\\native\\codex.bat',
    ]);
    assert.equal(
      findCodexInWindowsPath(';C:\\unix;"C:\\npm bin";;C:\\native', (file) => files.has(file)),
      'C:\\npm bin\\codex.cmd',
    );
    assert.equal(findCodexInWindowsPath('C:\\native', (file) => files.has(file)), 'C:\\native\\codex.exe');
    files.delete('C:\\native\\codex.exe');
    assert.equal(findCodexInWindowsPath('C:\\native', (file) => files.has(file)), 'C:\\native\\codex.bat');
    assert.equal(findCodexInWindowsPath(';C:\\unix;;', (file) => files.has(file)), null);
  });

  it('unwraps recognized Node shims and falls back to cmd for other batch files', () => {
    const dir = 'C:\\node tools';
    const npm = '@"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*';
    const standard = [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"',
      'SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\@OpenAI\\Codex\\bin\\codex.mjs" %*',
    ].join('\r\n');
    assert.equal(parseWindowsNodeCmdShim(dir, 'set CODEX_HOME=C:\\custom\r\n' + npm), null);
    assert.equal(parseWindowsNodeCmdShim(dir, npm.replace('%*', '--profile custom %*')), null);
    const fallbackNode = process.platform === 'win32' ? process.execPath : 'node.exe';
    for (const [content, program, script] of [
      [npm, `${dir}\\node.exe`, 'node_modules\\@openai\\codex\\bin\\codex.js'],
      [standard, fallbackNode, 'node_modules\\@OpenAI\\Codex\\bin\\codex.mjs'],
    ]) {
      const isFile = (file: string) => content === npm && file === `${dir}\\node.exe`;
      const expected = { program, prefixArgs: [`${dir}\\${script}`] };
      assert.deepEqual(parseWindowsNodeCmdShim(dir, content, isFile), expected);
      assert.deepEqual(resolveLaunchTarget(`${dir}\\codex.cmd`, {
        platform: 'win32',
        readFile: () => content,
        isFile,
      }), { ...expected, unwrappedShim: true });
    }

    const binPath = `${dir}\\codex.bat`;
    const nonNode = '@echo %*\r\nrem "%~dp0node_modules\\sample.cjs" %*';
    assert.equal(parseWindowsNodeCmdShim(dir, nonNode), null);
    assert.deepEqual(resolveLaunchTarget(binPath, { platform: 'win32', readFile: () => nonNode }), {
      program: process.env.ComSpec || 'cmd.exe',
      prefixArgs: ['/d', '/s', '/c', binPath],
      unwrappedShim: false,
    });
    assert.deepEqual(resolveLaunchTarget(binPath, { platform: 'linux' }), {
      program: binPath, prefixArgs: [], unwrappedShim: false,
    });
  });

  it('strips parent host variables case-insensitively on Windows without mutating the input', () => {
    const hostVars = Object.fromEntries(PARENT_HOST_ENV_KEYS.map((key) => [key, 'host']));
    const lowerCaseVars = Object.fromEntries(PARENT_HOST_ENV_KEYS.map((key) => [key.toLowerCase(), 'host']));
    const base = { ...hostVars, ...lowerCaseVars, Path: 'C:\\node' };
    assert.deepEqual(buildChildEnv(base, 'win32'), { Path: 'C:\\node' });
    assert.deepEqual(buildChildEnv(base, 'linux'), { ...lowerCaseVars, Path: 'C:\\node' });
    assert.deepEqual(base, { ...hostVars, ...lowerCaseVars, Path: 'C:\\node' });
  });

  it('recognizes the top-level flag and puts it before both forms of exec', () => {
    assert.equal(codexHelpSupportsNoDaemon('--no-daemon'), true);
    assert.equal(codexHelpSupportsNoDaemon('Options:\r\n  --no-daemon, disable daemon'), true);
    assert.equal(codexHelpSupportsNoDaemon('tool--no-daemon --no-daemon-extra'), false);
    const params = { sandbox: 'read-only' as const, cwd: 'E:\\repo', ephemeral: false, outputFile: 'C:\\out' };
    for (const resumeSessionId of [undefined, 'thr_prev_123']) {
      const runParams = { ...params, resumeSessionId };
      assert.deepEqual(buildCodexArgs({ ...runParams, noDaemon: true }), [
        '--no-daemon', ...buildCodexArgs(runParams),
      ]);
    }
  });

  it('explains Windows DLL initialization failures from either the exit code or stderr', () => {
    const hint = formatWindowsSandboxInitHint(-1073741502, '');
    assert.ok(hint);
    assert.match(hint, /WinSta0\\exebox-\*.*mxc.*user32\.dll.*--no-daemon/);
    assert.equal(formatWindowsSandboxInitHint(3221225794, ''), hint);
    for (const message of ['error 0xc0000142', 'exit -1073741502', 'mxc: status_dll_init_failed']) {
      assert.equal(formatWindowsSandboxInitHint(null, message), hint);
    }
    assert.equal(formatWindowsSandboxInitHint(1, 'unrelated error'), null);
  });

  it('uses the same batch fallback for both probes and execution', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex launch '));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wrapper = path.join(dir, 'codex %PATH%!.cmd');
    const helpLog = path.join(dir, 'help.log');
    fs.writeFileSync(wrapper, `@"${process.execPath}" "%~dp0fake-cli.cjs" %*\r\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'fake-cli.cjs'), `
      const args = process.argv.slice(2);
      process.stdin.resume();
      if (Object.keys(process.env).some(key => ${JSON.stringify(PARENT_HOST_ENV_KEYS)}.includes(key.toUpperCase()))) {
        console.error('inherited host environment');
        process.exitCode = 1;
      } else if (args[0] === '--version') {
        console.log('codex-cli fixture');
      } else if (args[0] === '--help') {
        require('node:fs').appendFileSync(${JSON.stringify(helpLog)}, 'help\\n');
        console.log('  --no-daemon');
      } else {
        console.error(JSON.stringify(args));
        console.error('mxc: STATUS_DLL_INIT_FAILED');
        process.exitCode = 1;
      }
    `, 'utf8');
    const hostKey = 'agent_bridge_client_kind';
    const previous = process.env[hostKey];
    process.env[hostKey] = 'fixture-host';
    t.after(() => {
      if (previous === undefined) delete process.env[hostKey];
      else process.env[hostKey] = previous;
    });

    const runner = new CodexCliRunner();
    assert.equal(runner.detectBinary(wrapper).version, 'codex-cli fixture');
    const result = await runner.run({
      customCodexPath: wrapper, cwd: dir, prompt: 'fixture', sandbox: 'read-only',
      model: 'model & %PATH%!', ephemeral: false, timeoutMs: 5_000,
    }).promise;
    assert.equal(result.exitCode, 1);
    assert.ok(result.errorMessage);
    const args = JSON.parse(result.errorMessage.split(/\r?\n/)[0]) as string[];
    assert.deepEqual(args.slice(0, 2), ['--no-daemon', 'exec']);
    assert.equal(args[args.indexOf('-C') + 1], canonicalizeCwd(dir));
    assert.equal(args[args.indexOf('-m') + 1], 'model & %PATH%!');
    assert.match(result.errorMessage, /STATUS_DLL_INIT_FAILED[\s\S]*user32\.dll/);
    assert.equal(probeNoDaemonSupport(wrapper, 'codex-cli fixture'), true);
    assert.equal(fs.readFileSync(helpLog, 'utf8'), 'help\n');
    fs.writeFileSync(wrapper, '@exit /b 1\r\n');
    assert.equal(probeNoDaemonSupport(wrapper, 'codex-cli upgraded'), false);
    fs.writeFileSync(wrapper, '@echo --no-daemon\r\n');
    assert.equal(probeNoDaemonSupport(wrapper, 'codex-cli upgraded'), true);
    fs.writeFileSync(wrapper, '@echo Options:\r\n');
    assert.equal(probeNoDaemonSupport(wrapper, 'codex-cli downgraded'), false);
  });
});

describe('Conversation session reuse', () => {
  function setup(t: TestContext, reuse = true) {
    const { dataDir, repoA, repoB } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    scheduler.saveSettings({ maxConcurrent: 2, overflowPolicy: 'queue', ...(reuse ? { conversationSessionReuse: true } : {}) });
    const draft = {
      title: 'Conversation task', prompt: 'Inspect project', cwd: repoA,
      conversationId: 'agy-conversation', conversationTitle: 'Project conversation',
      sandbox: 'read-only' as const, model: 'test-model',
    };
    const dispatch = async (overrides: AutonomousDispatchInput = {}) => {
      const response = await scheduler.dispatchAutonomousTask({ ...draft, ...overrides });
      assert.ok(response.task, response.message);
      return { ...response, task: response.task };
    };
    const finish = async (index: number, taskId: string, sessionId: string) => {
      runner.runs[index].finish({ sessionId });
      const result = await scheduler.waitForTasks([taskId], { timeoutMs: 2000 });
      assert.equal(result.tasks[0]?.status, 'done');
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    return { store, runner, scheduler, repoB, draft, dispatch, finish };
  }

  it('defaults to disabled and starts a fresh session for each new task', async (t) => {
    const { store, dispatch, runner, finish } = setup(t, false);
    assert.equal(store.getSettings().conversationSessionReuse, false);
    assert.equal(store.getSettings().conversationSessionIdleMinutes, 60);
    const first = await dispatch();
    await finish(0, first.task.id, 'default-first');
    const second = await dispatch();
    assert.equal(second.status, 'started');
    assert.equal(second.resumedSessionId, null);
    assert.equal(runner.runs[1].options.resumeSessionId, undefined);
    await finish(1, second.task.id, 'default-second');
  });

  it('resumes the matching session for new tasks and prefers the reworked task’s own session', async (t) => {
    const { scheduler, draft, dispatch, runner, finish } = setup(t);
    const first = await dispatch({ conversationId: ' agy-conversation ' });
    await finish(0, first.task.id, 'original-session');
    const second = await dispatch();
    assert.equal(second.status, 'started');
    assert.equal(second.resumedSessionId, 'original-session');
    assert.match(second.message, /续跑会话 original-session/);
    const run = second.task.events.at(-1);
    assert.equal(run?.launch?.resumed, true);
    assert.equal(run?.text, '[resume] 续跑同对话 Codex 会话: original-session');
    assert.equal(runner.runs[1].options.resumeSessionId, 'original-session');
    await finish(1, second.task.id, 'original-session');

    const fresh = await dispatch({ resumeSession: false });
    await finish(2, fresh.task.id, 'separate-session');
    const rework = await dispatch({ taskId: first.task.id });
    assert.equal(rework.resumedSessionId, 'original-session');
    assert.match(rework.task.events.at(-1)?.text ?? '', /续跑已有 Codex 会话/);
    await finish(3, rework.task.id, 'original-session');

    const approvedDraft = await scheduler.pushDraft(draft);
    assert.ok(scheduler.dispatchTask(approvedDraft.id).resumedSessionId);
    await finish(4, approvedDraft.id, 'approved-session');
    assert.equal(scheduler.dispatchTask(approvedDraft.id).resumedSessionId, null);
    await finish(5, approvedDraft.id, 'manual-fresh-session');
  });

  it('queues a same-context task and resolves the latest session when the predecessor finishes', async (t) => {
    const { store, dispatch, runner, scheduler, finish } = setup(t);
    const seed = await dispatch();
    await finish(0, seed.task.id, 'old-session');
    seed.task.finishedAt = new Date(Date.now() - 60_000).toISOString();
    store.upsertTask(seed.task);

    const first = await dispatch({ title: 'Predecessor', prompt: 'Continue work' });
    assert.equal(runner.runs[1].options.resumeSessionId, 'old-session');
    const second = await dispatch({ title: 'Successor' });
    assert.equal(second.status, 'queued');
    assert.equal(second.resumedSessionId, 'old-session');
    assert.match(second.message, /等待「Predecessor」.*当前预计续跑会话 old-session，启动时重新确认/);
    assert.equal(runner.runs.length, 2);

    scheduler.saveSettings({ overflowPolicy: 'block' });
    const blocked = await dispatch();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, /同对话会话复用串行保护/);

    runner.runs[1].finish({ success: false, exitCode: 1, errorMessage: 'session not found' });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(runner.runs[2].options.resumeSessionId, undefined);
    assert.equal(runner.runs[2].options.prompt, 'Continue work');
    await finish(2, first.task.id, 'recovered-session');
    assert.equal(runner.runs[3].options.resumeSessionId, 'recovered-session');
    assert.match(second.task.events.at(-1)?.text ?? '', /续跑同对话 Codex 会话: recovered-session/);
    await finish(3, second.task.id, 'recovered-session');
  });

  it('keeps queued work and configuration intact when persistence fails', async t => {
    const { store, dispatch, scheduler, finish } = setup(t);
    const first = await dispatch();
    const second = await dispatch();
    assert.equal(second.status, 'queued');
    const settings = store.getSettings();
    const suites = store.getSuites();
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
    try {
      assert.throws(() => scheduler.deleteTask(second.task.id), /disk full/);
      assert.throws(() => scheduler.saveSettings({ workspaceWriteLock: !settings.workspaceWriteLock }), /disk full/);
      assert.throws(() => scheduler.saveSuites([{ id: 'new', name: 'New', templates: [] }]), /disk full/);
      assert.equal(store.getTask(second.task.id)?.status, 'queued');
      assert.equal(store.getSettings(), settings);
      assert.equal(store.getSuites(), suites);
    } finally {
      rename.mock.restore();
    }
    await finish(0, first.task.id, 'first');
    await finish(1, second.task.id, 'second');
  });

  it('isolates directories, roles, permissions, models, conversations and ephemeral tasks', async (t) => {
    const cases = [
      ['directory', (repoB: string) => ({ cwd: repoB })],
      ['role', () => ({ cliRole: 'review' as const })],
      ['sandbox', () => ({ sandbox: 'workspace-write' as const })],
      ['model', () => ({ model: 'another-model' })],
      ['conversation', () => ({ conversationId: 'another-conversation' })],
      ['ephemeral', () => ({ ephemeral: true })],
    ] as const;
    for (const [label, overrides] of cases) {
      await t.test(label, async (subtest) => {
        const { repoB, dispatch, runner, finish } = setup(subtest);
        const seed = await dispatch();
        await finish(0, seed.task.id, 'baseline-session');
        const working = await dispatch();
        const independent = await dispatch(overrides(repoB));
        assert.equal(independent.status, 'started');
        assert.equal(runner.runs[2].options.resumeSessionId, undefined);
        await finish(1, working.task.id, 'baseline-session');
        const follower = await dispatch();
        assert.equal(follower.status, 'started');
        assert.equal(runner.runs[3].options.resumeSessionId, 'baseline-session');
        await finish(2, independent.task.id, 'independent-session');
        await finish(3, follower.task.id, 'baseline-session');
      });
    }
  });

  it('keeps anonymous and manual conversation IDs out of both reuse and its queue', async (t) => {
    for (const conversationId of ['autonomous', 'manual', 'unknown', ' UNKNOWN ', '   ']) {
      await t.test(JSON.stringify(conversationId), async (subtest) => {
        const { dispatch, runner, finish } = setup(subtest);
        const first = await dispatch({ conversationId });
        const second = await dispatch({ conversationId });
        assert.equal(second.status, 'started');
        await finish(0, first.task.id, 'anonymous-first');
        await finish(1, second.task.id, 'anonymous-second');
        const third = await dispatch({ conversationId });
        assert.equal(third.status, 'started');
        assert.equal(runner.runs[2].options.resumeSessionId, undefined);
        await finish(2, third.task.id, 'anonymous-third');
      });
    }
  });

  it('starts fresh after the idle threshold and can reuse old sessions with an unlimited threshold', async (t) => {
    const { store, dispatch, runner, scheduler, finish } = setup(t);
    scheduler.saveSettings({ conversationSessionIdleMinutes: 15 });
    const first = await dispatch();
    await finish(0, first.task.id, 'aged-session');
    first.task.finishedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    store.upsertTask(first.task);

    const expired = await dispatch();
    assert.equal(expired.resumedSessionId, null);
    assert.equal(runner.runs[1].options.resumeSessionId, undefined);
    scheduler.cancelTask(expired.task.id);
    await scheduler.waitForTasks([expired.task.id], { timeoutMs: 2000 });

    scheduler.saveSettings({ conversationSessionIdleMinutes: 0 });
    const unlimited = await dispatch();
    assert.equal(unlimited.resumedSessionId, 'aged-session');
    assert.equal(runner.runs[2].options.resumeSessionId, 'aged-session');
    await finish(2, unlimited.task.id, 'aged-session');
  });

  it('starts fresh at the context threshold without falling back to an older task in the same session', async (t) => {
    const { store, dispatch, runner, finish } = setup(t);
    const a = await dispatch({ title: 'Task A' });
    await finish(0, a.task.id, 'context-session');
    recordContextUsage(a.task, 300, 1000);
    a.task.finishedAt = new Date(Date.now() - 60_000).toISOString();
    store.upsertTask(a.task);

    const b = await dispatch({ title: 'Task B' });
    assert.equal(runner.runs[1].options.resumeSessionId, 'context-session');
    await finish(1, b.task.id, 'context-session');
    recordContextUsage(b.task, 800, 1000);
    store.upsertTask(b.task);

    const c = await dispatch({ title: 'Task C' });
    assert.equal(c.resumedSessionId, null);
    assert.equal(runner.runs[2].options.resumeSessionId, undefined);
    assert.equal(latestRun(c.task).launch?.resumed, false);
    assert.match(latestRun(c.task).text, /\[session-reset\] 上一轮上下文已达 80%（阈值 80%），开启新 Codex 会话/);
    await finish(2, c.task.id, 'fresh-context-session');
  });

  it('reuses a session below the exact context threshold, with incomplete metrics, or with an unlimited threshold', async (t) => {
    const { dispatch, runner, scheduler, finish } = setup(t);
    const cases = [
      [799, 1000, 80], [undefined, 1000, 80], [800, undefined, 80], [800, 0, 80], [950, 1000, 0],
    ] as const;
    for (const [index, [tokens, window, limit]] of cases.entries()) {
      const conversationId = `context-case-${index}`;
      scheduler.saveSettings({ conversationSessionContextLimitPercent: limit });
      const a = await dispatch({ conversationId });
      const sessionId = `context-session-${index}`;
      await finish(index * 2, a.task.id, sessionId);
      recordContextUsage(a.task, tokens, window);
      const b = await dispatch({ conversationId });
      assert.equal(runner.runs[index * 2 + 1].options.resumeSessionId, sessionId, conversationId);
      assert.doesNotMatch(latestRun(b.task).text, /\[session-reset\]/);
      await finish(index * 2 + 1, b.task.id, sessionId);
    }
  });

  it('resumes full sessions for explicit rework and continue, and checks only the last run for a new task', async (t) => {
    const { dispatch, runner, scheduler, finish } = setup(t);
    const { task } = await dispatch();
    const sessionId = 'full-rework-session';
    await finish(0, task.id, sessionId);
    recordContextUsage(task, 950, 1000);
    const rework = await dispatch({ taskId: task.id, resumeSession: true });
    assert.equal(rework.resumedSessionId, sessionId);
    assert.equal(runner.runs[1].options.resumeSessionId, sessionId);
    await finish(1, task.id, sessionId);
    recordContextUsage(task, 960, 1000);
    assert.equal(scheduler.dispatchTask(task.id, { continueOnly: true }).status, 'started');
    assert.equal(runner.runs[2].options.resumeSessionId, sessionId);
    assert.equal(runner.runs[2].options.prompt, '继续');
    await finish(2, task.id, sessionId);
    assert.equal(latestRun(task).usage, undefined);

    const next = await dispatch();
    assert.equal(runner.runs[3].options.resumeSessionId, sessionId);
    await finish(3, next.task.id, sessionId);
  });

  it('starts a fresh session on explicit opt-out, bypasses the reuse lock, and rebinds follow-up tasks', async (t) => {
    const { store, dispatch, runner, finish } = setup(t);
    const first = await dispatch();
    const fresh = await dispatch({ resumeSession: false });
    assert.equal(fresh.status, 'started');
    assert.equal(fresh.resumedSessionId, null);
    assert.equal(runner.runs[1].options.resumeSessionId, undefined);
    await finish(0, first.task.id, 'original-session');
    first.task.finishedAt = new Date(Date.now() - 60_000).toISOString();
    store.upsertTask(first.task);
    await finish(1, fresh.task.id, 'opt-out-session');
    const next = await dispatch();
    assert.equal(next.resumedSessionId, 'opt-out-session');
    assert.equal(runner.runs[2].options.resumeSessionId, 'opt-out-session');
    await finish(2, next.task.id, 'opt-out-session');
  });

  it('loads legacy defaults and persists normalized settings across store reloads', (t) => {
    const { dataDir } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const settingsPath = path.join(dataDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ maxConcurrent: 2 }), 'utf8');
    const store = new BridgeStore(dataDir);
    assert.equal(store.getSettings().maxConcurrent, 2);
    assert.equal(store.getSettings().conversationSessionReuse, false);
    assert.equal(store.getSettings().conversationSessionIdleMinutes, 60);

    store.saveSettings({ conversationSessionReuse: true, conversationSessionIdleMinutes: 30.6 });
    const reloaded = new BridgeStore(dataDir);
    assert.equal(reloaded.getSettings().conversationSessionReuse, true);
    assert.equal(reloaded.getSettings().conversationSessionIdleMinutes, 31);
    assert.equal(reloaded.saveSettings({ conversationSessionIdleMinutes: 5000 }).conversationSessionIdleMinutes, 1440);
    assert.equal(reloaded.saveSettings({ conversationSessionIdleMinutes: -1 }).conversationSessionIdleMinutes, 0);
    fs.writeFileSync(settingsPath, JSON.stringify({ conversationSessionReuse: 'true', conversationSessionIdleMinutes: 1500.5 }), 'utf8');
    const normalized = new BridgeStore(dataDir).getSettings();
    assert.equal(normalized.conversationSessionReuse, false);
    assert.equal(normalized.conversationSessionIdleMinutes, 1440);
  });
});

describe('BridgeScheduler concurrency, queue, and workspace write lock', () => {
  it('records ephemeral stdout and rollout usage on failed runs, aggregates history, and reloads it', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const home = path.join(path.dirname(dataDir), 'codex');
    const sessions = path.join(home, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    t.after(() => {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    });
    const runner = new ControllableRunner();
    const store = new BridgeStore(dataDir);
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    const draft = { title: 'Usage', cwd: repoA, prompt: 'initial', sandbox: 'read-only' as const };
    const stdout = { inputTokens: 50, cachedInputTokens: 10, outputTokens: 5, totalTokens: 55 };
    const ephemeral = await scheduler.dispatchAutonomousTask({ ...draft, ephemeral: true });
    assert.ok(ephemeral.task);
    runner.runs[0].finish({ usage: stdout });
    await scheduler.waitForTasks([ephemeral.task.id], { timeoutMs: 2_000 });
    assert.deepEqual(ephemeral.task.events.find(event => event.kind === 'run')?.usage, { source: 'stdout', ...stdout });

    const dispatched = await scheduler.dispatchAutonomousTask({ ...draft, ephemeral: false });
    assert.ok(dispatched.task);
    const task = dispatched.task;
    const sessionId = '01a25003-ef83-7242-8408-3411c7ab1f60';
    const rollout = path.join(sessions, `rollout-usage-${sessionId}.jsonl`);
    const appendUsage = (input: number, cached: number, output: number, previous = { input: 0, cached: 0, output: 0 }) => {
      const counts = (input_tokens: number, cached_input_tokens: number, output_tokens: number) =>
        ({ input_tokens, cached_input_tokens, output_tokens });
      const lines = [
        { type: 'turn_context', payload: { model: 'actual-model', effort: 'high' } },
        { type: 'event_msg', payload: { type: 'token_count', info: {
          total_token_usage: counts(input, cached, output),
          last_token_usage: counts(input - previous.input, cached - previous.cached, output - previous.output),
          model_context_window: 875_900,
        } } },
      ];
      fs.appendFileSync(rollout, lines.map(event => JSON.stringify({ timestamp: task.startedAt, ...event })).join('\n') + '\n', 'utf8');
    };
    appendUsage(200, 120, 20);
    runner.runs[1].finish({ sessionId, usage: stdout });
    await scheduler.waitForTasks([task.id], { timeoutMs: 2_000 });
    assert.equal(task.events.find(event => event.kind === 'run')?.usage?.inputTokens, 200);

    // Separate the previous fixture's timestamps from the resume tolerance.
    const earlier = new Date(Date.parse(task.startedAt!) - 10_000).toISOString();
    fs.writeFileSync(rollout, fs.readFileSync(rollout, 'utf8').replaceAll(task.startedAt!, earlier), 'utf8');
    const rework = await scheduler.dispatchAutonomousTask({ taskId: task.id, prompt: 'continue', resumeSession: true });
    assert.equal(rework.status, 'started');
    assert.equal(runner.runs[2].options.resumeSessionId, sessionId);
    appendUsage(320, 216, 31, { input: 200, cached: 120, output: 20 });
    runner.runs[2].finish({ sessionId, success: false, exitCode: 1, errorMessage: 'execution failed' });
    await scheduler.waitForTasks([task.id], { timeoutMs: 2_000 });
    assert.equal(task.status, 'failed');
    const summary = aggregateTaskUsage(task);
    assert.equal(summary?.inputTokens, 320);
    assert.equal(summary.cachedInputTokens, 216);
    assert.equal(summary.totalTokens, 351);
    assert.equal(summary.firstStepInputTokens, 120);
    assert.equal(summary.runCount, 2);
    assert.equal(summary.steps, 2);
    assert.equal(summary.sessionTotal?.totalTokens, 351);
    const reload = new BridgeStore(dataDir);
    assert.deepEqual(aggregateTaskUsage(reload.getTask(task.id)!), summary);
  });

  it('uses stdout counts when rollout remains truncated, keeping its last context on abort', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const home = path.join(path.dirname(dataDir), 'codex');
    const sessions = path.join(home, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    t.after(() => {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    });
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new FakeGitHelper());
    const dispatch = await scheduler.dispatchAutonomousTask({ title: 'Large usage', cwd: repoA, prompt: 'run', ephemeral: false });
    assert.ok(dispatch.task);
    const task = dispatch.task;
    const sessionId = '01a25003-ef83-7242-8408-3411c7ab1f61';
    const line = (type: string, payload: object) => JSON.stringify({ timestamp: task.startedAt, type, payload });
    const padding = line('event_msg', { type: 'agent_message', message: 'x'.repeat(8_000) });
    fs.writeFileSync(path.join(sessions, `rollout-large-${sessionId}.jsonl`), [
      line('turn_context', { model: 'truncated-away', effort: 'high' }),
      ...Array.from({ length: 270 }, () => padding),
      line('event_msg', { type: 'token_count', info: {
        total_token_usage: { input_tokens: 1_200, cached_input_tokens: 800, output_tokens: 50 },
        last_token_usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 10 },
        model_context_window: 900_000,
      } }),
    ].join('\n'), 'utf8');
    const usage = { inputTokens: 500, cachedInputTokens: 300, outputTokens: 20, totalTokens: 520 };
    runner.runs[0].finish({ sessionId, success: false, aborted: true, usage });
    await scheduler.waitForTasks([task.id], { timeoutMs: 2_000 });
    assert.equal(task.status, 'aborted');
    const saved = task.events.find(event => event.kind === 'run')?.usage;
    assert.deepEqual(saved, {
      source: 'stdout', ...usage, contextTokens: 200, contextWindow: 900_000,
      sessionTotal: { inputTokens: 1_200, cachedInputTokens: 800, outputTokens: 50, totalTokens: 1_250 },
    });
  });

  it('dispatches only the winning rework and signals its durable result after an unrelated save', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    const draft = { title: 'Rework', cwd: repoA, prompt: 'initial', conversationId: 'a', conversationTitle: 'A' };
    const task = await scheduler.pushDraft(draft);
    const other = await scheduler.pushDraft(draft);
    const signal = path.join(dataDir, 'desktop-wake', 'completed');
    fs.mkdirSync(path.dirname(signal));
    const [first, second] = await Promise.all([
      scheduler.dispatchAutonomousTask({ taskId: task.id, prompt: 'A', desktopConversationId: 'a' }),
      scheduler.dispatchAutonomousTask({ taskId: task.id, prompt: 'B' }),
    ]);
    assert.equal(first.status, 'started');
    assert.equal(second.ok, false);
    assert.deepEqual(runner.runs.map(run => run.options.prompt), ['A']);
    assert.equal(task.draftPrompt, 'A');

    const save = t.mock.method(store, 'saveTasks');
    save.mock.mockImplementationOnce(() => { throw new Error('simulated file lock'); });
    const done = scheduler.waitForTasks([task.id]);
    runner.runs[0].finish({});
    await done;
    assert.equal(fs.existsSync(signal), false);
    await scheduler.updateDraft({ taskId: other.id, prompt: 'updated' });
    assert.equal(fs.existsSync(signal), true);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8')) as { id: string; status: string }[];
    assert.equal(saved.find(t => t.id === task.id)?.status, 'done');
  });

  it('keeps failed draft writes out of memory and disk across retries', async t => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const scheduler = new BridgeScheduler(store, new ControllableRunner(), new FakeGitHelper());
    const input = { title: 'Draft', prompt: 'Original', cwd: repoA, conversationId: 'a', conversationTitle: 'A' };
    const save = t.mock.method(store, 'saveTasks');
    const fail = () => { throw new Error('disk busy'); };
    save.mock.mockImplementationOnce(fail);
    await assert.rejects(scheduler.pushDraft(input), /disk busy/);
    assert.equal(store.getTasks().length, 0);
    const draft = await scheduler.pushDraft(input);
    save.mock.mockImplementationOnce(fail);
    await assert.rejects(scheduler.updateDraft({ taskId: draft.id, prompt: 'Changed' }), /disk busy/);
    assert.equal(draft.draftPrompt, 'Original');
    const persisted = new BridgeStore(dataDir).getTasks();
    assert.deepEqual(persisted.map(task => task.draftPrompt), ['Original']);
  });

  it('restores a retryable draft and its quota when either startup write fails', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    const task = await scheduler.pushDraft({ title: 'Retry', cwd: repoA, prompt: 'run', conversationId: 'a', conversationTitle: 'A' });
    for (const method of ['saveTasks', 'incrementHourlyCounter'] as const) {
      const mock = t.mock.method(store, method);
      mock.mock.mockImplementationOnce(() => { throw new Error('disk busy'); });
      assert.equal(scheduler.dispatchTask(task.id).ok, false);
      assert.equal(task.status, 'waiting_approval');
      assert.ok(task.events.every(event => event.kind !== 'run'));
      assert.equal(store.getHourlyCounter().count, 0);
      assert.equal(runner.runs.length, 0);
      mock.mock.restore();
    }
    assert.equal(scheduler.dispatchTask(task.id).ok, true);
    assert.equal(store.getHourlyCounter().count, 1);
    runner.runs[0].finish({});
  });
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
    const cancelledDispatchId = task.dispatchId;
    assert.equal(scheduler.cancelTask(task.id).ok, true);
    assert.equal(scheduler.getTask(task.id)?.status, 'aborted');
    const cancelled = await scheduler.waitForTasks([task.id]);
    assert.equal(cancelled.completed, true);
    assert.deepEqual(cancelled.pendingIds, []);
    await scheduler.updateDraft({ taskId: task.id, ephemeral: true });
    assert.equal(scheduler.dispatchTask(task.id, { draftPrompt: '  FRESH  ' }).status, 'queued');
    const queuedDispatchId = task.dispatchId;
    assert.ok(queuedDispatchId);
    assert.notEqual(queuedDispatchId, cancelledDispatchId);
    runner.runs[1].finish({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(task.events.at(-1)?.id, queuedDispatchId);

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

  for (const [scenario, target, gitMarker, expected] of [
    ['non-Git parent and child', 'repo/src', null, 'queued'],
    ['non-Git parent and nested Git repository', 'repo/nested', 'nested', 'queued'],
    ['Git repository and submodule', 'repo/submodule', 'submodule', 'queued'],
    ['independent linked worktree', 'repo-wt', 'worktree', 'started'],
    ['siblings with a shared prefix', 'repo2', null, 'started'],
  ] as const) {
    it(`evaluates write locks for ${scenario}`, async (t) => {
      const { dataDir } = makeTempDirs();
      const base = path.dirname(dataDir);
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const repo = path.join(base, 'repo');
      const other = path.join(base, target);
      fs.mkdirSync(repo);
      fs.mkdirSync(other, { recursive: true });
      if (gitMarker === 'submodule' || gitMarker === 'worktree') fs.mkdirSync(path.join(repo, '.git'));
      if (gitMarker === 'nested') fs.mkdirSync(path.join(other, '.git'));
      if (gitMarker === 'submodule' || gitMarker === 'worktree') {
        fs.writeFileSync(path.join(other, '.git'), `gitdir: ${path.join(repo, '.git', gitMarker)}\n`, 'utf8');
      }

      const runner = new ControllableRunner();
      const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new FakeGitHelper());
      scheduler.saveSettings({ maxConcurrent: 2, workspaceWriteLock: true, overflowPolicy: 'queue' });
      const draft = (cwd: string) => scheduler.pushDraft({
        title: cwd, prompt: 'Edit', cwd, sandbox: 'workspace-write',
        conversationId: cwd, conversationTitle: cwd,
      });
      const first = await draft(repo);
      const second = await draft(other);
      assert.equal(scheduler.dispatchTask(first.id).status, 'started');
      const dispatch = scheduler.dispatchTask(second.id);
      assert.equal(dispatch.status, expected);
      assert.equal(runner.runs.length, expected === 'queued' ? 1 : 2);

      runner.runs[0].finish({ sessionId: null });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scheduler.getTask(second.id)?.status, 'working');
      assert.equal(runner.runs.length, 2);
      runner.runs[1].finish({ sessionId: null });
      await new Promise((resolve) => setImmediate(resolve));
    });
  }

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
    const awaitingDelivery = { ...task, id: 'task_pending', status: 'done' as const, finishedAt: task.createdAt,
      desktopWake: { conversationId: '9cc448f7-31ea-42bf-bb49-e15179bfcc44', runId: '4536e074-40b5-4aff-84cd-27089271194f' } };
    store.upsertTask(awaitingDelivery);
    store.upsertTask({ ...task, id: 'another-draft', status: 'waiting_approval' });
    assert.equal(store.getTask(awaitingDelivery.id), awaitingDelivery);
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
    scheduler.saveSettings({ reviewDefaultModel: 'review-model', reviewDefaultReasoningEffort: 'high' });
    const review = await scheduler.updateDraft({ taskId: inherited.id, templateId: 'codex-review' });
    assert.equal(review.model, 'review-model');
    assert.equal(review.reasoningEffort, 'high');
    const execution = await scheduler.updateDraft({ taskId: inherited.id, cliRole: 'execute' });
    assert.equal(execution.model, 'gpt-5.4');
    assert.equal(execution.reasoningEffort, 'medium');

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
    finished.codexSessionId = 'saved-session';
    const originalPrompt = finished.draftPrompt;
    assert.equal(scheduler.dispatchTask(finished.id, { continueOnly: true }).status, 'started');
    assert.equal(runner.runs[1].options.resumeSessionId, 'saved-session');
    assert.equal(runner.runs[1].options.prompt, '继续');
    assert.equal(finished.draftPrompt, originalPrompt);
    runner.runs[1].finish({});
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
    assert.equal(scheduler.getTask(t1.id)?.files[0]?.diff, '+ test');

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
    assert.equal(scheduler.getTask(t1.id)?.files[0]?.diff, '+ test');
  });

  for (const exitCode of [0, 1]) {
    it(`collects the real working tree diff after verification exits with ${exitCode}`, async (t) => {
      const { dataDir, repoA } = makeTempDirs();
      t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repoA, stdio: 'pipe' });
      const file = path.join(repoA, 'review.txt');
      git('init', '--quiet');
      fs.writeFileSync(file, 'baseline\n', 'utf8');
      git('add', '--', 'review.txt');
      git('-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');

      const runner = new ControllableRunner();
      const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new LocalGitHelper());
      const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('review.txt','after verify'); process.exitCode = ${exitCode}"`;
      const task = await scheduler.pushDraft({
        title: 'Review verified changes', prompt: 'Edit', cwd: repoA, sandbox: 'workspace-write',
        conversationId: 'verify', conversationTitle: 'Verify', verifyCommand: command,
      });
      assert.equal(scheduler.dispatchTask(task.id, { approvedCommand: command, approvedCwd: repoA }).status, 'started');
      fs.writeFileSync(file, 'before verify\n', 'utf8');
      runner.runs[0].finish({ sessionId: null });
      await scheduler.waitForTasks([task.id], { timeoutMs: 10_000 });

      const finished = scheduler.getTask(task.id);
      assert.equal(finished?.status, 'done');
      assert.equal(finished.process?.phase, 'exited');
      assert.equal(finished.verifyResult?.exitCode, exitCode);
      assert.equal(finished.verifyResult?.passed, exitCode === 0);
      const diff = finished.files.find((entry) => entry.path === 'review.txt')?.diff;
      assert.ok(diff);
      assert.match(diff, /^\+after verify$/m);
      assert.doesNotMatch(diff, /before verify/);
    });
  }

  it('serializes shared writes, transfers ownership, and resumes after the target advances and is amended', async t => {
    const { dataDir, repoA, git, runner, store, dispatch, waitForTask } = conversationWorktreeSetup(t);
    const a = await dispatch();
    const b = await dispatch();
    assert.equal(a.status, 'started');
    assert.equal(b.status, 'queued');
    assert.match(b.message, /同对话会话复用串行保护/);
    const first = await waitForRun(runner, 0);
    const cwd = first.options.cwd;
    assert.equal(path.dirname(cwd), path.join(canonicalizeCwd(repoA), '.worktree'));
    assert.match(path.basename(cwd), /^bridge-/);
    assert.equal(runner.runs.length, 1);
    assert.match(first.options.prompt, /^使用项目已安装的依赖/);
    fs.writeFileSync(path.join(cwd, 'result'), 'first\n');
    first.finish({ sessionId: 'shared-worktree-session' });
    const second = await waitForRun(runner, 1);
    assert.equal(a.task!.status, 'done', a.task!.errorMessage ?? '');
    assert.equal(a.task!.worktree, undefined);
    assert.equal(a.task!.reusableWorktree, undefined);
    assert.equal(b.task!.worktree?.cwd, cwd);
    assert.equal(second.options.cwd, cwd);
    assert.equal(second.options.resumeSessionId, 'shared-worktree-session');
    assert.equal(second.options.prompt, 'Edit result');
    assert.equal(fs.readFileSync(path.join(cwd, 'result'), 'utf8'), 'first\n');
    second.finish({ sessionId: second.options.resumeSessionId });
    await waitForTask(b.task!.id);
    assert.equal(b.task!.status, 'done', b.task!.errorMessage ?? '');
    assert.equal(b.task!.codexSessionId, a.task!.codexSessionId);
    assert.equal(b.task!.worktree, undefined);
    assert.equal(b.task!.reusableWorktree?.cwd, cwd);
    assert.deepEqual(new BridgeStore(dataDir).getTask(b.task!.id)?.reusableWorktree, b.task!.reusableWorktree);

    fs.writeFileSync(path.join(repoA, 'upstream'), 'new commit\n');
    git(repoA, 'add', 'upstream');
    git(repoA, 'commit', '-qm', 'advance target');
    git(repoA, 'commit', '--amend', '-qm', 'amend target');
    const target = git(repoA, 'rev-parse', 'HEAD');
    assert.notEqual(git(cwd, 'rev-parse', 'HEAD'), target);
    recordContextUsage(b.task!, 950, 1000);
    const rework = await dispatch({ taskId: b.task!.id, prompt: 'Fix the review finding', resumeSession: true });
    assert.equal(rework.status, 'started');
    const third = await waitForRun(runner, 2);
    assert.equal(third.options.cwd, cwd);
    assert.equal(third.options.resumeSessionId, 'shared-worktree-session');
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), target);
    assert.equal(fs.readFileSync(path.join(cwd, 'upstream'), 'utf8'), 'new commit\n');
    fs.writeFileSync(path.join(cwd, 'result'), 'review fixed\n');
    third.finish({ sessionId: third.options.resumeSessionId });
    await waitForTask(b.task!.id);
    assert.equal(b.task!.status, 'done', b.task!.errorMessage ?? '');
    assert.equal(fs.readFileSync(path.join(repoA, 'result'), 'utf8'), 'review fixed\n');
    assert.equal(b.task!.reusableWorktree?.cwd, cwd);
    assert.match(b.task!.events.filter(event => event.kind === 'run').at(-1)?.text ?? '', /保留同对话工作树供复用/);

    const malformed = { ...b.task!, id: 'malformed', reusableWorktree: { ...b.task!.reusableWorktree!, cwd: repoA } };
    fs.writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify([...store.getTasks(), malformed]), 'utf8');
    assert.equal(new BridgeStore(dataDir).getTask(malformed.id)?.reusableWorktree, undefined);
  });

  it('starts a new session in the same synchronized clean worktree at the context threshold', async t => {
    const { repoA, git, runner, scheduler, dispatch, waitForTask } = conversationWorktreeSetup(t);
    const a = await dispatch();
    const first = await waitForRun(runner, 0);
    const cwd = first.options.cwd;
    assert.equal(path.dirname(cwd), path.join(canonicalizeCwd(repoA), '.worktree'));
    assert.match(path.basename(cwd), /^bridge-/);
    first.finish({ sessionId: 'full-worktree-session' });
    await waitForTask(a.task!.id);
    assert.equal(a.task!.reusableWorktree?.cwd, cwd);
    recordContextUsage(a.task!, 850, 1000);
    assert.equal(scheduler.dispatchTask(a.task!.id, { continueOnly: true }).status, 'started');
    const continued = await waitForRun(runner, 1);
    assert.equal(continued.options.resumeSessionId, 'full-worktree-session');
    assert.equal(continued.options.cwd, cwd);
    continued.finish({ sessionId: 'full-worktree-session' });
    await waitForTask(a.task!.id);
    recordContextUsage(a.task!, 860, 1000);

    fs.writeFileSync(path.join(repoA, 'result'), 'latest target\n', 'utf8');
    git(repoA, 'commit', '-qam', 'advance target');
    const b = await dispatch();
    const second = await waitForRun(runner, 2);
    assert.equal(second.options.cwd, cwd);
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), git(repoA, 'rev-parse', 'HEAD'));
    assert.equal(second.options.resumeSessionId, undefined);
    assert.match(second.options.prompt, /^使用项目已安装的依赖.*\n\nEdit result$/);
    assert.equal(latestRun(b.task!).launch?.resumed, false);
    assert.match(latestRun(b.task!).text, /\[session-reset\] 上一轮上下文已达 86%（阈值 80%），开启新 Codex 会话并复用干净工作树/);
    second.finish({ sessionId: 'fresh-worktree-session' });
    await waitForTask(b.task!.id);
    assert.equal(b.task!.status, 'done');
    assert.equal(b.task!.codexSessionId, 'fresh-worktree-session');
    assert.equal(b.task!.reusableWorktree?.cwd, cwd);
    assert.equal(a.task!.reusableWorktree, undefined);
  });

  it('runs opt-outs, ephemeral writes, and other conversations concurrently in distinct worktrees', async t => {
    const { runner, dispatch, waitForTask } = conversationWorktreeSetup(t);
    const dispatches = [
      await dispatch(),
      await dispatch({ resumeSession: false }),
      await dispatch({ ephemeral: true }),
      await dispatch({ conversationId: 'independent-conversation' }),
    ];
    assert.deepEqual(dispatches.map(d => d.status), Array(4).fill('started'));
    await waitForRun(runner, 3);
    assert.equal(new Set(runner.runs.map(r => r.options.cwd)).size, 4);
    for (const run of runner.runs) {
      assert.equal(run.options.resumeSessionId, undefined);
      run.finish({});
    }
    for (const d of dispatches) await waitForTask(d.task!.id);
    assert.deepEqual(dispatches.map(d => Boolean(d.task!.reusableWorktree)), [true, false, false, true]);
  });

  it('keeps failed or externally edited worktrees out of later conversation runs', async t => {
    const { repoA, runner, dispatch, waitForTask } = conversationWorktreeSetup(t);
    const first = await dispatch();
    (await waitForRun(runner, 0)).finish({ sessionId: 'initial-session' });
    await waitForTask(first.task!.id);
    recordContextUsage(first.task!, 900, 1000);
    const dirty = first.task!.reusableWorktree!.dir;
    fs.writeFileSync(path.join(dirty, 'local'), 'user edits');
    const failed = await dispatch({ verifyCommand: `"${process.execPath}" -e "process.exit(1)"` });
    const second = await waitForRun(runner, 1);
    assert.notEqual(second.options.cwd, dirty);
    assert.equal(second.options.resumeSessionId, undefined);
    assert.match(second.options.prompt, /使用项目已安装的依赖/);
    assert.match(latestRun(failed.task!).text, /\[session-reset\]/);
    assert.doesNotMatch(latestRun(failed.task!).text, /并复用干净工作树/);
    fs.writeFileSync(path.join(second.options.cwd, 'result'), 'failed verification\n');
    second.finish({ sessionId: 'failed-session' });
    await waitForTask(failed.task!.id);
    assert.equal(first.task!.reusableWorktree, undefined);
    assert.equal(failed.task!.status, 'failed');
    assert.equal(failed.task!.worktree?.dir, second.options.cwd);
    assert.equal(failed.task!.reusableWorktree, undefined);
    const next = await dispatch();
    const third = await waitForRun(runner, 2);
    assert.notEqual(third.options.cwd, second.options.cwd);
    assert.equal(third.options.resumeSessionId, undefined);
    third.finish({});
    await waitForTask(next.task!.id);
    assert.equal(fs.readFileSync(path.join(dirty, 'local'), 'utf8'), 'user edits');
    assert.equal(fs.readFileSync(path.join(second.options.cwd, 'result'), 'utf8'), 'failed verification\n');
    assert.equal(fs.readFileSync(path.join(repoA, 'result'), 'utf8'), 'base\n');
  });

  it('cleans only unreferenced clean idle worktrees on setting changes and expiry', async t => {
    for (const action of ['worktreeMode', 'conversationSessionReuse', 'dispatch', 'restart'] as const) {
      await t.test(action, async subtest => {
        const { dataDir, runner, store, scheduler, dispatch, waitForTask } = conversationWorktreeSetup(subtest);
        const tasks = [
          (await dispatch()).task!,
          (await dispatch({ conversationId: 'dirty-conversation' })).task!,
          (await dispatch({ conversationId: 'retained-conversation' })).task!,
        ];
        await waitForRun(runner, 2);
        for (const run of runner.runs) run.finish({});
        for (const task of tasks) await waitForTask(task.id);
        const [clean, dirty, retained] = tasks.map(task => task.reusableWorktree!);
        fs.writeFileSync(path.join(dirty.dir, 'local'), 'user edits');
        const failure = await scheduler.pushDraft({
          title: 'Retained owner', prompt: 'Fix', cwd: tasks[2].cwd,
          conversationId: 'fixture', conversationTitle: 'Fixture', sandbox: 'workspace-write',
        });
        // A second reference models a persisted failed task that still owns this directory.
        failure.status = 'failed';
        failure.worktree = retained;
        store.upsertTask(failure);
        let inspected = store;
        if (action === 'dispatch' || action === 'restart') {
          for (const task of tasks) {
            task.finishedAt = new Date(Date.now() - 61 * 60_000).toISOString();
            store.upsertTask(task);
          }
          if (action === 'dispatch') {
            const next = await dispatch();
            assert.equal(next.status, 'started');
            const fresh = await waitForRun(runner, 3);
            assert.notEqual(fresh.options.cwd, clean.dir);
            assert.equal(fresh.options.resumeSessionId, undefined);
            fresh.finish({});
            await waitForTask(next.task!.id);
          } else {
            await scheduler.shutdown();
            inspected = new BridgeStore(dataDir);
            const restarted = new BridgeScheduler(inspected, new ControllableRunner(), new LocalGitHelper());
            await restarted.shutdown();
          }
        } else {
          scheduler.saveSettings({ [action]: false });
        }
        await scheduler.shutdown();
        assert.ok(tasks.every(task => !inspected.getTask(task.id)?.reusableWorktree));
        assert.equal(fs.existsSync(clean.dir), false);
        assert.equal(fs.readFileSync(path.join(dirty.dir, 'local'), 'utf8'), 'user edits');
        assert.equal(fs.existsSync(retained.dir), true);
      });
    }
  });

  it('integrates concurrent worktrees locally, repairs a conflict and preserves a failed verification', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const home = path.join(path.dirname(dataDir), 'codex');
    const sessions = path.join(home, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    t.after(() => {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
    });
    const git = initWorktreeRepo(repoA);
    fs.writeFileSync(path.join(repoA, 'package.json'), '{"name":"bridge-worktree-test"}');
    fs.writeFileSync(path.join(repoA, '.gitignore'), 'node_modules/\n');
    const sharedModule = path.join(repoA, 'node_modules', 'bridge-shared-dep');
    fs.mkdirSync(sharedModule, { recursive: true });
    fs.writeFileSync(path.join(sharedModule, 'index.js'), 'module.exports = "main checkout"');
    git(repoA, 'add', 'result', 'package.json', '.gitignore');
    git(repoA, 'commit', '-qm', 'base');
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new LocalGitHelper());
    scheduler.saveSettings({ worktreeMode: true, maxConcurrent: 2, conversationSessionReuse: true });
    const draft = { title: 'Edit', prompt: 'Edit result', cwd: repoA, sandbox: 'workspace-write' as const, ephemeral: false,
      conversationId: 'worktrees', conversationTitle: 'Integration' };
    const a = await scheduler.pushDraft(draft);
    const b = await scheduler.pushDraft(draft);
    assert.equal(scheduler.dispatchTask(a.id).status, 'started');
    assert.equal(scheduler.dispatchTask(b.id, { resumeSession: false }).status, 'started');
    await waitForRun(runner, 1);
    const runFor = (id: string) => runner.runs.find(r => r.options.cwd === scheduler.getTask(id)?.worktree?.cwd)!;
    const first = runFor(a.id);
    const second = runFor(b.id);
    assert.equal(first.options.resumeSessionId, undefined);
    assert.equal(second.options.resumeSessionId, undefined);
    assert.notEqual(first.options.cwd, second.options.cwd);
    assert.match(first.options.prompt, /使用项目已安装的依赖/);
    assert.equal(fs.existsSync(path.join(first.options.cwd, 'node_modules')), false);
    fs.writeFileSync(path.join(first.options.cwd, 'result'), 'first');
    fs.writeFileSync(path.join(second.options.cwd, 'result'), 'second');
    first.finish({ sessionId: null });
    await scheduler.waitForTasks([a.id], { timeoutMs: 30_000 });
    assert.equal(a.status, 'done', a.errorMessage ?? '');
    assert.equal(a.reusableWorktree?.cwd, first.options.cwd);
    const sessionId = '01a25003-ef83-7242-8408-3411c7ab1f62';
    const rollout = path.join(sessions, `rollout-worktree-${sessionId}.jsonl`);
    const line = (timestamp: string, type: string, payload: object) => JSON.stringify({ timestamp, type, payload });
    const original = { input_tokens: 200, cached_input_tokens: 150, output_tokens: 20 };
    const repairCounts = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 };
    const total = { input_tokens: 300, cached_input_tokens: 230, output_tokens: 30 };
    const tokenLine = (timestamp: string, cumulative: typeof original, last: typeof original) =>
      line(timestamp, 'event_msg', { type: 'token_count', info: { total_token_usage: cumulative, last_token_usage: last } });
    fs.writeFileSync(rollout, [
      line(b.startedAt!, 'turn_context', { model: 'executor' }),
      tokenLine(b.startedAt!, original, original),
    ].join('\n') + '\n', 'utf8');
    second.finish({ sessionId });
    const repair = await waitForRun(runner, 2);
    assert.equal(repair.options.cwd, second.options.cwd);
    assert.match(repair.options.prompt, /冲突/);
    assert.equal(repair.options.resumeSessionId, sessionId);
    const repairTime = new Date().toISOString();
    const padding = line(repairTime, 'event_msg', { type: 'agent_message', message: 'x'.repeat(8_000) });
    fs.appendFileSync(rollout, [
      ...Array.from({ length: 40 }, () => padding),
      line(repairTime, 'turn_context', { model: 'repairer', effort: 'high' }),
      tokenLine(repairTime, total, repairCounts),
    ].join('\n') + '\n', 'utf8');
    assert.ok(fs.statSync(rollout).size > 256 * 1024);
    fs.writeFileSync(path.join(repair.options.cwd, 'result'), 'both');
    git(repair.options.cwd, 'add', 'result');
    git(repoA, 'worktree', 'lock', second.options.cwd);
    repair.finish({ sessionId });
    await scheduler.waitForTasks([b.id], { timeoutMs: 30_000 });
    assert.equal(b.status, 'done', b.errorMessage ?? '');
    assert.deepEqual(b.events.find(event => event.kind === 'run')?.usage, {
      source: 'rollout', inputTokens: 300, cachedInputTokens: 230, outputTokens: 30, totalTokens: 330,
      steps: 2, firstStepInputTokens: 200, firstStepCachedInputTokens: 150, contextTokens: 100,
      resolvedModel: 'repairer', resolvedEffort: 'high',
      sessionTotal: { inputTokens: 300, cachedInputTokens: 230, outputTokens: 30, totalTokens: 330 },
    });
    assert.match(b.files[0].diff, /\+both/);
    assert.equal(fs.readFileSync(path.join(repoA, 'result'), 'utf8'), 'both');
    assert.equal(fs.existsSync(second.options.cwd), true);
    assert.equal(b.worktree, undefined);
    const command = '"'+process.execPath+'" -e "process.exit(1)"';
    const c = await scheduler.pushDraft({ ...draft, verifyCommand: command });
    scheduler.dispatchTask(c.id, { approvedCommand: command, approvedCwd: repoA });
    const failed = await waitForRun(runner, 3);
    fs.writeFileSync(path.join(failed.options.cwd, 'result'), 'not verified');
    failed.finish({ sessionId: null });
    await scheduler.waitForTasks([c.id], { timeoutMs: 30_000 });
    assert.equal(c.status, 'failed');
    assert.equal(c.verifyResult?.passed, false);
    assert.ok(fs.existsSync(failed.options.cwd));
    assert.equal(fs.readFileSync(path.join(repoA, 'result'), 'utf8'), 'both');
    const sharedVerify = `"${process.execPath}" -e "if (require('bridge-shared-dep') !== 'main checkout' || require('node:fs').existsSync('node_modules')) process.exit(1)"`;
    const d = await scheduler.pushDraft({ ...draft, verifyCommand: sharedVerify });
    scheduler.dispatchTask(d.id, { approvedCommand: sharedVerify, approvedCwd: repoA });
    const last = await waitForRun(runner, 4);
    fs.writeFileSync(path.join(last.options.cwd, 'package.json'), '{}');
    const hooks = path.join(repoA, '.git', 'hooks');
    git(repoA, 'config', 'core.hooksPath', hooks);
    const entered = path.join(repoA, '.git', 'merge-entered');
    const resume = path.join(repoA, '.git', 'merge-resume');
    fs.writeFileSync(path.join(hooks, 'post-merge'), [
      '#!/bin/sh',
      'test -d .git || exit 0',
      'touch .git/merge-entered',
      'for i in 1 2 3 4 5 6 7 8 9 10; do test -f .git/merge-resume && break; sleep 1; done',
    ].join('\n') + '\n', { mode: 0o755 });
    last.finish({ sessionId: null });
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(entered) && d.status === 'working' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    let shutdown: Promise<void>;
    try {
      assert.ok(fs.existsSync(entered), d.errorMessage ?? 'expected fast-forward merge');
      assert.equal(scheduler.cancelTask(d.id).ok, false);
      shutdown = scheduler.shutdown(true);
    } finally {
      fs.writeFileSync(resume, '');
    }
    await shutdown;
    assert.equal(new BridgeStore(dataDir).getTask(d.id)?.status, 'done');
    assert.equal(d.status, 'done', d.errorMessage ?? '');
    assert.equal(d.verifyResult?.passed, true);
    assert.equal(git(repoA, 'show', 'HEAD:package.json'), '{}');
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

  it('persists the spawned identity and reports whether orphan recovery verified termination', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    runner.pidForRun = () => process.pid;
    runner.launcherName = process.platform === 'win32' ? 'node' : undefined;
    let identityQuery: ReturnType<typeof getProcessIdentityAsync> | undefined;
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper(), (pid) => {
      identityQuery = getProcessIdentityAsync(pid);
      return identityQuery;
    });
    const task = await scheduler.pushDraft({
      title: 'Crash test',
      prompt: 'Work',
      cwd: repoA,
      conversationId: 'c1',
      conversationTitle: 'C1',
    });
    assert.equal(scheduler.dispatchTask(task.id).status, 'started');
    assert.equal(scheduler.getTask(task.id)?.status, 'working');
    assert.equal(scheduler.getTask(task.id)?.process?.phase, 'running');
    const tasksPath = path.join(dataDir, 'tasks.json');
    assert.equal(JSON.parse(fs.readFileSync(tasksPath, 'utf8'))[0].process.pidStartTime, null);

    assert.ok(identityQuery);
    const startTime = (await identityQuery)?.startTime;
    assert.ok(startTime);
    assert.equal(scheduler.getTask(task.id)?.process?.pidStartTime, startTime);
    const activeTasks = fs.readFileSync(tasksPath, 'utf8');
    assert.equal(JSON.parse(activeTasks)[0].process.pidStartTime, startTime);

    // Simulate abrupt crash recovery in a fresh BridgeStore
    for (const verified of [true, false]) {
      fs.writeFileSync(tasksPath, activeTasks, 'utf8');
      const recoveredPids: Array<[number, string, string | null, string?]> = [];
      const recovered = new BridgeStore(dataDir, {
        onRecoverActivePid: (...args) => {
          recoveredPids.push(args);
          return verified;
        },
      }).getTask(task.id);
      assert.deepEqual(recoveredPids, [[process.pid, task.id, startTime, runner.launcherName]]);
      assert.equal(recovered?.status, 'aborted');
      assert.equal(recovered.process?.cleanExit, false);
      assert.match(recovered.events.at(-1)!.text, verified ? /已核对身份并请求终止/ : /未验证.*仅将任务标记为中断/);
    }

    const legacyTasks = JSON.parse(activeTasks);
    delete legacyTasks[0].process.pidStartTime;
    fs.writeFileSync(tasksPath, JSON.stringify(legacyTasks), 'utf8');
    let legacyCleanupCalled = false;
    const legacy = new BridgeStore(dataDir, {
      onRecoverActivePid: () => {
        legacyCleanupCalled = true;
        return true;
      },
    }).getTask(task.id);
    assert.equal(legacyCleanupCalled, false);
    assert.equal(legacy?.status, 'aborted');
    assert.equal(legacy.process?.pidStartTime, null);
    assert.match(legacy.events.at(-1)!.text, /缺少进程身份凭据.*仅将任务标记为中断/);
    assert.doesNotMatch(legacy.events.at(-1)!.text, /已.*终止/);

    // Verify clean shutdown aborts running handles
    scheduler.shutdown(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.runs[0].aborted, true);
    assert.equal(store.getTask(task.id)?.status, 'aborted');
  });

  it('ignores delayed identities after resume fallback reuses a PID and after exit', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const runner = new ControllableRunner();
    runner.pidForRun = (index) => index === 0 ? null : process.pid;
    const pending: Array<(identity: ProcessIdentity) => void> = [];
    const scheduler = new BridgeScheduler(new BridgeStore(dataDir), runner, new FakeGitHelper(), (pid) => {
      assert.equal(pid, process.pid);
      return new Promise<ProcessIdentity>((resolve) => pending.push(resolve));
    });
    const task = await scheduler.pushDraft({
      title: 'Resume test', prompt: 'Work', cwd: repoA,
      conversationId: 'c1', conversationTitle: 'C1',
    });
    assert.equal(scheduler.dispatchTask(task.id).status, 'started');
    runner.runs[0].finish({ sessionId: 'session-for-identity-test' });
    await scheduler.waitForTasks([task.id], { timeoutMs: 2000 });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(scheduler.dispatchTask(task.id, { resumeSession: true }).status, 'started');
    assert.equal(runner.runs[1].options.resumeSessionId, 'session-for-identity-test');
    runner.runs[1].finish({ success: false, errorMessage: 'session not found' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.runs[2].options.resumeSessionId, undefined);
    assert.equal(pending.length, 2);

    pending[0]({ name: 'codex', startTime: '12345' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.getTask(task.id)?.status, 'working');
    assert.equal(scheduler.getTask(task.id)?.process?.pid, process.pid);
    assert.equal(scheduler.getTask(task.id)?.process?.pidStartTime, null);

    runner.runs[2].finish({ sessionId: null });
    await scheduler.waitForTasks([task.id], { timeoutMs: 2000 });
    pending[1]({ name: 'codex', startTime: '67890' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.getTask(task.id)?.status, 'done');
    assert.equal(scheduler.getTask(task.id)?.process?.pidStartTime, null);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
    assert.equal(saved[0].process.pidStartTime, null);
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

    // 3. Re-dispatch an existing task via taskId resumes the previous Codex session automatically
    scheduler.saveSettings({ allowAutoVerify: true, autoResumeRework: true });
    const prevSid = scheduler.getTask(res1.task.id)?.codexSessionId;
    assert.ok(prevSid);
    const retry = await scheduler.dispatchAutonomousTask({
      taskId: res1.task.id,
      prompt: 'Fix edge case for leap year',
      verifyCommand: '',
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.status, 'started');
    assert.equal(retry.resumedSessionId, prevSid);
    assert.equal(runner.runs.length, 2);
    assert.equal(runner.runs[1].options.prompt, 'Fix edge case for leap year');
    assert.equal(runner.runs[1].options.resumeSessionId, prevSid);
    runner.runs[1].finish({ lastMessage: 'leap year fixed', sessionId: prevSid });
    await scheduler.waitForTasks([res1.task.id], { timeoutMs: 2000 });
    assert.equal(scheduler.getTask(res1.task.id)?.status, 'done');

    // 4. If resumed session fails because session is missing/incompatible, falls back with preserved context
    runner.pidForRun = (index) => index === 3 ? null : 42000 + index;
    const retryFallback = await scheduler.dispatchAutonomousTask({
      taskId: res1.task.id,
      prompt: 'Apply review feedback round 2',
    });
    assert.equal(retryFallback.ok, true);
    assert.equal(retryFallback.resumedSessionId, prevSid);
    assert.equal(runner.runs.length, 3);
    assert.equal(runner.runs[2].options.resumeSessionId, prevSid);
    runner.runs[2].finish({ success: false, exitCode: 1, errorMessage: 'session not found' });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(runner.runs.length, 4);
    assert.equal(runner.runs[3].options.resumeSessionId, undefined);
    const fallbackProcess = scheduler.getTask(res1.task.id)?.process;
    assert.equal(fallbackProcess?.pidStartTime, null);
    assert.equal(fallbackProcess.exitedAt, null);
    assert.match(runner.runs[3].options.prompt, /Auto unit tests/);
    assert.match(runner.runs[3].options.prompt, /leap year fixed/);
    assert.match(runner.runs[3].options.prompt, /Apply review feedback round 2/);
    runner.runs[3].finish({ lastMessage: 'recovered on fresh session', sessionId: 'sess_fresh_99' });
    await scheduler.waitForTasks([res1.task.id], { timeoutMs: 2000 });
    assert.equal(scheduler.getTask(res1.task.id)?.status, 'done');
    assert.equal(scheduler.getTask(res1.task.id)?.codexSessionId, 'sess_fresh_99');

    // 4b. Compliance guardrail: NEVER auto-retry when resume fails due to rate limit, quota, or auth error
    assert.equal(shouldFallbackAfterResumeFailure('HTTP 429 Too Many Requests: rate limit exceeded'), false);
    assert.equal(shouldFallbackAfterResumeFailure('401 Unauthorized: session auth expired'), false);
    assert.equal(shouldFallbackAfterResumeFailure('usage limit reached for account'), false);
    assert.equal(shouldFallbackAfterResumeFailure('session thr_123 not found'), true);
    const rateLimited = await scheduler.dispatchAutonomousTask({
      taskId: res1.task.id,
      prompt: 'Another rework',
    });
    assert.equal(rateLimited.ok, true);
    assert.equal(runner.runs.length, 5);
    assert.equal(runner.runs[4].options.resumeSessionId, 'sess_fresh_99');
    runner.runs[4].finish({
      success: false,
      exitCode: 1,
      errorMessage: '429 Too Many Requests: rate limit exceeded',
    });
    await new Promise((r) => setTimeout(r, 25));
    // Must NOT spawn a 6th retry run on rate-limit error
    assert.equal(runner.runs.length, 5);
    assert.equal(scheduler.getTask(res1.task.id)?.status, 'failed');

    // Even a fresh-session request cannot automatically retry a quota failure.
    const blockedRetry = await scheduler.dispatchAutonomousTask({
      taskId: res1.task.id,
      prompt: 'Start fresh explicitly',
      resumeSession: false,
    });
    assert.equal(blockedRetry.status, 'blocked');
    assert.equal(runner.runs.length, 5);
    // The user can explicitly recover from the panel, forcing a fresh session.
    const freshForced = scheduler.dispatchTask(res1.task.id, {
      draftPrompt: 'Start fresh explicitly',
      resumeSession: false,
    });
    assert.equal(freshForced.ok, true);
    assert.equal(freshForced.resumedSessionId, null);
    assert.equal(runner.runs[5].options.resumeSessionId, undefined);
    runner.runs[5].finish({ lastMessage: 'fresh ok' });
    await scheduler.waitForTasks([res1.task.id], { timeoutMs: 2000 });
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

    // Reusing the original mixed list must still block on B, not spin on A.
    const mixed = await scheduler.waitForTasks([r1.task!.id, r2.task!.id], {
      mode: 'any', timeoutMs: 100,
    });
    assert.equal(mixed.completed, false);
    assert.equal(mixed.timedOut, true);
    assert.deepEqual(mixed.pendingIds, [r2.task!.id]);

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

  it('keeps healthy long waits quiet and stops stale waits without aborting Codex', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    t.after(async () => {
      scheduler.shutdown();
      await new Promise((resolve) => setImmediate(resolve));
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    });
    const result = await scheduler.dispatchAutonomousTask({ cwd: repoA, prompt: 'Long work' });
    const id = result.task!.id;
    let resolved = false;
    const waiting = scheduler.waitForTasks([id]).then((value) => { resolved = true; return value; });
    t.mock.timers.tick(299_999);
    await Promise.resolve();
    assert.equal(resolved, false);
    t.mock.timers.tick(1);
    assert.equal((await waiting).stopReason, null);
    t.mock.timers.tick(600_000);
    const stale = await scheduler.waitForTasks([id]);
    assert.match(stale.stopReason!, /15 分钟/);
    assert.equal(stale.completed, false);
    assert.equal(scheduler.getTask(id)?.status, 'working');
    assert.equal(runner.runs[0].aborted, false);

    runner.runs[0].options.onActivity?.(new Date().toISOString(), 'running');
    const healthy = scheduler.waitForTasks([id], { timeoutMs: 100 });
    t.mock.timers.tick(100);
    assert.equal((await healthy).stopReason, null);
    const draft = await scheduler.pushDraft({ title: 'Draft', prompt: 'P', cwd: repoA, conversationId: 'c', conversationTitle: 'C' });
    assert.match((await scheduler.waitForTasks([draft.id])).stopReason!, /尚未派发/);
    assert.match((await scheduler.waitForTasks(['missing'])).stopReason!, /任务不存在/);

    const queued = await scheduler.dispatchAutonomousTask({ cwd: repoA, prompt: 'Wait behind healthy work' });
    assert.equal(queued.status, 'queued');
    t.mock.timers.tick(16 * 60_000);
    runner.runs[0].options.onActivity?.(new Date().toISOString(), 'running');
    const queueWait = scheduler.waitForTasks([queued.task!.id], { timeoutMs: 100 });
    t.mock.timers.tick(100);
    assert.equal((await queueWait).stopReason, null);
  });

  it('bounds consecutive execution and verification failures across restart, with manual recovery', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const git = new FakeGitHelper();
    git.runVerifyCommand = async (_cwd, command) => ({ command, passed: false, exitCode: 1, output: 'test failed', durationMs: 1 });
    const scheduler = new BridgeScheduler(store, runner, git);
    t.after(async () => {
      scheduler.shutdown();
      await new Promise((resolve) => setImmediate(resolve));
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    });
    let id: string | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const dispatched = await scheduler.dispatchAutonomousTask({
        taskId: id, cwd: repoA, prompt: `Attempt ${attempt}`, verifyCommand: 'test', resumeSession: false,
      });
      assert.equal(dispatched.status, 'started');
      id = dispatched.task!.id;
      runner.runs[attempt].finish(attempt % 2 === 0 ? { success: false, errorMessage: 'compile failed' } : {});
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scheduler.getTask(id)?.consecutiveFailures, attempt + 1);
    }
    const reloaded = new BridgeScheduler(new BridgeStore(dataDir), runner, git);
    const blocked = await reloaded.dispatchAutonomousTask({ taskId: id, prompt: 'Must not run' });
    assert.equal(blocked.status, 'blocked');
    assert.equal(runner.runs.length, 4);
    assert.equal(reloaded.getTask(id!)?.draftPrompt, 'Attempt 3');
    await scheduler.updateDraft({ taskId: id!, verifyCommand: '' });
    assert.equal(scheduler.dispatchTask(id!).status, 'started');
    runner.runs[4].finish({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.getTask(id!)?.consecutiveFailures, 0);
    assert.equal((await scheduler.dispatchAutonomousTask({ taskId: id, prompt: 'New work' })).status, 'started');
  });

  it('wakes a queued task when the hourly window expires without model polling', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { dataDir, repoA } = makeTempDirs();
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());
    t.after(async () => {
      scheduler.shutdown();
      await new Promise((resolve) => setImmediate(resolve));
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    });
    scheduler.saveSettings({ hourlyCap: 2, maxConcurrent: 1, overflowPolicy: 'queue' });
    const tasks = [];
    for (let i = 0; i < 3; i++) tasks.push(await scheduler.dispatchAutonomousTask({ cwd: repoA, prompt: `Task ${i}` }));
    assert.deepEqual(tasks.map((task) => task.status), ['started', 'queued', 'queued']);
    runner.runs[0].finish({});
    await new Promise((resolve) => setImmediate(resolve));
    runner.runs[1].finish({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.runs.length, 2);
    t.mock.timers.tick(3_600_000);
    assert.equal(runner.runs.length, 3);
    assert.equal(scheduler.getTask(tasks[2].task!.id)?.status, 'working');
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

  it('populates limitInfo on quota failure, persists across reload, and clears when re-dispatched', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    t.after(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());

    const res = await scheduler.dispatchAutonomousTask({
      title: 'Quota test task',
      cwd: repoA,
      prompt: 'Run work',
      sandbox: 'read-only',
    });
    assert.equal(res.status, 'started');
    const taskId = res.task!.id;

    runner.runs[0].finish({
      success: false,
      exitCode: 1,
      errorMessage: 'You’ve hit your usage limit. Upgrade to Pro or try again in 35 minutes.',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const failed = scheduler.getTask(taskId)!;
    assert.equal(failed.status, 'failed');
    assert.ok(failed.limitInfo);
    assert.equal(failed.limitInfo.kind, 'usage_limit');
    assert.equal(failed.limitInfo.retryAfterSource, 'message');
    assert.ok(failed.limitInfo.retryAfterIso);

    const reloaded = new BridgeStore(dataDir);
    assert.deepEqual(reloaded.getTask(taskId)?.limitInfo, failed.limitInfo);

    // Explicit manual continue from panel clears prior limitInfo on completion
    const resumed = scheduler.dispatchTask(taskId, { continueOnly: true });
    assert.equal(resumed.ok, true);
    assert.equal(scheduler.getTask(taskId)?.limitInfo, null);
    runner.runs[1].finish({ lastMessage: 'completed after reset' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const done = scheduler.getTask(taskId)!;
    assert.equal(done.status, 'done');
    assert.equal(done.limitInfo, null);
  });

  it('attributes rate limits source and respects observeLocalQuota toggle across reload', async (t) => {
    const { dataDir, repoA } = makeTempDirs();
    const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-sched-'));
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmpCodexHome;
    t.after(() => {
      if (prevCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = prevCodexHome;
      }
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    });

    const extSid = '01a25003-ef83-7242-8408-3411c7ab1f10';
    const bridgeSid = '01a25003-ef83-7242-8408-3411c7ab1f20';
    const dayDir = path.join(tmpCodexHome, 'sessions', '2026', '12', '07');
    fs.mkdirSync(dayDir, { recursive: true });
    function writeQuota(sessionId: string, capturedAt: string, originator: string, source: string) {
      fs.writeFileSync(
        path.join(dayDir, `rollout-2026-12-07T18-10-00-${sessionId}.jsonl`),
        [
          JSON.stringify({
            timestamp: capturedAt,
            type: 'session_meta',
            payload: { id: sessionId, originator, source },
          }),
          JSON.stringify({
            timestamp: capturedAt,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              rate_limits: {
                limit_id: 'codex',
                plan_type: 'plus',
                primary: { used_percent: 15, window_minutes: 300, resets_at: 1796656773 },
                secondary: { used_percent: 42, window_minutes: 10080, resets_at: 1796889526 },
              },
            },
          }),
        ].join('\n'),
        'utf8',
      );
    }
    writeQuota(extSid, '2026-12-07T10:11:00.000Z', 'Codex Desktop', 'vscode');

    fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}', 'utf8');
    const store = new BridgeStore(dataDir);
    const runner = new ControllableRunner();
    const scheduler = new BridgeScheduler(store, runner, new FakeGitHelper());

    assert.equal(scheduler.getSnapshot().settings.observeLocalQuota, false);
    assert.equal(await scheduler.refreshLatestRateLimits(false, tmpCodexHome), null);

    const res = await scheduler.dispatchAutonomousTask({
      title: 'Bridge owned session',
      cwd: repoA,
      prompt: 'Do work',
      sandbox: 'read-only',
    });
    assert.equal(res.status, 'started');
    assert.ok(res.task);
    writeQuota(bridgeSid, '2026-12-07T10:21:00.000Z', 'codex_exec', 'exec');
    runner.runs[0].finish({ sessionId: bridgeSid, lastMessage: 'ok' });
    await scheduler.waitForTasks([res.task.id], { timeoutMs: 2000 });

    const bridgeQuota = scheduler.getSnapshot().codexRateLimits;
    assert.equal(bridgeQuota?.sourceKind, 'bridge');
    assert.equal(bridgeQuota.sourceTaskId, res.task.id);
    assert.equal(bridgeQuota.sourceTaskTitle, 'Bridge owned session');
    assert.deepEqual(scheduler.getPanelState({}).delta?.codexRateLimits, bridgeQuota);
    scheduler.saveSettings({ observeLocalQuota: true });
    scheduler.saveSettings({ observeLocalQuota: false });
    assert.deepEqual(scheduler.getSnapshot().codexRateLimits, bridgeQuota);

    writeQuota(extSid, '2026-12-07T10:31:00.000Z', 'Codex Desktop', 'vscode');
    assert.deepEqual(await scheduler.refreshLatestRateLimits(true, tmpCodexHome), bridgeQuota);
    const manualQuota = await scheduler.refreshLatestRateLimits(true, tmpCodexHome, { manual: true });
    assert.equal(manualQuota?.sourceKind, 'local_codex');
    assert.equal(manualQuota.sourceOriginator, 'Codex Desktop');
    assert.equal(manualQuota.sourceClient, 'vscode');
    assert.deepEqual(scheduler.getSnapshot().codexRateLimits, manualQuota);
    assert.deepEqual(await scheduler.refreshLatestRateLimits(false, tmpCodexHome), manualQuota);

    scheduler.saveSettings({ observeLocalQuota: true });
    assert.equal(new BridgeStore(dataDir).getSettings().observeLocalQuota, true);
    writeQuota(extSid, '2026-12-07T10:41:00.000Z', 'Codex Desktop', 'vscode');
    const pendingScan = scheduler.refreshLatestRateLimits(false, tmpCodexHome);
    scheduler.saveSettings({ observeLocalQuota: false });
    assert.equal(scheduler.getSnapshot().codexRateLimits, null);
    scheduler.saveSettings({ observeLocalQuota: true });
    assert.equal(await pendingScan, null);

    const automaticQuota = await scheduler.refreshLatestRateLimits(false, tmpCodexHome);
    assert.equal(automaticQuota?.capturedAt, '2026-12-07T10:41:00.000Z');
    writeQuota(extSid, '2026-12-07T10:51:00.000Z', 'Codex Desktop', 'vscode');
    const refreshedQuota = await scheduler.refreshLatestRateLimits(false, tmpCodexHome, { manual: true });
    assert.equal(refreshedQuota?.capturedAt, '2026-12-07T10:51:00.000Z');

    scheduler.saveSettings({ observeLocalQuota: false });
    assert.equal(new BridgeStore(dataDir).getSettings().observeLocalQuota, false);
    assert.equal(scheduler.getSnapshot().codexRateLimits, null);
    assert.equal(await scheduler.refreshLatestRateLimits(true, tmpCodexHome), null);
  });
});
