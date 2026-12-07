import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const pluginSrc = path.join(root, 'plugin');
const distSrc = path.join(root, 'dist');

const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-bridge');

if (
  !fs.existsSync(path.join(distSrc, 'server.mjs')) ||
  !fs.existsSync(path.join(distSrc, 'hook.mjs')) ||
  !fs.existsSync(path.join(distSrc, 'completion.mjs')) ||
  !fs.existsSync(path.join(distSrc, 'viewer.mjs')) ||
  !fs.existsSync(path.join(distSrc, 'doctor.mjs')) ||
  !fs.existsSync(path.join(distSrc, 'app.html'))
) {
  console.error('[codex-bridge] dist/ artifacts missing. Run `npm run build` first.');
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(pluginSrc, targetDir, { recursive: true, force: true });
fs.cpSync(distSrc, path.join(targetDir, 'dist'), { recursive: true, force: true });

console.log(`[codex-bridge] Installed Antigravity plugin to: ${targetDir}`);
