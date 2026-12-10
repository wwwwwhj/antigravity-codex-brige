import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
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
