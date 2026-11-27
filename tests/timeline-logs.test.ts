import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { TaskEvent } from '../src/shared/types.ts';
import { timelineWithLogs } from '../src/ui/timeline-logs.ts';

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
