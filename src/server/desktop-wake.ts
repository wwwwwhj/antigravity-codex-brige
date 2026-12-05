import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeTask, DesktopDelivery } from '../shared/types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_ID = /^task_[a-zA-Z0-9_-]{1,100}$/;
const WAKE_DIR = 'desktop-wake';
const RESULT_SIGNAL = 'completed';

export function appPluginDataDir(): string {
  const override = process.env.PLUGIN_DATA || process.env.CODEX_BRIDGE_DATA_DIR;
  if (override) return path.resolve(override);
  const sidecarRoot = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.match(/^(.*)[/\\]sidecar_data[/\\]/i)?.[1];
  return path.join(sidecarRoot || path.join(os.homedir(), '.gemini', 'antigravity'), 'plugin_data', 'codex-bridge');
}

export function desktopConversationId(meta: Record<string, unknown> | undefined, hasAppUi: boolean): string | undefined {
  const id = meta?.['antigravity.google/conversation_id'];
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  const artifacts = meta?.['antigravity.google/artifacts_dir'];
  if (typeof artifacts === 'string') {
    const dir = artifacts.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    if (dir.endsWith(`/antigravity/brain/${id.toLowerCase()}`)) return id;
    if (/\/antigravity-(cli|ide)\/brain\//.test(dir)) return undefined;
  }
  return hasAppUi ? id : undefined;
}

// A per-dispatch acknowledgement distinguishes a live sidecar from files left behind on exit.
export async function probeDesktopSidecar(dataDir: string): Promise<boolean> {
  const dir = path.join(dataDir, WAKE_DIR);
  if (!fs.existsSync(dir)) return false;
  const name = `${randomUUID()}.probe`;
  const file = path.join(dir, name);
  return new Promise((resolve) => {
    let watcher: fs.FSWatcher | undefined;
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      watcher?.close();
      try { fs.rmSync(file, { force: true }); } catch { /* The sidecar also cleans up abandoned probes. */ }
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), 1200);
    try {
      watcher = fs.watch(dir, (_, changed) => {
        if ((!changed || changed === name) && !fs.existsSync(file)) finish(true);
      });
      watcher.on('error', () => finish(false));
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    } catch { finish(false); }
  });
}

export function signalDesktopResult(dataDir: string): boolean {
  // tasks.json is the durable source. Only committed results signal the sidecar, never streaming logs.
  try {
    fs.writeFileSync(path.join(dataDir, WAKE_DIR, RESULT_SIGNAL), randomUUID());
    return true;
  } catch (err) {
    console.error('[codex-bridge] Could not signal the desktop sidecar:', (err as Error).message);
    return false;
  }
}

// 读取回执单独持久化，避免 Sidecar 稍后写入发送结果时覆盖读取状态。
export function acknowledgeDesktopRead(dataDir: string, runId: string): void {
  if (!UUID.test(runId)) throw new Error('无效的运行 ID');
  const dir = path.join(dataDir, WAKE_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dir, runId + '.read'), new Date().toISOString(), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

export function desktopDelivery(dataDir: string, runId: string): DesktopDelivery {
  if (!UUID.test(runId)) return 'failed';
  if (fs.existsSync(path.join(dataDir, WAKE_DIR, runId + '.read'))) return 'read';
  try {
    const value = fs.readFileSync(path.join(dataDir, WAKE_DIR, `${runId}.receipt`), 'utf8');
    return value === 'sent' || value === 'failed' ? value : 'unconfirmed';
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'pending' : 'unconfirmed'; }
}

export function watchDesktopResults(
  dataDir: string,
  send: (conversationId: string, taskId: string, runId: string) => Promise<void>,
): fs.FSWatcher {
  const dir = path.join(dataDir, WAKE_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  async function deliver(task: BridgeTask) {
    const wake = task.desktopWake;
    if (!wake || (task.status !== 'done' && task.status !== 'failed') || !task.finishedAt ||
        !UUID.test(wake.runId) || !UUID.test(wake.conversationId) || !TASK_ID.test(task.id)) return;
    if (fs.existsSync(path.join(dir, wake.runId + '.read'))) return;
    const receipt = path.join(dir, `${wake.runId}.receipt`);
    try {
      // agentapi has no idempotency key. A crash after acceptance must not send a second review prompt.
      fs.writeFileSync(receipt, 'unconfirmed', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw err;
    }
    try {
      await send(wake.conversationId, task.id, wake.runId);
    } catch (err) {
      // A timeout or signal can arrive after the App accepted the message.
      const failure = err as { killed?: boolean; signal?: string };
      if (!failure.killed && !failure.signal) fs.writeFileSync(receipt, 'failed');
      console.error(`[codex-bridge] Desktop notification failed for ${task.id}:`, (err as Error).message);
      return;
    }
    fs.writeFileSync(receipt, 'sent');
  }

  const TRANSIENT_READ_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let rescanTimer: ReturnType<typeof setTimeout> | null = null;

  function scanResults(retry = 0) {
    let tasks: BridgeTask[];
    try { tasks = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8')); }
    catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      if ((code && TRANSIENT_READ_CODES.has(code)) && retry < 5) {
        if (!rescanTimer) {
          rescanTimer = setTimeout(() => {
            rescanTimer = null;
            scanResults(retry + 1);
          }, 100);
          rescanTimer.unref();
        }
        return;
      }
      console.error('[codex-bridge] Failed to read tasks.json in desktop sidecar:', (err as Error).message);
      return;
    }
    for (const task of tasks) {
      void deliver(task).catch(err => console.error('[codex-bridge] Desktop receipt error:', err));
    }
  }

  function handleFile(name: string) {
    if (name.endsWith('.probe') && UUID.test(name.slice(0, -6))) fs.rmSync(path.join(dir, name), { force: true });
    else if (name === RESULT_SIGNAL) scanResults();
  }

  function recover() {
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.probe')) handleFile(name);
    scanResults();
  }

  const watcher = fs.watch(dir, (_, name) => name ? handleFile(name) : recover());
  recover();
  return watcher;
}
