import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import type { AgentRunner, RunnerExecutionResult } from '../src/server/codex-runner.ts';
import { acquireDataDirLock, resolveDataDir } from '../src/server/data-dir-lock.ts';
import { formatDoctorReport, runDoctorReport } from '../src/server/doctor.ts';
import { LocalGitHelper } from '../src/server/git-utils.ts';
import { BridgeScheduler } from '../src/server/scheduler.ts';
import { BridgeStore } from '../src/server/store.ts';
import type { DoctorReport } from '../src/shared/types.ts';

function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-doctor-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('uses the server default data directory in a standalone diagnostic', async t => {
  const previous = [process.env.CODEX_BRIDGE_DATA_DIR, process.env.PLUGIN_DATA];
  delete process.env.CODEX_BRIDGE_DATA_DIR;
  delete process.env.PLUGIN_DATA;
  try {
    const expected = path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'codex-bridge');
    assert.equal(resolveDataDir(), expected);
    const report = await runDoctorReport({ customCodexPath: tempDir(t) });
    assert.equal(report.checks.find(check => check.id === 'dataDir')?.detail, expected);
    assert.equal(report.checks.find(check => check.id === 'codex')?.status, 'fail');
  } finally {
    for (const [i, key] of ['CODEX_BRIDGE_DATA_DIR', 'PLUGIN_DATA'].entries()) {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }
  }
});

it('reports Codex, a real data-dir lock, Sidecar config, and installed artifacts read-only', async (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, 'data');
  const pluginDir = path.join(dir, 'plugin');
  const configPath = path.join(dir, 'config.json');
  const dist = path.join(pluginDir, 'dist');
  fs.mkdirSync(path.join(dataDir, 'desktop-wake'), { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  for (const file of ['server.mjs', 'hook.mjs', 'completion.mjs', 'viewer.mjs', 'doctor.mjs', 'app.html']) {
    fs.writeFileSync(path.join(dist, file), '');
  }
  const config = JSON.stringify({ sidecars: { 'codex-bridge/completion': { enabled: true } }, unrelated: 'PRIVATE_CONFIG_MARKER' });
  fs.writeFileSync(configPath, config, 'utf8');
  const customCodexPath = process.execPath;
  let found = true;
  let version: string | null = 'codex-cli test';
  const runner: AgentRunner = {
    detectBinary(customPath) {
      assert.equal(customPath, customCodexPath);
      return found
        ? { found: true, path: customCodexPath, source: 'custom', version }
        : { found: false, path: null, source: 'missing', version: null };
    },
    run() { throw new Error('Doctor must not start a task'); },
  };
  const options = { dataDir, pluginDir, configPath, customCodexPath, runner };
  const statuses = (report: DoctorReport) => report.checks.map(({ id, status }) => [id, status]);
  const lock = await acquireDataDirLock(dataDir);
  try {
    const report = await runDoctorReport(options);
    assert.equal(report.ok, true);
    assert.equal(new Date(report.generatedAt).toISOString(), report.generatedAt);
    assert.deepEqual(statuses(report), [
      ['node', 'ok'], ['codex', 'ok'], ['git', report.checks[2].status],
      ['dataDir', 'warn'], ['sidecar', 'ok'], ['plugin', 'ok'],
    ]);
    assert.ok(['ok', 'warn'].includes(report.checks[2].status));
    const text = formatDoctorReport(report);
    assert.match(text, /\[通过\] Codex CLI：codex-cli test\n  来源: custom\n  路径: /);
    assert.match(text, /\[警告\] 数据目录：.*持有数据目录锁/);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_CONFIG_MARKER/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), config);
    assert.deepEqual(fs.readdirSync(dataDir), ['desktop-wake']);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'desktop-wake')), []);
  } finally {
    lock.release();
  }

  version = process.version;
  assert.equal((await runDoctorReport(options)).checks.find(c => c.id === 'codex')?.status, 'fail');
  version = null;
  assert.equal((await runDoctorReport(options)).checks.find(c => c.id === 'codex')?.status, 'fail');
  found = false;
  fs.rmSync(path.join(dist, 'doctor.mjs'));
  fs.writeFileSync(configPath, '{"sidecars":{"codex-bridge/completion":{"enabled":false}}}', 'utf8');
  const report = await runDoctorReport(options);
  assert.equal(report.ok, false);
  assert.deepEqual(statuses(report).filter(([id]) => id !== 'git'), [
    ['node', 'ok'], ['codex', 'fail'], ['dataDir', 'ok'], ['sidecar', 'warn'], ['plugin', 'warn'],
  ]);
  const text = formatDoctorReport(report);
  assert.match(text, /\[失败\] Codex CLI：未找到 Codex CLI/);
  assert.match(text, /缺少: dist\/doctor\.mjs\n  建议：运行 npm run install-plugin/);
  const absentDir = path.join(dir, 'does-not-exist');
  const missing = await runDoctorReport({ ...options, dataDir: absentDir });
  assert.equal(missing.checks.find(check => check.id === 'dataDir')?.status, 'warn');
  assert.equal(fs.existsSync(absentDir), false);
});

it('cancels only active tasks in a named conversation', async (t) => {
  const dir = tempDir(t);
  const store = new BridgeStore(dir);
  store.saveSettings({ maxConcurrent: 1, overflowPolicy: 'queue', observeLocalQuota: false });
  let aborts = 0;
  const scheduler = new BridgeScheduler(store, {
    detectBinary: () => ({ found: true, source: 'custom', path: 'fake-codex', version: 'test' }),
    run() {
      let finish!: (result: RunnerExecutionResult) => void;
      return {
        promise: new Promise(resolve => { finish = resolve; }),
        abort() {
          aborts++;
          finish({
            success: false, aborted: true, timedOut: false, pid: null, exitCode: null, exitSignal: null,
            cleanExit: false, sessionId: null, lastMessage: '', errorMessage: 'cancelled',
          });
        },
      };
    },
  }, new LocalGitHelper());
  try {
    const draft = (conversationId: string) => scheduler.pushDraft({
      title: 'Test', prompt: 'Inspect', cwd: dir, conversationId, conversationTitle: 'Test', sandbox: 'read-only',
    });
    const working = await draft('target');
    const queued = await draft(' target ');
    const done = await draft('target');
    const failed = await draft('target');
    const other = await draft('other');
    const anonymous = await draft('manual');
    store.upsertTask({ ...done, status: 'done' });
    store.upsertTask({ ...failed, status: 'failed' });
    assert.equal(scheduler.dispatchTask(working.id).status, 'started');
    for (const task of [queued, other, anonymous]) {
      assert.equal(scheduler.dispatchTask(task.id).status, 'queued');
    }
    for (const id of ['', '  ', ' autonomous ', 'manual', 'unknown', 'UNKNOWN']) {
      assert.deepEqual(scheduler.cancelConversationTasks(id), {
        ok: false, conversationId: id.trim(), cancelledIds: [], message: '批量取消需要明确的会话 ID。',
      });
    }
    const failing = await draft('target');
    assert.equal(scheduler.dispatchTask(failing.id).status, 'queued');
    const rename = t.mock.method(fs, 'renameSync');
    rename.mock.mockImplementationOnce(() => { throw new Error('disk full'); });
    const result = scheduler.cancelConversationTasks(' target ');
    rename.mock.restore();
    assert.equal(store.getTask(failing.id)?.status, 'queued');
    assert.deepEqual(result.failures?.map(failure => failure.taskId), [failing.id]);
    assert.equal(scheduler.cancelTask(failing.id).ok, true);
    assert.equal(result.ok, false);
    assert.equal(result.conversationId, 'target');
    assert.deepEqual(new Set(result.cancelledIds), new Set([working.id, queued.id]));
    assert.equal(aborts, 1);
    assert.equal(store.getTask(queued.id)?.status, 'aborted');
    for (const [task, status] of [[done, 'done'], [failed, 'failed'], [other, 'queued'], [anonymous, 'queued']] as const) {
      assert.equal(store.getTask(task.id)?.status, status);
    }
    const finished = await scheduler.waitForTasks([working.id], { timeoutMs: 2_000 });
    assert.equal(finished.tasks[0]?.status, 'aborted');
    const empty = scheduler.cancelConversationTasks('target');
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.cancelledIds, []);
    assert.match(empty.message, /没有运行中或排队/);
  } finally {
    await scheduler.shutdown(true);
  }
});
