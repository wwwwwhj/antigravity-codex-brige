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

// 1b. Bundle standalone entry points for the hook, desktop Sidecar, viewer, and diagnostics.
await esbuild.build({
  entryPoints: {
    hook: path.join(root, 'src', 'hooks', 'cli.ts'),
    completion: path.join(root, 'src', 'sidecar', 'completion.ts'),
    viewer: path.join(root, 'src', 'server', 'viewer.ts'),
    doctor: path.join(root, 'src', 'doctor', 'cli.ts'),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outdir: distDir,
  outExtension: { '.js': '.mjs' },
});

// 2. Bundle MCP App UIs into inline self-contained HTML documents
async function buildHtmlBundle(entryFile, templateFile, outFile) {
  const uiResult = await esbuild.build({
    entryPoints: [path.join(root, 'src', 'ui', entryFile)],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: true,
    write: false,
  });

  const jsBundle = uiResult.outputFiles[0].text;
  const htmlTemplate = fs.readFileSync(path.join(root, 'src', 'ui', templateFile), 'utf8');
  const safeJs = jsBundle.replace(/<\/script>/gi, '<\\/script>');
  const finalHtml = htmlTemplate.replace(
    '<!-- SCRIPT_PLACEHOLDER -->',
    () => `<script>\n${safeJs}\n</script>`,
  );

  fs.writeFileSync(path.join(distDir, outFile), finalHtml, 'utf8');
}

await buildHtmlBundle('main.ts', 'index.html', 'app.html');
await buildHtmlBundle('task-card.ts', 'task-card.html', 'task-card.html');

const serverSizeKb = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
const hookSizeKb = (fs.statSync(path.join(distDir, 'hook.mjs')).size / 1024).toFixed(1);
const htmlSizeKb = (fs.statSync(path.join(distDir, 'app.html')).size / 1024).toFixed(1);
const cardSizeKb = (fs.statSync(path.join(distDir, 'task-card.html')).size / 1024).toFixed(1);
console.log(
  `[codex-bridge] Built dist/server.mjs (${serverSizeKb} KB), dist/hook.mjs (${hookSizeKb} KB), dist/completion.mjs, dist/viewer.mjs, dist/doctor.mjs, dist/app.html (${htmlSizeKb} KB) and dist/task-card.html (${cardSizeKb} KB)`,
);
