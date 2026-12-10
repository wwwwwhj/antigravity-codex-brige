import { open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CodexRateLimitsSnapshot,
  RateLimitWindow,
  RunUsage,
  SessionEntry,
  SessionPage,
  SessionPlanStep,
  TokenUsageCounts,
} from '../shared/types.ts';
import { parseShellOutput } from '../shared/shell-output.ts';
import { parseCodexUsageCounts, sumTokenUsage, tokenCount } from '../shared/usage.ts';

async function findRollout(dir: string, id: string, depth = 0): Promise<string | undefined> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries.reverse()) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('-' + id + '.jsonl')) return file;
    if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) {
      const found = await findRollout(file, id, depth + 1);
      if (found) return found;
    }
  }
}

function extractPatchFiles(patchText: string): string[] {
  const seen = new Set<string>();
  const codexPatch = patchText.startsWith('*** Begin Patch');
  for (const line of patchText.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/)
      ?? line.match(/^\*\*\* Move to:\s*(.+)$/)
      ?? (!codexPatch ? line.match(/^\+\+\+ b\/(.+)$/) : null);
    const file = match?.[1]?.trim();
    if (file && file !== '/dev/null') seen.add(file);
  }
  return Array.from(seen);
}

function parsePlanSteps(rawPlan: unknown): SessionPlanStep[] {
  if (!Array.isArray(rawPlan)) return [];
  const steps: SessionPlanStep[] = [];
  for (const item of rawPlan) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const step = typeof rec.step === 'string' ? rec.step.trim() : '';
    if (!step) continue;
    const status = rec.status === 'completed' || rec.status === 'in_progress' ? rec.status : 'pending';
    steps.push({ step, status });
  }
  return steps;
}

function parseToolOutput(raw: string): ReturnType<typeof parseShellOutput> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed?.output === 'string') {
        const meta = parsed.metadata as Record<string, unknown> | undefined;
        const exitCode = typeof meta?.exit_code === 'number' && Number.isSafeInteger(meta.exit_code)
          ? meta.exit_code
          : undefined;
        const duration = meta?.duration_seconds;
        return {
          text: parsed.output,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? { durationSec: duration } : {}),
        };
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }
  return parseShellOutput(raw, true);
}

function completedMessageText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map(part => ['text', 'Text', 'input_text'].includes(part?.type) && typeof part.text === 'string'
    ? part.text : '').join('');
}

function completedCommandDuration(duration: { secs?: number; nanos?: number } | undefined): number | undefined {
  const { secs, nanos = 0 } = duration ?? {};
  if (typeof secs !== 'number' || !Number.isSafeInteger(secs) || secs < 0 ||
      !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return;
  return Math.round((secs + nanos / 1e9) * 10000) / 10000;
}

interface PtyContext {
  parents: Map<string, string>;
  completed: Set<string>;
  pollIds: Set<string>;
}

interface PtyPoll {
  sessionId?: string;
  parentCallId?: string;
  pure: boolean;
}

type PtyLookup = PtyPoll & { sessionId: string };
const PTY_RUNNING_HEADER = /process running with session id/i;

export function parseTranscript(text: string, precedingText = ''): SessionEntry[] {
  return parseTranscriptPage(text, precedingText).entries;
}

function parseTranscriptPage(text: string, precedingText: string, collectPtyPolls = false, context?: PtyContext) {
  if (precedingText && !precedingText.endsWith('\n')) precedingText += '\n';
  const entries: SessionEntry[] = [];
  const planCalls = new Set<string>();
  const toolCalls = new Set<string>();
  const completedImages = new Set<string>();
  const completedCommandIds = new Set(context?.completed);
  const ptySessionToCallId = new Map(context?.parents);
  const writeStdinPolls = new Map<string, PtyPoll>();
  const pagePolls = new Set<PtyPoll>();
  let previousMessageCompleted = false;

  function addMessage(entry: SessionEntry, completed = false): void {
    const previous = entries.at(-1);
    if ((completed || previousMessageCompleted) && previous?.kind === entry.kind && previous.text === entry.text &&
        (!previous.phase || !entry.phase || previous.phase === entry.phase)) {
      if (!previous.phase && entry.phase) previous.phase = entry.phase;
    } else {
      entries.push(entry);
    }
    previousMessageCompleted = completed;
  }

  function addPlan(entry: SessionEntry & { plan: SessionPlanStep[] }): void {
    if (entry.callId) planCalls.add(entry.callId);
    const previous = entries.at(-1);
    if (previous?.kind === 'plan' && previous.plan?.length === entry.plan.length &&
        previous.plan.every((step, i) => step.step === entry.plan[i].step && step.status === entry.plan[i].status)) {
      entries[entries.length - 1] = { ...previous, ...entry, text: entry.text || previous.text };
    } else {
      entries.push(entry);
    }
  }

  let offset = 0;
  for (const line of (precedingText + text).split('\n')) {
    const inPage = offset >= precedingText.length;
    // Previous-page records restore call associations for this page without being returned again.
    if (offset === precedingText.length) entries.length = 0;
    offset += line.length + 1;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const p = record?.payload;
    if (!p) continue;
    const ts = typeof record.timestamp === 'string' && record.timestamp ? { timestamp: record.timestamp } : {};
    if (record.type === 'event_msg') {
      const item = p.type === 'item_completed' ? p.item : undefined;
      if (item?.type === 'UserMessage' || item?.type === 'AgentMessage') {
        const message = completedMessageText(item.content);
        if (message.trim()) {
          addMessage({
            kind: item.type === 'UserMessage' ? 'user' : 'assistant',
            text: message,
            ...(item.type === 'AgentMessage' && ['commentary', 'final_answer'].includes(item.phase)
              ? { phase: item.phase } : {}),
            ...ts,
          }, true);
        }
      } else if (item?.type === 'Reasoning' && Array.isArray(item.summary_text)) {
        const summary = (item.summary_text as unknown[])
          .map(part => typeof part === 'string' ? part.trim() : '').filter(Boolean).join('\n\n');
        if (summary) addMessage({ kind: 'reasoning', text: summary, ...ts }, true);
      } else if (item?.type === 'CommandExecution' && typeof item.id === 'string') {
        if (completedCommandIds.has(item.id)) continue;
        completedCommandIds.add(item.id);
        if (item.process_id != null) ptySessionToCallId.set(String(item.process_id), item.id);
        const durationSec = completedCommandDuration(item.duration);
        entries.push({
          kind: 'output', callId: item.id, replaceOutput: true,
          text: typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
          ...(Number.isSafeInteger(item.exit_code) ? { exitCode: item.exit_code } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...ts,
        });
      } else if (item?.type === 'ImageView' && typeof item.path === 'string' && item.path.trim()) {
        const callId = typeof item.id === 'string' ? item.id : undefined;
        if (callId !== undefined) {
          if (toolCalls.has(callId)) continue;
          toolCalls.add(callId);
          completedImages.add(callId);
        }
        entries.push({ kind: 'tool', ...(callId !== undefined ? { callId } : {}), label: '查看图片', text: item.path.trim(), ...ts });
      } else if (item?.type === 'Plan' || p.type === 'plan_update') {
        const plan = parsePlanSteps(item?.plan ?? item?.steps ?? p.plan);
        if (plan.length > 0) {
          const explanation = item?.explanation ?? p.explanation;
          addPlan({
            kind: 'plan',
            text: typeof explanation === 'string' ? explanation.trim() : '',
            plan,
            ...ts,
          });
        }
      } else if (['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
        addMessage({
          kind: p.type === 'user_message' ? 'user' : 'assistant',
          text: p.message,
          ...(['commentary', 'final_answer'].includes(p.phase) ? { phase: p.phase } : {}),
          ...ts,
        });
      } else if (p.type === 'agent_reasoning' && typeof p.text === 'string' && p.text.trim()) {
        addMessage({ kind: 'reasoning', text: p.text.trim(), ...ts });
      } else if (p.type === 'error' && typeof p.message === 'string' && p.message.trim()) {
        entries.push({ kind: 'error', text: p.message.trim(), ...ts });
      } else if (p.type === 'turn_aborted') {
        const reason = typeof p.reason === 'string' && p.reason ? `（${p.reason}）` : '';
        entries.push({ kind: 'status', text: p.reason === 'interrupted' ? '本轮已中止' : `本轮已中断${reason}`, ...ts });
      }
      continue;
    }
    if (record.type !== 'response_item' || typeof p.call_id !== 'string') continue;
    const callId = p.call_id;
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const completed = completedCommandIds.has(callId);
      if (typeof p.output !== 'string' || (completed && !PTY_RUNNING_HEADER.test(p.output))) continue;
      const { sessionId, ...output } = parseToolOutput(p.output);
      const poll = writeStdinPolls.get(callId);
      // The running header can still be the only PTY identifier when a completion has no process_id.
      if (!poll && sessionId !== undefined && p.type === 'function_call_output' && !context?.pollIds.has(callId)) {
        ptySessionToCallId.set(sessionId, callId);
      }
      if (completed) continue;
      if (poll) {
        if (inPage && collectPtyPolls) pagePolls.add(poll);
        const { parentCallId, pure } = poll;
        if (parentCallId !== undefined) {
          if (!completedCommandIds.has(parentCallId)) entries.push({ kind: 'output', callId: parentCallId, ...output, ...ts });
          continue;
        }
        if (pure) {
          if (output.text.trim() || (output.exitCode !== undefined && output.exitCode !== 0)) {
            entries.push({ kind: 'output', ...output, ...ts });
          }
          continue;
        }
      }
      if (!planCalls.has(callId) || output.text.trim() !== 'Plan updated') {
        entries.push({ kind: 'output', callId, ...output, ...ts });
      }
    } else if (['function_call', 'custom_tool_call'].includes(p.type) && typeof p.name === 'string') {
      if (completedImages.has(callId)) continue;
      const raw = p.arguments ?? p.input;
      if (typeof raw !== 'string') continue;
      if (['exec_command', 'shell_command', 'shell'].includes(p.name)) {
        let args;
        try { args = JSON.parse(raw); } catch { continue; }
        const cmd = args?.cmd ?? args?.command;
        if (typeof cmd === 'string' || Array.isArray(cmd)) {
          entries.push({ kind: 'command', callId, text: Array.isArray(cmd) ? cmd.join(' ') : cmd, ...ts });
          continue;
        }
      }
      if (p.name === 'write_stdin') {
        try {
          const args = JSON.parse(raw);
          const sessionId = args?.session_id == null ? undefined : String(args.session_id);
          const parentCallId = sessionId === undefined ? undefined : ptySessionToCallId.get(sessionId);
          const poll = { sessionId, parentCallId, pure: args?.chars === '' };
          writeStdinPolls.set(callId, poll);
          if (inPage && collectPtyPolls) pagePolls.add(poll);
          if (parentCallId !== undefined || poll.pure) continue;
        } catch {
          // Fall back to generic tool entry
        }
      }
      if (p.name === 'update_plan') {
        try {
          const args = JSON.parse(raw) as Record<string, unknown>;
          const plan = parsePlanSteps(args?.plan);
          if (plan.length > 0) {
            addPlan({
              kind: 'plan',
              callId,
              label: p.name,
              text: typeof args?.explanation === 'string' ? args.explanation.trim() : '',
              plan,
              ...ts,
            });
            continue;
          }
        } catch {
          // Fall back to generic tool entry
        }
      }
      if (p.name === 'apply_patch') {
        const files = extractPatchFiles(raw);
        entries.push({
          kind: 'patch',
          callId,
          label: p.name,
          text: raw,
          ...(files.length ? { files } : {}),
          ...ts,
        });
        continue;
      }
      toolCalls.add(callId);
      entries.push({ kind: 'tool', callId, label: p.name, text: raw, ...ts });
    }
  }
  // A completed command's aggregate includes every provisional PTY fragment already seen.
  return {
    entries: entries.filter(entry => entry.kind !== 'output' || entry.callId === undefined ||
      entry.replaceOutput || !completedCommandIds.has(entry.callId)),
    ptyLookups: Array.from(pagePolls).filter((poll): poll is PtyLookup => poll.sessionId !== undefined &&
      (poll.parentCallId === undefined || !completedCommandIds.has(poll.parentCallId))),
  };
}

const PAGE_BYTES = 128 * 1024;
const PTY_SCAN_CHUNK_BYTES = 256 * 1024;
const PTY_LOOKBACK_BYTES = 4 * 1024 * 1024;

async function readPtyLookback(
  read: (start: number, end: number) => Promise<Buffer>,
  start: number,
  partialLine: Buffer,
  lookups: readonly PtyLookup[],
): Promise<PtyContext> {
  const sessions = new Set(lookups.map(poll => poll.sessionId));
  const starts: Array<{ sessionId: string; callId: string }> = [];
  const completed = new Set<string>();
  const polls = new Set<string>();
  let parts = [partialLine];

  function inspectLine(): void {
    const line = Buffer.concat(parts.reverse()).toString('utf8');
    parts = [];
    const completion = line.includes('"item_completed"') && line.includes('"CommandExecution"');
    const running = line.includes('"function_call_output"') && PTY_RUNNING_HEADER.test(line);
    const polling = line.includes('"function_call"') && line.includes('"write_stdin"');
    // Rollouts can contain multi-megabyte image blobs. Only decode JSON for PTY metadata candidates.
    if (!completion && !running && !polling) return;
    let record;
    try { record = JSON.parse(line); } catch { return; }
    const p = record?.payload;
    if (record?.type === 'event_msg' && p?.type === 'item_completed' &&
        p.item?.type === 'CommandExecution' && typeof p.item.id === 'string') {
      completed.add(p.item.id);
      const sessionId = p.item.process_id == null ? undefined : String(p.item.process_id);
      if (sessionId !== undefined && sessions.has(sessionId)) starts.push({ sessionId, callId: p.item.id });
    } else if (record?.type === 'response_item' && typeof p?.call_id === 'string') {
      if (p.type === 'function_call' && p.name === 'write_stdin') polls.add(p.call_id);
      if (p.type === 'function_call_output' && typeof p.output === 'string') {
        const sessionId = parseToolOutput(p.output).sessionId;
        if (sessionId !== undefined && sessions.has(sessionId)) starts.push({ sessionId, callId: p.call_id });
      }
    }
  }

  const limit = Math.max(0, start + PAGE_BYTES - PTY_LOOKBACK_BYTES);
  for (let end = start; end > limit;) {
    const from = Math.max(limit, end - PTY_SCAN_CHUNK_BYTES);
    const chunk = await read(from, end);
    for (let edge = chunk.length; edge > 0;) {
      const newline = chunk.lastIndexOf(10, edge - 1);
      parts.push(chunk.subarray(newline + 1, edge));
      if (newline < 0) break;
      inspectLine();
      edge = newline;
    }
    end = from;
  }
  if (limit === 0 && parts.length) inspectLine();

  const parents = new Map<string, string>();
  for (const { sessionId, callId } of starts) {
    // A prior write_stdin reply can carry the same running header as the original exec.
    if (!polls.has(callId) && !parents.has(sessionId)) parents.set(sessionId, callId);
  }
  const relatedCompletions = new Set<string>();
  for (const poll of lookups) {
    const callId = poll.parentCallId !== undefined && !polls.has(poll.parentCallId)
      ? poll.parentCallId : parents.get(poll.sessionId);
    if (callId !== undefined && completed.has(callId)) relatedCompletions.add(callId);
  }
  return { parents, completed: relatedCompletions, pollIds: polls };
}

const VIEWED_FILE_CACHE_MAX = 32;
const NEGATIVE_CACHE_TTL_MS = 5_000;
type SessionCursor = { before?: number; after?: number };

// 缓存已定位路径与短期未命中记录，避免 --ephemeral 或尚未落盘时每秒递归遍历整个 sessions 目录。
const viewedFileCache = new Map<string, { path: string | null; checkedAt: number }>();

export function clearSessionSnapshotCache(): void {
  viewedFileCache.clear();
}

function setViewedFileCache(key: string, entry: { path: string | null; checkedAt: number }): void {
  viewedFileCache.delete(key);
  viewedFileCache.set(key, entry);
  if (viewedFileCache.size > VIEWED_FILE_CACHE_MAX) {
    const oldest = viewedFileCache.keys().next().value;
    if (oldest !== undefined) viewedFileCache.delete(oldest);
  }
}

async function resolveViewedFilePath(root: string, id: string, forceRefresh = false): Promise<string | undefined> {
  const key = `${root}\0${id}`;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = viewedFileCache.get(key);
    if (cached) {
      setViewedFileCache(key, cached);
      if (cached.path !== null) return cached.path;
      if (now - cached.checkedAt < NEGATIVE_CACHE_TTL_MS) return undefined;
    }
  }
  const file = await findRollout(path.join(root, 'sessions'), id) ?? await findRollout(path.join(root, 'archived_sessions'), id);
  setViewedFileCache(key, { path: file ?? null, checkedAt: now });
  return file;
}

async function statOrRelocate(root: string, id: string): Promise<{ path: string; size: number } | undefined> {
  let file = await resolveViewedFilePath(root, id);
  if (!file) return undefined;
  try {
    const info = await stat(file);
    return { path: file, size: info.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    file = await resolveViewedFilePath(root, id, true);
    if (!file) return undefined;
    try {
      const info = await stat(file);
      return { path: file, size: info.size };
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw retryError;
    }
  }
}

export async function readSessionSnapshot(id?: string, cursor: SessionCursor = {},
  root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): Promise<SessionPage | undefined> {
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return;
  const forward = cursor.after !== undefined;
  const located = await statOrRelocate(root, id);
  if (!located) return;
  // 增量轮询且文件大小未变化时直接短路，避免多余的 open/read/close 与解析开销。
  if (forward && located.size === cursor.after) {
    return { sessionId: id, entries: [], before: cursor.after, after: cursor.after, moreAfter: false };
  }
  let handle;
  try {
    handle = await open(located.path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const relocated = await resolveViewedFilePath(root, id, true);
    if (!relocated) return;
    handle = await open(relocated, 'r');
  }
  try {
    const { size } = await handle.stat();
    if (forward && size === cursor.after) {
      return { sessionId: id, entries: [], before: cursor.after, after: cursor.after, moreAfter: false };
    }
    const read = async (start: number, end: number) => {
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      return buffer.subarray(0, bytesRead);
    };
    let start = forward ? Math.min(size, cursor.after!) : Math.max(0, Math.min(size, cursor.before ?? size) - PAGE_BYTES);
    let end = forward ? Math.min(size, start + PAGE_BYTES) : Math.min(size, cursor.before ?? size);
    // 游标始终落在完整 JSONL 记录之间。跨页的大记录必须读全，末尾半行留给下一次轮询。
    const chunks = [await read(start, end)];
    if (forward) {
      while (end < size && !chunks.at(-1)!.includes(10)) {
        const next = Math.min(size, end + PAGE_BYTES);
        chunks.push(await read(end, next));
        end = next;
      }
    } else {
      while (start > 0) {
        const prev = Math.max(0, start - PAGE_BYTES);
        const prefix = await read(prev, start);
        const newline = prefix.lastIndexOf(10);
        chunks.unshift(prefix.subarray(newline + 1));
        start = prev + newline + 1;
        if (newline >= 0) break;
      }
    }
    const buffer = Buffer.concat(chunks);
    let length = buffer.lastIndexOf(10) + 1;
    if (end === size && length < buffer.length) {
      // 兼容最后一条完整记录没有换行的旧文件，未写完的 JSON 则保留游标。
      try { JSON.parse(buffer.toString('utf8', length)); length = buffer.length; } catch { /* 尚未写完 */ }
    }
    const prefixStart = Math.max(0, start - PAGE_BYTES);
    const prefix = start > 0 && length > 0 ? await read(prefixStart, start) : Buffer.alloc(0);
    // Skip a potentially partial first record in the bounded context read.
    const firstNewline = prefix.indexOf(10);
    const prefixOffset = prefixStart === 0 ? 0 : firstNewline < 0 ? prefix.length : firstNewline + 1;
    const precedingText = prefix.toString('utf8', prefixOffset);
    const text = buffer.toString('utf8', 0, length);
    let { entries, ptyLookups } = parseTranscriptPage(text, precedingText, prefixStart > 0);
    if (ptyLookups.length) {
      const partialLine = prefix.subarray(0, firstNewline < 0 ? prefix.length : firstNewline);
      const context = await readPtyLookback(read, prefixStart, partialLine, ptyLookups);
      if (context.parents.size || context.completed.size ||
          ptyLookups.some(poll => poll.parentCallId !== undefined && context.pollIds.has(poll.parentCallId))) {
        entries = parseTranscriptPage(text, precedingText, false, context).entries;
      }
    }
    return { sessionId: id, entries, before: start,
      after: start + length, moreAfter: forward && end < size };
  } finally {
    await handle.close();
  }
}

function parseRateLimitWindow(raw: unknown): RateLimitWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.used_percent !== 'number' || !Number.isFinite(obj.used_percent)) return null;
  const usedPercent = Math.max(0, Math.min(100, obj.used_percent));
  const windowMinutes =
    typeof obj.window_minutes === 'number' && Number.isFinite(obj.window_minutes) && obj.window_minutes > 0
      ? obj.window_minutes
      : 0;
  let resetsAtIso: string | null = null;
  if (typeof obj.resets_at === 'number' && Number.isFinite(obj.resets_at) && obj.resets_at > 0) {
    const ms = obj.resets_at < 1e12 ? obj.resets_at * 1000 : obj.resets_at;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) resetsAtIso = d.toISOString();
  }
  return { usedPercent, windowMinutes, resetsAtIso };
}

/**
 * Extract originator and source client metadata from the leading lines of rollout JSONL text.
 */
export function parseSessionMetaFromHead(
  text: string,
): { originator: string | null; sourceClient: string | null } {
  const lines = text.split('\n', 25);
  for (const line of lines) {
    const raw = line.trim();
    if (!raw || !raw.startsWith('{')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.type !== 'session_meta' || !record.payload || typeof record.payload !== 'object') continue;
    const p = record.payload as Record<string, unknown>;
    const originator =
      typeof p.originator === 'string' && p.originator.trim() ? p.originator.trim() : null;
    let sourceClient: string | null = null;
    if (typeof p.source === 'string' && p.source.trim()) {
      sourceClient = p.source.trim();
    } else if (p.source && typeof p.source === 'object' && !Array.isArray(p.source)) {
      const keys = Object.keys(p.source as Record<string, unknown>);
      if (keys.length > 0 && keys[0].trim()) {
        sourceClient = keys[0].trim();
      }
    }
    return { originator, sourceClient };
  }
  return { originator: null, sourceClient: null };
}

interface RolloutUsageSample {
  total: TokenUsageCounts;
  last: TokenUsageCounts;
  contextWindow?: number;
}

function sameTotal(a: TokenUsageCounts, b: TokenUsageCounts): boolean {
  return a.inputTokens === b.inputTokens && a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens && a.totalTokens === b.totalTokens;
}

function rolloutDelta(first: RolloutUsageSample, last: RolloutUsageSample): TokenUsageCounts {
  const delta = (key: keyof TokenUsageCounts) =>
    Math.max(0, (last.total[key] ?? 0) - Math.max(0, (first.total[key] ?? 0) - (first.last[key] ?? 0)));
  const inputTokens = delta('inputTokens');
  const outputTokens = delta('outputTokens');
  return {
    inputTokens,
    cachedInputTokens: Math.min(delta('cachedInputTokens'), inputTokens),
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(last.total.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: delta('reasoningOutputTokens') } : {}),
    ...(last.total.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: delta('cacheWriteInputTokens') } : {}),
  };
}

interface RolloutTelemetry {
  rateLimits: CodexRateLimitsSnapshot | null;
  codexErrorInfo: string | null;
  usage: RunUsage | null;
  sawRunStart: boolean;
}

interface RunTelemetryOptions {
  sinceIso?: string;
  startAtOrBeforeIso?: string;
}

export function parseRolloutTelemetry(
  text: string,
  sourceSessionId?: string,
  options?: RunTelemetryOptions & { fromStart?: boolean },
): RolloutTelemetry {
  const lines = text.split('\n');
  let rateLimits: CodexRateLimitsSnapshot | null = null;
  let codexErrorInfo: string | null = null;
  let seenTaskComplete = false;
  const startedAt = Date.parse(options?.sinceIso ?? '');
  const sinceMs = startedAt - 5_000;
  const hasSince = options?.sinceIso !== undefined;
  const latestStart = options?.startAtOrBeforeIso ? Date.parse(options.startAtOrBeforeIso) : Infinity;
  let earliestTimestamp = Infinity;
  let sawBoundary = false;
  let sawPreviousCompletion = false;
  let context: { resolvedModel?: string; resolvedEffort?: string } | undefined;
  const samples: RolloutUsageSample[] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || !raw.startsWith('{')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
    if (Number.isFinite(timestamp)) earliestTimestamp = Math.min(earliestTimestamp, timestamp);
    if (!record.payload || typeof record.payload !== 'object') continue;
    const p = record.payload as Record<string, unknown>;
    const isEvent = record.type === 'event_msg';
    const isContext = record.type === 'turn_context';
    // 快速续跑时，上一轮的完成记录仍可能落在时间容差内。
    if (hasSince && isEvent && p.type === 'task_complete' && timestamp < startedAt) sawPreviousCompletion = true;
    if (hasSince ? timestamp >= sinceMs && !sawPreviousCompletion : !sawBoundary) {
      if (isContext && !context) {
        context = {
          ...(typeof p.model === 'string' && p.model.trim() ? { resolvedModel: p.model.trim() } : {}),
          ...(typeof p.effort === 'string' && p.effort.trim() ? { resolvedEffort: p.effort.trim() } : {}),
        };
      }
      if ((isContext || (isEvent && p.type === 'task_started')) && (!hasSince || timestamp <= latestStart)) {
        sawBoundary = true;
      }
      if (isEvent && p.type === 'token_count' && p.info && typeof p.info === 'object') {
        const info = p.info as Record<string, unknown>;
        const total = parseCodexUsageCounts(info.total_token_usage);
        const lastStep = parseCodexUsageCounts(info.last_token_usage);
        if (total && lastStep) {
          const sample = { total, last: lastStep, contextWindow: tokenCount(info.model_context_window) };
          const adjacent = samples.at(-1);
          if (adjacent && sameTotal(adjacent.total, total)) {
            // 保留同一累计值最初出现的请求以及它的上下文。
            samples[samples.length - 1] = sample;
          } else {
            samples.push(sample);
          }
        }
      }
    }
    if (!isEvent) continue;

    if (!seenTaskComplete) {
      if (p.type === 'task_complete') {
        seenTaskComplete = true;
        const err = p.error as Record<string, unknown> | null | undefined;
        if (err && typeof err.codex_error_info === 'string' && err.codex_error_info.trim()) {
          codexErrorInfo = err.codex_error_info.trim();
        }
      } else if (!codexErrorInfo && p.type === 'error' && typeof p.codex_error_info === 'string' && p.codex_error_info.trim()) {
        codexErrorInfo = p.codex_error_info.trim();
      }
    }

    if (!rateLimits && p.type === 'token_count' && p.rate_limits && typeof p.rate_limits === 'object') {
      const rl = p.rate_limits as Record<string, unknown>;
      const primary = parseRateLimitWindow(rl.primary);
      const secondary = parseRateLimitWindow(rl.secondary);
      if (primary || secondary) {
        const ts = typeof record.timestamp === 'string' && record.timestamp.trim()
          ? record.timestamp
          : new Date().toISOString();
        rateLimits = {
          capturedAt: ts,
          ...(sourceSessionId ? { sourceSessionId } : {}),
          planType: typeof rl.plan_type === 'string' ? rl.plan_type : null,
          limitId: typeof rl.limit_id === 'string' ? rl.limit_id : null,
          primary,
          secondary,
        };
      }
    }

  }

  if (rateLimits) {
    const headMeta = parseSessionMetaFromHead(text);
    if (headMeta.originator) rateLimits.sourceOriginator = headMeta.originator;
    if (headMeta.sourceClient) rateLimits.sourceClient = headMeta.sourceClient;
  }

  const first = samples.at(-1);
  const last = samples[0];
  const usage: RunUsage | null = first && last
    ? {
      ...(last.total.inputTokens >= first.total.inputTokens && last.total.outputTokens >= first.total.outputTokens
        ? rolloutDelta(first, last) : samples.map(sample => sample.last).reduce(sumTokenUsage)),
      source: 'rollout',
      steps: samples.length,
      firstStepInputTokens: first.last.inputTokens,
      firstStepCachedInputTokens: first.last.cachedInputTokens,
      contextTokens: last.last.inputTokens,
      ...(last.contextWindow !== undefined ? { contextWindow: last.contextWindow } : {}),
      ...context,
      sessionTotal: last.total,
    }
    : null;
  const sawRunStart = options?.fromStart === true || sawBoundary || earliestTimestamp < sinceMs;
  return { rateLimits, codexErrorInfo, usage, sawRunStart };
}

async function readTailChunk(
  filePath: string,
  maxBytes = 256 * 1024,
): Promise<{ text: string; fromStart: boolean } | null> {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const offset = size - length;
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const text = buffer.toString('utf8', 0, bytesRead);
    return {
      text: offset > 0 ? text.slice(text.indexOf('\n') + 1) : text,
      fromStart: offset === 0,
    };
  } finally {
    await handle.close();
  }
}

async function readHeadMeta(
  filePath: string,
  maxBytes = 128 * 1024,
): Promise<{ originator: string | null; sourceClient: string | null }> {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    if (length <= 0) return { originator: null, sourceClient: null };
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return parseSessionMetaFromHead(buffer.toString('utf8', 0, bytesRead));
  } catch {
    return { originator: null, sourceClient: null };
  } finally {
    await handle.close();
  }
}

async function attachHeadMetaIfNeeded(
  filePath: string,
  rateLimits: CodexRateLimitsSnapshot | null,
  fromStart: boolean,
): Promise<void> {
  if (!rateLimits || fromStart) return;
  if (rateLimits.sourceOriginator && rateLimits.sourceClient) return;
  const headMeta = await readHeadMeta(filePath);
  if (!rateLimits.sourceOriginator && headMeta.originator) {
    rateLimits.sourceOriginator = headMeta.originator;
  }
  if (!rateLimits.sourceClient && headMeta.sourceClient) {
    rateLimits.sourceClient = headMeta.sourceClient;
  }
}

export async function readSessionTelemetry(
  id?: string,
  codexHome?: string,
  options?: RunTelemetryOptions,
): Promise<RolloutTelemetry | null> {
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return null;
  const root = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file =
    (await findRollout(path.join(root, 'sessions'), id)) ??
    (await findRollout(path.join(root, 'archived_sessions'), id));
  if (!file) return null;
  try {
    let chunk = await readTailChunk(file);
    if (!chunk) return null;
    let telemetry = parseRolloutTelemetry(chunk.text, id, { ...options, fromStart: chunk.fromStart });
    if (!chunk.fromStart && !telemetry.sawRunStart) {
      const expanded = await readTailChunk(file, 2 * 1024 * 1024);
      if (expanded?.text) {
        chunk = expanded;
        telemetry = parseRolloutTelemetry(chunk.text, id, { ...options, fromStart: chunk.fromStart });
      }
    }
    if (!chunk.text) return null;
    await attachHeadMetaIfNeeded(file, telemetry.rateLimits, chunk.fromStart);
    return telemetry;
  } catch {
    return null;
  }
}

function extractSessionIdFromFilename(name: string): string | undefined {
  const match = name.match(/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.jsonl$/i);
  return match?.[1];
}

/**
 * Passively scan the newest local Codex rollout files for the latest rate-limits snapshot.
 */
export async function readLatestLocalRateLimits(
  codexHome?: string,
): Promise<CodexRateLimitsSnapshot | null> {
  const root = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsRoot = path.join(root, 'sessions');
  const candidates: Array<{ file: string; name: string; mtimeMs: number }> = [];

  async function visit(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (depth < 3 && entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) {
        await visit(file, depth + 1);
      } else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        const info = await stat(file).catch(() => null);
        if (info) candidates.push({ file, name: entry.name, mtimeMs: info.mtimeMs });
      }
    }
  }

  await visit(sessionsRoot, 0);
  // Resumed sessions keep their original filename even after receiving new quota events.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let latest: CodexRateLimitsSnapshot | null = null;
  let firstHitIndex: number | undefined;
  for (const [index, item] of candidates.slice(0, 64).entries()) {
    // Observation timestamps can be slightly out of order relative to file mtimes.
    if (firstHitIndex !== undefined && index > firstHitIndex + 8) break;
    try {
      const chunk = await readTailChunk(item.file);
      if (!chunk?.text) continue;
      const { rateLimits } = parseRolloutTelemetry(chunk.text, extractSessionIdFromFilename(item.name));
      if (!rateLimits) continue;
      firstHitIndex ??= index;
      if (!latest || Date.parse(rateLimits.capturedAt) > Date.parse(latest.capturedAt)) {
        await attachHeadMetaIfNeeded(item.file, rateLimits, chunk.fromStart);
        latest = { ...rateLimits, sourceKind: 'local_codex' };
      }
    } catch {
      continue;
    }
  }
  return latest;
}
