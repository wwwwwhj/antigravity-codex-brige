import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { TaskEvent } from '../src/shared/types.ts';
import { groupTimelineRounds, timelineWithLogs } from '../src/ui/timeline-logs.ts';

it('places legacy logs by execution time and keeps a truncated prefix unattributed', () => {
  const first = '2026-11-27T01:00:00.000Z';
  const second = '2026-11-27T02:00:00.000Z';
  const third = '2026-11-27T03:00:00.000Z';
  const result: TaskEvent = { id: 'done', kind: 'codex', timestamp: '2026-11-27T01:10:00.000Z', text: 'done' };
  const logs = `truncated previous run\n--- exec (${first}) ---\nfirst log\n--- resume (${second}) ---\nsecond log`;
  const running = timelineWithLogs({ events: [result], logs, startedAt: second });
  assert.deepEqual(running.events.map(({ kind, text }) => [kind, text]), [
    ['run', 'first log'], ['codex', 'done'], ['run', 'second log'],
  ]);
  assert.equal(running.unassignedLogs, 'truncated previous run');

  const newRun: TaskEvent = { id: 'new', kind: 'run', timestamp: third, text: 'new log' };
  const mixed = timelineWithLogs({ events: [result, newRun], logs, startedAt: third });
  assert.deepEqual(mixed.events.map(({ text }) => text), ['first log', 'done', 'new log']);
  assert.match(mixed.unassignedLogs, /second log$/);
});

it('groups legacy replies, followups, run results and post-run system records by round', () => {
  const kinds = ['spec', 'codex', 'codex', 'followup', 'run', 'codex', 'system', 'followup', 'run', 'error', 'run'] as const;
  const events = kinds.map((kind, index): TaskEvent => ({
    kind, id: `ev-${index}`, timestamp: new Date(index * 1000).toISOString(), text: kind,
  }));
  const rounds = groupTimelineRounds(events);
  assert.deepEqual(rounds.map(({ key, run, followups, results }) =>
    [key, run?.id, followups.map(event => event.id), results.map(event => event.id)]), [
    ['ev-1', undefined, [], ['ev-1']],
    ['ev-2', undefined, [], ['ev-2']],
    ['ev-3', 'ev-4', ['ev-3'], ['ev-5', 'ev-6']],
    ['ev-7', 'ev-8', ['ev-7'], ['ev-9']],
    [`start:${events[10].timestamp}`, 'ev-10', [], []],
  ]);
});
