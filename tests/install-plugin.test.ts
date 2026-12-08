import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
// @ts-expect-error The standalone installer is JavaScript outside the TypeScript project.
import { installPlugin } from '../scripts/install-plugin.mjs';

const manifests = ['hooks.json', 'mcp_config.json', 'plugin.json'];
const pluginFiles = [...manifests, 'assets/logo.svg', 'skills/bridge/SKILL.md', 'sidecars/completion/sidecar.json'];
const distFiles = ['server.mjs', 'hook.mjs', 'completion.mjs', 'viewer.mjs', 'doctor.mjs', 'app.html', 'task-card.html', 'assets/chunk.js'];
const artifacts = [...pluginFiles, ...distFiles.map(file => `dist/${file}`)];

function writeFiles(dir: string, files: string[], version: string) {
  for (const file of files) {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, `${version}: ${file}`, 'utf8');
  }
}

function fixture(t: TestContext, upgrade = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-install-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pluginSrc = path.join(root, 'plugin');
  const distSrc = path.join(root, 'dist');
  const configDir = path.join(root, '.gemini', 'config');
  const targetDir = path.join(configDir, 'plugins', 'codex-bridge');
  writeFiles(pluginSrc, pluginFiles, 'new');
  writeFiles(distSrc, distFiles, 'new');
  if (upgrade) writeFiles(targetDir, artifacts, 'old');
  return { root, configDir, options: { pluginSrc, distSrc, targetDir } };
}

function assertInstalled(dir: string, version: 'new' | 'old') {
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => entry.isFile())
    .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  assert.deepEqual(files.sort(), [...artifacts].sort());
  for (const file of artifacts) {
    const source = version === 'new' ? file.replace(/^dist\//, '') : file;
    assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), `${version}: ${source}`);
  }
}

function lockError(code: string) {
  return Object.assign(new Error(`Injected ${code}`), { code });
}

it('installs all artifacts with a staged swap and removes staging', (t) => {
  const { configDir, options } = fixture(t);
  assert.deepEqual(installPlugin(options), { mode: 'staged-swap', targetDir: options.targetDir });
  assertInstalled(options.targetDir, 'new');
  assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
});

it('runs the CLI with a differently cased Windows entry path', { skip: process.platform !== 'win32' }, (t) => {
  const { root, configDir, options } = fixture(t);
  const scriptDir = path.join(root, 'scripts');
  fs.mkdirSync(scriptDir);
  const script = path.join(scriptDir, 'install-plugin.mjs');
  fs.copyFileSync(new URL('../scripts/install-plugin.mjs', import.meta.url), script);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import os from 'node:os';
    import { pathToFileURL } from 'node:url';
    assert.equal(os.homedir(), process.env.BRIDGE_INSTALL_TEST_HOME);
    const script = process.argv[1];
    process.argv[1] = script.toUpperCase();
    await import(pathToFileURL(script));
  `, script], {
    encoding: 'utf8',
    env: { ...process.env, USERPROFILE: root, BRIDGE_INSTALL_TEST_HOME: root },
  });
  assert.match(output, /Installed Antigravity plugin/);
  assertInstalled(options.targetDir, 'new');
  assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
});

it('swaps the plugin directory and preserves the previous installation beside plugins', (t) => {
  const { configDir, options } = fixture(t, true);
  const result = installPlugin(options);
  assert.equal(result.mode, 'staged-swap');
  assert.equal(result.targetDir, options.targetDir);
  assert.ok(result.previousDir);
  const staging = path.dirname(result.previousDir);
  assert.equal(path.dirname(staging), configDir);
  assert.match(path.basename(staging), /^codex-bridge-install-/);
  assert.deepEqual(fs.readdirSync(staging), ['previous']);
  assertInstalled(options.targetDir, 'new');
  assertInstalled(result.previousDir, 'old');
});

for (const code of ['EBUSY', 'EPERM']) {
  it(`replaces Windows files atomically with manifests last after directory ${code}`, (t) => {
    const { configDir, options } = fixture(t, true);
    const { targetDir } = options;
    const replacements: string[] = [];
    const transientErrors = ['EBUSY', 'EPERM', 'EACCES'];
    const renameSync: typeof fs.renameSync = (src, dest) => {
      if (src === targetDir) throw lockError(code);
      assert.equal(path.dirname(String(src)), path.dirname(String(dest)));
      assert.match(path.basename(String(src)), /^\.codex-bridge-tmp-/);
      const file = path.relative(targetDir, String(dest)).split(path.sep).join('/');
      if (file === 'dist/server.mjs' && transientErrors.length) {
        assert.equal(fs.readFileSync(dest, 'utf8'), 'old: dist/server.mjs');
        throw lockError(transientErrors.shift()!);
      }
      fs.renameSync(src, dest);
      replacements.push(file);
    };

    assert.deepEqual(installPlugin({ ...options, platform: 'win32', renameSync }), {
      mode: 'in-place-atomic',
      targetDir,
    });
    assert.deepEqual(replacements.slice(-3), manifests);
    assert.deepEqual(replacements.slice(0, -3).sort(), artifacts.filter(file => !manifests.includes(file)).sort());
    assert.deepEqual(transientErrors, []);
    assertInstalled(targetDir, 'new');
    assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
  });
}

it('cleans up staging and temporary files when a destination stays locked', (t) => {
  const { configDir, options } = fixture(t, true);
  const { targetDir } = options;
  let attempts = 0;
  const renameSync: typeof fs.renameSync = (src, dest) => {
    if (src === targetDir) throw lockError('EBUSY');
    if (dest === path.join(targetDir, 'dist', 'server.mjs')) {
      attempts++;
      throw lockError('EPERM');
    }
    fs.renameSync(src, dest);
  };

  assert.throws(() => installPlugin({ ...options, platform: 'win32', renameSync }), { code: 'EPERM' });
  assert.equal(attempts, 5);
  assert.equal(fs.readFileSync(path.join(targetDir, 'dist', 'server.mjs'), 'utf8'), 'old: dist/server.mjs');
  assert.equal(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'), 'old: plugin.json');
  const entries = fs.readdirSync(targetDir, { recursive: true, withFileTypes: true });
  assert.ok(entries.every(entry => !entry.name.startsWith('.codex-bridge-tmp-')));
  assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
});

it('rolls back the original Windows directory when activating the staged directory fails', (t) => {
  const { configDir, options } = fixture(t, true);
  const renameSync: typeof fs.renameSync = (src, dest) => {
    if (path.basename(String(src)) === 'ready') throw lockError('EBUSY');
    fs.renameSync(src, dest);
  };
  assert.throws(() => installPlugin({ ...options, platform: 'win32', renameSync }), { code: 'EBUSY' });
  assertInstalled(options.targetDir, 'old');
  assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
});

for (const [platform, code] of [['linux', 'EBUSY'], ['win32', 'EACCES']] as const) {
  it(`propagates directory ${code} on ${platform} without falling back`, (t) => {
    const { configDir, options } = fixture(t, true);
    const renameSync: typeof fs.renameSync = (src) => {
      assert.equal(src, options.targetDir);
      throw lockError(code);
    };
    assert.throws(() => installPlugin({ ...options, platform, renameSync }), { code });
    assertInstalled(options.targetDir, 'old');
    assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
  });
}

it('rejects a missing artifact before renaming an existing plugin directory', (t) => {
  const { configDir, options } = fixture(t, true);
  fs.unlinkSync(path.join(options.distSrc, 'doctor.mjs'));
  const renameSync: typeof fs.renameSync = () => assert.fail('Renamed before staging was verified');
  assert.throws(() => installPlugin({ ...options, renameSync }), /Missing plugin artifact: dist\/doctor\.mjs/);
  assertInstalled(options.targetDir, 'old');
  assert.deepEqual(fs.readdirSync(configDir), ['plugins']);
});
