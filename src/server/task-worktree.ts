import { execFile } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

import type { TaskWorktree } from '../shared/types.ts';

const run = promisify(execFile);
const WORKTREE_EXCLUDE = '/.worktree/bridge-*/';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' },
  });
  return stdout.trimEnd();
}

async function checkTarget(w: TaskWorktree): Promise<void> {
  const gitDir = await git(w.root, 'rev-parse', '--absolute-git-dir');
  const pendingOperation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    .some(name => existsSync(path.join(gitDir, name)));
  if (pendingOperation || await git(w.root, 'symbolic-ref', '--short', 'HEAD') !== w.target ||
      await git(w.root, 'status', '--porcelain')) {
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
    await git(root, 'check-ignore', '-q', '--', `.worktree/${path.basename(dir)}/`);
  } catch (err) {
    if ((err as { code?: number }).code !== 1) throw err;
    throw new Error('Git 未忽略任务工作树目录，请检查 .worktree 下的忽略规则。');
  }
  await git(root, 'worktree', 'add', '-b', w.branch, dir, 'refs/heads/' + w.target);
  return w;
}

export async function checkTaskWorktree(w: TaskWorktree): Promise<void> {
  if (path.resolve(await git(w.dir, 'rev-parse', '--show-toplevel')) !== path.resolve(w.dir) ||
      await git(w.dir, 'symbolic-ref', '--short', 'HEAD') !== w.branch) throw new Error('任务工作树路径或分支已改变。');
}

export async function prepareDependencies(w: TaskWorktree, signal: AbortSignal): Promise<void> {
  let dir = path.resolve(w.cwd);
  let hasPackage = false;
  while (!existsSync(path.join(dir, 'package-lock.json'))) {
    hasPackage ||= existsSync(path.join(dir, 'package.json'));
    if (dir === w.dir || path.dirname(dir) === dir) {
      if (hasPackage) throw new Error('自动离线安装需要 package-lock.json。');
      return;
    }
    dir = path.dirname(dir);
  }
  const contents = readFileSync(path.join(dir, 'package-lock.json'));
  const lock = JSON.parse(contents.toString('utf8'));
  if (!lock.packages || Object.values(lock.packages).some(entry => {
    const pkg = entry as { resolved?: string; link?: boolean };
    return pkg.resolved && !pkg.link && !/^https?:\/\//i.test(pkg.resolved);
  })) throw new Error('离线准备仅支持 npm v2/v3 锁文件和缓存的 registry 包。');
  const win = process.platform === 'win32';
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const args = ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier'];
  // Lifecycle scripts can start independent downloaders even when npm is offline.
  await run(win ? process.execPath : 'npm', win ? [npmCli, ...args] : args, { cwd: dir, signal, windowsHide: true });
  // Keep generated dependencies out of the task commit even in a repository without .gitignore.
  const modules = path.join(dir, 'node_modules');
  if (existsSync(modules) && !existsSync(path.join(modules, '.gitignore'))) {
    writeFileSync(path.join(modules, '.gitignore'), '*\n', { flag: 'wx' });
  }
}

export async function integrateTaskWorktree(w: TaskWorktree): Promise<{ targetHead: string; conflicts: string }> {
  await checkTaskWorktree(w);
  await checkTarget(w);
  if (await git(w.dir, 'ls-files', '-u')) throw new Error('工作树仍有未解决的合并冲突，请处理后再提交。');
  if (await git(w.dir, 'status', '--porcelain') || existsSync(path.resolve(w.dir, await git(w.dir, 'rev-parse', '--git-path', 'MERGE_HEAD')))) {
    await git(w.dir, 'add', '-A');
    await git(w.dir, 'commit', '-m', 'Apply Codex task changes');
  }
  const targetHead = await git(w.root, 'rev-parse', 'HEAD');
  try {
    await git(w.dir, 'merge', '--no-edit', '--no-overwrite-ignore', targetHead);
  } catch (err) {
    const conflicts = await git(w.dir, 'diff', '--name-only', '--diff-filter=U');
    if (conflicts) return { targetHead, conflicts };
    throw err;
  }
  return { targetHead, conflicts: '' };
}

async function checkLocalFiles(root: string, from: string, to: string): Promise<void> {
  // read-tree can overwrite ignored files. Include them when checking file/directory collisions.
  const additions = await git(root, 'diff', '--no-renames', '--name-only', '--diff-filter=AT', '-z', from, to);
  if (!additions) return;
  const ignoreCase = (await git(root, 'config', '--bool', '--get', 'core.ignoreCase').catch(() => 'false')) === 'true';
  const paths = (output: string) => (ignoreCase ? output.toLowerCase() : output).split('\0').filter(Boolean);
  const destinations = new Set(paths(additions));
  const ancestors = (file: string) => {
    const result: string[] = [];
    for (let pos = file.indexOf('/'); pos >= 0; pos = file.indexOf('/', pos + 1)) result.push(file.slice(0, pos));
    return result;
  };
  const directories = new Set([...destinations].flatMap(ancestors));
  for (const local of paths(await git(root, 'ls-files', '--others', '-z'))) {
    if (destinations.has(local) || directories.has(local) || ancestors(local).some(dir => destinations.has(dir))) {
      throw new Error(`本地文件与发布路径冲突：${local}`);
    }
  }
}

export async function publishTaskWorktree(w: TaskWorktree, targetHead: string, verifiedHead: string, signal: AbortSignal, onMergeStart: () => void): Promise<void> {
  await checkTaskWorktree(w);
  await checkTarget(w);
  if (await git(w.root, 'rev-parse', 'HEAD') !== targetHead || await git(w.dir, 'rev-parse', 'HEAD') !== verifiedHead ||
      await git(w.dir, 'status', '--porcelain')) throw new Error('验收期间目标或任务工作树发生变化，已保留工作树。');
  await git(w.dir, 'merge-base', '--is-ancestor', targetHead, verifiedHead);
  signal.throwIfAborted();
  onMergeStart();
  const index = path.resolve(w.root, await git(w.root, 'rev-parse', '--git-path', 'index'));
  const indexLock = index + '.lock';
  const scratch = index + '.bridge-' + randomUUID();
  // git switch also takes index.lock. Keep it until both the checkout and ref are published.
  writeFileSync(indexLock, '', { flag: 'wx' });
  try {
    if (existsSync(index)) copyFileSync(index, scratch);
    const updateCheckout = (from: string, to: string) => run('git', ['read-tree', '-u', '-m', from, to], {
      cwd: w.root, env: { ...process.env, GIT_INDEX_FILE: scratch }, windowsHide: true, timeout: 60_000,
    });
    const transaction = run('git', ['update-ref', '-m', 'Codex task fast-forward', '--stdin'], {
      cwd: w.root, windowsHide: true, encoding: 'utf8', timeout: 120_000,
    });
    const { stdin, stdout } = transaction.child;
    // Git may reject prepare (including a changed old OID) before reading another command.
    stdin!.on('error', () => {});
    void transaction.catch(() => {});
    const replies = createInterface({ input: stdout! });
    const lines = replies[Symbol.asyncIterator]();
    try {
      stdin!.write(`start\nupdate HEAD ${verifiedHead} ${targetHead}\nprepare\n`);
      for (const expected of ['start: ok', 'prepare: ok']) {
        if ((await lines.next()).value !== expected) throw new Error('Git 无法锁定发布目标。');
      }
      // Prepared update HEAD holds both HEAD and its referent; check the branch under those locks.
      await checkTarget(w);
      await checkLocalFiles(w.root, targetHead, verifiedHead);
      await git(w.root, 'update-ref', 'ORIG_HEAD', targetHead);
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
      replies.close();
      await transaction.catch(() => {});
    }
  } finally {
    rmSync(indexLock, { force: true });
    rmSync(scratch, { force: true });
  }
  if (await git(w.root, 'rev-parse', 'refs/heads/' + w.target) !== verifiedHead) throw new Error('目标分支已改变，已保留工作树。');
  if (targetHead !== verifiedHead) {
    // As with git merge, a post-merge hook cannot veto an already completed fast-forward.
    await git(w.root, 'hook', 'run', '--ignore-missing', 'post-merge', '--', '0').catch(() => {});
  }
}

export async function cleanupTaskWorktree(w: TaskWorktree): Promise<void> {
  await git(w.root, 'worktree', 'remove', w.dir);
  await git(w.root, 'branch', '-d', w.branch);
}

export function taskHead(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD');
}
