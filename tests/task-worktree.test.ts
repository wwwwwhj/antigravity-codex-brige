import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  cleanupIdleWorktreeIfClean, createTaskWorktree, integrateTaskWorktree, publishTaskWorktree,
  syncReusableWorktree, taskHead,
} from '../src/server/task-worktree.ts';

function makeRepo(t: { after: (fn: () => void) => void }) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bridge-publish-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo');
  const gitAt = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const git = (...args: string[]) => gitAt(root, ...args);
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base');
  return { root, git, gitAt };
}

it('rejects a branch switch at publication and preserves untracked or ignored target files', async t => {
  const { root, git } = makeRepo(t);
  git('branch', 'other');
  const w = await createTaskWorktree(root);
  assert.equal(path.dirname(w.dir), path.join(root, '.worktree'));
  assert.equal(git('status', '--porcelain'), '');
  writeFileSync(path.join(w.dir, 'result'), 'verified');
  const { targetHead } = await integrateTaskWorktree(w);
  const verified = await taskHead(w.dir);
  const publish = (atStart: () => void) => publishTaskWorktree(w, targetHead, verified, new AbortController().signal, atStart);
  await assert.rejects(publish(() => { git('switch', 'other'); }));
  assert.equal(git('rev-parse', 'other'), targetHead);
  assert.equal(git('rev-parse', 'main'), targetHead);
  assert.equal(existsSync(path.join(root, 'result')), false);
  git('switch', 'main');
  appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'result\n');
  await assert.rejects(publish(() => writeFileSync(path.join(root, 'result'), 'mine')));
  assert.equal(readFileSync(path.join(root, 'result'), 'utf8'), 'mine');
  assert.equal(git('rev-parse', 'main'), targetHead);
  rmSync(path.join(root, 'result'));
  await publish(() => {});
  assert.equal(git('rev-parse', 'main'), verified);
  assert.equal(git('rev-parse', 'other'), targetHead);
  assert.equal(git('status', '--porcelain'), '');
});

it('syncs the same directory to an amended target and safely skips missing or changed branches', async t => {
  const { root, git, gitAt } = makeRepo(t);
  const w = await createTaskWorktree(root);
  assert.equal(await syncReusableWorktree(w), true);
  const old = await taskHead(w.dir);
  git('commit', '--amend', '--allow-empty', '-qm', 'amended base');
  const amended = await taskHead(root);
  assert.notEqual(amended, old);
  assert.equal(await syncReusableWorktree(w), true);
  assert.equal(await taskHead(w.dir), amended);

  git('switch', '-c', 'other');
  assert.equal(await syncReusableWorktree(w), false);
  git('switch', 'main');
  const unrelated = { ...w, root: makeRepo(t).root };
  assert.equal(await syncReusableWorktree(unrelated), false);
  await cleanupIdleWorktreeIfClean(unrelated);
  assert.equal(existsSync(w.dir), true);
  gitAt(w.dir, 'switch', '--detach');
  assert.equal(await syncReusableWorktree(w), false);
  await cleanupIdleWorktreeIfClean(w);
  assert.equal(existsSync(w.dir), true);
  gitAt(w.dir, 'switch', w.branch);
  await cleanupIdleWorktreeIfClean(w);
  assert.equal(existsSync(w.dir), false);
  assert.equal(git('branch', '--list', w.branch), '');
  assert.equal(await syncReusableWorktree(w), false);
  await cleanupIdleWorktreeIfClean(w);
});

it('preserves staged, untracked and ignored local files during sync and idle cleanup', async t => {
  const { root, git, gitAt } = makeRepo(t);
  const w = await createTaskWorktree(root);
  appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'ignored-local\n');
  const staged = path.join(w.dir, 'staged');
  const untracked = path.join(w.dir, 'untracked');
  const ignored = path.join(w.dir, 'ignored-local');
  for (const file of [staged, untracked, ignored]) writeFileSync(file, 'local edits');
  gitAt(w.dir, 'add', 'staged');
  writeFileSync(path.join(root, 'ignored-local'), 'upstream');
  git('add', '-f', 'ignored-local');
  git('commit', '-qm', 'track previously ignored path');
  for (const file of [staged, untracked, ignored]) {
    assert.equal(await syncReusableWorktree(w), false);
    await cleanupIdleWorktreeIfClean(w);
    assert.equal(readFileSync(file, 'utf8'), 'local edits');
    if (file === staged) gitAt(w.dir, 'reset', '--', 'staged');
    rmSync(file);
  }
  const blob = git('rev-parse', 'HEAD:ignored-local');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: w.dir, input: `100644 ${blob} 2\tconflict\n`, stdio: 'pipe',
  });
  assert.match(gitAt(w.dir, 'ls-files', '-u'), /conflict/);
  assert.equal(await syncReusableWorktree(w), false);
  await cleanupIdleWorktreeIfClean(w);
  assert.match(gitAt(w.dir, 'ls-files', '-u'), /conflict/);
  gitAt(w.dir, 'reset', '--', 'conflict');
  assert.equal(await syncReusableWorktree(w), true);
  assert.equal(readFileSync(ignored, 'utf8'), 'upstream');
  await cleanupIdleWorktreeIfClean(w);
  assert.equal(existsSync(w.dir), false);
});
