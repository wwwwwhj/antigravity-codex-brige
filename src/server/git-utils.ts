import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DiffFileEntry, VerifyResult } from '../shared/types.ts';

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS_PER_FILE = 12_000;
const MAX_TOTAL_DIFF_CHARS = 120_000;
const MAX_FILES = 40;
const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_VERIFY_OUTPUT_CHARS = 8_000;
const MAX_GIT_DIAGNOSTIC_BYTES = 8 * 1024;
const MAX_GIT_PATH_BYTES = 256 * 1024;
const NUMSTAT_PATH_ARG_BUDGET = 16_000;

export interface RepoMeta {
  project: string;
  branch: string;
  isGitRepo: boolean;
}

export interface GitHelper {
  inspectRepoMeta(cwd: string): Promise<RepoMeta>;
  collectDiffs(cwd: string, baseCommit?: string): Promise<DiffFileEntry[]>;
  runVerifyCommand(
    cwd: string,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<VerifyResult>;
}

async function runGit(cwd: string, args: string[]): Promise<{ ok: true; stdout: string } | { ok: false; stdout: string; error: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (err) {
    const overflow = (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    return { ok: false, stdout: '', error: overflow ? '(diff exceeds 4 MiB; preview omitted)' : '(git diff failed; preview unavailable)' };
  }
}

interface StreamingGitOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdin?: boolean;
  onStdout?: (chunk: Buffer) => void;
}

export function startStreamingGit(cwd: string, args: string[], options: StreamingGitOptions = {}) {
  const child = spawn('git', args, {
    cwd, windowsHide: true, detached: process.platform !== 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no', ...options.env },
    stdio: [options.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  const done = new Promise<{ hasStdout: boolean; hasStderr: boolean }>((resolve, reject) => {
    let hasStdout = false;
    let hasStderr = false;
    const diagnostic = Buffer.alloc(MAX_GIT_DIAGNOSTIC_BYTES);
    let diagnosticBytes = 0;
    let error: unknown;
    let timedOut = false;
    stdout.on('data', (chunk: Buffer) => {
      hasStdout = true;
      if (error) return;
      try {
        options.onStdout?.(chunk);
      } catch (err) {
        error = err;
      }
    });
    stderr.on('data', (chunk: Buffer) => {
      hasStderr = true;
      diagnosticBytes += chunk.copy(diagnostic, diagnosticBytes);
    });
    child.on('error', err => { error = err; });
    const timeout = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, { force: true });
      child.stdin?.destroy();
      stdout.destroy();
      stderr.destroy();
    }, options.timeoutMs ?? 10_000);
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      if (error) {
        reject(error);
      } else if (timedOut || code !== 0) {
        const reason = timedOut ? 'timed out' : `exit ${code ?? signal}`;
        const details = diagnostic.subarray(0, diagnosticBytes).toString('utf8').trimEnd();
        reject(Object.assign(new Error(`git ${args[0]} (${reason})${details ? `: ${details}` : ''}`), { code: timedOut ? null : code }));
      } else {
        resolve({ hasStdout, hasStderr });
      }
    });
  });
  return { child, done };
}

export async function readGitNul(
  cwd: string, args: string[], onField: (field: string) => void | false, timeoutMs?: number,
): Promise<void> {
  let pending: Buffer = Buffer.alloc(0);
  let collecting = true;
  await startStreamingGit(cwd, args, {
    timeoutMs,
    onStdout(chunk) {
      if (!collecting) return;
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
        const field = data.subarray(start, end);
        if (field.length > MAX_GIT_PATH_BYTES || !isUtf8(field)) throw new Error('Git 返回了无法读取的路径。');
        if (onField(field.toString('utf8')) === false) {
          collecting = false;
          pending = Buffer.alloc(0);
          return;
        }
        start = end + 1;
      }
      pending = data.subarray(start);
      if (pending.length > MAX_GIT_PATH_BYTES) throw new Error('Git 返回的路径过长。');
    },
  }).done;
  if (pending.length) throw new Error('Git 路径输出不完整。');
}

interface DiffPath {
  code: string;
  relPath: string;
  oldPath?: string;
}

async function readDiffPaths(root: string, baseCommit?: string): Promise<DiffPath[]> {
  const selected: DiffPath[] = [];
  let code = '';
  let relPath = '';
  await readGitNul(root, baseCommit
    ? ['diff', '--name-status', '--no-renames', '-z', baseCommit, 'HEAD', '--']
    : ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'], field => {
    if (baseCommit && !code) {
      code = field;
      return;
    }
    if (relPath) {
      selected.push({ code, relPath, oldPath: field });
    } else {
      if (!baseCommit) code = field.slice(0, 2).trim() || 'M';
      const file = baseCommit ? field : field.slice(3);
      if (/[RC]/.test(code)) {
        relPath = file;
        return;
      }
      selected.push({ code, relPath: file });
    }
    code = relPath = '';
    if (selected.length === MAX_FILES) return false;
  });
  if (code || relPath) throw new Error('Git 差异路径输出不完整。');
  return selected;
}

async function readDiffStats(root: string, selected: DiffPath[], baseCommit?: string) {
  const stats = new Map<string, { additions: number; deletions: number }>();
  const paths = new Set(selected.filter(file => file.code !== '??').map(file => file.relPath));
  const revisions = baseCommit ? ['--no-renames', baseCommit, 'HEAD'] : ['HEAD'];
  const readBatch = async (batch: string[]) => {
    let renameStats: { additions: number; deletions: number } | undefined;
    let skipOldPath = false;
    await readGitNul(root, ['--literal-pathspecs', 'diff', '--numstat', '-z', ...revisions, '--', ...batch], field => {
      if (skipOldPath) {
        skipOldPath = false;
        return;
      }
      if (renameStats) {
        if (paths.has(field)) stats.set(field, renameStats);
        renameStats = undefined;
        return;
      }
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
      if (!match) return;
      const [, added, deleted, file] = match;
      const counts = { additions: Number(added) || 0, deletions: Number(deleted) || 0 };
      if (!file) {
        renameStats = counts;
        skipOldPath = true;
      } else if (paths.has(file)) {
        stats.set(file, counts);
      }
    }).catch(() => {});
  };
  let batch: string[] = [];
  let length = 0;
  for (const { code, relPath, oldPath } of selected) {
    if (code === '??') continue;
    const files = oldPath ? [relPath, oldPath] : [relPath];
    // Leave room for Windows argument quoting and keep both sides of a rename together.
    const cost = files.reduce((sum, file) => sum + 2 * file.length + 4, 0);
    if (batch.length && length + cost > NUMSTAT_PATH_ARG_BUDGET) {
      await readBatch(batch);
      batch = [];
      length = 0;
    }
    batch.push(...files);
    length += cost;
  }
  if (batch.length) await readBatch(batch);
  return stats;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function canonicalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  if (process.platform === 'win32') {
    try {
      if (fs.existsSync(resolved)) {
        resolved = fs.realpathSync.native(resolved);
      }
    } catch {
      // fall back to path.resolve + uppercase drive letter
    }
    if (/^[a-z]:/.test(resolved)) {
      resolved = resolved[0].toUpperCase() + resolved.slice(1);
    }
  }
  return resolved;
}

export class LocalGitHelper implements GitHelper {
  async inspectRepoMeta(cwd: string): Promise<RepoMeta> {
    const normalized = canonicalizeCwd(cwd);
    const project = path.basename(normalized) || normalized;
    if (!fs.existsSync(normalized)) {
      return { project, branch: 'missing-dir', isGitRepo: false };
    }
    const branchRes = await runGit(normalized, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branchRes.ok) {
      return { project, branch: 'no-git', isGitRepo: false };
    }
    return {
      project,
      branch: branchRes.stdout.trim() || 'HEAD',
      isGitRepo: true,
    };
  }

  async collectDiffs(cwd: string, baseCommit?: string): Promise<DiffFileEntry[]> {
    const normalized = canonicalizeCwd(cwd);
    if (!fs.existsSync(normalized)) return [];

    const rootRes = await runGit(normalized, ['rev-parse', '--show-toplevel']);
    if (!rootRes.ok) return [];
    const root = rootRes.stdout.replace(/\r?\n$/, '');
    // Integrated task commits have a clean index; compare them to the target before fast-forward.
    const selected = await readDiffPaths(root, baseCommit).catch(() => []);
    const statMap = await readDiffStats(root, selected, baseCommit);

    const results: DiffFileEntry[] = [];
    let totalChars = 0;

    for (const { code, relPath, oldPath } of selected) {
      const absPath = path.resolve(root, relPath);
      let additions = statMap.get(relPath)?.additions ?? 0;
      let deletions = statMap.get(relPath)?.deletions ?? 0;
      let diff = '';

      if (totalChars < MAX_TOTAL_DIFF_CHARS) {
        if (code === '??') {
          try {
            const stat = await fs.promises.lstat(absPath);
            if (!stat.isFile()) {
              diff = '(link or special file; preview omitted)';
            } else if (stat.size > MAX_PREVIEW_BYTES) {
              diff = `(large file: ${stat.size} bytes; preview omitted)`;
            } else {
              const file = await fs.promises.open(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
              try {
                const current = await file.stat();
                if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) {
                  throw new Error('file changed during preview');
                }
                // Cap the read even if a generator grows the file after lstat.
                const buffer = Buffer.alloc(stat.size);
                const { bytesRead } = await file.read(buffer);
                const bytes = buffer.subarray(0, bytesRead);
                if (bytes.includes(0) || !isUtf8(bytes)) {
                  diff = `(binary file: ${stat.size} bytes)`;
                } else {
                  const text = bytes.toString('utf8');
                  const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
                  additions = lines.length;
                  const preview = lines.slice(0, 120).map(line => `+${line}`).join('\n');
                  diff = truncateText(`@@ new file: ${relPath} @@\n${preview}`, MAX_DIFF_CHARS_PER_FILE);
                }
              } finally {
                await file.close();
              }
            }
          } catch {
            diff = '(binary or unreadable new file)';
          }
        } else {
          const fileDiff = await runGit(root, [
            '--literal-pathspecs', 'diff', ...(baseCommit ? [baseCommit, 'HEAD'] : ['HEAD']), '--', relPath, ...(oldPath ? [oldPath] : []),
          ]);
          diff = fileDiff.ok
            ? truncateText(fileDiff.stdout.trim(), MAX_DIFF_CHARS_PER_FILE)
            : fileDiff.error;
        }
        totalChars += diff.length;
      } else {
        diff = '(diff omitted due to size budget)';
      }

      results.push({
        path: relPath,
        absPath,
        status: code,
        additions,
        deletions,
        diff,
      });
    }

    return results;
  }

  async runVerifyCommand(
    cwd: string,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<VerifyResult> {
    const start = Date.now();
    if (signal?.aborted) {
      return {
        command,
        passed: false,
        exitCode: null,
        output: '[verify command aborted]',
        durationMs: 0,
      };
    }

    return new Promise<VerifyResult>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, {
          cwd,
          shell: true,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({
          command,
          passed: false,
          exitCode: null,
          output: `Failed to spawn verify command: ${err instanceof Error ? err.message : String(err)}`,
          durationMs: Date.now() - start,
        });
        return;
      }

      let head = '';
      let tail = '';
      let clipped = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const finish = (result: VerifyResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const half = MAX_VERIFY_OUTPUT_CHARS / 2;
      const append = (chunk: string) => {
        const take = Math.min(half - head.length, chunk.length);
        head += chunk.slice(0, take);
        tail += chunk.slice(take);
        if (tail.length > half) {
          clipped = true;
          tail = tail.slice(-half);
        }
      };

      child.stdout?.setEncoding('utf8').on('data', append);
      child.stderr?.setEncoding('utf8').on('data', append);

      const onAbort = () => {
        aborted = true;
        terminateProcessTree(child);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              terminateProcessTree(child);
            }, timeoutMs)
          : null;

      child.on('error', (err) => {
        finish({
          command,
          passed: false,
          exitCode: null,
          output: `Failed to spawn verify command: ${err.message}`,
          durationMs: Date.now() - start,
        });
      });

      child.on('close', (code) => {
        const suffix = aborted
          ? '\n[verify command aborted]'
          : timedOut
            ? '\n[verify command timed out]'
            : '';
        const marker = '\n... [truncated] ...\n';
        const output = clipped || head.length + tail.length + suffix.length > MAX_VERIFY_OUTPUT_CHARS
          ? head + marker + tail.slice(-(half - marker.length - suffix.length))
          : head + tail;
        finish({
          command,
          passed: !aborted && !timedOut && code === 0,
          exitCode: code,
          output: (output + suffix).trim(),
          durationMs: Date.now() - start,
        });
      });
    });
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

export function terminateProcessTree(
  target: number | ChildProcess | undefined,
  options: { graceMs?: number; force?: boolean } = {},
): void {
  const child = typeof target === 'object' ? target : undefined;
  const pid = typeof target === 'number' ? target : child?.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0 || (child && (child.exitCode !== null || child.signalCode !== null))) return;

  const send = (force: boolean) => {
    if (process.platform === 'win32') {
      const args = ['/pid', String(pid), '/T'];
      if (force) args.push('/F');
      const killer = spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {});
      killer.unref();
    } else {
      const signal = force ? 'SIGKILL' : 'SIGTERM';
      try {
        process.kill(-pid, signal);
      } catch {
        try { process.kill(pid, signal); } catch { /* Already exited. */ }
      }
    }
  };

  const graceMs = options.graceMs ?? 3000;
  if (options.force || graceMs <= 0) {
    send(Boolean(options.force));
    return;
  }
  const original = getProcessIdentity(pid);
  send(false);
  if (!original) return;
  const timer = setTimeout(() => {
    child?.removeListener('exit', cancel);
    if (child && (child.exitCode !== null || child.signalCode !== null)) return;
    const live = getProcessIdentity(pid);
    if (sameProcessIdentity(original, live)) send(true);
  }, graceMs);
  const cancel = () => clearTimeout(timer);
  child?.once('exit', cancel);
  timer.unref();
}

export function sameProcessIdentity(original: ProcessIdentity, current: ProcessIdentity | null): boolean {
  return current !== null && current.name === original.name && current.startTime === original.startTime;
}

export function killProcessTree(pid: number | undefined): void {
  terminateProcessTree(pid);
}

export interface ProcessIdentity {
  name: string;
  startTime: string;
}

const PROCESS_IDENTITY_EXEC_OPTIONS = { timeout: 3000, windowsHide: true, encoding: 'utf8' } as const;

function processIdentityCommand(pid: number) {
  if (process.platform === 'win32') {
    const command = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
      '$p.ProcessName',
      '$p.StartTime.ToFileTimeUtc().ToString([System.Globalization.CultureInfo]::InvariantCulture)',
    ].join('; ');
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
      options: PROCESS_IDENTITY_EXEC_OPTIONS,
    };
  }
  return {
    file: 'ps',
    args: ['-p', String(pid), '-o', 'lstart=,comm='],
    options: { ...PROCESS_IDENTITY_EXEC_OPTIONS, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } },
  };
}

function parseProcessIdentity(output: string): ProcessIdentity | null {
  if (process.platform === 'linux') {
    const start = output.indexOf('(');
    const end = output.lastIndexOf(')');
    if (start < 0 || end <= start) return null;
    const name = output.slice(start + 1, end);
    // After comm, field 3 (state) is index 0 and field 22 (starttime) is index 19.
    const startTime = output.slice(end + 1).trim().split(/\s+/)[19];
    return name && /^\d+$/.test(startTime ?? '') ? { name, startTime } : null;
  }
  if (process.platform === 'win32') {
    const [name, startTime] = output.trim().split(/\r?\n/);
    return name && /^\d+$/.test(startTime ?? '') ? { name, startTime } : null;
  }
  const match = /^(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(output.trim());
  return match ? { name: match[2], startTime: match[1] } : null;
}

export function getProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      return parseProcessIdentity(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    }
    const { file, args, options } = processIdentityCommand(pid);
    const output = execFileSync(file, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseProcessIdentity(output);
  } catch {
    return null;
  }
}

export async function getProcessIdentityAsync(pid: number): Promise<ProcessIdentity | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      return parseProcessIdentity(await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'));
    }
    const { file, args, options } = processIdentityCommand(pid);
    const { stdout } = await execFileAsync(file, args, options);
    return parseProcessIdentity(stdout);
  } catch {
    return null;
  }
}

interface OrphanCleanupHooks {
  isPidAlive?: typeof isPidAlive;
  getProcessIdentity?: typeof getProcessIdentity;
  terminateProcessTree?: typeof terminateProcessTree;
}

export function cleanupOrphanCodexPid(
  pid: number,
  expectedStartTime?: string | null,
  expectedLauncher?: string,
  hooks: OrphanCleanupHooks = {},
): boolean {
  if (!expectedStartTime || !(hooks.isPidAlive ?? isPidAlive)(pid)) return false;
  const identity = (hooks.getProcessIdentity ?? getProcessIdentity)(pid);
  if (!identity || identity.startTime !== expectedStartTime) return false;
  if (expectedLauncher) {
    if (!/^(?:node|cmd)$/.test(expectedLauncher) || identity.name.toLowerCase() !== expectedLauncher) return false;
  } else if (!/codex/i.test(identity.name)) return false;
  (hooks.terminateProcessTree ?? terminateProcessTree)(pid, { force: true });
  return true;
}
