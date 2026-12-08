import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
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
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.longpaths', 'true');
  git('commit', '--allow-empty', '-qm', 'base');
  return { tmp, root, git, gitAt };
}

function put(dir: string, file: string, contents = 'local edits') {
  const full = path.join(dir, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, contents, 'utf8');
}

function indexSnapshot(gitAt: ReturnType<typeof makeRepo>['gitAt'], dir: string) {
  const index = path.resolve(dir, gitAt(dir, 'rev-parse', '--git-path', 'index'));
  return { head: gitAt(dir, 'rev-parse', 'HEAD'), index: existsSync(index) ? readFileSync(index) : null };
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

it('publishes past a megabyte of ignored paths and of checkout-hook output', async t => {
  const { tmp, root, git, gitAt } = makeRepo(t);
  const w = await createTaskWorktree(root);
  appendFileSync(path.join(root, '.git', 'info', 'exclude'), '/ignored/\n', 'utf8');
  const ignored = `ignored/${'长'.repeat(68)}`;
  mkdirSync(path.join(root, ignored), { recursive: true });
  for (let i = 0; i < 5200; i++) writeFileSync(path.join(root, ignored, `${i}.txt`), '');
  const oldOutput = execFileSync('git', ['ls-files', '--others', '-z'], {
    cwd: root, stdio: 'pipe', maxBuffer: 4 * 1024 * 1024,
  });
  assert.ok(oldOutput.length > 1024 * 1024);
  put(w.dir, 'result', 'verified\n');
  const { targetHead } = await integrateTaskWorktree(w);
  const verified = await taskHead(w.dir);

  const marker = path.join(tmp, 'checkout-index');
  const hook = path.join(root, '.git', 'hooks', 'post-index-change');
  const script = [
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.GIT_INDEX_FILE || '')`,
    `process.stdout.write('o'.repeat(1_100_000))`,
    `process.stderr.write('e'.repeat(1_100_000))`,
  ].join('; ');
  writeFileSync(hook, `#!/bin/sh\n"${process.execPath.replaceAll('\\', '/')}" -e "${script.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"\n`, 'utf8');
  chmodSync(hook, 0o755);
  await publishTaskWorktree(w, targetHead, verified, new AbortController().signal, () => {});
  assert.match(readFileSync(marker, 'utf8'), /\.bridge-/);
  rmSync(hook);
  assert.equal(await taskHead(root), verified);
  assert.equal(git('write-tree'), gitAt(w.dir, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(readFileSync(path.join(root, 'result'), 'utf8'), 'verified\n');
  assert.equal(readdirSync(path.join(root, ignored)).length, 5200);
});

it('preserves local path collisions on publish and reset, and allows tracked file and directory swaps', async t => {
  const { tmp, root, git, gitAt } = makeRepo(t);
  put(root, 'old-dir/old.txt', 'tracked\n');
  put(root, 'old-file', 'tracked\n');
  put(root, 'café.ts', 'tracked\n');
  git('add', '-A');
  git('commit', '-qm', 'tracked base');
  const insensitive = existsSync(path.join(root, 'CAFÉ.ts'));
  const reuse = await createTaskWorktree(root);
  const source = await createTaskWorktree(root);
  appendFileSync(path.join(root, '.git', 'info', 'exclude'),
    '/file\n/FILE\n/ancestor\n/old-dir/extra*\n/CAFÉ.ts\n', 'utf8');
  const oldDir = path.join(source.dir, 'old-dir');
  rmSync(path.join(oldDir, 'old.txt'));
  rmSync(oldDir, { recursive: true });
  rmSync(path.join(source.dir, 'old-file'));
  put(source.dir, 'old-dir', 'now file\n');
  put(source.dir, 'old-file/new.txt', 'now directory\n');
  put(source.dir, 'file', 'verified file\n');
  put(source.dir, 'plain', 'verified file\n');
  put(source.dir, 'ancestor/new.txt', 'verified child\n');
  gitAt(source.dir, 'add', '-f', 'file', 'ancestor');
  gitAt(source.dir, 'mv', '-f', '--', 'café.ts', 'CAFÉ.ts');
  const { targetHead } = await integrateTaskWorktree(source);
  const verified = await taskHead(source.dir);
  const outside = path.join(tmp, 'outside');
  mkdirSync(outside);
  put(outside, 'new.txt', 'external contents');
  const scenarios = [
    { name: 'untracked file', file: 'plain', untracked: true, make: (file: string) => writeFileSync(file, 'local') },
    { name: 'local file', file: 'file', make: (file: string) => writeFileSync(file, 'local') },
    { name: 'hard link', file: 'file', make: (file: string, dir: string) => linkSync(path.join(dir, 'café.ts'), file) },
    { name: 'local link', file: 'file', make: (file: string) => symlinkSync(outside, file, 'junction') },
    { name: 'local empty directory', file: 'file', make: (file: string) => mkdirSync(file) },
    { name: 'local nonempty directory', file: 'file', make: (file: string) => put(file, 'kept.txt') },
    { name: 'ancestor file', file: 'ancestor', make: (file: string) => writeFileSync(file, 'local') },
    { name: 'ancestor link', file: 'ancestor', make: (file: string) => symlinkSync(outside, file, 'junction') },
    { name: 'dangling ancestor link', file: 'ancestor', make: (file: string) => symlinkSync(path.join(outside, 'missing'), file, 'junction') },
    { name: 'extra file in replaced directory', file: 'old-dir/extra.txt', make: (file: string) => writeFileSync(file, 'local') },
    { name: 'extra empty directory in replaced directory', file: 'old-dir/extra-dir', make: (file: string) => mkdirSync(file) },
    ...(insensitive ? [{
      name: 'differently cased local file', file: 'FILE', make: (file: string) => writeFileSync(file, 'local'),
    }] : [{
      name: 'independent case-variant hard link', file: 'CAFÉ.ts',
      make: (file: string, dir: string) => linkSync(path.join(dir, 'café.ts'), file),
    }]),
  ];
  const contentAt = (file: string): string | string[] => {
    const stat = lstatSync(file);
    return stat.isSymbolicLink() ? readlinkSync(file) : stat.isDirectory()
      ? readdirSync(file).map(name => `${name}:${contentAt(path.join(file, name))}`)
      : readFileSync(file, 'utf8');
  };
  for (const mode of ['publish', 'sync'] as const) {
    const dir = mode === 'publish' ? root : reuse.dir;
    const apply = () => mode === 'publish'
      ? publishTaskWorktree(source, targetHead, verified, new AbortController().signal, () => {})
      : syncReusableWorktree(reuse);
    for (const { name, file, make, untracked } of scenarios) {
      const local = path.join(dir, file);
      make(local, dir);
      const before = indexSnapshot(gitAt, dir);
      const content = contentAt(local);
      assert.equal(gitAt(dir, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'), untracked ? '?? plain' : '', `${mode}: ${name}`);
      if (mode === 'publish') await assert.rejects(apply(), untracked ? /工作区有未提交改动/ : /本地文件与发布路径冲突/, name);
      else assert.equal(await apply(), false, name);
      assert.deepEqual(indexSnapshot(gitAt, dir), before, name);
      assert.deepEqual(contentAt(local), content, name);
      assert.equal(readFileSync(path.join(outside, 'new.txt'), 'utf8'), 'external contents');
      rmSync(local, { recursive: lstatSync(local).isDirectory(), force: true });
    }
    await apply();
    assert.equal(await taskHead(dir), verified);
    assert.equal(gitAt(dir, 'write-tree'), gitAt(source.dir, 'rev-parse', 'HEAD^{tree}'));
    assert.equal(readFileSync(path.join(dir, 'old-dir'), 'utf8'), 'now file\n');
    assert.equal(readFileSync(path.join(dir, 'old-file', 'new.txt'), 'utf8'), 'now directory\n');
    assert.ok(readdirSync(dir).some(name => name.normalize('NFC') === 'CAFÉ.ts'));
  }
});

for (const native of [false, true]) {
  it(`publishes and resets Git type changes with core.symlinks=${native}`, async t => {
    const { tmp, root, git, gitAt } = makeRepo(t);
    if (native) {
      try {
        symlinkSync('target', path.join(tmp, 'symlink-probe'), 'file');
      } catch (err) {
        if (!['EACCES', 'EPERM', 'ENOTSUP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
        t.skip('native file symlinks unavailable');
        return;
      }
    }
    git('config', 'core.symlinks', String(native));
    const addLink = (dir: string, file: string) => {
      if (native) symlinkSync('target', path.join(dir, file), 'file');
      else put(dir, file, 'target');
      gitAt(dir, 'add', '--', file);
      if (!native) {
        const blob = gitAt(dir, 'hash-object', file);
        gitAt(dir, 'update-index', '--cacheinfo', `120000,${blob},${file}`);
      }
    };
    addLink(root, 'link-to-file');
    put(root, 'file-to-link', 'ordinary\n');
    git('add', 'file-to-link');
    git('commit', '-qm', 'file and git symlink');
    const reuse = await createTaskWorktree(root);
    const source = await createTaskWorktree(root);
    rmSync(path.join(source.dir, 'link-to-file'));
    put(source.dir, 'link-to-file', 'ordinary now\n');
    rmSync(path.join(source.dir, 'file-to-link'));
    addLink(source.dir, 'file-to-link');
    gitAt(source.dir, 'add', 'link-to-file');
    if (!native) {
      const blob = gitAt(source.dir, 'hash-object', 'link-to-file');
      gitAt(source.dir, 'update-index', '--cacheinfo', `100644,${blob},link-to-file`);
    }
    const { targetHead } = await integrateTaskWorktree(source);
    const verified = await taskHead(source.dir);
    await publishTaskWorktree(source, targetHead, verified, new AbortController().signal, () => {});
    assert.equal(await syncReusableWorktree(reuse), true);
    for (const dir of [root, reuse.dir]) {
      assert.match(gitAt(dir, 'ls-files', '-s'), /^120000 .*file-to-link\n100644 .*link-to-file$/m);
      const link = path.join(dir, 'file-to-link');
      assert.equal(native ? readlinkSync(link) : readFileSync(link, 'utf8'), 'target');
      assert.equal(readFileSync(path.join(dir, 'link-to-file'), 'utf8'), 'ordinary now\n');
    }
  });
}

it('publishes a literal, Unicode path batch longer than the Windows command line', async t => {
  const { root, git, gitAt } = makeRepo(t);
  const w = await createTaskWorktree(root);
  const wildcard = process.platform === 'win32' ? '' : '*';
  const paths = Array.from({ length: 520 }, (_, i) => `src/[id] ${wildcard}${'目录'.repeat(28)} ${i}.tsx`);
  assert.ok(paths.join(' ').length > 32_767);
  for (const file of paths) put(w.dir, file, 'batch\n');
  const { targetHead } = await integrateTaskWorktree(w);
  const verified = await taskHead(w.dir);
  await publishTaskWorktree(w, targetHead, verified, new AbortController().signal, () => {});
  assert.equal(await taskHead(root), verified);
  assert.equal(git('write-tree'), gitAt(w.dir, 'rev-parse', 'HEAD^{tree}'));
  assert.deepEqual(readdirSync(path.join(root, 'src')).sort(), paths.map(file => path.basename(file)).sort());
});

it('cleans only empty directories and retains ignored content, nested repositories and hidden dirty worktrees', async t => {
  const { root, git, gitAt } = makeRepo(t);
  git('config', 'status.showUntrackedFiles', 'no');
  const w = await createTaskWorktree(root);
  appendFileSync(path.join(root, '.git', 'info', 'exclude'), '/ignored/\n', 'utf8');
  const cases = ['untracked', 'ignored/file', 'embedded'];
  for (const file of cases) {
    const local = path.join(w.dir, file);
    if (file === 'embedded') {
      mkdirSync(local);
      gitAt(local, 'init', '-q');
    } else {
      put(w.dir, file);
    }
    await cleanupIdleWorktreeIfClean(w);
    assert.ok(existsSync(local), file);
    rmSync(local, { recursive: file === 'embedded', force: true });
  }

  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: 'indexed', encoding: 'utf8' }).trim();
  const items = Array.from({ length: 6000 }, (_, i) => `100644 ${blob}\t${'x'.repeat(180)}${i}\0`).join('');
  execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: w.dir, input: items, stdio: 'pipe' });
  await cleanupIdleWorktreeIfClean(w);
  assert.equal(existsSync(w.dir), true);
  assert.equal(await syncReusableWorktree(w), false);
  gitAt(w.dir, 'reset', '--hard');
  mkdirSync(path.join(w.dir, 'nested', 'empty'), { recursive: true });
  await cleanupIdleWorktreeIfClean(w);
  assert.equal(existsSync(w.dir), false);
});

it('returns a bounded repair prompt when integration has many conflicts', async t => {
  const { root, git, gitAt } = makeRepo(t);
  const files = Array.from({ length: 63 }, (_, index) => `conflict ${String(index).padStart(2, '0')}.txt`);
  for (const file of files) put(root, file, 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base files');
  const w = await createTaskWorktree(root);
  for (const file of files) {
    put(root, file, 'target\n');
    put(w.dir, file, 'task\n');
  }
  git('commit', '-qam', 'target edits');
  const { targetHead, conflicts } = await integrateTaskWorktree(w);
  assert.equal(targetHead, await taskHead(root));
  assert.deepEqual(conflicts.split('\n').slice(0, -1), files.slice(0, 50));
  assert.match(conflicts, /共 63 个冲突路径，其余请运行 git status 查看/);
  assert.equal(new Set(gitAt(w.dir, 'ls-files', '-u').split('\n').map(line => line.split('\t')[1])).size, files.length);
});
