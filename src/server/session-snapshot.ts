import { open, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SessionEntry } from '../shared/types.ts';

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
