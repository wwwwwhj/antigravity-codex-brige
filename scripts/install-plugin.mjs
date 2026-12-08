import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), '..');
const manifests = ['hooks.json', 'mcp_config.json', 'plugin.json'];
const retryDelaysMs = [15, 30, 60, 120, 0];
const transientLockCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleepSignal = new Int32Array(new SharedArrayBuffer(4));

function replaceFileAtomic(src, dest, renameSync) {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.codex-bridge-tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.copyFileSync(src, tmp);
    for (const delay of retryDelaysMs) {
      try {
        renameSync(tmp, dest);
        return;
      } catch (err) {
        if (!delay || !transientLockCodes.has(err?.code)) throw err;
        Atomics.wait(sleepSignal, 0, 0, delay);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * @param {{pluginSrc?: string, distSrc?: string, targetDir?: string, platform?: NodeJS.Platform, renameSync?: typeof fs.renameSync}} [options]
 * @returns {{mode: 'staged-swap' | 'in-place-atomic', targetDir: string, previousDir?: string}}
 */
export function installPlugin({
  pluginSrc = path.join(root, 'plugin'),
  distSrc = path.join(root, 'dist'),
  targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-bridge'),
  platform = process.platform,
  renameSync = fs.renameSync,
} = {}) {
  const configDir = path.dirname(path.dirname(targetDir));
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  // Stage beside the plugins directory so the host never discovers an incomplete copy.
  const staging = fs.mkdtempSync(path.join(configDir, 'codex-bridge-install-'));
  const ready = path.join(staging, 'ready');
  const previous = path.join(staging, 'previous');
  try {
    fs.cpSync(pluginSrc, ready, { recursive: true });
    fs.cpSync(distSrc, path.join(ready, 'dist'), { recursive: true });
    for (const file of [...manifests, 'dist/server.mjs', 'dist/hook.mjs',
      'dist/completion.mjs', 'dist/viewer.mjs', 'dist/doctor.mjs', 'dist/app.html', 'dist/task-card.html']) {
      if (!fs.statSync(path.join(ready, file), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing plugin artifact: ${file}. Run npm run build first.`);
      }
    }
    if (fs.existsSync(targetDir)) {
      try {
        renameSync(targetDir, previous);
      } catch (err) {
        if (platform !== 'win32' || (err?.code !== 'EBUSY' && err?.code !== 'EPERM')) throw err;
        const files = fs.readdirSync(ready, { recursive: true, withFileTypes: true })
          .filter(entry => !entry.isDirectory())
          .map(entry => path.relative(ready, path.join(entry.parentPath, entry.name)));
        // Publish manifests only after their payloads are in place, with the version marker last.
        files.sort((a, b) => manifests.indexOf(a.toLowerCase()) - manifests.indexOf(b.toLowerCase()));
        for (const file of files) {
          replaceFileAtomic(path.join(ready, file), path.join(targetDir, file), renameSync);
        }
        console.log(`[codex-bridge] Upgraded Antigravity plugin in place with atomic file replacement while its directory was busy: ${targetDir}`);
        return { mode: 'in-place-atomic', targetDir };
      }
    }
    try {
      renameSync(ready, targetDir);
    } catch (err) {
      if (fs.existsSync(previous)) renameSync(previous, targetDir);
      throw err;
    }
  } finally {
    if (fs.existsSync(previous)) {
      console.log(`[codex-bridge] Previous installation preserved at: ${previous}`);
    } else {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  console.log(`[codex-bridge] Installed Antigravity plugin to: ${targetDir}`);
  return fs.existsSync(previous)
    ? { mode: 'staged-swap', targetDir, previousDir: previous }
    : { mode: 'staged-swap', targetDir };
}

function comparablePath(file) {
  const canonical = fs.realpathSync.native(path.resolve(file));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

if (process.argv[1] && fs.existsSync(process.argv[1])
  && comparablePath(process.argv[1]) === comparablePath(scriptPath)) {
  installPlugin();
}
