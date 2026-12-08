import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { handleHookEvent } from '../src/hooks/delegation-guard.ts';
import { BridgeStore } from '../src/server/store.ts';

function makeEnv(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-hook-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { dataDir, workspace, artifacts };
}

describe('Codex Bridge session-scoped delegation hooks', () => {
  it('merges overlapping CLI updates to both shared and independent conversations', async (t) => {
    const { dataDir } = makeEnv(t);
    const ids = Array.from({ length: 8 }, (_, i) => `task_${i}`);
    await Promise.all(ids.map((id, i) => new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, ['--experimental-strip-types', 'src/hooks/cli.ts', '--event=PostToolUse'], {
        env: { ...process.env, PLUGIN_DATA: dataDir }, timeout: 10_000,
      }, err => err ? reject(err) : resolve());
      child.stdin!.end(JSON.stringify({
        conversationId: i < 4 ? 'shared' : id,
        toolCall: { name: 'wait_codex_task', args: { task_id: id } },
      }));
    })));
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'active-sessions.json'), 'utf8'));
    assert.deepEqual(sessions.shared.taskIds.sort(), ids.slice(0, 4));
    for (const id of ids.slice(4)) assert.deepEqual(sessions[id].taskIds, [id]);
  });

  it('leaves conversations that never used Codex Bridge completely untouched (Plan A)', async (t) => {
    const { dataDir, workspace, artifacts } = makeEnv(t);
    new BridgeStore(dataDir); // initializes default strict mode

    const res = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-ordinary',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        cwd: workspace,
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'app.ts') },
        },
      },
      dataDir,
    );
    assert.deepEqual(res, { decision: 'allow' });
  });

  it('denies workspace edits after Codex Bridge is engaged in strict mode, while exempting artifacts and explicit user bypass', async (t) => {
    const { dataDir, workspace, artifacts } = makeEnv(t);
    const store = new BridgeStore(dataDir);
    store.upsertTask({
      id: 'task_review_1',
      conversationId: 'conv-codex',
      conversationTitle: 'Feature',
      project: 'workspace',
      cwd: workspace,
      branch: 'main',
      templateId: '',
      templateName: '自动派发',
      title: 'Implement feature',
      draftPrompt: 'Build X',
      verifyCommand: 'npm test',
      sandbox: 'workspace-write',
      model: '',
      reasoningEffort: '',
      ephemeral: false,
      codexSessionId: 'thr_abc',
      status: 'done',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      elapsedMs: 1200,
      events: [],
      logs: '',
      lastMessage: 'done',
      errorMessage: null,
      verifyResult: null,
      files: [],
    });

    // Activate via PostToolUse on call_mcp_tool
    const post = await handleHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-codex',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-bridge_codex_bridge',
            ToolName: 'wait_codex_task',
            Arguments: { task_id: 'task_review_1' },
          },
        },
      },
      dataDir,
    );
    assert.deepEqual(post, {});

    // Workspace code edit is blocked with actionable rework hint
    const denied = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-codex',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        lastUserInput: '继续审查并修好问题',
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'feature.ts') },
        },
      },
      dataDir,
    );
    assert.equal(denied.decision, 'deny');
    assert.match(String(denied.reason), /task_review_1/);
    assert.match(String(denied.reason), /dispatch_codex_task/);

    // Artifact writes remain allowed
    const allowArtifact = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-codex',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        toolCall: {
          name: 'write_file',
          args: { Path: path.join(artifacts, 'review-notes.md') },
        },
      },
      dataDir,
    );
    assert.deepEqual(allowArtifact, { decision: 'allow' });

    // Conditional mention of "不用 codex" must NOT accidentally bypass strict mode
    const denyConditional = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-codex',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        lastUserInput: '如果不用 codex 会很慢，还是继续用 codex 做吧',
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'feature.ts') },
        },
      },
      dataDir,
    );
    assert.equal(denyConditional.decision, 'deny');

    // Explicit user bypass phrase allows direct edit
    const allowBypass = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-codex',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        lastUserInput: '这个小改动你自己直接改吧，不用 codex',
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'feature.ts') },
        },
      },
      dataDir,
    );
    assert.deepEqual(allowBypass, { decision: 'allow' });

    // Switching panel setting to advisory allows edits
    store.saveSettings({ delegationLoopMode: 'advisory' });
    const allowAdvisory = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-codex',
        workspacePaths: [workspace],
        artifactDirectoryPath: artifacts,
        lastUserInput: '继续',
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'feature.ts') },
        },
      },
      dataDir,
    );
    assert.deepEqual(allowAdvisory, { decision: 'allow' });
  });

  it('links newly dispatched tasks even when conversation_id was omitted and enforces Stop hook safely', async (t) => {
    const { dataDir, workspace } = makeEnv(t);
    const store = new BridgeStore(dataDir);
    const now = new Date().toISOString();
    store.upsertTask({
      id: 'task_running_99',
      conversationId: 'autonomous',
      conversationTitle: 'Antigravity 自动编排',
      project: 'workspace',
      cwd: workspace,
      branch: 'main',
      templateId: '',
      templateName: '自动派发',
      title: 'Long refactor',
      draftPrompt: 'Refactor',
      verifyCommand: '',
      sandbox: 'workspace-write',
      model: '',
      reasoningEffort: '',
      ephemeral: false,
      codexSessionId: null,
      status: 'working',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
      elapsedMs: 0,
      events: [],
      logs: '',
      lastMessage: '',
      errorMessage: null,
      verifyResult: null,
      files: [],
    });

    // PostToolUse links task_running_99 by cwd + freshness
    await handleHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-auto-link',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-bridge_codex_bridge',
            ToolName: 'dispatch_codex_task',
            Arguments: { title: 'Long refactor', cwd: workspace, prompt: 'Refactor' },
          },
        },
      },
      dataDir,
    );

    // Stop hook forces continuation while task_running_99 is working
    const stopContinue = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-auto-link',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir,
    );
    assert.equal(stopContinue.decision, 'continue');
    assert.match(String(stopContinue.reason), /task_running_99/);

    // Guardrail: never loops when continuationActive is already true
    const stopAlreadyContinued = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-auto-link',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      },
      dataDir,
    );
    assert.deepEqual(stopAlreadyContinued, {});

    // Guardrail: never blocks user cancellation
    const stopCanceled = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-auto-link',
        terminationReason: 'USER_CANCELED',
        continuationActive: false,
      },
      dataDir,
    );
    assert.deepEqual(stopCanceled, {});

    const stopPayload = { conversationId: 'conv-auto-link', terminationReason: 'model_stop', fullyIdle: true };
    const callCli = () => JSON.parse(execFileSync(process.execPath,
      ['--experimental-strip-types', 'src/hooks/cli.ts', '--event=Stop'], {
        input: JSON.stringify(stopPayload), encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: dataDir },
      }));
    // CLI event routing and persisted protection work without undocumented payload fields.
    assert.deepEqual(callCli(), {});
    const task = store.getTask('task_running_99')!;
    task.startedAt = new Date(Date.now() + 1).toISOString();
    store.upsertTask(task);
    assert.equal(callCli().decision, 'continue');
    await handleHookEvent({ hookEventName: 'PostToolUse', conversationId: stopPayload.conversationId,
      toolCall: { name: 'wait_codex_task', args: { task_id: task.id } } }, dataDir);
    assert.deepEqual(callCli(), {});
    task.startedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    store.upsertTask(task);
    assert.deepEqual(callCli(), {});
  });

  it('waits once for all 65 active runs even with a prior quota failure in the conversation', async t => {
    const { dataDir } = makeEnv(t);
    const now = new Date().toISOString();
    const conversationId = 'large-queue';
    const tasks = Array.from({ length: 65 }, (_, index) => ({
      id: `active_${index}`, dispatchId: `dispatch_${index}`, startedAt: index ? null : now, conversationId, status: index ? 'queued' : 'working',
      title: 'Task', createdAt: now, updatedAt: now, cwd: dataDir,
    }));
    const failed = { ...tasks[0], id: 'prior_failure', status: 'failed', errorMessage: '429' };
    fs.writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify([failed, ...tasks]));
    const stop = () => handleHookEvent({ hookEventName: 'Stop', conversationId, terminationReason: 'model_stop' }, dataDir);
    const first = await stop();
    assert.equal(first.decision, 'continue');
    assert.match(String(first.reason), /"active_64"/);
    assert.doesNotMatch(String(first.reason), /prior_failure/);
    tasks[1].status = 'working';
    tasks[1].startedAt = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify(tasks));
    assert.deepEqual(await stop(), {});
  });

  it('supports mcp_tool name, JSON-stringified arguments, ignores errored PostToolUse, and handles wait_seconds window', async (t) => {
    const { dataDir, workspace } = makeEnv(t);
    const store = new BridgeStore(dataDir);
    const olderIso = new Date(Date.now() - 45_000).toISOString();
    store.upsertTask({
      id: 'task_wait_inline',
      conversationId: 'autonomous',
      conversationTitle: 'Inline',
      project: 'workspace',
      cwd: workspace,
      branch: 'main',
      templateId: '',
      templateName: '自动派发',
      title: 'Inline wait task',
      draftPrompt: 'Do work',
      verifyCommand: '',
      sandbox: 'workspace-write',
      model: '',
      reasoningEffort: '',
      ephemeral: false,
      codexSessionId: null,
      status: 'working',
      createdAt: olderIso,
      updatedAt: olderIso,
      startedAt: olderIso,
      finishedAt: null,
      elapsedMs: 45_000,
      events: [],
      logs: '',
      lastMessage: '',
      errorMessage: null,
      verifyResult: null,
      files: [],
    });

    // Errored PostToolUse must NOT activate the conversation
    await handleHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-errored',
        error: 'tool failed',
        toolCall: {
          name: 'mcp_tool',
          args: {
            serverName: 'codex-bridge_codex_bridge',
            toolName: 'dispatch_codex_task',
            arguments: JSON.stringify({ cwd: workspace, wait_seconds: 120 }),
          },
        },
      },
      dataDir,
    );
    const allowAfterErr = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-errored',
        workspacePaths: [workspace],
        toolCall: { name: 'edit_file', args: { Path: path.join(workspace, 'a.ts') } },
      },
      dataDir,
    );
    assert.deepEqual(allowAfterErr, { decision: 'allow' });

    // Valid mcp_tool with JSON-stringified arguments activates and links the 45s-old task
    await handleHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-mcp-tool',
        toolCall: {
          name: 'mcp_tool',
          args: {
            serverName: 'codex-bridge_codex_bridge',
            toolName: 'dispatch_codex_task',
            arguments: JSON.stringify({ cwd: workspace, wait_seconds: 120 }),
          },
        },
      },
      dataDir,
    );
    const denied = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-mcp-tool',
        workspacePaths: [workspace],
        toolCall: { name: 'edit_file', args: { Path: path.join(workspace, 'a.ts') } },
      },
      dataDir,
    );
    assert.equal(denied.decision, 'deny');
    assert.match(String(denied.reason), /task_wait_inline/);
  });
});
