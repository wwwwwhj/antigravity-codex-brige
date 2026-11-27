import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server into a standalone ESM file (dist/server.mjs)
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(distDir, 'server.mjs'),
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});

// 2. Bundle MCP App UI into an inline self-contained HTML document (dist/app.html)
const uiResult = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'main.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  minify: true,
  write: false,
});

const jsBundle = uiResult.outputFiles[0].text;
const htmlTemplate = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');
const safeJs = jsBundle.replace(/<\/script>/gi, '<\\/script>');
const finalHtml = htmlTemplate.replace(
  '<!-- SCRIPT_PLACEHOLDER -->',
  () => `<script>\n${safeJs}\n</script>`,
);

fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf8');

const serverSizeKb = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
const htmlSizeKb = (fs.statSync(path.join(distDir, 'app.html')).size / 1024).toFixed(1);
console.log(`[codex-bridge] Built dist/server.mjs (${serverSizeKb} KB) and dist/app.html (${htmlSizeKb} KB)`);
