import { open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CodexRateLimitsSnapshot, RateLimitWindow, RunUsage, SessionEntry, SessionPage, TokenUsageCounts } from '../shared/types.ts';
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

export function parseTranscript(text: string): SessionEntry[] {
  const entries: SessionEntry[] = [];
  for (const line of text.split('\n')) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const p = record?.payload;
    if (!p) continue;
    if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
      entries.push({ kind: p.type === 'user_message' ? 'user' : 'assistant', text: p.message,
        ...(['commentary', 'final_answer'].includes(p.phase) ? { phase: p.phase } : {}) });
    }
    if (record.type !== 'response_item' || typeof p.call_id !== 'string') continue;
    const callId = p.call_id;
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      if (typeof p.output === 'string') entries.push({ kind: 'output', callId, text: p.output });
    } else if (['function_call', 'custom_tool_call'].includes(p.type) && typeof p.name === 'string') {
      const raw = p.arguments ?? p.input;
      if (typeof raw !== 'string') continue;
      if (['exec_command', 'shell_command', 'shell'].includes(p.name)) {
        let args;
        try { args = JSON.parse(raw); } catch { continue; }
        const cmd = args?.cmd ?? args?.command;
        if (typeof cmd === 'string' || Array.isArray(cmd)) {
          entries.push({ kind: 'command', callId, text: Array.isArray(cmd) ? cmd.join(' ') : cmd });
          continue;
        }
      }
      entries.push({ kind: p.name === 'apply_patch' ? 'patch' : 'tool', callId, label: p.name, text: raw });
    }
  }
  return entries;
}

const PAGE_BYTES = 128 * 1024;
type SessionCursor = { before?: number; after?: number };

// 查看器通常持续跟随同一个文件；归档移动后重新定位即可。
let viewedFile: { id: string; root: string; path: string } | undefined;

async function openViewedFile(root: string, id: string) {
  if (viewedFile?.root === root && viewedFile.id === id) {
    try { return await open(viewedFile.path, 'r'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const file = await findRollout(path.join(root, 'sessions'), id) ?? await findRollout(path.join(root, 'archived_sessions'), id);
  if (!file) return;
  const handle = await open(file, 'r');
  viewedFile = { root, id, path: file };
  return handle;
}

export async function readSessionSnapshot(id?: string, cursor: SessionCursor = {},
  root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): Promise<SessionPage | undefined> {
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return;
  const handle = await openViewedFile(root, id);
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    const read = async (start: number, end: number) => {
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      return buffer.subarray(0, bytesRead);
    };
    const forward = cursor.after !== undefined;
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
    return { sessionId: id, entries: parseTranscript(buffer.toString('utf8', 0, length)), before: start,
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
