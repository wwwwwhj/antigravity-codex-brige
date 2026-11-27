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
  await next.close();
});
