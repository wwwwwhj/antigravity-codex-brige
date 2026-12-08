import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeSettings, BridgeTask, DelegationLoopMode } from '../shared/types.ts';
import { normalizeDelegationLoopMode } from '../shared/default-presets.ts';
import { getReworkStopReason, getWaitStopReason, isReusableConversationId } from '../shared/task-guards.ts';
import { appPluginDataDir } from '../server/desktop-wake.ts';
import { acquireDataDirLock } from '../server/data-dir-lock.ts';
import { writeJsonAtomic } from '../server/store.ts';

export interface HookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface HookPayload {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  lastUserInput?: string;
  cwd?: string;
  toolCall?: HookToolCall;
  terminationReason?: string;
  continuationActive?: boolean;
  fullyIdle?: boolean;
  error?: string;
}

interface ActiveSessionRecord {
  activatedAt: string;
  updatedAt: string;
  lastTool: string;
  lastTaskId: string | null;
  taskIds: string[];
  cwds: string[];
  continuedRuns?: string[];
}

type ActiveSessionsMap = Record<string, ActiveSessionRecord>;

const ORCHESTRATION_TOOLS = new Set([
  'dispatch_codex_task',
  'wait_codex_task',
  'get_codex_task',
  'list_codex_presets',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const DIRECT_EDIT_BYPASS_RE =
  /(?:你自己(?:直接)?(?:改|修改|写|编辑)|你直接(?:改|修改|写|编辑)|(?<![如果要是假如若倘])(?:不用|不要用|别用|跳过|暂停)\s*codex|(?:关闭|退出)(?:严格)?闭环|\bedit\s+directly\b|\bmodify\s+directly\b|\bdon'?t\s+use\s+codex\b|\bwithout\s+codex\b|\bbypass\s+codex\b|\bskip\s+codex\b)/i;

const CONDITIONAL_CODEX_RE = /(?:如果|要是|假如|若|倘若)[^，。,.!！；;\n]{0,8}(?:不用|不要用|别用)\s*codex/i;

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_TASK_IDS_PER_SESSION = 30;

export function resolveHookDataDir(artifactDirectory?: string): string {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.CODEX_BRIDGE_DATA_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const appData = appPluginDataDir();
  if (artifactDirectory && /[/\\]antigravity[/\\]brain[/\\]/i.test(artifactDirectory) && fs.existsSync(path.join(appData, 'tasks.json'))) return appData;
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'codex-bridge');
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    if (Array.isArray(fallback) !== Array.isArray(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath: string, data: unknown): boolean {
  try {
    writeJsonAtomic(filePath, data);
    return true;
  } catch {
    // Hooks must fail open and never crash on disk write error
    return false;
  }
}

function canonicalizePath(p: string): string {
  const resolved = path.resolve(p);
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = canonicalizePath(p);
  const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

function isPathInside(targetPath: string, parentDir: string): boolean {
  if (!targetPath || !parentDir) return false;
  const target = normalizePathForCompare(targetPath);
  const parent = normalizePathForCompare(parentDir);
  if (!parent) return false;
  return target === parent || target.startsWith(`${parent}/`);
}

function readDelegationLoopMode(dataDir: string): DelegationLoopMode {
  const settings = readJsonSafe<Partial<BridgeSettings>>(path.join(dataDir, 'settings.json'), {});
  return normalizeDelegationLoopMode(settings.delegationLoopMode);
}

function readTasks(dataDir: string): BridgeTask[] {
  return readJsonSafe<BridgeTask[]>(path.join(dataDir, 'tasks.json'), []);
}

function readActiveSessions(dataDir: string): ActiveSessionsMap {
  try {
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'active-sessions.json'), 'utf8'));
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) throw new Error('Invalid active sessions');
    return sessions;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

function pruneActiveSessions(sessions: ActiveSessionsMap, nowMs = Date.now()): ActiveSessionsMap {
  const entries = Object.entries(sessions)
    .filter(([, rec]) => {
      const ts = Date.parse(rec.updatedAt || rec.activatedAt);
      return Number.isFinite(ts) && nowMs - ts <= SESSION_TTL_MS;
    })
    .sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    .slice(0, MAX_SESSIONS);
  return Object.fromEntries(entries);
}

function parseInnerArgs(rawInner: unknown): Record<string, unknown> {
  if (rawInner && typeof rawInner === 'object' && !Array.isArray(rawInner)) {
    return rawInner as Record<string, unknown>;
  }
  if (typeof rawInner === 'string' && rawInner.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawInner);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON string
    }
  }
  return {};
}

function extractCodexBridgeCall(
  toolCall?: HookToolCall,
): { toolName: string; args: Record<string, unknown> } | null {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const name = toolCall.name.trim();
  const args = (toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {}) as Record<
    string,
    unknown
  >;

  if (name === 'call_mcp_tool' || name === 'mcp_tool') {
    const serverName = String(args.ServerName ?? args.serverName ?? args.server ?? '');
    const innerTool = String(args.ToolName ?? args.toolName ?? args.tool ?? '').trim();
    if (!/codex[-_]bridge/i.test(serverName) || !ORCHESTRATION_TOOLS.has(innerTool)) {
      return null;
    }
    const rawInner = args.Arguments ?? args.arguments ?? args.input;
    return { toolName: innerTool, args: parseInnerArgs(rawInner) };
  }

  const directMatch = name.match(
    /(?:^|[:_./-])(dispatch_codex_task|wait_codex_task|get_codex_task|list_codex_presets)$/i,
  );
  if (directMatch) {
    return { toolName: directMatch[1].toLowerCase(), args };
  }
  return null;
}

function uniquePushFront(list: string[], items: string[], maxLen: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...items, ...list]) {
    const v = raw.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= maxLen) break;
  }
  return out;
}

function findMatchedTasksForConversation(
  tasks: BridgeTask[],
  conversationId: string,
  session?: ActiveSessionRecord,
): BridgeTask[] {
  const trackedIds = new Set(session?.taskIds ?? []);
  return tasks.filter(
    (t) =>
      t.conversationId === conversationId ||
      t.desktopWake?.conversationId === conversationId ||
      trackedIds.has(t.id),
  );
}

function handlePostToolUse(payload: HookPayload, dataDir: string): Record<string, unknown> {
  if (typeof payload.error === 'string' && payload.error.trim()) return {};
  const call = extractCodexBridgeCall(payload.toolCall);
  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!call || !isReusableConversationId(convId)) return {};

  const nowIso = new Date().toISOString();
  const sessions = readActiveSessions(dataDir);
  const prev = sessions[convId];

  const collectedIds: string[] = [];
  if (typeof call.args.task_id === 'string' && call.args.task_id.trim()) {
    collectedIds.push(call.args.task_id.trim());
  }
  if (Array.isArray(call.args.task_ids)) {
    for (const item of call.args.task_ids) {
      if (typeof item === 'string' && item.trim()) collectedIds.push(item.trim());
    }
  }

  const collectedCwds: string[] = [];
  if (typeof call.args.cwd === 'string' && call.args.cwd.trim()) {
    collectedCwds.push(canonicalizePath(call.args.cwd.trim()));
  }

  // When a brand-new task is created via dispatch_codex_task, link its task ID from tasks.json
  // even if the model omitted conversation_id or waited inline via wait_seconds.
  if (call.toolName === 'dispatch_codex_task' && collectedIds.length === 0) {
    const tasks = readTasks(dataDir);
    const nowMs = Date.now();
    const waitSec =
      typeof call.args.wait_seconds === 'number' && Number.isFinite(call.args.wait_seconds)
        ? Math.max(0, Math.min(300, call.args.wait_seconds))
        : 0;
    const windowMs = Math.max(30_000, waitSec * 1000 + 30_000);
    const targetCwdNorm = collectedCwds[0] ? normalizePathForCompare(collectedCwds[0]) : '';
    const recent = tasks.find((t) => {
      const updatedMs = Date.parse(t.updatedAt || t.createdAt);
      const createdMs = Date.parse(t.createdAt);
      const isFresh =
        (Number.isFinite(updatedMs) && Math.abs(nowMs - updatedMs) <= windowMs) ||
        (Number.isFinite(createdMs) && Math.abs(nowMs - createdMs) <= windowMs);
      if (t.conversationId === convId && isFresh) return true;
      if ((!t.conversationId || t.conversationId === 'autonomous' || t.conversationId === 'manual') &&
          targetCwdNorm && normalizePathForCompare(t.cwd) === targetCwdNorm) {
        if (t.status === 'working' || t.status === 'queued') return true;
        if (isFresh) return true;
      }
      return false;
    });
    if (recent) {
      collectedIds.push(recent.id);
      if (recent.cwd) collectedCwds.push(recent.cwd);
    }
  }

  const mergedTaskIds = uniquePushFront(prev?.taskIds ?? [], collectedIds, MAX_TASK_IDS_PER_SESSION);
  const mergedCwds = uniquePushFront(prev?.cwds ?? [], collectedCwds, 16);

  sessions[convId] = {
    activatedAt: prev?.activatedAt ?? nowIso,
    updatedAt: nowIso,
    lastTool: call.toolName,
    lastTaskId: collectedIds[0] ?? prev?.lastTaskId ?? mergedTaskIds[0] ?? null,
    taskIds: mergedTaskIds,
    cwds: mergedCwds,
    continuedRuns: prev?.continuedRuns ?? [],
  };

  writeJsonSafe(path.join(dataDir, 'active-sessions.json'), pruneActiveSessions(sessions));
  return {};
}

function handlePreToolUse(payload: HookPayload, dataDir: string): Record<string, unknown> {
  const toolName = typeof payload.toolCall?.name === 'string' ? payload.toolCall.name.trim() : '';
  if (!EDIT_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  const mode = readDelegationLoopMode(dataDir);
  if (mode !== 'strict') {
    return { decision: 'allow' };
  }

  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!isReusableConversationId(convId)) {
    return { decision: 'allow' };
  }

  const sessions = readActiveSessions(dataDir);
  const session = sessions[convId];
  const tasks = readTasks(dataDir);
  const convTasks = findMatchedTasksForConversation(tasks, convId, session);

  // Plan A guarantee: conversations that have not used Codex Bridge are completely untouched.
  if (!session && convTasks.length === 0) {
    return { decision: 'allow' };
  }

  // User escape hatch: allow direct edits when the latest user message explicitly asks for it.
  if (
    typeof payload.lastUserInput === 'string' &&
    !CONDITIONAL_CODEX_RE.test(payload.lastUserInput) &&
    DIRECT_EDIT_BYPASS_RE.test(payload.lastUserInput)
  ) {
    return { decision: 'allow' };
  }

  const args = (payload.toolCall?.args ?? {}) as Record<string, unknown>;
  if (args.ArtifactMetadata) {
    return { decision: 'allow' };
  }

  const rawTarget =
    (typeof args.Path === 'string' && args.Path) ||
    (typeof args.TargetFile === 'string' && args.TargetFile) ||
    (typeof args.path === 'string' && args.path) ||
    (typeof args.file_path === 'string' && args.file_path) ||
    (typeof args.filePath === 'string' && args.filePath) ||
    '';

  if (!rawTarget.trim()) {
    return { decision: 'allow' };
  }

  const targetPath = path.isAbsolute(rawTarget)
    ? rawTarget
    : path.resolve(payload.cwd || process.cwd(), rawTarget);

  // Always exempt artifacts and Antigravity metadata dirs.
  if (payload.artifactDirectoryPath && isPathInside(targetPath, payload.artifactDirectoryPath)) {
    return { decision: 'allow' };
  }
  if (normalizePathForCompare(targetPath).includes('/.gemini/')) {
    return { decision: 'allow' };
  }

  // Only guard files inside active workspaces / task repositories.
  const guardedRoots = uniquePushFront(
    [],
    [
      ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
      ...(typeof payload.cwd === 'string' && payload.cwd.trim() ? [payload.cwd] : []),
      ...(session?.cwds ?? []),
      ...convTasks.map((t) => t.cwd),
    ],
    32,
  );

  if (guardedRoots.length > 0 && !guardedRoots.some((root) => isPathInside(targetPath, root))) {
    return { decision: 'allow' };
  }
  if (guardedRoots.length === 0 && isPathInside(targetPath, os.tmpdir())) {
    return { decision: 'allow' };
  }

  const matchingTask =
    convTasks.find((t) => isPathInside(targetPath, t.cwd)) ??
    convTasks[0] ??
    null;
  const suggestedTaskId = matchingTask?.id ?? session?.lastTaskId ?? null;
  const dispatchHint = suggestedTaskId
    ? `dispatch_codex_task(task_id="${suggestedTaskId}", prompt="<精确审查修改意见>")`
    : `dispatch_codex_task(title="...", cwd="...", prompt="<精确任务契约>")`;

  return {
    decision: 'deny',
    reason: [
      `Codex Bridge 严格委派闭环拦截：当前会话已启用 Codex Bridge 编排模式，AGY 仅负责规划、审查与验收，禁止直接修改工作区文件 (${path.basename(targetPath)})。`,
      `请将需要修改的内容整理为精确指令，调用 ${dispatchHint} 派回 Codex CLI 执行，按派发返回的 nextAction 接续审查。`,
      `如用户确实需要你亲手改代码，请让用户在对话中明确说明“你自己直接改”，或在 Codex Bridge 面板将「委派闭环模式」切换为「软引导 / 关闭」。`,
    ].join('\n'),
  };
}

function handleStop(payload: HookPayload, dataDir: string): Record<string, unknown> {
  const mode = readDelegationLoopMode(dataDir);
  if (mode === 'off') return {};

  // Never loop infinitely if Stop hook already forced continuation once this turn.
  if (payload.continuationActive || payload.fullyIdle === false || payload.error) return {};

  // Only intervene on normal turn completion; never block user cancel, errors, or budget caps.
  if (payload.terminationReason !== 'NO_TOOL_CALL' && payload.terminationReason !== 'model_stop') {
    return {};
  }

  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!isReusableConversationId(convId)) return {};

  const sessions = readActiveSessions(dataDir);
  const session = sessions[convId];
  const tasks = readTasks(dataDir);
  const matchedTasks = findMatchedTasksForConversation(tasks, convId, session);
  const activeTasks = matchedTasks.filter(
    (t) => !t.desktopWake && (t.status === 'working' || t.status === 'queued') && !getReworkStopReason(t),
  );

  if (activeTasks.length === 0 || getWaitStopReason(activeTasks, Date.now(), tasks)) return {};

  // 宿主不一定提供 continuationActive，因此每次运行的续跑额度必须落盘。
  const runKeys = activeTasks.map((task) => `${task.id}:${task.dispatchId || task.startedAt || task.createdAt}`);
  const continuedRuns = new Set(session?.continuedRuns);
  if (runKeys.every((key) => continuedRuns.has(key))) return {};
  const now = new Date().toISOString();
  sessions[convId] = {
    activatedAt: session?.activatedAt ?? now,
    updatedAt: now,
    lastTool: session?.lastTool ?? 'Stop',
    lastTaskId: session?.lastTaskId ?? activeTasks[0].id,
    taskIds: session?.taskIds ?? activeTasks.map((task) => task.id),
    cwds: session?.cwds ?? activeTasks.map((task) => task.cwd),
    // Keep every active run even when the queue exceeds the history limit.
    continuedRuns: uniquePushFront([...continuedRuns], runKeys, Math.max(64, runKeys.length)),
  };
  if (!writeJsonSafe(path.join(dataDir, 'active-sessions.json'), pruneActiveSessions(sessions))) return {};

  const idList = activeTasks.map((t) => t.id);
  const summary = activeTasks.map((t) => `${t.id} (${t.title}: ${t.status})`).join(', ');
  return {
    decision: 'continue',
    reason: `当前会话仍有未完成的 Codex Bridge 任务 (${summary})。请调用 wait_codex_task(task_ids=${JSON.stringify(idList)}, timeout_seconds=300)，遵循 nextAction；若返回 stop 则停止续跑并汇报，否则长等待后审查结果。本次运行不再重复强制续跑。`,
  };
}

export async function handleHookEvent(
  payload: HookPayload,
  dataDir = resolveHookDataDir(payload.artifactDirectoryPath),
): Promise<Record<string, unknown>> {
  const event = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
  let lock: Awaited<ReturnType<typeof acquireDataDirLock>> | undefined;
  try {
    if (event === 'PreToolUse') return handlePreToolUse(payload, dataDir);
    if (event !== 'PostToolUse' && event !== 'Stop') return {};
    if (event === 'PostToolUse' && !extractCodexBridgeCall(payload.toolCall)) return {};
    lock = await acquireDataDirLock(dataDir, 'sessions');
    return event === 'Stop' ? handleStop(payload, dataDir) : handlePostToolUse(payload, dataDir);
  } catch {
    // Preserve existing records if a hook cannot read or lock them.
    return {};
  } finally {
    lock?.release();
  }
}
