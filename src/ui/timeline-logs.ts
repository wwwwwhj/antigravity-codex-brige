import type { BridgeTask, TaskEvent } from '../shared/types.ts';

export function timelineWithLogs(task: Pick<BridgeTask, 'events' | 'logs' | 'startedAt'>): {
  events: TaskEvent[];
  unassignedLogs: string;
} {
  if (!task.logs) return { events: task.events, unassignedLogs: '' };

  const markers = [...task.logs.matchAll(/^--- (?:exec|resume) \((\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\) ---$/gm)];
  const events = [...task.events];
  const firstRun = task.events.find((event) => event.kind === 'run');
  const unassigned = [task.logs.slice(0, markers[0]?.index ?? task.logs.length)];

  for (const [index, marker] of markers.entries()) {
    const next = markers[index + 1];
    const timestamp = marker[1];
    const start = marker.index + marker[0].length + 1;
    const text = task.logs.slice(start, next ? next.index - 1 : undefined);
    if (!text) continue;
    const end = next?.[1] ?? firstRun?.timestamp;
    const result = task.events.find((event) =>
      ['codex', 'error', 'system'].includes(event.kind) &&
      event.timestamp >= timestamp && (!end || event.timestamp < end),
    );
    const run: TaskEvent = { id: `legacy-${index}-${timestamp}`, kind: 'run', timestamp, text };
    if (result) {
      events.splice(events.indexOf(result), 0, run);
    } else if (!end && task.startedAt === timestamp) {
      events.push(run);
    } else {
      unassigned.push(task.logs.slice(marker.index, next?.index));
    }
  }

  return { events, unassignedLogs: unassigned.join('').trim() };
}
