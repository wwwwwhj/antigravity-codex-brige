import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const pluginSrc = path.join(root, 'plugin');
const distSrc = path.join(root, 'dist');

const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-bridge');

const configDir = path.dirname(path.dirname(targetDir));
fs.mkdirSync(path.dirname(targetDir), { recursive: true });
// Stage beside the plugins directory so the host never discovers an incomplete copy.
const staging = fs.mkdtempSync(path.join(configDir, 'codex-bridge-install-'));
const ready = path.join(staging, 'ready');
const previous = path.join(staging, 'previous');
try {
  fs.cpSync(pluginSrc, ready, { recursive: true });
  fs.cpSync(distSrc, path.join(ready, 'dist'), { recursive: true });
  for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json', 'dist/server.mjs', 'dist/hook.mjs',
    'dist/completion.mjs', 'dist/viewer.mjs', 'dist/doctor.mjs', 'dist/app.html']) {
    if (!fs.statSync(path.join(ready, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing plugin artifact: ${file}. Run npm run build first.`);
    }
  }
  if (fs.existsSync(targetDir)) fs.renameSync(targetDir, previous);
  try {
    fs.renameSync(ready, targetDir);
  } catch (err) {
    if (fs.existsSync(previous)) fs.renameSync(previous, targetDir);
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
