import { open, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CodexRateLimitsSnapshot, RateLimitWindow, SessionEntry } from '../shared/types.ts';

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
  const commands = new Set<string>();
  for (const line of text.split('\n')) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const p = record?.payload;
    if (!p) continue;
    if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
      entries.push({ kind: p.type === 'user_message' ? 'user' : 'assistant', text: p.message });
    } else if (record.type === 'response_item' && p.type === 'function_call' && ['exec_command', 'shell_command', 'shell'].includes(p.name)) {
      let args;
      try { args = JSON.parse(p.arguments); } catch { continue; }
      const command = args?.cmd ?? args?.command;
      if (typeof command !== 'string' && !Array.isArray(command)) continue;
      commands.add(p.call_id);
      entries.push({ kind: 'command', text: Array.isArray(command) ? command.join(' ') : command });
    } else if (record.type === 'response_item' && p.type === 'function_call_output' && commands.delete(p.call_id) && typeof p.output === 'string') {
      entries.push({ kind: 'output', text: p.output });
    }
  }
  return entries;
}

export async function readSessionSnapshot(id?: string) {
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return;
  const root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = await findRollout(path.join(root, 'sessions'), id) ?? await findRollout(path.join(root, 'archived_sessions'), id);
  if (!file) return;
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    // 固定读取边界，避免运行中追加的内容混入快照或超大会话拖慢面板。
    const length = Math.min(size, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const offset = size - length;
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const text = buffer.toString('utf8', 0, bytesRead);
    return { entries: parseTranscript(offset ? text.slice(text.indexOf('\n') + 1) : text), truncated: offset > 0 };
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

/**
 * Extract the latest non-empty rate-limit snapshot and latest turn error code from rollout JSONL text.
 */
export function parseRolloutTelemetry(
  text: string,
  sourceSessionId?: string,
): { rateLimits: CodexRateLimitsSnapshot | null; codexErrorInfo: string | null } {
  const lines = text.split('\n');
  let rateLimits: CodexRateLimitsSnapshot | null = null;
  let codexErrorInfo: string | null = null;
  let seenTaskComplete = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || !raw.startsWith('{')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.type !== 'event_msg' || !record.payload || typeof record.payload !== 'object') continue;
    const p = record.payload as Record<string, unknown>;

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

    if (rateLimits && seenTaskComplete) break;
  }

  if (rateLimits) {
    const headMeta = parseSessionMetaFromHead(text);
    if (headMeta.originator) rateLimits.sourceOriginator = headMeta.originator;
    if (headMeta.sourceClient) rateLimits.sourceClient = headMeta.sourceClient;
  }

  return { rateLimits, codexErrorInfo };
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
): Promise<{ rateLimits: CodexRateLimitsSnapshot | null; codexErrorInfo: string | null } | null> {
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return null;
  const root = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file =
    (await findRollout(path.join(root, 'sessions'), id)) ??
    (await findRollout(path.join(root, 'archived_sessions'), id));
  if (!file) return null;
  try {
    const chunk = await readTailChunk(file);
    if (!chunk?.text) return null;
    const telemetry = parseRolloutTelemetry(chunk.text, id);
    await attachHeadMetaIfNeeded(file, telemetry.rateLimits, chunk.fromStart);
    return telemetry;
  } catch {
    return null;
  }
}

async function listSortedDirsDesc(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && /^\d{2,4}$/.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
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
  const candidates: Array<{ file: string; name: string }> = [];

  try {
    const years = await listSortedDirsDesc(sessionsRoot);
    for (const year of years) {
      const yearDir = path.join(sessionsRoot, year);
      const months = await listSortedDirsDesc(yearDir);
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = await listSortedDirsDesc(monthDir);
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          let entries;
          try {
            entries = await readdir(dayDir, { withFileTypes: true });
          } catch {
            continue;
          }
          const files = entries
            .filter((e) => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'))
            .map((e) => e.name)
            .sort((a, b) => b.localeCompare(a));
          for (const name of files) {
            candidates.push({ file: path.join(dayDir, name), name });
            if (candidates.length >= 8) break;
          }
          if (candidates.length >= 8) break;
        }
        if (candidates.length >= 8) break;
      }
      if (candidates.length >= 8) break;
    }

    // Fallback: direct rollout files under sessionsRoot if flat layout
    if (candidates.length === 0) {
      const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of entries
        .filter((e) => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'))
        .sort((a, b) => b.name.localeCompare(a.name))
        .slice(0, 8)) {
        candidates.push({ file: path.join(sessionsRoot, entry.name), name: entry.name });
      }
    }
  } catch {
    return null;
  }

  for (const item of candidates) {
    try {
      const chunk = await readTailChunk(item.file);
      if (!chunk?.text) continue;
      const telemetry = parseRolloutTelemetry(chunk.text, extractSessionIdFromFilename(item.name));
      if (telemetry.rateLimits) {
        await attachHeadMetaIfNeeded(item.file, telemetry.rateLimits, chunk.fromStart);
        return {
          ...telemetry.rateLimits,
          sourceKind: 'local_codex',
        };
      }
    } catch {
      continue;
    }
  }

  return null;
}
