import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createTaskWorktree, integrateTaskWorktree, publishTaskWorktree, taskHead, prepareDependencies } from '../src/server/task-worktree.ts';

it('prepares dependencies offline, skips install scripts and refuses a cache miss without a registry request', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bridge-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const registry = createServer((_req, res) => { requests++; res.writeHead(404).end(); });
  await new Promise<void>(resolve => registry.listen(0, '127.0.0.1', resolve));
  t.after(() => registry.close());
  const url = 'http://127.0.0.1:' + (registry.address() as AddressInfo).port;
  writeFileSync(path.join(dir, '.npmrc'), 'registry=' + url + '/\ncache=' + path.join(dir, 'cache').replaceAll('\\', '/') + '\n');
  const pkg = { name: 'offline-test', version: '1.0.0',
    scripts: { postinstall: "node -e \"require('fs').writeFileSync('script-ran','1')\"" } };
  const w = { root: dir, cwd: dir, dir, branch: 'test', target: 'main' };
  const signal = new AbortController().signal;
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': pkg } }));
  await prepareDependencies(w, signal);
  assert.equal(existsSync(path.join(dir, 'script-ran')), false);
  const stray = path.join(dir, 'node_modules', 'stray');
  mkdirSync(stray, { recursive: true });
  await prepareDependencies(w, signal);
  assert.equal(existsSync(stray), false);
  const changed = { ...pkg, dependencies: { 'cache-miss': '1.0.0' } };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(changed));
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': changed, 'node_modules/cache-miss': { version: '1.0.0', resolved: url + '/cache-miss.tgz' },
  } }));
  await assert.rejects(prepareDependencies(w, signal), /cache|offline/i);
  assert.equal(requests, 0);
});

it('rejects a branch switch at publication and preserves untracked or ignored target files', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bridge-publish-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base');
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
