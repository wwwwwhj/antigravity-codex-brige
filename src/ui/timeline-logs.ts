import type { BridgeTask, TaskEvent } from '../shared/types.ts';

export interface TimelineRound {
  key: string;
  run?: TaskEvent;
  followups: TaskEvent[];
  results: TaskEvent[];
}

export function groupTimelineRounds(events: TaskEvent[]): TimelineRound[] {
  const rounds: TimelineRound[] = [];
  let round: TimelineRound | undefined;
  for (const event of events) {
    if (event.kind === 'spec') continue;
    const hasResult = round?.results.some(result => result.kind !== 'system');
    if (!round ||
        ((event.kind === 'run' || event.kind === 'followup') && (round.run || round.results.length)) ||
        (!round.run && hasResult && (event.kind === 'codex' || event.kind === 'error'))) {
      round = { key: event.kind === 'run' ? `start:${event.timestamp}` : event.id, followups: [], results: [] };
      rounds.push(round);
    }
    if (event.kind === 'run') round.run = event;
    else if (event.kind === 'followup') round.followups.push(event);
    else round.results.push(event);
  }
  return rounds;
}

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
