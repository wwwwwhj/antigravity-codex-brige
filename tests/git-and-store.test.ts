import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { cleanupOrphanCodexPid, getProcessIdentity, getProcessIdentityAsync, sameProcessIdentity, LocalGitHelper } from '../src/server/git-utils.ts';
import { BridgeStore, writeJsonAtomic } from '../src/server/store.ts';

it('defaults and normalizes the conversation context limit on load and save', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-context-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = 'conversationSessionContextLimitPercent';
  assert.equal(new BridgeStore(dir).getSettings()[key], 80);
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ conversationSessionReuse: true }), 'utf8');
  const store = new BridgeStore(dir);
  assert.equal(store.getSettings()[key], 80);
  for (const [value, expected] of [[0, 0], [-1, 0], [120, 100], [74.6, 75], ['90', 80], [NaN, 80], [Infinity, 80]] as const) {
    fs.writeFileSync(settingsPath, JSON.stringify({ [key]: value }), 'utf8');
    assert.equal(new BridgeStore(dir).getSettings()[key], expected);
    assert.equal(store.saveSettings({ [key]: value as number })[key], expected);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))[key], expected);
  }
});

for (const [scenario, expectedStartTime, name, alive, terminated, launcher] of [
  ['matching Codex identity', '12345', 'codex.exe', true, true],
  ['PID reused by another Codex session', '67890', 'codex.exe', true, false],
  ['legacy record without a start time', null, 'codex.exe', true, false],
  ['different executable name', '12345', 'node.exe', true, false],
  ['matching node wrapper', '12345', 'node', true, true, 'node'],
  ['matching cmd wrapper', '12345', 'cmd', true, true, 'cmd'],
  ['wrapper PID reused', '67890', 'node', true, false, 'node'],
  ['wrong wrapper', '12345', 'cmd', true, false, 'node'],
  ['exited process', '12345', 'codex.exe', false, false],
] as const) {
  it(`only terminates a verified orphan process tree: ${scenario}`, () => {
    const pid = 1234;
    const calls: unknown[] = [];
    const result = cleanupOrphanCodexPid(pid, expectedStartTime, launcher, {
      isPidAlive: (actualPid) => {
        assert.ok(expectedStartTime);
        assert.equal(actualPid, pid);
        return alive;
      },
      getProcessIdentity: (actualPid) => {
        assert.ok(expectedStartTime && alive);
        assert.equal(actualPid, pid);
        return { name, startTime: '12345' };
      },
      terminateProcessTree: (...args) => calls.push(args),
    });
    assert.equal(result, terminated);
    assert.deepEqual(calls, terminated ? [[pid, { force: true }]] : []);
  });
}

it('permits escalation only for the same live process identity', () => {
  const original = { name: 'codex', startTime: '123' };
  assert.equal(sameProcessIdentity(original, { ...original }), true);
  assert.equal(sameProcessIdentity(original, { ...original, startTime: '456' }), false);
  assert.equal(sameProcessIdentity(original, { ...original, name: 'other' }), false);
  assert.equal(sameProcessIdentity(original, null), false);
});

it('reads the same identity synchronously and asynchronously for the current process', async () => {
  const identity = getProcessIdentity(process.pid);
  assert.ok(identity);
  assert.ok(identity.name.trim());
  assert.ok(identity.startTime.trim());
  assert.deepEqual(await getProcessIdentityAsync(process.pid), identity);
});

it('keeps both the setup and final error of verbose host verification within its budget', async () => {
  const command = `"${process.execPath}" -e "console.log('setup' + 'x'.repeat(18000)); console.error('最后的错误'); process.exitCode = 1"`;
  const result = await new LocalGitHelper().runVerifyCommand(process.cwd(), command, 10_000);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.startsWith('setup'));
  assert.match(result.output, /\[truncated\]/);
  assert.ok(result.output.endsWith('最后的错误'));
  assert.ok(result.output.length <= 8000);
});

it('reviews literal Unicode paths and renames from a repository subdirectory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-diff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const subdir = path.join(root, 'src');
  fs.mkdirSync(subdir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const tracked = 'src/[中文] #%.txt';
  const oldPath = 'src/旧名.txt';
  const renamed = 'src/新名 #%.txt';
  const untracked = process.platform === 'win32' ? 'src/新文件.txt' : 'src/新\t文件 -> 草稿.txt';
  git('init', '--quiet');
  git('config', 'core.quotepath', 'true');
  git('config', 'core.autocrlf', 'false');
  git('config', 'diff.renames', 'true');
  fs.writeFileSync(path.join(root, tracked), 'before\n');
  fs.writeFileSync(path.join(root, oldPath), 'original line\n'.repeat(10));
  git('add', '--all');
  git('-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  fs.writeFileSync(path.join(root, tracked), 'after\n');
  git('mv', '--', oldPath, renamed);
  fs.appendFileSync(path.join(root, renamed), 'added after rename\n');
  fs.writeFileSync(path.join(root, untracked), 'untracked preview');
  fs.writeFileSync(path.join(root, 'large.bin'), Buffer.alloc(65_537, 65));
  fs.writeFileSync(path.join(root, 'small.bin'), Buffer.from([65, 0, 66]));

  const files = await new LocalGitHelper().collectDiffs(subdir);
  const byPath = new Map(files.map((file) => [file.path, file]));
  assert.deepEqual([...byPath.keys()].sort(), [tracked, renamed, untracked, 'large.bin', 'small.bin'].sort());
  assert.match(byPath.get('large.bin')!.diff, /large file: 65537 bytes/);
  assert.match(byPath.get('small.bin')!.diff, /binary file: 3 bytes/);
  for (const file of files) assert.equal(file.absPath, path.join(root, file.path));
  const modified = byPath.get(tracked)!;
  assert.deepEqual([modified.additions, modified.deletions], [1, 1]);
  assert.match(modified.diff, /\+after/);
  const moved = byPath.get(renamed)!;
  assert.deepEqual([moved.status, moved.additions, moved.deletions], ['RM', 1, 0]);
  assert.match(moved.diff, /rename from/);
  assert.match(moved.diff, /\+added after rename/);
  assert.match(byPath.get(untracked)!.diff, /\+untracked preview/);
  fs.writeFileSync(path.join(root, tracked), 'x'.repeat(4 * 1024 * 1024));
  const oversized = (await new LocalGitHelper().collectDiffs(subdir)).find(file => file.path === tracked);
  assert.match(oversized!.diff, /exceeds 4 MiB/);
});

it('keeps the first 40 diff previews and statistics when the path lists exceed 4 MiB', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-large-diff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: root, input, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024,
  });
  const commit = (...args: string[]) => git([
    '-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', ...args,
  ]);
  git(['init', '--quiet']);
  git(['config', 'core.longpaths', 'true']);
  commit('--allow-empty', '-qm', 'base');
  const base = git(['rev-parse', 'HEAD']).toString('utf8').trim();
  const contents = 'first line\nsecond line\n';
  const blob = git(['hash-object', '-w', '--stdin'], contents).toString('utf8').trim();
  const dir = `src with spaces/${'folder'.repeat(12)}`;
  const prefix = '[id] 汉';
  const names = Array.from({ length: 18_000 }, (_, i) => `${dir}/${String(i).padStart(5, '0')} ${prefix}${'x'.repeat(170)}.txt`);
  const selected = names.slice(0, 40);
  git(['update-index', '-z', '--index-info'], names.map(file => `100644 ${blob}\t${file}\0`).join(''));
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of selected) fs.writeFileSync(path.join(root, file), contents, 'utf8');
  const helper = new LocalGitHelper();
  const assertPreviews = (files: Awaited<ReturnType<LocalGitHelper['collectDiffs']>>) => {
    assert.deepEqual(files.map(file => file.path), selected);
    for (const file of files) {
      assert.deepEqual([file.status, file.additions, file.deletions], ['A', 2, 0]);
      assert.match(file.diff, /\+second line/);
    }
  };
  assert.ok(git(['status', '--porcelain=v1', '-z', '-uall']).length > 4 * 1024 * 1024);
  assertPreviews(await helper.collectDiffs(root));
  commit('-qm', 'large indexed change');
  assert.ok(git(['diff', '--name-status', '--no-renames', '-z', base, 'HEAD']).length > 4 * 1024 * 1024);
  assertPreviews(await helper.collectDiffs(root, base));
});

it('preserves persisted files when startup encounters corrupt JSON', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tasks = path.join(dir, 'tasks.json');
  const hourly = path.join(dir, 'hourly.json');
  const templates = path.join(dir, 'templates.json');
  const expiredCounter = '{"windowStartIso":"2000-01-01T00:00:00Z","count":4}';
  fs.writeFileSync(hourly, expiredCounter);
  fs.writeFileSync(tasks, '[{"id":"unfinished"');
  assert.throws(() => new BridgeStore(dir), /tasks\.json \(invalid JSON\)/);
  assert.equal(fs.readFileSync(tasks, 'utf8'), '[{"id":"unfinished"');
  assert.equal(fs.readFileSync(hourly, 'utf8'), expiredCounter);
  assert.equal(fs.existsSync(templates), false);

  fs.writeFileSync(tasks, '[]');
  fs.writeFileSync(templates, '{"incomplete":');
  assert.throws(() => new BridgeStore(dir), /templates\.json \(invalid JSON\)/);
  assert.equal(fs.readFileSync(templates, 'utf8'), '{"incomplete":');
});

it('retries writeJsonAtomic with backoff on transient Windows lock errors and cleans up on exhaustion', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'tasks.json');

  const delays: number[] = [];
  let attempts = 0;
  const codes = ['EPERM', 'EBUSY', 'EACCES'] as const;
  writeJsonAtomic(target, [{ id: 'ok' }], {
    renameSync: (from, to) => {
      if (attempts < codes.length) {
        const err = Object.assign(new Error(`locked ${codes[attempts]}`), { code: codes[attempts] });
        attempts += 1;
        throw err;
      }
      attempts += 1;
      fs.renameSync(from, to);
    },
    sleepMs: (ms) => delays.push(ms),
  });
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [15, 30, 50]);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), [{ id: 'ok' }]);

  const failDelays: number[] = [];
  assert.throws(
    () =>
      writeJsonAtomic(target, [{ id: 'fail' }], {
        renameSync: () => {
          throw Object.assign(new Error('permanently locked'), { code: 'EPERM' });
        },
        sleepMs: (ms) => failDelays.push(ms),
      }),
    /permanently locked/,
  );
  assert.equal(failDelays.length, 7);
  assert.deepEqual(fs.readdirSync(dir), ['tasks.json']);
});

it('adds role presets once and respects subsequent removal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-roles-'));
  try {
    const custom = { id: 'custom', name: 'Custom', templates: [] };
    fs.writeFileSync(path.join(dir, 'templates.json'), JSON.stringify([custom]));
    const store = new BridgeStore(dir);
    const [roles, preserved] = store.getSuites();
    assert.deepEqual(preserved, custom);
    assert.deepEqual(roles.templates.map(t => [t.id, t.sandbox]), [
      ['codex-execute', 'workspace-write'],
      ['codex-review', 'read-only'],
    ]);
    store.saveSuites([custom]);
    assert.deepEqual(new BridgeStore(dir).getSuites(), [custom]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
