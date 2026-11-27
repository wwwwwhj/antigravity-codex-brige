import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexBinaryInfo, ReasoningEffort, SandboxMode } from '../shared/types.ts';
import { killProcessTree } from './git-utils.ts';

export interface ParsedCodexEvent {
  threadId?: string;
  agentMessage?: string;
  logLine?: string;
  failedMessage?: string;
  completed?: boolean;
}

export interface RunnerExecutionOptions {
  cwd: string;
  prompt: string;
  sandbox: SandboxMode;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral: boolean;
  resumeSessionId?: string | null;
  timeoutMs: number;
  customCodexPath?: string;
  onSessionId?: (sessionId: string) => void;
  onLogLine?: (line: string) => void;
}

export interface RunnerExecutionResult {
  success: boolean;
  aborted: boolean;
  timedOut: boolean;
  exitCode: number | null;
  sessionId: string | null;
  lastMessage: string;
  errorMessage: string | null;
}

export interface RunningHandle {
  promise: Promise<RunnerExecutionResult>;
  abort: () => void;
}

export interface AgentRunner {
  detectBinary(customPath?: string): CodexBinaryInfo;
  run(options: RunnerExecutionOptions): RunningHandle;
}

/**
 * Pure parser for a single JSONL line emitted by `codex exec --json`.
 */
export function parseCodexJsonlLine(rawLine: string): ParsedCodexEvent {
  const trimmed = rawLine.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith('{')) {
    return { logLine: trimmed };
  }

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj.type === 'string' ? obj.type : '';

    if (type === 'thread.started' && typeof obj.thread_id === 'string') {
      return {
        threadId: obj.thread_id,
        logLine: `[thread.started] ${obj.thread_id}`,
      };
    }

    if (type === 'turn.completed') {
      return {
        completed: true,
        logLine: '[turn.completed] ok',
      };
    }

    if (type === 'turn.failed') {
      const errObj = obj.error as Record<string, unknown> | undefined;
      const msg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof obj.message === 'string' && obj.message) ||
        'Codex turn failed';
      return {
        failedMessage: msg,
        logLine: `[turn.failed] ${msg}`,
      };
    }

    if (type === 'error') {
      const msg = typeof obj.message === 'string' ? obj.message : trimmed;
      return {
        logLine: `[error] ${msg}`,
      };
    }

    if (type === 'item.completed' || type === 'item.started' || type === 'item.updated') {
      const item = obj.item as Record<string, unknown> | undefined;
      const itemType = typeof item?.type === 'string' ? item.type : 'item';

      if (type === 'item.completed' && itemType === 'agent_message' && typeof item?.text === 'string') {
        return {
          agentMessage: item.text,
          logLine: `[agent_message] ${item.text.slice(0, 180).replace(/\s+/g, ' ')}`,
        };
      }

      if (itemType === 'command_execution') {
        const cmd = typeof item?.command === 'string' ? item.command : '';
        return {
          logLine: `[${type}:cmd] ${cmd.slice(0, 160)}`,
        };
      }

      if (itemType === 'file_change') {
        const changes = Array.isArray(item?.changes) ? item.changes.length : '';
        return {
          logLine: `[${type}:file_change] ${changes ? `${changes} files` : ''}`.trim(),
        };
      }

      if (itemType === 'reasoning' && typeof item?.text === 'string' && type === 'item.completed') {
        return {
          logLine: `[reasoning] ${item.text.slice(0, 140).replace(/\s+/g, ' ')}`,
        };
      }

      return { logLine: `[${type}] ${itemType}` };
    }

    return { logLine: `[${type || 'event'}]` };
  } catch {
    return { logLine: trimmed };
  }
}

export function buildCodexArgs(params: {
  sandbox: SandboxMode;
  cwd: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral: boolean;
  outputFile: string;
  resumeSessionId?: string | null;
}): string[] {
  const model = (params.model || '').trim();
  const effort = params.reasoningEffort || '';

  if (params.resumeSessionId) {
    const args = [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-o',
      params.outputFile,
    ];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    if (params.ephemeral) args.push('--ephemeral');
    args.push(params.resumeSessionId, '-');
    return args;
  }

  const args = [
    'exec',
    '--sandbox',
    params.sandbox,
    '--json',
    '--skip-git-repo-check',
    '-C',
    params.cwd,
    '-o',
    params.outputFile,
  ];
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  if (params.ephemeral) args.push('--ephemeral');
  args.push('-');
  return args;
}

function probeVersion(binPath: string): string | null {
  try {
    const out = execFileSync(binPath, ['--version'], {
      timeout: 3_000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function findInPath(): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['codex'], {
      timeout: 3_000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

export function findNewestCodexInDir(binDir: string, exeName = 'codex.exe'): string | null {
  if (!fs.existsSync(binDir)) return null;
  const found: Array<{ file: string; mtimeMs: number }> = [];
  const pushIfFile = (file: string) => {
    try {
      const st = fs.statSync(file);
      if (st.isFile()) found.push({ file, mtimeMs: st.mtimeMs });
    } catch {
      // ignore unreadable entry
    }
  };

  pushIfFile(path.join(binDir, exeName));
  try {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        pushIfFile(path.join(binDir, entry.name, exeName));
      }
    }
  } catch {
    // ignore readdir failure
  }

  if (found.length === 0) return null;
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0].file;
}

function findBundledDesktopBinary(): string | null {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const binDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    return findNewestCodexInDir(binDir, 'codex.exe');
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(os.homedir(), 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export class CodexCliRunner implements AgentRunner {
  detectBinary(customPath?: string): CodexBinaryInfo {
    const trimmedCustom = (customPath || '').trim();
    if (trimmedCustom && fs.existsSync(trimmedCustom)) {
      return {
        found: true,
        path: trimmedCustom,
        source: 'custom',
        version: probeVersion(trimmedCustom),
      };
    }

    const fromPath = findInPath();
    if (fromPath) {
      return {
        found: true,
        path: fromPath,
        source: 'path',
        version: probeVersion(fromPath),
      };
    }

    const fromDesktop = findBundledDesktopBinary();
    if (fromDesktop) {
      return {
        found: true,
        path: fromDesktop,
        source: 'codex-desktop',
        version: probeVersion(fromDesktop),
      };
    }

    return {
      found: false,
      path: null,
      source: 'missing',
      version: null,
    };
  }

  run(options: RunnerExecutionOptions): RunningHandle {
    const binary = this.detectBinary(options.customCodexPath);
    if (!binary.found || !binary.path) {
      return {
        abort: () => {},
        promise: Promise.resolve({
          success: false,
          aborted: false,
          timedOut: false,
          exitCode: null,
          sessionId: options.resumeSessionId ?? null,
          lastMessage: '',
          errorMessage:
            '未找到本机官方 codex 可执行文件。请在「设置」中指定 codex.exe 路径，或安装官方 Codex CLI / Codex Desktop。',
        }),
      };
    }

    const outputFile = path.join(
      os.tmpdir(),
      `codex-bridge-last-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.txt`,
    );

    const args = buildCodexArgs({
      sandbox: options.sandbox,
      cwd: options.cwd,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      ephemeral: options.ephemeral,
      outputFile,
      resumeSessionId: options.resumeSessionId,
    });

    let aborted = false;
    let timedOut = false;
    let childPid: number | undefined;

    const promise = new Promise<RunnerExecutionResult>((resolve) => {
      options.onLogLine?.(`spawn: ${path.basename(binary.path!)} ${args.join(' ')}`);

      const child = spawn(binary.path!, args, {
        cwd: options.cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      childPid = child.pid;

      let sessionId: string | null = options.resumeSessionId ?? null;
      let lastAgentMessage = '';
      let failedMessage: string | null = null;
      let stdoutBuf = '';
      let stderrTail = '';

      const handleStdoutLine = (line: string) => {
        const parsed = parseCodexJsonlLine(line);
        if (parsed.threadId) {
          sessionId = parsed.threadId;
          options.onSessionId?.(parsed.threadId);
        }
        if (parsed.agentMessage) {
          lastAgentMessage = parsed.agentMessage;
        }
        if (parsed.failedMessage) {
          failedMessage = parsed.failedMessage;
        }
        if (parsed.logLine) {
          options.onLogLine?.(parsed.logLine);
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) handleStdoutLine(line);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-4000);
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) options.onLogLine?.(`[stderr] ${trimmed}`);
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        options.onLogLine?.(`[timeout] 超过 ${Math.round(options.timeoutMs / 60000)} 分钟，正在中止进程...`);
        killProcessTree(child.pid);
      }, options.timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        cleanupTempFile(outputFile);
        resolve({
          success: false,
          aborted,
          timedOut,
          exitCode: null,
          sessionId,
          lastMessage: lastAgentMessage,
          errorMessage: `启动 Codex CLI 失败: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);

        let fileMessage = '';
        try {
          if (fs.existsSync(outputFile)) {
            fileMessage = fs.readFileSync(outputFile, 'utf8').trim();
          }
        } catch {
          // ignore
        } finally {
          cleanupTempFile(outputFile);
        }

        const finalMessage = fileMessage || lastAgentMessage;
        const ok = !aborted && !timedOut && code === 0 && !failedMessage;
        const errMsg = ok
          ? null
          : aborted
            ? '任务已被手动中止'
            : timedOut
              ? `执行超时（上限 ${Math.round(options.timeoutMs / 60000)} 分钟）`
              : failedMessage || stderrTail.trim() || `Codex CLI exited with code ${code}`;

        resolve({
          success: ok,
          aborted,
          timedOut,
          exitCode: code,
          sessionId,
          lastMessage: finalMessage,
          errorMessage: errMsg,
        });
      });

      // Pass prompt cleanly via stdin to avoid Windows shell escaping & length limits
      child.stdin?.write(options.prompt, 'utf8');
      child.stdin?.end();
    });

    return {
      promise,
      abort: () => {
        aborted = true;
        options.onLogLine?.('[abort] 收到手动中止请求，正在终止 Codex 进程...');
        killProcessTree(childPid);
      },
    };
  }
}

function cleanupTempFile(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}
