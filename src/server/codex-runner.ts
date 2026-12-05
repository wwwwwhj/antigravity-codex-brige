import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CodexBinaryInfo,
  ProcessPhase,
  ReasoningEffort,
  SandboxMode,
} from '../shared/types.ts';
import { canonicalizeCwd, terminateProcessTree } from './git-utils.ts';

const MAX_STDOUT_LINE_BUFFER = 256_000;
const DEFAULT_POST_TURN_GRACE_MS = 20_000;
const DEFAULT_EXIT_CLOSE_GRACE_MS = 5_000;

export function createCodexLineReader(onLine: (line: string) => void, onOverflow: () => void) {
  let pending = '';
  let skipping = false;
  function write(chunk: string) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      if (!skipping) {
        if (pending.length + end - start > MAX_STDOUT_LINE_BUFFER) {
          skipping = true;
          pending = '';
          onOverflow();
        } else {
          pending += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!skipping) onLine(pending);
      skipping = false;
      pending = '';
      start = end + 1;
    }
  }
  return { write, end: () => write('\n') };
}

export interface ParsedCodexEvent {
  threadId?: string;
  agentMessage?: string;
  logLine?: string;
  terminalLine?: string;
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
  resumeSessionId?: string;
  timeoutMs: number;
  postTurnGraceMs?: number;
  exitCloseGraceMs?: number;
  customCodexPath?: string;
  onSpawn?: (pid: number | null) => void;
  onSessionId?: (sessionId: string) => void;
  onActivity?: (iso: string, phase: ProcessPhase) => void;
  onLogLine?: (line: string, terminalLine?: string) => void;
  onExit?: (info: {
    pid: number | null;
    exitCode: number | null;
    exitSignal: string | null;
    cleanExit: boolean;
  }) => void;
}

export interface RunnerExecutionResult {
  success: boolean;
  aborted: boolean;
  timedOut: boolean;
  pid: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  cleanExit: boolean;
  sessionId: string | null;
  lastMessage: string;
  errorMessage: string | null;
}

export interface RunningHandle {
  promise: Promise<RunnerExecutionResult>;
  abort: (force?: boolean) => void;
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
          terminalLine: `\n[Codex]\n${item.text}`,
          logLine: `[agent_message] ${item.text.slice(0, 180).replace(/\s+/g, ' ')}`,
        };
      }

      if (itemType === 'command_execution') {
        const cmd = typeof item?.command === 'string' ? item.command : '';
        const exit = typeof item?.exit_code === 'number' ? ` (exit ${item.exit_code})` : '';
        const output = typeof item?.aggregated_output === 'string' ? item.aggregated_output.trimEnd() : '';
        const tail = output.length > 4000 ? `…\n${output.slice(-4000)}` : output;
        return {
          logLine: `[${type}:cmd] ${cmd}${exit}${tail ? `\n${tail}` : ''}`,
          terminalLine: `\n[命令 · ${type.slice(5)}${exit}] ${cmd}${output ? `\n[输出]\n${output}` : ''}`,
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
  resumeSessionId?: string;
}): string[] {
  const model = (params.model || '').trim();
  const effort = params.reasoningEffort || '';
  const resumeId = (params.resumeSessionId || '').trim();

  if (resumeId) {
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
    args.push(resumeId, '-');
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
          pid: null,
          exitCode: null,
          exitSignal: null,
          cleanExit: false,
          sessionId: null,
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

    const normalizedCwd = canonicalizeCwd(options.cwd);

    const args = buildCodexArgs({
      sandbox: options.sandbox,
      cwd: normalizedCwd,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      ephemeral: options.ephemeral,
      outputFile,
      resumeSessionId: options.resumeSessionId,
    });

    const postTurnGraceMs = options.postTurnGraceMs ?? DEFAULT_POST_TURN_GRACE_MS;
    const exitCloseGraceMs = options.exitCloseGraceMs ?? DEFAULT_EXIT_CLOSE_GRACE_MS;

    let aborted = false;
    let timedOut = false;
    let postTurnReaped = false;
    let stdioLeakReaped = false;
    let turnCompleted = false;
    let childPid: number | undefined;

    const promise = new Promise<RunnerExecutionResult>((resolve) => {
      options.onLogLine?.(`spawn: ${path.basename(binary.path!)} ${args.join(' ')}`);

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(binary.path!, args, {
          cwd: normalizedCwd,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        cleanupTempFile(outputFile);
        resolve({
          success: false,
          aborted: false,
          timedOut: false,
          pid: null,
          exitCode: null,
          exitSignal: null,
          cleanExit: false,
          sessionId: null,
          lastMessage: '',
          errorMessage: `启动 Codex CLI 失败: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      childPid = child.pid;
      options.onSpawn?.(childPid ?? null);
      options.onActivity?.(new Date().toISOString(), 'running');
      options.onLogLine?.(`[process.spawn] pid=${childPid ?? 'unknown'}`);

      let sessionId: string | null = options.resumeSessionId?.trim() || null;
      let lastAgentMessage = '';
      let failedMessage: string | null = null;
      let stderrTail = '';
      let observedExitCode: number | null = null;
      let observedExitSignal: string | null = null;
      let settled = false;
      let postTurnTimer: ReturnType<typeof setTimeout> | null = null;
      let exitCloseTimer: ReturnType<typeof setTimeout> | null = null;

      const clearAllTimers = () => {
        if (timer) clearTimeout(timer);
        if (postTurnTimer) {
          clearTimeout(postTurnTimer);
          postTurnTimer = null;
        }
        if (exitCloseTimer) {
          clearTimeout(exitCloseTimer);
          exitCloseTimer = null;
        }
      };

      const finalize = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
        if (settled) return;
        settled = true;
        clearAllTimers();

        if (!spawnErr) stdout.end();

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

        const finalCode = code ?? observedExitCode;
        const finalSignal = (signal ?? observedExitSignal) as string | null;
        const finalMessage = fileMessage || lastAgentMessage;

        if (spawnErr) {
          options.onExit?.({
            pid: childPid ?? null,
            exitCode: null,
            exitSignal: null,
            cleanExit: false,
          });
          options.onLogLine?.(`[process.error] ${spawnErr.message}`);
          resolve({
            success: false,
            aborted,
            timedOut,
            pid: childPid ?? null,
            exitCode: null,
            exitSignal: null,
            cleanExit: false,
            sessionId,
            lastMessage: finalMessage,
            errorMessage: `启动 Codex CLI 失败: ${spawnErr.message}`,
          });
          return;
        }

        const cleanExit =
          !aborted &&
          !timedOut &&
          !postTurnReaped &&
          !stdioLeakReaped &&
          finalCode === 0 &&
          !finalSignal;
        const ok =
          !aborted &&
          !timedOut &&
          !failedMessage &&
          ((finalCode === 0 && !finalSignal) || (turnCompleted && (postTurnReaped || stdioLeakReaped)));
        const errMsg = ok
          ? null
          : aborted
            ? '任务已被手动中止'
            : timedOut
              ? `执行超时（上限 ${Math.round(options.timeoutMs / 60000)} 分钟）`
              : failedMessage ||
                stderrTail.trim() ||
                (finalSignal
                  ? `Codex CLI terminated by signal ${finalSignal}`
                  : `Codex CLI exited with code ${finalCode}`);

        options.onLogLine?.(
          `[process.exit] pid=${childPid ?? 'unknown'} code=${finalCode ?? 'null'} signal=${finalSignal ?? 'null'} clean=${cleanExit}`,
        );
        options.onExit?.({
          pid: childPid ?? null,
          exitCode: finalCode,
          exitSignal: finalSignal,
          cleanExit,
        });

        resolve({
          success: ok,
          aborted,
          timedOut,
          pid: childPid ?? null,
          exitCode: finalCode,
          exitSignal: finalSignal,
          cleanExit,
          sessionId,
          lastMessage: finalMessage,
          errorMessage: errMsg,
        });
      };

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
          options.onLogLine?.(parsed.logLine, parsed.terminalLine);
        }
        if (parsed.completed && !turnCompleted) {
          turnCompleted = true;
          options.onActivity?.(new Date().toISOString(), 'exiting');
          if (postTurnGraceMs > 0) {
            postTurnTimer = setTimeout(() => {
              if (settled) return;
              postTurnReaped = true;
              options.onLogLine?.(
                `[watchdog] turn.completed 后超过 ${Math.round(postTurnGraceMs / 1000)}s 子进程未退出，正在回收进程树 (pid=${childPid ?? 'unknown'})`,
              );
              terminateProcessTree(childPid, { force: true });
              finalize(observedExitCode, observedExitSignal as NodeJS.Signals | null);
            }, postTurnGraceMs);
            postTurnTimer.unref();
          }
        }
      };

      const stdout = createCodexLineReader(handleStdoutLine, () =>
        options.onLogLine?.(`[输出截断] 单条 CLI 事件超过 ${MAX_STDOUT_LINE_BUFFER} 字符，已跳过。`),
      );
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        options.onActivity?.(new Date().toISOString(), turnCompleted ? 'exiting' : 'running');
        stdout.write(chunk);
      });

      child.stderr?.setEncoding('utf8').on('data', (text: string) => {
        options.onActivity?.(new Date().toISOString(), turnCompleted ? 'exiting' : 'running');
        stderrTail = (stderrTail + text).slice(-4000);
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) options.onLogLine?.(`[stderr] ${trimmed}`);
        }
      });

      const timer =
        options.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              options.onLogLine?.(
                `[timeout] 超过 ${Math.round(options.timeoutMs / 60000)} 分钟，正在中止进程树...`,
              );
              terminateProcessTree(child.pid);
            }, options.timeoutMs)
          : null;

      child.on('error', (err) => {
        finalize(null, null, err);
      });

      child.on('exit', (code, signal) => {
        observedExitCode = code;
        observedExitSignal = signal;
        if (!settled && exitCloseGraceMs > 0) {
          exitCloseTimer = setTimeout(() => {
            if (settled) return;
            stdioLeakReaped = true;
            options.onLogLine?.(
              `[watchdog] 主进程已退出 (code=${code ?? 'null'}) 但 stdio 未关闭，正在回收残留子进程树`,
            );
            terminateProcessTree(childPid, { force: true });
            finalize(code, signal);
          }, exitCloseGraceMs);
          exitCloseTimer.unref();
        }
      });

      child.on('close', (code, signal) => {
        finalize(code, signal);
      });

      // Prevent EPIPE crash if child exits immediately (e.g. config parse error)
      child.stdin?.on('error', () => {
        // expected when child terminates before stdin finishes
      });
      // Pass prompt cleanly via stdin to avoid Windows shell escaping & length limits
      try {
        // 原会话保留首次派单约定，手动续跑仍只发送用户的续发消息。
        if (!options.resumeSessionId) {
          child.stdin?.write('【执行进度】每完成两次工具调用，用一两句话说明哪项验收条件还缺什么证据、下一步怎样验证。以本次需求确定可观察的完成条件，达到后直接交付。纯审核任务交付发现即可；返工只复核原缺陷和受影响行为。普通改进建议可简述，不另行扩展任务。连续两组都没有新证据时，停止重复尝试，报告阻塞点和缺少的信息。遵循任务要求的输出格式。\n\n', 'utf8');
        }
        child.stdin?.write(options.prompt, 'utf8');
        child.stdin?.end();
      } catch {
        // handled by child error/close
      }
    });

    return {
      promise,
      abort: (force = false) => {
        aborted = true;
        options.onLogLine?.('[abort] 收到中止请求，正在终止 Codex 进程树...');
        terminateProcessTree(childPid, { force });
      },
    };
  }
}

export function cleanupStaleOutputFiles(maxAgeMs = 60 * 60 * 1000): number {
  let removed = 0;
  const tmpDir = os.tmpdir();
  const cutoff = Date.now() - maxAgeMs;
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      if (!name.startsWith('codex-bridge-last-') || !name.endsWith('.txt')) continue;
      const fullPath = path.join(tmpDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // ignore race
      }
    }
  } catch {
    // ignore readdir failure
  }
  return removed;
}

function cleanupTempFile(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}
