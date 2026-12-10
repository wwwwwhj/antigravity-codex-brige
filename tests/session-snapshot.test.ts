import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  clearSessionSnapshotCache,
  parseRolloutTelemetry,
  parseTranscript,
  readLatestLocalRateLimits,
  readSessionTelemetry,
  readSessionSnapshot,
} from '../src/server/session-snapshot.ts';
import { computeCacheHitRate } from '../src/shared/usage.ts';

const rolloutTime = (seconds: number) => new Date(Date.UTC(2026, 11, 7, 18, 0, seconds)).toISOString();
function rolloutEvent(seconds: number, type: string, payload: object): string {
  return JSON.stringify({ timestamp: rolloutTime(seconds), type, payload });
}
function rolloutUsage(input: number, cached: number, output: number, reasoning = 0, cacheWrite = 0) {
  return {
    input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    total_tokens: input + output, reasoning_output_tokens: reasoning, cache_write_input_tokens: cacheWrite,
  };
}
function tokenEvent(seconds: number, total: ReturnType<typeof rolloutUsage>, last = total): string {
  return rolloutEvent(seconds, 'event_msg', {
    type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 875_900 },
  });
}

function completedItem(seconds: number, item: object): string {
  return rolloutEvent(seconds, 'event_msg', { type: 'item_completed', item });
}

function toolCall(seconds: number, call_id: string, name: string, args: object): string {
  return rolloutEvent(seconds, 'response_item', { type: 'function_call', call_id, name, arguments: JSON.stringify(args) });
}

function toolOutput(seconds: number, call_id: string, output: string): string {
  return rolloutEvent(seconds, 'response_item', { type: 'function_call_output', call_id, output });
}

it('parses completed items from Codex 0.173 and deduplicates mixed rollout records', () => {
  const plan = [{ step: '核对', status: 'completed' }];
  const text = [
    rolloutEvent(1, 'event_msg', { type: 'user_message', message: '查看日志' }),
    completedItem(2, { type: 'UserMessage', content: [
      { type: 'text', text: '查看' }, { type: 'input_image', text: 'excluded' }, { type: 'input_text', text: '日志' },
    ] }),
    completedItem(3, { type: 'UserMessage', content: [{ type: 'Text', text: '继续' }] }),
    completedItem(4, { type: 'Reasoning', summary_text: [' **读取文件** ', ' ', null, ' 确认结果 '] }),
    rolloutEvent(5, 'event_msg', { type: 'agent_reasoning', text: '**读取文件**\n\n确认结果' }),
    rolloutEvent(6, 'response_item', { type: 'reasoning', call_id: 'private', summary: ['private'] }),
    completedItem(7, { type: 'AgentMessage', content: [{ type: 'Text', text: '正在' }, { type: 'text', text: '核对' }], phase: 'commentary' }),
    rolloutEvent(8, 'event_msg', { type: 'agent_message', message: '正在核对' }),
    completedItem(9, { type: 'ImageView', id: 'image', path: ' 图.png ' }),
    toolCall(10, 'image', 'view_image', { path: '图.png' }),
    toolCall(11, 'other-image', 'view_image', { path: 'other.png' }),
    completedItem(12, { type: 'ImageView', id: 'other-image', path: 'other.png' }),
    rolloutEvent(13, 'event_msg', { type: 'plan_update', plan, explanation: '检查完毕' }),
    completedItem(14, { type: 'Plan', steps: plan }),
    rolloutEvent(15, 'event_msg', { type: 'agent_message', message: '已完成' }),
    completedItem(16, { type: 'AgentMessage', content: [{ type: 'Text', text: '已完成' }], phase: 'final_answer' }),
  ].join('\n');
  assert.deepEqual(parseTranscript(text), [
    { kind: 'user', text: '查看日志', timestamp: rolloutTime(1) },
    { kind: 'user', text: '继续', timestamp: rolloutTime(3) },
    { kind: 'reasoning', text: '**读取文件**\n\n确认结果', timestamp: rolloutTime(4) },
    { kind: 'assistant', text: '正在核对', phase: 'commentary', timestamp: rolloutTime(7) },
    { kind: 'tool', callId: 'image', label: '查看图片', text: '图.png', timestamp: rolloutTime(9) },
    { kind: 'tool', callId: 'other-image', label: 'view_image', text: '{"path":"other.png"}', timestamp: rolloutTime(11) },
    { kind: 'plan', text: '检查完毕', plan, timestamp: rolloutTime(14) },
    { kind: 'assistant', text: '已完成', phase: 'final_answer', timestamp: rolloutTime(15) },
  ]);
});

const runningHeader = 'Chunk ID: a\nWall time: 0.05 seconds\nProcess running with session ID 42\nOutput:\n';
const exitedHeader = 'Chunk ID: b\nWall time: 0.2 seconds\nProcess exited with code 0\nOutput:\n';

it('prefers the completed command aggregate to initial output and write_stdin fragments', () => {
  const records = [
    toolCall(1, 'exec', 'exec_command', { cmd: 'npm test' }),
    toolOutput(2, 'exec', runningHeader + '第一段\n'),
    toolCall(3, 'poll', 'write_stdin', { session_id: '42', chars: '' }),
    toolOutput(4, 'poll', runningHeader + '第二段\n'),
    completedItem(5, {
      type: 'CommandExecution', id: 'exec', process_id: 42, command: 'npm test',
      aggregated_output: '第一段\n第二段\n第三段', duration: { secs: 2, nanos: 123_456_789 }, exit_code: 7,
    }),
    toolOutput(6, 'exec', exitedHeader + '重复'),
    toolCall(7, 'after', 'write_stdin', { session_id: 42, chars: '\n' }),
    toolOutput(8, 'after', exitedHeader + '重复的轮询'),
  ];
  assert.deepEqual(parseTranscript(records.join('\n')), [
    { kind: 'command', callId: 'exec', text: 'npm test', timestamp: rolloutTime(1) },
    {
      kind: 'output', callId: 'exec', text: '第一段\n第二段\n第三段', replaceOutput: true,
      durationSec: 2.1235, exitCode: 7, timestamp: rolloutTime(5),
    },
  ]);
});

it('routes legacy PTY output to the command and keeps only useful orphaned poll output', () => {
  const records = [
    toolCall(1, 'exec', 'exec_command', { cmd: 'npm test' }),
    toolOutput(2, 'exec', runningHeader + '一\n'),
    toolCall(3, 'poll', 'write_stdin', { session_id: 42, chars: '' }),
    toolOutput(4, 'poll', runningHeader + '二'),
    toolCall(5, 'input', 'write_stdin', { session_id: '42', chars: 'y\n' }),
    toolOutput(6, 'input', exitedHeader + '三\n'),
    toolCall(7, 'missing', 'write_stdin', { session_id: 43, chars: '' }),
    toolOutput(8, 'missing', exitedHeader.trimEnd()),
    toolCall(9, 'stdout', 'write_stdin', { session_id: 43, chars: '' }),
    toolOutput(10, 'stdout', exitedHeader + '续读'),
    toolCall(11, 'failure', 'write_stdin', { session_id: 44, chars: '' }),
    toolOutput(12, 'failure', exitedHeader.replace('code 0', 'code 3')),
  ];
  assert.deepEqual(parseTranscript(records.join('\n')), [
    { kind: 'command', callId: 'exec', text: 'npm test', timestamp: rolloutTime(1) },
    { kind: 'output', callId: 'exec', text: '一\n', durationSec: 0.05, timestamp: rolloutTime(2) },
    { kind: 'output', callId: 'exec', text: '二', durationSec: 0.05, timestamp: rolloutTime(4) },
    { kind: 'output', callId: 'exec', text: '三\n', durationSec: 0.2, exitCode: 0, timestamp: rolloutTime(6) },
    { kind: 'output', text: '续读', durationSec: 0.2, exitCode: 0, timestamp: rolloutTime(10) },
    { kind: 'output', text: '', durationSec: 0.2, exitCode: 3, timestamp: rolloutTime(12) },
  ]);
});

it('correlates a PTY command, poll and output across incremental page boundaries', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pty-page-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a25003-ef83-7242-8408-3411c7ab1f08';
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, `rollout-pty-${id}.jsonl`);
  fs.writeFileSync(file, [
    toolCall(1, 'exec', 'exec_command', { cmd: 'npm test' }),
    toolOutput(2, 'exec', runningHeader + '前段\n'),
    '',
  ].join('\n'), 'utf8');
  const initial = (await readSessionSnapshot(id, {}, home))!;
  assert.equal(initial.entries.at(-1)?.text, '前段\n');

  const stdout = '后'.repeat(50_000);
  fs.appendFileSync(file, [toolCall(3, 'poll', 'write_stdin', { session_id: 42, chars: '' }),
    toolOutput(4, 'poll', exitedHeader + stdout), ''].join('\n'), 'utf8');
  const middle = (await readSessionSnapshot(id, { after: initial.after }, home))!;
  assert.deepEqual(middle.entries, []);
  assert.equal(middle.moreAfter, true);
  const end = (await readSessionSnapshot(id, { after: middle.after }, home))!;
  assert.deepEqual(end.entries, [
    { kind: 'output', callId: 'exec', text: stdout, durationSec: 0.2, exitCode: 0, timestamp: rolloutTime(4) },
  ]);
});

it('looks back past unrelated image records to suppress completed PTY polls and link unfinished ones', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pty-lookback-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a25003-ef83-7242-8408-3411c7ab1f09';
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, `rollout-pty-${id}.jsonl`);
  const image = rolloutEvent(7, 'response_item', { type: 'message', content: [
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'a'.repeat(286 * 1024) },
  ] });
  const unfinishedHeader = runningHeader.replace('session ID 42', 'session ID 43');
  const lateRawHeader = runningHeader.replace('session ID 42', 'session ID 44');
  const history = [
    toolCall(1, 'completed', 'exec_command', { cmd: 'npm test' }),
    toolOutput(2, 'completed', runningHeader + '开头\n'),
    completedItem(3, { type: 'CommandExecution', id: 'completed', process_id: 42, aggregated_output: '完整日志', exit_code: 0 }),
    toolCall(4, 'old-poll', 'write_stdin', { session_id: 42, chars: '' }),
    toolCall(5, 'unfinished', 'exec_command', { cmd: 'npm run build' }),
    toolOutput(6, 'unfinished', unfinishedHeader + '构建启动\n'),
    completedItem(6, { type: 'CommandExecution', id: 'late-raw', aggregated_output: '更早的完整日志', exit_code: 0 }),
    image,
    image,
    toolOutput(8, 'old-poll', runningHeader + '较早的轮询分片'),
    toolOutput(8, 'late-raw', lateRawHeader + '迟到的原始事件'),
    '',
  ].join('\n');
  const page = [
    toolCall(9, 'done-poll', 'write_stdin', { session_id: '42', chars: '' }),
    toolOutput(10, 'done-poll', exitedHeader + '重复测试输出'.repeat(2_900)),
    toolCall(11, 'live-poll', 'write_stdin', { session_id: 43, chars: '' }),
    toolOutput(12, 'live-poll', exitedHeader + '构建已完成'),
    toolCall(13, 'late-raw-poll', 'write_stdin', { session_id: 44, chars: '' }),
    toolOutput(14, 'late-raw-poll', exitedHeader + '再次重复'),
    '',
  ].join('\n');
  const after = Buffer.byteLength(history);
  assert.ok(after > 512 * 1024);
  fs.writeFileSync(file, history + page, 'utf8');
  const snapshot = await readSessionSnapshot(id, { after }, home);
  assert.equal(snapshot?.after, after + Buffer.byteLength(page));
  assert.deepEqual(snapshot?.entries, [
    { kind: 'output', callId: 'unfinished', text: '构建已完成', durationSec: 0.2, exitCode: 0, timestamp: rolloutTime(12) },
  ]);
});

it('parses visible reasoning, plans, patch files and exit codes without exposing response-item reasoning', () => {
  const plan = [
    { step: ' 检查 ', status: 'completed' },
    { step: '修改', status: 'in_progress' },
    { step: '验证', status: 'unknown' },
    { step: ' ' },
    null,
  ];
  const patch = [
    '*** Begin Patch', '*** Update File: src/old.ts', '*** Move to: src/new.ts',
    '+++ b/not-a-header.ts', '*** Add File: 文件.ts', '*** Delete File: unused.ts',
    '*** Update File: 文件.ts', '*** End Patch',
  ].join('\r\n');
  const toolOutput = JSON.stringify({ metadata: { exit_code: 0, duration_seconds: 1.25 }, output: '成功' });
  const commandFailure = 'Chunk ID: a1\r\nWall time: 0.3 seconds\r\nProcess exited with code -7\r\nOriginal token count: 2\r\nOutput:\r\nfailed';
  const records = [
    rolloutEvent(1, 'event_msg', { type: 'agent_reasoning', text: ' **检查日志** ' }),
    rolloutEvent(2, 'response_item', { type: 'reasoning', call_id: 'hidden', summary: ['private'] }),
    rolloutEvent(3, 'event_msg', { type: 'agent_reasoning', text: ' ' }),
    rolloutEvent(4, 'event_msg', { type: 'plan_update', explanation: ' 我会分三步 ', plan }),
    rolloutEvent(5, 'response_item', {
      type: 'function_call', name: 'update_plan', call_id: 'plan', arguments: JSON.stringify({ plan }),
    }),
    rolloutEvent(6, 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch', input: patch }),
    rolloutEvent(7, 'response_item', { type: 'function_call_output', call_id: 'ok', output: toolOutput }),
    rolloutEvent(8, 'response_item', { type: 'function_call_output', call_id: 'failed', output: commandFailure }),
    rolloutEvent(9, 'response_item', { type: 'custom_tool_call_output', call_id: 'text', output: 'Exit code: 2' }),
    rolloutEvent(10, 'response_item', { type: 'function_call_output', call_id: 'plain', output: 'Exit code: 1.5' }),
  ];
  const steps = [
    { step: '检查', status: 'completed' },
    { step: '修改', status: 'in_progress' },
    { step: '验证', status: 'pending' },
  ];
  assert.deepEqual(parseTranscript(records.join('\n')), [
    { kind: 'reasoning', text: '**检查日志**', timestamp: rolloutTime(1) },
    { kind: 'plan', text: '我会分三步', plan: steps, callId: 'plan', label: 'update_plan', timestamp: rolloutTime(5) },
    {
      kind: 'patch', callId: 'patch', label: 'apply_patch', text: patch,
      files: ['src/old.ts', 'src/new.ts', '文件.ts', 'unused.ts'], timestamp: rolloutTime(6),
    },
    { kind: 'output', callId: 'ok', text: '成功', exitCode: 0, durationSec: 1.25, timestamp: rolloutTime(7) },
    { kind: 'output', callId: 'failed', text: 'failed', exitCode: -7, durationSec: 0.3, timestamp: rolloutTime(8) },
    { kind: 'output', callId: 'text', text: 'Exit code: 2', exitCode: 2, timestamp: rolloutTime(9) },
    { kind: 'output', callId: 'plain', text: 'Exit code: 1.5', timestamp: rolloutTime(10) },
  ]);
});

it('merges adjacent plan duplicates through acknowledgements and retains subsequent changes', () => {
  const plan = [{ step: '验证', status: 'pending' }];
  const complete = [{ step: '验证', status: 'completed' }];
  const entries = parseTranscript([
    rolloutEvent(1, 'response_item', {
      type: 'function_call', call_id: 'plan', name: 'update_plan',
      arguments: JSON.stringify({ explanation: '初始说明', plan }),
    }),
    rolloutEvent(2, 'response_item', { type: 'function_call_output', call_id: 'plan', output: 'Plan updated' }),
    rolloutEvent(3, 'event_msg', { type: 'plan_update', explanation: '新说明', plan }),
    rolloutEvent(4, 'event_msg', { type: 'plan_update', plan: complete }),
    rolloutEvent(5, 'event_msg', { type: 'agent_message', message: '已验证' }),
    rolloutEvent(6, 'event_msg', { type: 'plan_update', plan: complete }),
  ].join('\n'));
  assert.deepEqual(entries, [
    { kind: 'plan', text: '新说明', plan, callId: 'plan', label: 'update_plan', timestamp: rolloutTime(3) },
    { kind: 'plan', text: '', plan: complete, timestamp: rolloutTime(4) },
    { kind: 'assistant', text: '已验证', timestamp: rolloutTime(5) },
    { kind: 'plan', text: '', plan: complete, timestamp: rolloutTime(6) },
  ]);
});

it('keeps command stdout intact and exposes visible errors and aborted turns', () => {
  const stdout = '  first\nOutput:\nExit code: 99\n';
  const incompleteHeader = 'Chunk ID: b\nWall time: 1 second\nProcess exited with code 2';
  const entries = parseTranscript([
    rolloutEvent(1, 'response_item', {
      type: 'custom_tool_call_output', call_id: 'done',
      output: `Chunk ID: a\nWall time: 0 seconds\nProcess exited with code 0\nFinal output:\n${stdout}`,
    }),
    rolloutEvent(2, 'response_item', { type: 'function_call_output', call_id: 'plain', output: incompleteHeader }),
    rolloutEvent(3, 'event_msg', { type: 'error', message: ' 请求超时 ' }),
    rolloutEvent(4, 'event_msg', { type: 'error', message: ' ' }),
    rolloutEvent(5, 'event_msg', { type: 'turn_aborted', reason: 'interrupted' }),
    rolloutEvent(6, 'event_msg', { type: 'turn_aborted', reason: 'shutdown' }),
    rolloutEvent(7, 'event_msg', { type: 'turn_aborted' }),
  ].join('\n'));
  assert.deepEqual(entries, [
    { kind: 'output', callId: 'done', text: stdout, exitCode: 0, durationSec: 0, timestamp: rolloutTime(1) },
    { kind: 'output', callId: 'plain', text: incompleteHeader, exitCode: 2, durationSec: 1, timestamp: rolloutTime(2) },
    { kind: 'error', text: '请求超时', timestamp: rolloutTime(3) },
    { kind: 'status', text: '本轮已中止', timestamp: rolloutTime(5) },
    { kind: 'status', text: '本轮已中断（shutdown）', timestamp: rolloutTime(6) },
    { kind: 'status', text: '本轮已中断', timestamp: rolloutTime(7) },
  ]);
});

it('skips opening an unchanged rollout and reads only the newly appended UTF-8 bytes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-idle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a25003-ef83-7242-8408-3411c7ab1f05';
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, `rollout-test-${id}.jsonl`);
  const first = rolloutEvent(0, 'event_msg', { type: 'agent_message', message: '初始' }) + '\n';
  const next = rolloutEvent(1, 'event_msg', { type: 'agent_message', message: '追加' }) + '\n';
  fs.writeFileSync(file, first, 'utf8');
  const tail = await readSessionSnapshot(id, {}, home);
  assert.equal(tail?.after, Buffer.byteLength(first));
  const open = t.mock.method(fs.promises, 'open');
  syncBuiltinESMExports();
  try {
    const after = Buffer.byteLength(first);
    assert.deepEqual(await readSessionSnapshot(id, { after }, home), {
      sessionId: id, entries: [], before: after, after, moreAfter: false,
    });
    assert.equal(open.mock.callCount(), 0);

    fs.appendFileSync(file, next, 'utf8');
    assert.deepEqual(await readSessionSnapshot(id, { after }, home), {
      sessionId: id, entries: [{ kind: 'assistant', text: '追加', timestamp: rolloutTime(1) }],
      before: after, after: after + Buffer.byteLength(next), moreAfter: false,
    });
    assert.equal(open.mock.callCount(), 1);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});

it('caches rollout misses for five seconds and relocates a cached rollout to the archive', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-cache-'));
  t.after(() => {
    clearSessionSnapshotCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const sessions = path.join(home, 'sessions');
  const day = path.join(sessions, '2026', '12', '07');
  const archive = path.join(home, 'archived_sessions');
  fs.mkdirSync(day, { recursive: true });
  fs.mkdirSync(archive);
  const expired = '01a25003-ef83-7242-8408-3411c7ab1f06';
  const moved = '01a25003-ef83-7242-8408-3411c7ab1f07';
  const fileName = (id: string) => `rollout-test-${id}.jsonl`;
  const record = rolloutEvent(0, 'event_msg', { type: 'agent_message', message: '可见' }) + '\n';
  assert.equal(await readSessionSnapshot(expired, {}, home), undefined);
  now += 1_000;
  assert.equal(await readSessionSnapshot(moved, {}, home), undefined);
  fs.writeFileSync(path.join(day, fileName(expired)), record, 'utf8');
  fs.writeFileSync(path.join(day, fileName(moved)), record, 'utf8');
  now += 3_999;
  assert.equal(await readSessionSnapshot(expired, {}, home), undefined);
  assert.equal(await readSessionSnapshot(moved, {}, home), undefined);
  now++;
  assert.equal((await readSessionSnapshot(expired, {}, home))?.entries[0]?.text, '可见');

  assert.equal(await readSessionSnapshot(moved, {}, home), undefined);
  clearSessionSnapshotCache();
  const active = await readSessionSnapshot(moved, {}, home);
  assert.ok(active);
  assert.equal(active.entries[0]?.text, '可见');

  const archivedFile = path.join(archive, fileName(moved));
  fs.renameSync(path.join(day, fileName(moved)), archivedFile);
  fs.appendFileSync(archivedFile, record, 'utf8');
  const relocated = await readSessionSnapshot(moved, { after: active.after }, home);
  assert.deepEqual(relocated?.entries, active.entries);
  assert.equal(relocated?.after, Buffer.byteLength(record) * 2);
});

it('attributes only the selected rollout turn and subtracts the cumulative baseline on resume', () => {
  const base = rolloutUsage(1_000, 100, 100, 40, 5);
  const firstRun = [
    rolloutEvent(0, 'event_msg', { type: 'task_started' }),
    rolloutEvent(1, 'turn_context', { model: 'initial-model', effort: 'medium' }),
    tokenEvent(2, base),
  ].join('\n');
  const initial = parseRolloutTelemetry(firstRun).usage;
  assert.equal(initial?.totalTokens, 1_100);
  assert.equal(initial.resolvedModel, 'initial-model');
  assert.equal(initial.resolvedEffort, 'medium');

  const finalTotal = rolloutUsage(1_700, 670, 146, 60, 16);
  const resumed = [
    firstRun,
    rolloutEvent(20, 'event_msg', { type: 'task_started' }),
    rolloutEvent(21, 'turn_context', { model: 'resolved-model', effort: 'high' }),
    tokenEvent(22, rolloutUsage(1_200, 270, 114, 47, 9), rolloutUsage(200, 170, 14, 7, 4)),
    tokenEvent(23, finalTotal, rolloutUsage(500, 400, 32, 13, 7)),
    rolloutEvent(24, 'event_msg', { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 23 } } }),
    tokenEvent(25, finalTotal),
  ].join('\n');
  const result = parseRolloutTelemetry(resumed, undefined, { sinceIso: rolloutTime(20) });
  assert.deepEqual(result.usage, {
    inputTokens: 700, cachedInputTokens: 570, outputTokens: 46, totalTokens: 746,
    reasoningOutputTokens: 20, cacheWriteInputTokens: 11,
    source: 'rollout', steps: 2, firstStepInputTokens: 200, firstStepCachedInputTokens: 170,
    contextTokens: 500, contextWindow: 875_900, resolvedModel: 'resolved-model', resolvedEffort: 'high',
    sessionTotal: {
      inputTokens: 1_700, cachedInputTokens: 670, outputTokens: 146, totalTokens: 1_846,
      reasoningOutputTokens: 60, cacheWriteInputTokens: 16,
    },
  });
  assert.equal(computeCacheHitRate(result.usage.firstStepInputTokens!, result.usage.firstStepCachedInputTokens!), 0.85);
  assert.equal(result.rateLimits?.primary?.usedPercent, 23);
  assert.equal(result.sawRunStart, true);
  assert.deepEqual(parseRolloutTelemetry(resumed).usage, result.usage);

  const stopped = parseRolloutTelemetry([
    resumed,
    rolloutEvent(35, 'event_msg', { type: 'task_started' }),
    rolloutEvent(36, 'event_msg', { type: 'token_count', info: null }),
  ].join('\n'), undefined, { sinceIso: rolloutTime(35) });
  assert.equal(stopped.usage, null);
  assert.equal(stopped.sawRunStart, true);
  const stoppedBeforeStart = parseRolloutTelemetry(resumed, undefined, { sinceIso: rolloutTime(35) });
  assert.equal(stoppedBeforeStart.usage, null);
  assert.equal(stoppedBeforeStart.sawRunStart, true);
  const quickResume = parseRolloutTelemetry([
    resumed,
    rolloutEvent(26, 'event_msg', { type: 'task_complete' }),
    rolloutEvent(27, 'event_msg', { type: 'task_started' }),
    rolloutEvent(28, 'event_msg', { type: 'token_count', info: null }),
  ].join('\n'), undefined, { sinceIso: rolloutTime(27) });
  assert.equal(quickResume.usage, null);
  assert.equal(quickResume.sawRunStart, true);
});

it('uses per-request usage when the cumulative counter resets and detects a truncated start', () => {
  const text = [
    tokenEvent(9, rolloutUsage(5_000, 3_000, 200), rolloutUsage(100, 80, 20)),
    tokenEvent(10, rolloutUsage(200, 80, 12), rolloutUsage(200, 80, 12)),
  ].join('\n');
  const telemetry = parseRolloutTelemetry(text, undefined, { sinceIso: rolloutTime(14) });
  assert.equal(telemetry.sawRunStart, false);
  assert.equal(telemetry.usage?.inputTokens, 300);
  assert.equal(telemetry.usage?.cachedInputTokens, 160);
  assert.equal(telemetry.usage?.totalTokens, 332);
  assert.equal(parseRolloutTelemetry(text, undefined, { sinceIso: rolloutTime(14), fromStart: true }).sawRunStart, true);
});

it('expands a 256 KB tail to recover the run boundary and first request', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-tail-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a25003-ef83-7242-8408-3411c7ab1f04';
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const padding = rolloutEvent(3, 'event_msg', { type: 'agent_message', message: 'x'.repeat(8_000) });
  const lines = [
    rolloutEvent(0, 'event_msg', { type: 'task_started' }),
    rolloutEvent(1, 'turn_context', { model: 'tail-model', effort: 'low' }),
    tokenEvent(2, rolloutUsage(200, 160, 10)),
    ...Array.from({ length: 40 }, () => padding),
    tokenEvent(4, rolloutUsage(500, 400, 25), rolloutUsage(300, 240, 15)),
  ];
  const file = path.join(sessions, `rollout-fixture-${id}.jsonl`);
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  assert.ok(fs.statSync(file).size > 256 * 1024);
  const telemetry = await readSessionTelemetry(id, home, { sinceIso: rolloutTime(0) });
  assert.equal(telemetry?.sawRunStart, true);
  assert.equal(telemetry.usage?.inputTokens, 500);
  assert.equal(telemetry.usage?.firstStepInputTokens, 200);
  assert.equal(telemetry.usage?.resolvedModel, 'tail-model');
  assert.equal(telemetry.usage?.resolvedEffort, 'low');
});

it('renders visible turns and their shell output in order, ignoring incomplete and internal events', () => {
  const records = [
    ['event_msg', { type: 'user_message', message: 'check status' }],
    ['response_item', { type: 'reasoning', content: 'internal' }],
    ['response_item', { type: 'function_call', name: 'exec_command', call_id: 'a', arguments: '{"cmd":"git status"}' }],
    ['response_item', { type: 'function_call_output', call_id: 'other', output: 'unrelated' }],
    ['response_item', { type: 'function_call_output', call_id: 'a', output: 'clean' }],
    ['event_msg', { type: 'agent_message', message: '**Done**' }],
  ].map(([type, payload]) => JSON.stringify({ type, payload }));
  assert.deepEqual(parseTranscript([...records, '{"type":'].join('\n')), [
    { kind: 'user', text: 'check status' }, { kind: 'command', callId: 'a', text: 'git status' },
    { kind: 'output', callId: 'other', text: 'unrelated' },
    { kind: 'output', callId: 'a', text: 'clean' }, { kind: 'assistant', text: '**Done**' },
  ]);
});

it('extracts codex rate_limits while skipping null-window premium events and clears old turn errors after resume', () => {
  const failedTurn = [
    {
      timestamp: '2026-12-06T08:34:38.822Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: { used_percent: 100.0, window_minutes: 300, resets_at: 1796556677 },
          secondary: { used_percent: 38.0, window_minutes: 10080, resets_at: 1796889526 },
        },
      },
    },
    {
      timestamp: '2026-12-06T08:34:39.038Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'premium',
          plan_type: 'plus',
          primary: null,
          secondary: null,
        },
      },
    },
    {
      timestamp: '2026-12-06T08:34:39.050Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        error: {
          message: 'You’ve hit your usage limit.',
          codex_error_info: 'usage_limit_exceeded',
        },
      },
    },
  ].map((r) => JSON.stringify(r)).join('\n');

  const first = parseRolloutTelemetry(failedTurn, '01a24a58-f259-71b2-aec3-922de2d9aa00');
  assert.equal(first.codexErrorInfo, 'usage_limit_exceeded');
  assert.equal(first.rateLimits?.limitId, 'codex');
  assert.equal(first.rateLimits?.planType, 'plus');
  assert.equal(first.rateLimits?.primary?.usedPercent, 100);
  assert.equal(first.rateLimits?.secondary?.usedPercent, 38);
  assert.equal(first.rateLimits?.primary?.resetsAtIso, new Date(1796556677 * 1000).toISOString());

  // Subsequent resumed turn succeeds: codexErrorInfo must NOT leak from turn 1.
  const resumedTurn = failedTurn + '\n' + [
    {
      timestamp: '2026-12-06T11:59:07.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: { used_percent: 4.0, window_minutes: 300, resets_at: 1796574000 },
          secondary: { used_percent: 39.0, window_minutes: 10080, resets_at: 1796889526 },
        },
      },
    },
    {
      timestamp: '2026-12-06T11:59:08.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: 'ok' },
    },
  ].map((r) => JSON.stringify(r)).join('\n');

  const second = parseRolloutTelemetry(resumedTurn, '01a24a58-f259-71b2-aec3-922de2d9aa00');
  assert.equal(second.codexErrorInfo, null);
  assert.equal(second.rateLimits?.primary?.usedPercent, 4);
  assert.equal(second.rateLimits?.secondary?.usedPercent, 39);
});

it('passively reads latest rate limits and session telemetry from a custom codexHome', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-test-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const sid = '01a24a58-f259-71b2-aec3-922de2d9aa00';
  const dayDir = path.join(tmpHome, 'sessions', '2026', '12', '06');
  fs.mkdirSync(dayDir, { recursive: true });
  const rolloutFile = path.join(dayDir, `rollout-2026-12-06T15-54-33-${sid}.jsonl`);
  fs.writeFileSync(
    rolloutFile,
    [
      JSON.stringify({
        timestamp: '2026-12-06T08:34:38.822Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'plus',
            primary: { used_percent: 92, window_minutes: 300, resets_at: 1796556677 },
            secondary: { used_percent: 41, window_minutes: 10080, resets_at: 1796889526 },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  );

  // Newer filenames and later filesystem writes can both contain older observations.
  const newerDay = path.join(dayDir, '..', '07');
  fs.mkdirSync(newerDay);
  for (let i = 1; i <= 8; i++) {
    const file = path.join(newerDay, `rollout-new-${i}.jsonl`);
    fs.writeFileSync(file, fs.readFileSync(rolloutFile, 'utf8').replace('08:34', '07:34'));
    fs.utimesSync(file, 100 + i, 100 + i);
  }
  fs.utimesSync(rolloutFile, 100.5, 100.5);
  // The ninth candidate is still considered, but the tenth is outside the lookahead.
  const oldestFile = path.join(newerDay, 'rollout-oldest.jsonl');
  fs.writeFileSync(oldestFile, fs.readFileSync(rolloutFile, 'utf8').replace('08:34', '09:34'), 'utf8');
  fs.utimesSync(oldestFile, 99, 99);

  const latest = await readLatestLocalRateLimits(tmpHome);
  assert.ok(latest);
  assert.equal(latest.sourceSessionId, sid);
  assert.equal(latest.primary?.usedPercent, 92);
  assert.equal(latest.secondary?.usedPercent, 41);

  const bySession = await readSessionTelemetry(sid, tmpHome);
  assert.ok(bySession?.rateLimits);
  assert.equal(bySession.rateLimits.primary?.usedPercent, 92);
});

it('finds a local quota snapshot behind 12 newer rollouts without rate limits', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-quota-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const sessions = path.join(tmpHome, 'sessions');
  fs.mkdirSync(sessions);

  const sid = '01a24a58-f259-71b2-aec3-922de2d9aa00';
  const quotaFile = path.join(sessions, `rollout-quota-${sid}.jsonl`);
  fs.writeFileSync(quotaFile, rolloutEvent(0, 'event_msg', {
    type: 'token_count', rate_limits: { primary: { used_percent: 42, window_minutes: 300 } },
  }), 'utf8');
  fs.utimesSync(quotaFile, 100, 100);

  for (let i = 1; i <= 12; i++) {
    const file = path.join(sessions, `rollout-new-${i}.jsonl`);
    fs.writeFileSync(file, rolloutEvent(i, 'event_msg', { type: 'token_count', rate_limits: null }), 'utf8');
    fs.utimesSync(file, 100 + i, 100 + i);
  }

  const latest = await readLatestLocalRateLimits(tmpHome);
  assert.equal(latest?.sourceSessionId, sid);
  assert.equal(latest?.primary?.usedPercent, 42);
});

it('extracts session_meta originator and source client for both small and >256KB rollout files', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-meta-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const sidSmall = '01a25003-ef83-7242-8408-3411c7ab1f01';
  const sidLarge = '01a25003-ef83-7242-8408-3411c7ab1f02';
  const dayDir = path.join(tmpHome, 'sessions', '2026', '12', '07');
  fs.mkdirSync(dayDir, { recursive: true });

  const smallFile = path.join(dayDir, `rollout-2026-12-07T10-00-00-${sidSmall}.jsonl`);
  fs.writeFileSync(
    smallFile,
    [
      JSON.stringify({
        timestamp: '2026-12-07T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: sidSmall, originator: 'codex_cli_rs', source: 'cli' },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:01:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'plus',
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1796656773 },
            secondary: { used_percent: 24, window_minutes: 10080, resets_at: 1796889526 },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  );

  const smallTelemetry = await readSessionTelemetry(sidSmall, tmpHome);
  assert.equal(smallTelemetry?.rateLimits?.sourceOriginator, 'codex_cli_rs');
  assert.equal(smallTelemetry?.rateLimits?.sourceClient, 'cli');

  const paddingLine = JSON.stringify({
    timestamp: '2026-12-07T18:00:01.000Z',
    type: 'event_msg',
    payload: { type: 'agent_message', message: 'x'.repeat(8000) },
  });
  const largeLines = [
    JSON.stringify({
      timestamp: '2026-12-07T18:00:00.000Z',
      type: 'session_meta',
      payload: { id: sidLarge, originator: 'Codex Desktop', source: 'vscode' },
    }),
    ...Array.from({ length: 40 }, () => paddingLine),
    JSON.stringify({
      timestamp: '2026-12-07T18:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: { used_percent: 6, window_minutes: 300, resets_at: 1796656773 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1796889526 },
        },
      },
    }),
  ];
  const largeFile = path.join(dayDir, `rollout-2026-12-07T18-00-00-${sidLarge}.jsonl`);
  fs.writeFileSync(largeFile, largeLines.join('\n'), 'utf8');
  assert.ok(fs.statSync(largeFile).size > 256 * 1024);

  const latest = await readLatestLocalRateLimits(tmpHome);
  assert.ok(latest);
  assert.equal(latest.sourceKind, 'local_codex');
  assert.equal(latest.sourceSessionId, sidLarge);
  assert.equal(latest.sourceOriginator, 'Codex Desktop');
  assert.equal(latest.sourceClient, 'vscode');
  assert.equal(latest.primary?.usedPercent, 6);
});

it('pages a long session both ways and waits for an appended JSONL record to finish', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-page-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a25003-ef83-7242-8408-3411c7ab1f04';
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'rollout-test-' + id + '.jsonl');
  const messages = ['开始', '长'.repeat(730_000), '结束'.repeat(30_000)];
  const message = (text: string) => rolloutEvent(0, 'event_msg', { type: 'agent_message', message: text });
  fs.writeFileSync(file, messages.map(message).join('\n') + '\n');
  const tail = (await readSessionSnapshot(id, {}, home))!;
  assert.ok(tail.before > 0);
  const all = [...tail.entries];
  let before = tail.before;
  while (before > 0) {
    const history = (await readSessionSnapshot(id, { before }, home))!;
    assert.equal(history.after, before);
    assert.ok(history.before < before);
    before = history.before;
    all.unshift(...history.entries);
  }
  assert.deepEqual(all.map(entry => entry.text), messages);
  const delta = Buffer.from(message('追加') + '\n');
  fs.appendFileSync(file, delta.subarray(0, -4));
  const partial = (await readSessionSnapshot(id, { after: tail.after }, home))!;
  assert.deepEqual(partial.entries, []);
  assert.equal(partial.after, tail.after);
  fs.appendFileSync(file, delta.subarray(-4));
  const appended = (await readSessionSnapshot(id, { after: partial.after }, home))!;
  assert.deepEqual(appended.entries.map(entry => entry.text), ['追加']);
});
