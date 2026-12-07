import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';

import type { TaskWorktree } from '../shared/types.ts';

const run = promisify(execFile);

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
  const dir = path.join(path.dirname(root), path.basename(root) + '-bridge-' + id);
  const w = {
    root, dir, branch: 'codex/bridge-' + id,
    target: await git(root, 'symbolic-ref', '--short', 'HEAD'),
    cwd: path.join(dir, await git(cwd, 'rev-parse', '--show-prefix')),
  };
  await checkTarget(w);
  await git(root, 'worktree', 'add', '-b', w.branch, dir, 'refs/heads/' + w.target);
  return w;
}

export async function checkTaskWorktree(w: TaskWorktree): Promise<void> {
  if (path.resolve(await git(w.dir, 'rev-parse', '--show-toplevel')) !== path.resolve(w.dir) ||
      await git(w.dir, 'symbolic-ref', '--short', 'HEAD') !== w.branch) throw new Error('任务工作树路径或分支已改变。');
}

export async function prepareDependencies(w: TaskWorktree, signal: AbortSignal, previous?: string): Promise<string | undefined> {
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
  const fingerprint = createHash('sha256').update(dir).update(contents)
    .update(readFileSync(path.join(dir, 'package.json'))).digest('hex');
  if (fingerprint === previous) return previous;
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
  return fingerprint;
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

export async function publishTaskWorktree(w: TaskWorktree, targetHead: string, verifiedHead: string, signal: AbortSignal): Promise<void> {
  await checkTaskWorktree(w);
  await checkTarget(w);
  if (await git(w.root, 'rev-parse', 'HEAD') !== targetHead || await git(w.dir, 'rev-parse', 'HEAD') !== verifiedHead ||
      await git(w.dir, 'status', '--porcelain')) throw new Error('验收期间目标或任务工作树发生变化，已保留工作树。');
  await git(w.dir, 'merge-base', '--is-ancestor', targetHead, verifiedHead);
  signal.throwIfAborted();
  await git(w.root, 'merge', '--ff-only', '--no-overwrite-ignore', verifiedHead);
  if (await git(w.root, 'rev-parse', 'HEAD') !== verifiedHead) throw new Error('目标分支已改变，已保留工作树。');
  await git(w.root, 'worktree', 'remove', w.dir);
  await git(w.root, 'branch', '-d', w.branch);
}

export function taskHead(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD');
}
