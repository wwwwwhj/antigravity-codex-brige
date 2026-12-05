import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { handleHookEvent } from '../src/hooks/delegation-guard.ts';
import { desktopDelivery, probeDesktopSidecar } from '../src/server/desktop-wake.ts';
import type { BridgeTask } from '../src/shared/types.ts';

it('hands desktop runs back to their exact conversation after verification, including across a sidecar restart', { timeout: 35_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desktop-'));
  const finish = path.join(dir, 'finish');
  const origin = randomUUID();
  const other = randomUUID();
  const stopHook = () => handleHookEvent({ hookEventName: 'Stop', conversationId: origin,
    terminationReason: 'model_stop', fullyIdle: true }, dir);
  const calls = () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  fs.writeFileSync(path.join(dir, 'calls.jsonl'), '');
  // Running `node exec ...` exercises the real runner and MCP transport without making a model request.
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ codexPath: process.execPath, maxConcurrent: 1, allowAutoVerify: true }));
  fs.writeFileSync(path.join(dir, 'exec'), `const fs = require('node:fs');
    function finish() { if (fs.existsSync('finish')) { watcher.close(); console.log('{"type":"turn.completed"}'); } }
    const watcher = fs.watch('.', finish); finish();`);
  fs.writeFileSync(path.join(dir, 'verify.cjs'), `const fs = require('node:fs');
    function release() { if (fs.existsSync('release-verify')) { watcher.close(); console.log('42'); } }
    const watcher = fs.watch('.', release); fs.writeFileSync('verifying', ''); release();`);
  fs.writeFileSync(path.join(dir, 'record.cjs'), `const fs = require('node:fs');
    if (process.argv.includes('--help')) { console.log('Usage: agentapi send-message <recipient_id> <content>'); process.exit(0); }
    fs.appendFileSync('calls.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
    if (fs.existsSync('reject-message')) process.exitCode = 1;`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'agentapi.bat'), `@echo off\r\n"${process.execPath}" "%~dp0record.cjs" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, 'agentapi'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'record.cjs')}" "$@"\n`, { mode: 0o700 });
  }

  const client = new Client({ name: 'desktop-test', version: '1' }, { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } });
  async function call(name: string, args: Record<string, unknown>, hostId: string | null = origin) {
    const res = await client.callTool({ name, arguments: args, _meta: hostId ? { 'antigravity.google/conversation_id': hostId } : {} });
    assert.ok(!res.isError, JSON.stringify(res.content));
    return res.structuredContent as { nextAction: string; dispatchStatus: string; taskId: string; task: BridgeTask & { runId: string } };
  }
  async function until(check: () => boolean | Promise<boolean>) {
    for (let n = 0; n < 150; n++) { if (await check()) return; await delay(25); }
    assert.fail('Timed out waiting for the fixture');
  }
  let sidecar: ReturnType<typeof spawn> | undefined;
  async function startSidecar() {
    const env = { ...process.env, PLUGIN_DATA: dir };
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
    Object.assign(env, { [pathKey]: dir + path.delimiter + process.env[pathKey] });
    sidecar = spawn(process.execPath, ['--experimental-strip-types', path.resolve('src/sidecar/completion.ts')], {
      cwd: dir, env, stdio: 'ignore', windowsHide: true,
    });
    await until(() => probeDesktopSidecar(dir));
  }
  async function stopSidecar() {
    if (sidecar && sidecar.exitCode === null && sidecar.signalCode === null) {
      const exited = once(sidecar, 'exit');
      sidecar.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stopSidecar();
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ['--experimental-strip-types', 'src/server/index.ts', '--data-dir=' + dir], stderr: 'ignore' }));
  await startSidecar();

  const args = { cwd: dir, prompt: 'private spec', conversation_id: other, verify_command: `"${process.execPath}" verify.cjs` };
  const first = await call('dispatch_codex_task', args);
  assert.equal(first.nextAction, 'end_turn');
  assert.equal(first.task.conversationId, origin);
  const queued = await call('dispatch_codex_task', args);
  assert.equal(queued.dispatchStatus, 'queued');
  assert.deepEqual(await stopHook(), {});
  await call('cancel_codex_task', { task_id: queued.taskId });
  assert.deepEqual(calls(), []);
  fs.writeFileSync(finish, '');
  await until(() => fs.existsSync(path.join(dir, 'verifying')));
  assert.deepEqual(calls(), []);
  fs.writeFileSync(path.join(dir, 'release-verify'), '');
  await until(() => desktopDelivery(dir, first.task.runId) === 'sent');
  const [command, recipient, message] = calls()[0];
  assert.equal(calls()[0].length, 3);
  assert.equal(command, 'send-message');
  assert.equal(recipient, origin);
  assert.ok(message.includes(first.taskId) && message.includes(first.task.runId));
  assert.doesNotMatch(message, /private spec/);
  const review = { task_id: first.taskId, run_id: first.task.runId, include_logs: false };
  await call('get_codex_task', { task_id: first.taskId });
  assert.equal((await call('get_codex_task', review, other)).nextAction, 'stop');
  assert.equal(desktopDelivery(dir, first.task.runId), 'sent');
  assert.equal((await call('get_codex_task', review)).task.verifyResult?.output.trim(), '42');
  assert.equal(desktopDelivery(dir, first.task.runId), 'read');
  const receipt = path.join(dir, 'desktop-wake', first.task.runId + '.read');
  const firstRead = fs.readFileSync(receipt, 'utf8');
  await call('get_codex_task', review);
  assert.equal(fs.readFileSync(receipt, 'utf8'), firstRead);

  fs.unlinkSync(finish);
  const rework = await call('dispatch_codex_task', { task_id: first.taskId, prompt: 'rework' });
  assert.equal(rework.nextAction, 'end_turn');
  assert.notEqual(rework.task.runId, first.task.runId);
  assert.equal((await call('get_codex_task', review)).nextAction, 'stop');
  await stopSidecar();
  fs.writeFileSync(finish, '');
  await call('wait_codex_task', { task_id: first.taskId, timeout_seconds: 5 });
  assert.equal(desktopDelivery(dir, rework.task.runId), 'pending');
  fs.writeFileSync(path.join(dir, 'reject-message'), '');
  await startSidecar();
  await until(() => desktopDelivery(dir, rework.task.runId) === 'failed');
  assert.deepEqual(calls().map(row => row[1]), [origin, origin]);
  await stopSidecar();
  await startSidecar();
  assert.equal(calls().length, 2);

  fs.unlinkSync(path.join(dir, 'reject-message'));
  await call('app_dispatch_approved_task', {
    task_id: first.taskId, draft_prompt: 'manual rerun', approved_command: args.verify_command, approved_cwd: dir,
  }, other);
  await until(() => calls().length === 3);
  const manual = calls()[2];
  assert.equal(manual[1], origin);
  assert.ok(manual[2].includes(first.taskId));
  assert.ok(!manual[2].includes(rework.task.runId));
  await stopSidecar();
  await startSidecar();
  assert.equal(calls().length, 3);

  fs.unlinkSync(finish);
  const untrusted = await call('dispatch_codex_task', args, null);
  assert.equal(untrusted.nextAction, 'wait');
  await call('cancel_codex_task', { task_id: untrusted.taskId });
  await stopSidecar();
  const fallback = await call('dispatch_codex_task', args);
  assert.equal(fallback.nextAction, 'wait');
  assert.equal((await stopHook()).decision, 'continue');
  await call('cancel_codex_task', { task_id: fallback.taskId });
});
