import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CodexBinaryInfo,
  ProcessPhase,
  ReasoningEffort,
  SandboxMode,
  TokenUsageCounts,
} from '../shared/types.ts';
import { parseCodexUsageCounts, sumTokenUsage } from '../shared/usage.ts';
import { canonicalizeCwd, terminateProcessTree } from './git-utils.ts';

const MAX_STDOUT_LINE_BUFFER = 256_000;
const DEFAULT_POST_TURN_GRACE_MS = 20_000;
const DEFAULT_EXIT_CLOSE_GRACE_MS = 5_000;

export const PARENT_HOST_ENV_KEYS = [
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_AGENT',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'AGENT_BRIDGE_CLIENT_KIND',
  'AGENT_BRIDGE_CLIENT_SESSION_ID',
] as const;
const parentHostEnvKeys = new Set<string>(PARENT_HOST_ENV_KEYS);
const noDaemonSupportByPath = new Map<string, { version: string; supported: boolean }>();

export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) =>
      !parentHostEnvKeys.has(platform === 'win32' ? key.toUpperCase() : key),
    ),
  );
}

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
  usage?: TokenUsageCounts;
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
  onSpawn?: (pid: number | null, launcherName?: string) => void;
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
  usage?: TokenUsageCounts | null;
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
      const usage = parseCodexUsageCounts(obj.usage);
      return {
        completed: true,
        logLine: '[turn.completed] ok',
        ...(usage ? { usage } : {}),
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
  noDaemon?: boolean;
}): string[] {
  const model = (params.model || '').trim();
  const effort = params.reasoningEffort || '';
  const resumeId = (params.resumeSessionId || '').trim();
  const command = params.noDaemon ? ['--no-daemon', 'exec'] : ['exec'];

  if (resumeId) {
    const args = [
      ...command,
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
    ...command,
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

function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function findCodexInWindowsPath(
  pathEnv: string,
  isFile = isRegularFile,
): string | null {
  for (const entry of pathEnv.split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of ['codex.exe', 'codex.cmd', 'codex.bat']) {
      const file = path.win32.join(dir, name);
      if (isFile(file)) return file;
    }
  }
  return null;
}

export function parseWindowsNodeCmdShim(
  cmdDir: string,
  content: string,
  isFile = isRegularFile,
): { program: string; prefixArgs: string[] } | null {
  // Match the complete shim so custom setup and fixed arguments stay with cmd.exe.
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const invocation = lines.pop() ?? '';
  const npmHeader = [
    '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start',
    'setlocal', 'call :find_dp0', 'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"',
    ') else (', 'set "_prog=node"', 'set pathext=%pathext:;.js;=;%', ')',
  ];
  const standardNpm = lines.join('\n').toLowerCase() === npmHeader.join('\n');
  const script = standardNpm
    ? /^endlocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"\s+"%dp0%[\\/](node_modules[\\/][\w@.\\/-]+\.[cm]?js)" %\*$/i.exec(invocation)
    : !lines.length && /^@"%~dp0[\\/]node\.exe" "%~dp0[\\/](node_modules[\\/][\w@.\\/-]+\.[cm]?js)" %\*$/i.exec(invocation);
  if (!script) return null;
  const localNode = path.win32.join(cmdDir, 'node.exe');
  const program = !standardNpm || isFile(localNode) ? localNode : process.platform === 'win32' ? process.execPath : 'node.exe';
  return { program, prefixArgs: [path.win32.join(cmdDir, script[1])] };
}

export function resolveLaunchTarget(
  binPath: string,
  opts: {
    platform?: NodeJS.Platform;
    readFile?: (p: string) => string;
    isFile?: (p: string) => boolean;
  } = {},
): { program: string; prefixArgs: string[]; unwrappedShim: boolean } {
  if ((opts.platform ?? process.platform) !== 'win32' || !/\.(?:cmd|bat)$/i.test(binPath)) {
    return { program: binPath, prefixArgs: [], unwrappedShim: false };
  }
  try {
    const content = opts.readFile ? opts.readFile(binPath) : fs.readFileSync(binPath, 'utf8');
    const shim = parseWindowsNodeCmdShim(path.win32.dirname(binPath), content, opts.isFile);
    if (shim) return { ...shim, unwrappedShim: true };
  } catch {
    // Let cmd.exe report errors for wrappers we could not read.
  }
  return {
    program: process.env.ComSpec || 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c', binPath],
    unwrappedShim: false,
  };
}

function prepareLaunch(binPath: string, args: string[]) {
  const { program, prefixArgs } = resolveLaunchTarget(binPath);
  const env = buildChildEnv();
  if (prefixArgs[2] === '/c') {
    const wrapper = prefixArgs[3];
    if ([wrapper, ...args].some((arg) => /["\r\n]/.test(arg))) {
      throw new Error('Windows 批处理启动参数不能包含双引号或换行');
    }
    const quotedArgs = args.map((arg) => !arg || /[\s&()<>|^,;=]/.test(arg) ? `"${arg}"` : arg);
    // cmd expands the command once, preserving literal percent signs in paths and arguments.
    env.AGENT_BRIDGE_CODEX_CMD_LINE = [`"${wrapper}"`, ...quotedArgs].join(' ');
    return {
      program,
      args: ['/d', '/s', '/v:off', '/c', '"%AGENT_BRIDGE_CODEX_CMD_LINE%"'],
      options: { env, windowsVerbatimArguments: true },
    };
  }
  return { program, args: [...prefixArgs, ...args], options: { env } };
}

function probeCodex(binPath: string, ...args: string[]): string {
  const launch = prepareLaunch(binPath, args);
  return execFileSync(launch.program, launch.args, {
    ...launch.options,
    timeout: 3_000,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function probeVersion(binPath: string): string | null {
  try {
    return probeCodex(binPath, '--version').trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export function codexHelpSupportsNoDaemon(helpText: string): boolean {
  return /(?:^|\s)--no-daemon(?:\s|,|$)/.test(helpText);
}

export function supportsCodexExec(binPath: string): boolean {
  try {
    const help = probeCodex(binPath, 'exec', '--help');
    return /--output-last-message\b/.test(help) && /--skip-git-repo-check\b/.test(help) && /--json\b/.test(help);
  } catch {
    return false;
  }
}

export function probeNoDaemonSupport(binPath: string, version: string | null): boolean {
  if (process.platform !== 'win32') return false;
  const cached = noDaemonSupportByPath.get(binPath);
  if (version && cached?.version === version) return cached.supported;
  noDaemonSupportByPath.delete(binPath);
  try {
    const supported = codexHelpSupportsNoDaemon(probeCodex(binPath, '--help'));
    if (version) noDaemonSupportByPath.set(binPath, { version, supported });
    return supported;
  } catch {
    return false;
  }
}

export function formatWindowsSandboxInitHint(exitCode: number | null, stderrText: string): string | null {
  if (exitCode === -1073741502 || exitCode === 3221225794 ||
    /0xC0000142|-1073741502|STATUS_DLL_INIT_FAILED/i.test(stderrText)) {
    return 'Windows 沙箱初始化失败（0xC0000142 / STATUS_DLL_INIT_FAILED）。Antigravity 的 WinSta0\\exebox-* 桌面可能导致 Codex mxc 无法初始化 user32.dll。可使用 --no-daemon，或重启 Codex daemon 并检查 Windows 沙箱配置。';
  }
  return null;
}

function findInPath(): string | null {
  if (process.platform === 'win32') return findCodexInWindowsPath(process.env.PATH || '');
  try {
    const out = execFileSync('which', ['codex'], {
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
    if (trimmedCustom) {
      if (!isRegularFile(trimmedCustom)) return { found: false, path: null, source: 'missing', version: null };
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
      noDaemon: process.platform === 'win32' && probeNoDaemonSupport(binary.path, binary.version),
    });

    const postTurnGraceMs = options.postTurnGraceMs ?? DEFAULT_POST_TURN_GRACE_MS;
    const exitCloseGraceMs = options.exitCloseGraceMs ?? DEFAULT_EXIT_CLOSE_GRACE_MS;

    let aborted = false;
    let timedOut = false;
    let postTurnReaped = false;
    let stdioLeakReaped = false;
    let turnCompleted = false;
    let childPid: number | undefined;
    let activeChild: ReturnType<typeof spawn> | undefined;

    const promise = new Promise<RunnerExecutionResult>((resolve) => {
      options.onLogLine?.(`spawn: ${path.basename(binary.path!)} ${args.join(' ')}`);

      let child: ReturnType<typeof spawn>;
      try {
        const launch = prepareLaunch(binary.path!, args);
        child = spawn(launch.program, launch.args, {
          ...launch.options,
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

      activeChild = child;
      childPid = child.pid;
      const batchLauncher = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary.path!)
        ? path.basename(child.spawnfile).replace(/\.exe$/i, '').toLowerCase() : undefined;
      options.onSpawn?.(childPid ?? null, batchLauncher);
      options.onActivity?.(new Date().toISOString(), 'running');
      options.onLogLine?.(`[process.spawn] pid=${childPid ?? 'unknown'}`);

      let sessionId: string | null = options.resumeSessionId?.trim() || null;
      let lastAgentMessage = '';
      let failedMessage: string | null = null;
      let usage: TokenUsageCounts | undefined;
      let stderrTail = '';
      let sandboxInitHint: string | null = null;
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
        const hint = errMsg && (sandboxInitHint ?? formatWindowsSandboxInitHint(finalCode, ''));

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
          errorMessage: hint ? `${errMsg}\n${hint}` : errMsg,
          ...(usage ? { usage } : {}),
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
        if (parsed.usage) {
          usage = usage ? sumTokenUsage(usage, parsed.usage) : parsed.usage;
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
              terminateProcessTree(child, { force: true });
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
        const stderr = stderrTail + text;
        sandboxInitHint ??= formatWindowsSandboxInitHint(null, stderr);
        stderrTail = stderr.slice(-4000);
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
              terminateProcessTree(child);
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
              `[watchdog] 主进程已退出 (code=${code ?? 'null'}) 但 stdio 未关闭，正在关闭 Bridge 的管道`,
            );
            child.stdout?.destroy();
            child.stderr?.destroy();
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
          child.stdin?.write('【执行进度】仅在取得影响验收判断的新证据、发现实际阻塞或需要用户决定时简短汇报。按本次需求确定可观察的完成条件，达到后直接交付。纯审核任务交付发现即可。返工只复核原缺陷和受影响行为。普通改进建议可简述，不另行扩展任务。同一验证方法不再产生新证据时，换用可行的方法。若无法推进，说明具体阻塞和缺少的信息。遵循任务要求的输出格式。\n\n', 'utf8');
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
        terminateProcessTree(activeChild, { force });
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
