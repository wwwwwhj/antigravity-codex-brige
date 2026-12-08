import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { TaskWorktree } from '../shared/types.ts';
import { readGitNul, startStreamingGit } from './git-utils.ts';

const WORKTREE_EXCLUDE = '/.worktree/bridge-*/';
const GIT_TIMEOUT_MS = 60_000;
const MAX_CONFLICT_PATHS = 50;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const stdout = Buffer.alloc(128 * 1024);
  let bytes = 0;
  let clipped = false;
  await startStreamingGit(cwd, args, {
    timeoutMs: GIT_TIMEOUT_MS,
    onStdout(chunk) {
      const copied = chunk.copy(stdout, bytes);
      bytes += copied;
      clipped ||= copied < chunk.length;
    },
  }).done;
  if (clipped) throw new Error(`git ${args[0]} 返回的值过长。`);
  return stdout.subarray(0, bytes).toString('utf8').replace(/\r?\n$/, '');
}

function gitCommand(cwd: string, ...args: string[]) {
  return startStreamingGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS }).done;
}

async function hasGitOutput(cwd: string, ...args: string[]): Promise<boolean> {
  const { hasStdout, hasStderr } = await gitCommand(cwd, ...args);
  return hasStdout || hasStderr;
}

function hasWorktreeChanges(dir: string): Promise<boolean> {
  return hasGitOutput(dir, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal');
}

async function checkTarget(w: TaskWorktree): Promise<void> {
  const gitDir = await git(w.root, 'rev-parse', '--absolute-git-dir');
  const pendingOperation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    .some(name => existsSync(path.join(gitDir, name)));
  if (pendingOperation || await git(w.root, 'symbolic-ref', '--short', 'HEAD') !== w.target ||
      await hasWorktreeChanges(w.root)) {
    throw new Error('目标分支已切换、工作区有未提交改动或 Git 操作尚未结束。');
  }
}

export async function createTaskWorktree(cwd: string): Promise<TaskWorktree> {
  const root = path.resolve(await git(cwd, 'rev-parse', '--show-toplevel'));
  const id = randomUUID();
  const parent = path.join(root, '.worktree');
  const dir = path.join(parent, 'bridge-' + id);
  const w = {
    root, dir, branch: 'codex/bridge-' + id,
    target: await git(root, 'symbolic-ref', '--short', 'HEAD'),
    cwd: path.join(dir, await git(cwd, 'rev-parse', '--show-prefix')),
  };
  await checkTarget(w);
  const parentStat = lstatSync(parent, { throwIfNoEntry: false });
  if (parentStat && !parentStat.isDirectory()) throw new Error('项目的 .worktree 必须是普通目录。');

  // A nested worktree must stay out of the target checkout's status without editing tracked files.
  const exclude = await git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
  mkdirSync(path.dirname(exclude), { recursive: true });
  if (!existsSync(exclude) || !readFileSync(exclude, 'utf8').split(/\r?\n/).includes(WORKTREE_EXCLUDE)) {
    appendFileSync(exclude, `\n${WORKTREE_EXCLUDE}\n`, 'utf8');
  }
  try {
    await gitCommand(root, 'check-ignore', '-q', '--', `.worktree/${path.basename(dir)}/`);
  } catch (err) {
    if ((err as { code?: number }).code !== 1) throw err;
    throw new Error('Git 未忽略任务工作树目录，请检查 .worktree 下的忽略规则。');
  }
  await gitCommand(root, 'worktree', 'add', '-b', w.branch, dir, 'refs/heads/' + w.target);
  return w;
}

export async function checkTaskWorktree(w: TaskWorktree): Promise<void> {
  if (path.resolve(await git(w.dir, 'rev-parse', '--show-toplevel')) !== path.resolve(w.dir) ||
      await git(w.dir, 'symbolic-ref', '--short', 'HEAD') !== w.branch) throw new Error('任务工作树路径或分支已改变。');
}

async function isCleanWorktree(w: TaskWorktree): Promise<boolean> {
  return !(await hasWorktreeChanges(w.dir)) && !(await hasGitOutput(w.dir, 'ls-files', '-u'));
}

async function checkReusableWorktree(w: TaskWorktree): Promise<void> {
  await checkTaskWorktree(w);
  const [rootGitDir, worktreeGitDir] = await Promise.all(
    [w.root, w.dir].map(dir => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
  );
  if (path.relative(rootGitDir, worktreeGitDir)) throw new Error('工作树与目标仓库已不匹配。');
}

export async function syncReusableWorktree(w: TaskWorktree): Promise<boolean> {
  try {
    await checkReusableWorktree(w);
    if (!await isCleanWorktree(w) || await git(w.root, 'symbolic-ref', '--short', 'HEAD') !== w.target) return false;
    const targetHead = await taskHead(w.root);
    const head = await taskHead(w.dir);
    if (head !== targetHead) {
      // A hard reset can overwrite ignored files that obstruct tracked paths.
      await checkLocalFiles(w.dir, head, targetHead);
      await gitCommand(w.dir, 'reset', '--hard', targetHead);
      if (!await isCleanWorktree(w)) return false;
    }
    return existsSync(w.cwd);
  } catch {
    return false;
  }
}

export async function cleanupIdleWorktreeIfClean(w: TaskWorktree): Promise<void> {
  if (!existsSync(w.dir)) return;
  try {
    await checkReusableWorktree(w);
    // Git's default status omits ignored local files, which must survive idle cleanup.
    if (!await isCleanWorktree(w) ||
        await hasGitOutput(w.dir, 'ls-files', '--others', '--directory', '--no-empty-directory', '-z')) return;
  } catch {
    return;
  }
  await cleanupTaskWorktree(w);
}

export async function integrateTaskWorktree(w: TaskWorktree): Promise<{ targetHead: string; conflicts: string }> {
  await checkTaskWorktree(w);
  await checkTarget(w);
  if (await hasGitOutput(w.dir, 'ls-files', '-u')) throw new Error('工作树仍有未解决的合并冲突，请处理后再提交。');
  if (await hasWorktreeChanges(w.dir) || existsSync(path.resolve(w.dir, await git(w.dir, 'rev-parse', '--git-path', 'MERGE_HEAD')))) {
    await gitCommand(w.dir, 'add', '-A');
    await gitCommand(w.dir, 'commit', '--quiet', '-m', 'Apply Codex task changes');
  }
  const targetHead = await git(w.root, 'rev-parse', 'HEAD');
  try {
    await gitCommand(w.dir, 'merge', '--no-edit', '--no-stat', '--no-overwrite-ignore', targetHead);
  } catch (err) {
    const paths: string[] = [];
    let count = 0;
    await readGitNul(w.dir, ['diff', '--name-only', '--diff-filter=U', '-z', '--'], file => {
      count++;
      if (paths.length < MAX_CONFLICT_PATHS) paths.push(file);
    }, GIT_TIMEOUT_MS);
    if (count > paths.length) paths.push(`共 ${count} 个冲突路径，其余请运行 git status 查看。`);
    if (count) return { targetHead, conflicts: paths.join('\n') };
    throw err;
  }
  return { targetHead, conflicts: '' };
}

interface RemovedPath {
  mode?: string;
  children: Map<string, RemovedPath>;
}

function lstatIfPresent(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true });
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}

function findRemovedPath(parent: string, name: string, stat: BigIntStats, removed?: RemovedPath): RemovedPath | undefined {
  const exact = removed?.children.get(name);
  if (exact || !removed?.children.size || stat.ino === 0n) return exact;
  // A unique directory entry proves an alias without folding case or conflating hard links.
  const names = new Set(readdirSync(parent));
  let match: string | undefined;
  for (const sibling of names) {
    const other = lstatSync(path.join(parent, sibling), { bigint: true });
    if (other.dev !== stat.dev || other.ino !== stat.ino) continue;
    if (match !== undefined) return;
    match = sibling;
  }
  if (match === undefined) return;
  const trackedSpelling = removed.children.get(match);
  if (trackedSpelling) return trackedSpelling;
  // Git can store a precomposed name while the volume reports a decomposed directory entry.
  let alias: RemovedPath | undefined;
  for (const [oldName, old] of removed.children) {
    if (names.has(oldName)) continue;
    const other = lstatIfPresent(path.join(parent, oldName));
    if (other?.dev !== stat.dev || other.ino !== stat.ino) continue;
    if (alias) return;
    alias = old;
  }
  return alias;
}

function matchesRemovedFile(stat: BigIntStats, old: RemovedPath | undefined, fakeSymlinks: boolean): boolean {
  if (old?.mode === '120000') return stat.isSymbolicLink() || (fakeSymlinks && stat.isFile());
  return old?.mode?.startsWith('100') === true && stat.isFile();
}

function localFileConflict(file: string): never {
  throw new Error(`本地文件与发布路径冲突：${file}`);
}

function checkReplacedDirectory(dir: string, old: RemovedPath | undefined, fakeSymlinks: boolean): void {
  if (!old?.children.size) localFileConflict(dir);
  const names = readdirSync(dir);
  if (!names.length) localFileConflict(dir);
  for (const name of names) {
    const child = path.join(dir, name);
    const stat = lstatSync(child, { bigint: true });
    const tracked = findRemovedPath(dir, name, stat, old);
    if (stat.isDirectory()) checkReplacedDirectory(child, tracked, fakeSymlinks);
    else if (!matchesRemovedFile(stat, tracked, fakeSymlinks)) localFileConflict(child);
  }
}

async function checkLocalFiles(root: string, from: string, to: string): Promise<void> {
  // Inspect only paths Git can replace, including ignored files a hard reset can overwrite.
  const destinations: string[][] = [];
  const removed: RemovedPath = { children: new Map() };
  let change: { oldMode: string; newMode: string } | undefined;
  let removedSymlink = false;
  await readGitNul(root, ['diff', '--raw', '--no-renames', '--diff-filter=ADT', '-z', from, to, '--'], field => {
    if (!change) {
      const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([ADT])$/.exec(field);
      if (!match) throw new Error('Git 返回了无效的路径变更记录。');
      const [, oldMode, newMode, status] = match;
      if ((status === 'A') !== (oldMode === '000000') || (status === 'D') !== (newMode === '000000')) {
        throw new Error('Git 返回了无效的路径变更类型。');
      }
      change = { oldMode, newMode };
      return;
    }
    const parts = field.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || (process.platform === 'win32' && /[\\:]/.test(part)))) {
      throw new Error(`Git 返回了无效的工作树路径：${field}`);
    }
    if (change.newMode !== '000000') destinations.push(parts);
    if (change.oldMode !== '000000') {
      let node = removed;
      for (const part of parts) {
        let child = node.children.get(part);
        if (!child) {
          child = { children: new Map() };
          node.children.set(part, child);
        }
        node = child;
      }
      node.mode = change.oldMode;
      removedSymlink ||= change.oldMode === '120000';
    }
    change = undefined;
  }, GIT_TIMEOUT_MS);
  if (change) throw new Error('Git 路径变更记录不完整。');
  if (!destinations.length) return;
  const fakeSymlinks = removedSymlink && await git(root, 'config', '--type=bool', '--default=true', 'core.symlinks') === 'false';
  for (const parts of destinations) {
    let parent = root;
    let old: RemovedPath | undefined = removed;
    for (const [i, name] of parts.entries()) {
      const file = path.join(parent, name);
      const stat = lstatIfPresent(file);
      if (!stat) break;
      old = findRemovedPath(parent, name, stat, old);
      if (!stat.isDirectory()) {
        if (!matchesRemovedFile(stat, old, fakeSymlinks)) localFileConflict(file);
        // A tracked ancestor being removed can be a link. Never descend through it.
        break;
      }
      if (i === parts.length - 1) checkReplacedDirectory(file, old, fakeSymlinks);
      parent = file;
    }
  }
}

export async function publishTaskWorktree(w: TaskWorktree, targetHead: string, verifiedHead: string, signal: AbortSignal, onMergeStart: () => void): Promise<void> {
  await checkTaskWorktree(w);
  await checkTarget(w);
  if (await git(w.root, 'rev-parse', 'HEAD') !== targetHead || await git(w.dir, 'rev-parse', 'HEAD') !== verifiedHead ||
      await hasWorktreeChanges(w.dir)) throw new Error('验收期间目标或任务工作树发生变化，已保留工作树。');
  await gitCommand(w.dir, 'merge-base', '--is-ancestor', targetHead, verifiedHead);
  signal.throwIfAborted();
  onMergeStart();
  const index = path.resolve(w.root, await git(w.root, 'rev-parse', '--git-path', 'index'));
  const indexLock = index + '.lock';
  const scratch = index + '.bridge-' + randomUUID();
  // git switch also takes index.lock. Keep it until both the checkout and ref are published.
  writeFileSync(indexLock, '', { flag: 'wx' });
  try {
    if (existsSync(index)) copyFileSync(index, scratch);
    const updateCheckout = (from: string, to: string) => startStreamingGit(w.root, ['read-tree', '-u', '-m', from, to], {
      env: { GIT_INDEX_FILE: scratch }, timeoutMs: GIT_TIMEOUT_MS,
    }).done;
    const expected = Buffer.from('start: ok\nprepare: ok\n');
    let acknowledged = 0;
    let acknowledge!: () => void;
    let rejectAcknowledgment!: (error: Error) => void;
    const prepared = new Promise<void>((resolve, reject) => {
      acknowledge = resolve;
      rejectAcknowledgment = reject;
    });
    const { child: { stdin }, done: transaction } = startStreamingGit(w.root, ['update-ref', '-m', 'Codex task fast-forward', '--stdin'], {
      stdin: true, timeoutMs: 120_000,
      onStdout(chunk) {
        if (acknowledged === expected.length) return;
        for (const byte of chunk) {
          if (byte === 13) continue;
          if (byte !== expected[acknowledged++]) {
            rejectAcknowledgment(new Error('Git 无法锁定发布目标。'));
            return;
          }
          if (acknowledged === expected.length) {
            acknowledge();
            return;
          }
        }
      },
    });
    // Git may reject prepare (including a changed old OID) before reading another command.
    stdin!.on('error', () => {});
    try {
      stdin!.write(`start\nupdate HEAD ${verifiedHead} ${targetHead}\nprepare\n`);
      await Promise.race([prepared, transaction.then(() => { throw new Error('Git 无法锁定发布目标。'); })]);
      // Prepared update HEAD holds both HEAD and its referent; check the branch under those locks.
      await checkTarget(w);
      await checkLocalFiles(w.root, targetHead, verifiedHead);
      await gitCommand(w.root, 'update-ref', 'ORIG_HEAD', targetHead);
      await updateCheckout(targetHead, verifiedHead);
      try {
        renameSync(scratch, index);
      } catch (err) {
        await updateCheckout(verifiedHead, targetHead);
        throw err;
      }
      try {
        stdin!.end('commit\n');
        await transaction;
      } catch (err) {
        if (await git(w.root, 'rev-parse', 'refs/heads/' + w.target) !== verifiedHead) {
          copyFileSync(index, scratch);
          await updateCheckout(verifiedHead, targetHead);
          renameSync(scratch, index);
          throw err;
        }
      }
    } finally {
      stdin!.end();
      await transaction.catch(() => {});
    }
  } finally {
    rmSync(indexLock, { force: true });
    rmSync(scratch, { force: true });
  }
  if (await git(w.root, 'rev-parse', 'refs/heads/' + w.target) !== verifiedHead) throw new Error('目标分支已改变，已保留工作树。');
  if (targetHead !== verifiedHead) {
    // As with git merge, a post-merge hook cannot veto an already completed fast-forward.
    await gitCommand(w.root, 'hook', 'run', '--ignore-missing', 'post-merge', '--', '0').catch(() => {});
  }
}

export async function cleanupTaskWorktree(w: TaskWorktree): Promise<void> {
  await gitCommand(w.root, 'worktree', 'remove', w.dir);
  await gitCommand(w.root, 'branch', '-d', w.branch);
}

export function taskHead(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD');
}
