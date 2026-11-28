import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it('isolates panel data and admits one server per data directory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function connect() {
    const client = new Client({ name: 'test', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', 'src/server/index.ts', '--data-dir=' + dir],
      stderr: 'ignore',
    });
    t.after(() => client.close());
    await client.connect(transport);
    return client;
  }
  const first = await connect();
  const draft = await first.callTool({ name: 'push_codex_draft', arguments: {
    title: 'Test', prompt: 'private project instructions', cwd: dir,
    conversation_id: 'a', conversation_title: 'A',
  } });
  assert.ok(draft.structuredContent && typeof draft.structuredContent === 'object' && 'focusTaskId' in draft.structuredContent);
  assert.doesNotMatch(JSON.stringify(draft), /private project instructions/);
  const panel = await first.callTool({ name: 'open_codex_bridge', arguments: {} });
  assert.doesNotMatch(JSON.stringify(panel), /private project instructions/);
  await assert.rejects(connect());
  await first.close();
  const next = await connect();
  const state = await next.callTool({ name: 'app_get_state', arguments: {} });
  assert.match(JSON.stringify(state), /private project instructions/);

  // Autonomous orchestration tools: presets expose panel defaults, list_codex_tasks hides private prompts
  const presets = await next.callTool({ name: 'list_codex_presets', arguments: {} });
  const presetsStr = JSON.stringify(presets);
  assert.match(presetsStr, /defaultSandbox/);
  assert.match(presetsStr, /allowAutoVerify/);

  const listed = await next.callTool({ name: 'list_codex_tasks', arguments: {} });
  const listedStr = JSON.stringify(listed);
  assert.match(listedStr, /Test/);
  assert.doesNotMatch(listedStr, /private project instructions/);

  const tools = await next.listTools();
  const toolNames = tools.tools.map((tool) => tool.name);
  for (const required of ['dispatch_codex_task', 'wait_codex_task', 'list_codex_tasks', 'cancel_codex_task']) {
    assert.ok(toolNames.includes(required), `missing tool ${required}`);
  }
  await next.close();
});
