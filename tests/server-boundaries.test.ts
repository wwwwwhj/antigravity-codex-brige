import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it('isolates panel data and admits one server per data directory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function connect() {
    const client = new Client({ name: 'test', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', 'src/server/index.ts', '--data-dir=' + dir],
      env: { ...getDefaultEnvironment(), CODEX_BRIDGE_TASK_CARD_HTML: path.resolve('src/ui/task-card.html') },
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
  const beforeRestart = await first.callTool({ name: 'app_get_state', arguments: {} });
  await first.close();
  const tasksPath = path.join(dir, 'tasks.json');
  const fixtureTasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  fixtureTasks[0].status = 'done';
  fixtureTasks[0].logs = 'PRIVATE_LOG_MARKER'.repeat(4000);
  fixtureTasks[0].events.push({ id: 'history', kind: 'spec', timestamp: new Date().toISOString(), text: 'PRIVATE_HISTORY_MARKER'.repeat(4000) });
  const usageTime = new Date().toISOString();
  fixtureTasks[0].elapsedMs = 12_345;
  fixtureTasks[0].process = { phase: 'exited', lastEventAt: usageTime };
  const rolloutUsage = {
    source: 'rollout', inputTokens: 100, cachedInputTokens: 60, outputTokens: 10, totalTokens: 110,
    contextTokens: 90_000, contextWindow: 100_000, firstStepInputTokens: 80, firstStepCachedInputTokens: 50,
    reasoningOutputTokens: 4, cacheWriteInputTokens: 0, resolvedModel: 'test-model', resolvedEffort: 'high', steps: 2,
    sessionTotal: { inputTokens: 500, cachedInputTokens: 300, outputTokens: 40, totalTokens: 540 },
  };
  fixtureTasks[0].events.push(
    { id: 'used', kind: 'run', timestamp: usageTime, text: '', usage: {
      source: 'rollout', inputTokens: 200, cachedInputTokens: 180, outputTokens: 20, totalTokens: 220,
      steps: -1, contextWindow: 'invalid', sessionTotal: { inputTokens: 'invalid' },
    } },
    { id: 'used-again', kind: 'run', timestamp: usageTime, text: '本轮回退日志', usage: rolloutUsage },
    { id: 'invalid', kind: 'run', timestamp: usageTime, text: '', usage: { source: 'stdout', inputTokens: 'invalid' } },
  );
  fixtureTasks[0].files = [{ path: 'test.ts', absPath: path.join(dir, 'test.ts'), status: 'M', additions: 1, deletions: 0, diff: 'PRIVATE_DIFF_MARKER'.repeat(4000) }];
  fs.writeFileSync(tasksPath, JSON.stringify(fixtureTasks), 'utf8');
  const next = await connect();
  const state = await next.callTool({ name: 'app_get_state', arguments: {} });
  assert.match(JSON.stringify(state), /private project instructions/);
  const { snapshot } = state.structuredContent as {
    snapshot: { tasks: { events: { id: string; usage?: object }[] }[] };
  };
  assert.deepEqual(snapshot.tasks[0].events.find(event => event.id === 'used')?.usage, {
    source: 'rollout', inputTokens: 200, cachedInputTokens: 180, outputTokens: 20, totalTokens: 220,
  });
  assert.equal(snapshot.tasks[0].events.find(event => event.id === 'invalid')?.usage, undefined);
  type Versions = Record<string, string>;
  const known = (state.structuredContent as { taskVersions: Versions }).taskVersions;
  const poll = async (known_versions: Versions) => {
    const response = await next.callTool({ name: 'app_get_state', arguments: { known_versions } });
    return response.structuredContent as { delta: { tasks: { id: string }[] }; taskVersions: Versions };
  };
  const unchanged = await poll(known);
  assert.deepEqual(unchanged.delta.tasks, []);
  assert.doesNotMatch(JSON.stringify(unchanged), /PRIVATE_(LOG|DIFF|HISTORY)_MARKER/);
  const restarted = await poll((beforeRestart.structuredContent as { taskVersions: Versions }).taskVersions);
  assert.deepEqual(restarted.delta.tasks.map(task => task.id), Object.keys(known));
  const created = await next.callTool({ name: 'push_codex_draft', arguments: { cwd: dir, title: 'New', prompt: 'Test draft', conversation_id: 'test', conversation_title: 'Test' } });
  const newId = (created.structuredContent as { focusTaskId: string }).focusTaskId;
  const added = await poll(known);
  assert.deepEqual(added.delta.tasks.map(t => t.id), [newId]);
  await next.callTool({ name: 'app_delete_task', arguments: { task_id: newId } });
  const removed = await poll(added.taskVersions);
  assert.deepEqual(removed.taskVersions, known);

  // Autonomous orchestration tools: presets expose panel defaults & loop protocol, list_codex_tasks hides private prompts
  const presets = await next.callTool({ name: 'list_codex_presets', arguments: {} });
  const presetsStr = JSON.stringify(presets);
  assert.match(presetsStr, /defaultSandbox/);
  assert.match(presetsStr, /allowAutoVerify/);
  assert.match(presetsStr, /delegationLoopMode/);
  assert.match(presetsStr, /autoResumeRework/);
  assert.match(presetsStr, /编排与审核闭环协议/);
  assert.match(presetsStr, /同对话复用 Codex 会话: 关闭/);
  assert.match(presetsStr, /独立工作树: 关闭/);
  await next.callTool({ name: 'app_save_settings', arguments: { settings: {
    worktreeMode: true, conversationSessionReuse: true,
  } } });
  const worktreePresets = await next.callTool({ name: 'list_codex_presets', arguments: {} });
  assert.match(JSON.stringify(worktreePresets.content), /同对话复用 Codex 会话: 开启（空闲 60 分钟换新，上下文 ≥ 80% 换新）/);
  assert.match(JSON.stringify(worktreePresets.content), /独立工作树: 开启（同对话写任务串行复用同一工作树，不同对话并发隔离）/);
  await next.callTool({ name: 'app_save_settings', arguments: { settings: {
    conversationSessionIdleMinutes: 0, conversationSessionContextLimitPercent: 0,
  } } });
  const unlimitedPresets = await next.callTool({ name: 'list_codex_presets', arguments: {} });
  assert.match(JSON.stringify(unlimitedPresets.content), /同对话复用 Codex 会话: 开启（不限空闲时长，不限上下文占用）/);

  const listed = await next.callTool({ name: 'list_codex_tasks', arguments: {} });
  const listedStr = JSON.stringify(listed);
  assert.match(listedStr, /Test/);
  assert.doesNotMatch(listedStr, /private project instructions/);
  const usage = {
    ...rolloutUsage, inputTokens: 300, cachedInputTokens: 240, outputTokens: 30, totalTokens: 330,
    runCount: 2, cacheHitRate: 0.8,
  };
  assert.deepEqual((listed.structuredContent as { tasks: { usage: unknown }[] }).tasks[0].usage, usage);

  // Both text and structuredContent must respect the requested detail budget.
  const taskId = fixtureTasks[0].id;
  const session = await next.callTool({
    name: 'app_session_snapshot', arguments: { task_id: taskId, run_id: 'used-again' },
  });
  assert.deepEqual(session.structuredContent, {
    session: null, protocolVersion: 2, fallbackLog: '本轮回退日志', taskStatus: 'done',
    elapsedMs: 12_345, processPhase: 'exited', lastEventAt: usageTime,
  });
  await assert.rejects(next.callTool({
    name: 'app_cancel_task', arguments: { task_id: taskId, run_id: 'used-again' },
  }), /本轮任务已结束/);
  const compact = await next.callTool({ name: 'get_codex_task', arguments: {
    task_id: taskId, include_logs: false, max_diff_chars: 0,
  } });
  assert.doesNotMatch(JSON.stringify(compact), /PRIVATE_(LOG|DIFF|HISTORY)_MARKER|private project instructions/);
  assert.match(JSON.stringify(compact.content), /用量与缓存: 缓存命中 80% · 输入 300.*总计 330 \(累计 2 轮\)/);
  assert.deepEqual((compact.structuredContent as { task: { usage?: unknown } }).task.usage, usage);
  const detail = await next.callTool({ name: 'get_codex_task', arguments: {
    task_id: taskId, include_logs: true, max_diff_chars: 100,
  } });
  assert.ok(detail.structuredContent && typeof detail.structuredContent === 'object' && 'task' in detail.structuredContent);
  const detailTask = detail.structuredContent.task as { files: { diff: string }[]; logs: string };
  assert.equal(detailTask.files[0].diff.length, 100);
  assert.ok(detailTask.logs.length < 3100);
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_HISTORY_MARKER/);
  const waited = await next.callTool({ name: 'wait_codex_task', arguments: { task_id: taskId } });
  assert.ok(waited.structuredContent && typeof waited.structuredContent === 'object' && 'nextAction' in waited.structuredContent);
  assert.equal(waited.structuredContent.nextAction, 'review');
  assert.doesNotMatch(JSON.stringify(waited), /PRIVATE_(LOG|DIFF|HISTORY)_MARKER|private project instructions/);
  assert.ok(JSON.stringify(waited).length < 2000);

  const tools = await next.listTools();
  const toolNames = tools.tools.map((tool) => tool.name);
  for (const required of ['dispatch_codex_task', 'wait_codex_task', 'list_codex_tasks', 'cancel_codex_task']) {
    assert.ok(toolNames.includes(required), `missing tool ${required}`);
  }
  const cancelSchema = tools.tools.find(tool => tool.name === 'cancel_codex_task')?.inputSchema;
  assert.ok(cancelSchema?.properties?.task_id && cancelSchema.properties.conversation_id);
  assert.deepEqual(cancelSchema.required ?? [], []);

  const missingIds = await next.callTool({ name: 'cancel_codex_task', arguments: {} });
  assert.equal(missingIds.isError, true);
  assert.match(JSON.stringify(missingIds.content), /task_id 或 conversation_id/);
  const batch = await next.callTool({ name: 'cancel_codex_task', arguments: { conversation_id: ' a ' } });
  assert.equal(batch.isError, false);
  assert.deepEqual(batch.structuredContent, {
    ok: true, conversationId: 'a', cancelledIds: [], message: '该会话没有运行中或排队的任务。',
  });
  const single = await next.callTool({ name: 'cancel_codex_task', arguments: {
    task_id: taskId, conversation_id: 'a',
  } });
  assert.equal(single.isError, true);
  assert.deepEqual(single.structuredContent, {
    ok: false, message: '任务当前未在运行或排队', taskId, status: 'done',
  });

  for (const name of ['app_run_doctor', 'app_cancel_conversation', 'app_get_task_card']) {
    assert.deepEqual(tools.tools.find(tool => tool.name === name)?._meta?.ui, { visibility: ['app'] });
  }
  const getTaskMeta = tools.tools.find(tool => tool.name === 'get_codex_task')?._meta as
    | { ui?: { resourceUri?: string }; 'com.google.antigravity/ui'?: unknown }
    | undefined;
  assert.deepEqual(getTaskMeta?.ui, { resourceUri: 'ui://codex-bridge/task-card.html' });
  assert.equal(getTaskMeta?.['com.google.antigravity/ui'], undefined);

  const resources = await next.listResources();
  const cardResource = resources.resources.find((r) => r.uri === 'ui://codex-bridge/task-card.html');
  assert.equal(cardResource?.mimeType, 'text/html;profile=mcp-app');
  const cardHtml = await next.readResource({ uri: 'ui://codex-bridge/task-card.html' });
  assert.equal(cardHtml.contents[0]?.mimeType, 'text/html;profile=mcp-app');
  assert.match((cardHtml.contents[0] as { text?: string })?.text ?? '', /Codex Task Card/);

  const cardData = await next.callTool({
    name: 'app_get_task_card',
    arguments: { task_id: taskId, max_diff_chars: 20 },
  });
  assert.doesNotMatch(JSON.stringify(cardData), /PRIVATE_(LOG|HISTORY)_MARKER|private project instructions/);
  const cardTask = (cardData.structuredContent as { task: { id: string; files: { diff: string }[]; usage?: unknown } }).task;
  assert.equal(cardTask.id, taskId);
  assert.equal(cardTask.files[0].diff.length, 20);
  assert.deepEqual(cardTask.usage, usage);

  const missingCard = await next.callTool({ name: 'app_get_task_card', arguments: { task_id: 'missing-id' } });
  assert.equal(missingCard.isError, true);

  const appBatch = await next.callTool({ name: 'app_cancel_conversation', arguments: { conversation_id: ' a ' } });
  assert.deepEqual((appBatch.structuredContent as { dispatch: unknown }).dispatch, batch.structuredContent);
  const doctor = await next.callTool({ name: 'app_run_doctor', arguments: {} });
  assert.deepEqual(Object.keys(doctor.structuredContent ?? {}), ['report']);
  assert.match(JSON.stringify(doctor.structuredContent), /持有数据目录锁/);
  assert.doesNotMatch(JSON.stringify(doctor), /PRIVATE_(LOG|DIFF|HISTORY)_MARKER|private project instructions/);

  await next.close();
});
