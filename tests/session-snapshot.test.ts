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
} from '../src/server/session-snapshot.ts';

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
    { kind: 'user', text: 'check status' }, { kind: 'command', text: 'git status' },
    { kind: 'output', text: 'clean' }, { kind: 'assistant', text: '**Done**' },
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
  for (let i = 0; i < 9; i++) {
    const file = path.join(newerDay, `rollout-new-${i}.jsonl`);
    fs.writeFileSync(file, fs.readFileSync(rolloutFile, 'utf8').replace('08:34', '07:34'));
    fs.utimesSync(file, 100 + i, 100 + i);
  }
  fs.utimesSync(rolloutFile, 107, 107);

  const latest = await readLatestLocalRateLimits(tmpHome);
  assert.ok(latest);
  assert.equal(latest.sourceSessionId, sid);
  assert.equal(latest.primary?.usedPercent, 92);
  assert.equal(latest.secondary?.usedPercent, 41);

  const bySession = await readSessionTelemetry(sid, tmpHome);
  assert.ok(bySession?.rateLimits);
  assert.equal(bySession.rateLimits.primary?.usedPercent, 92);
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
