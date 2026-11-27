import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DiffFileEntry, VerifyResult } from '../shared/types.ts';

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS_PER_FILE = 12_000;
const MAX_TOTAL_DIFF_CHARS = 120_000;
const MAX_FILES = 40;
const MAX_VERIFY_OUTPUT_CHARS = 8_000;

export interface RepoMeta {
  project: string;
  branch: string;
  isGitRepo: boolean;
}

export interface GitHelper {
  inspectRepoMeta(cwd: string): Promise<RepoMeta>;
  collectDiffs(cwd: string): Promise<DiffFileEntry[]>;
  runVerifyCommand(cwd: string, command: string, timeoutMs: number): Promise<VerifyResult>;
}

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export class LocalGitHelper implements GitHelper {
  async inspectRepoMeta(cwd: string): Promise<RepoMeta> {
    const normalized = path.resolve(cwd);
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

  async collectDiffs(cwd: string): Promise<DiffFileEntry[]> {
    const normalized = path.resolve(cwd);
    if (!fs.existsSync(normalized)) return [];

    const statusRes = await runGit(normalized, ['status', '--porcelain', '-uall']);
    if (!statusRes.ok || !statusRes.stdout.trim()) return [];

    const numstatRes = await runGit(normalized, ['diff', '--numstat', 'HEAD']);
    const statMap = new Map<string, { additions: number; deletions: number }>();
    if (numstatRes.ok) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        if (parts.length >= 3) {
          const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
          const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
          const filePath = parts[parts.length - 1].trim();
          statMap.set(filePath, { additions, deletions });
        }
      }
    }

    const lines = statusRes.stdout
      .split(/\r?\n/)
      .filter((l) => l.length >= 4)
      .slice(0, MAX_FILES);

    const results: DiffFileEntry[] = [];
    let totalChars = 0;

    for (const line of lines) {
      const code = line.slice(0, 2).trim() || 'M';
      let relPath = line.slice(3).trim();
      if (relPath.includes(' -> ')) {
        relPath = relPath.split(' -> ').pop()!.trim();
      }
      if (relPath.startsWith('"') && relPath.endsWith('"')) {
        relPath = relPath.slice(1, -1);
      }

      const absPath = path.resolve(normalized, relPath);
      let additions = statMap.get(relPath)?.additions ?? 0;
      let deletions = statMap.get(relPath)?.deletions ?? 0;
      let diff = '';

      if (totalChars < MAX_TOTAL_DIFF_CHARS) {
        if (code === '??') {
          try {
            const content = fs.readFileSync(absPath, 'utf8');
            const contentLines = content.split(/\r?\n/);
            additions = contentLines.length;
            const preview = contentLines
              .slice(0, 120)
              .map((l) => `+${l}`)
              .join('\n');
            diff = truncateText(`@@ new file: ${relPath} @@\n${preview}`, MAX_DIFF_CHARS_PER_FILE);
          } catch {
            diff = '(binary or unreadable new file)';
          }
        } else {
          const fileDiff = await runGit(normalized, ['diff', 'HEAD', '--', relPath]);
          diff = fileDiff.ok
            ? truncateText(fileDiff.stdout.trim(), MAX_DIFF_CHARS_PER_FILE)
            : '';
        }
        totalChars += diff.length;
      } else {
        diff = '(diff omitted due to size budget)';
      }

      results.push({
        path: relPath.replace(/\\/g, '/'),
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
  ): Promise<VerifyResult> {
    const start = Date.now();
    return new Promise<VerifyResult>((resolve) => {
      const child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      let timedOut = false;

      const append = (chunk: Buffer) => {
        if (output.length < MAX_VERIFY_OUTPUT_CHARS * 2) {
          output += chunk.toString('utf8');
        }
      };

      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          command,
          passed: false,
          exitCode: null,
          output: `Failed to spawn verify command: ${err.message}`,
          durationMs: Date.now() - start,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const suffix = timedOut ? '\n[verify command timed out]' : '';
        resolve({
          command,
          passed: !timedOut && code === 0,
          exitCode: code,
          output: truncateText((output + suffix).trim(), MAX_VERIFY_OUTPUT_CHARS),
          durationMs: Date.now() - start,
        });
      });
    });
  }
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // ignore already-exited process
  }
}
