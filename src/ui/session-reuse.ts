import type { BridgeTask, SessionEntry, TaskEvent, TaskStatus } from '../shared/types.ts';
import { groupTimelineRounds } from './timeline-logs.ts';

export interface SessionChainRun {
  taskId: string;
  taskTitle: string;
  runId: string;
  roundIndex: number;
  sessionRoundIndex: number;
  sessionRoundCount: number;
  taskRoundCount: number;
  crossTaskShared: boolean;
  sessionId?: string;
  resumed: boolean;
  timestamp: string;
  status: 'working' | 'done' | 'failed' | 'aborted' | 'neutral';
  isCurrentTask: boolean;
  isCurrentRun: boolean;
}

type ChainTask = Pick<BridgeTask, 'id' | 'title' | 'events' | 'status' | 'startedAt'>;
const START_TOLERANCE_MS = 5_000;
const timestampMs = (value?: string) => Date.parse(value ?? '');

export function formatSessionRoundLabel(taskRound: number, resumed?: boolean, sessionRun?: SessionChainRun): string {
  if (!sessionRun?.crossTaskShared) {
    return `第 ${taskRound} 轮${resumed === undefined ? '' : ` · ${resumed ? '续跑' : '新会话'}`}`;
  }
  const sessionRound = `会话第 ${sessionRun.sessionRoundIndex} 轮`;
  const mode = sessionRun.resumed ? '续跑' : '新会话';
  return sessionRun.taskRoundCount > 1 ? `第 ${sessionRun.roundIndex} 轮（${sessionRound}）· ${mode}` : `${sessionRound} · ${mode}`;
}

export function formatSessionClock(timestamp?: string): string {
  const date = new Date(timestampMs(timestamp));
  return Number.isNaN(date.getTime()) ? '' : date.toTimeString().slice(0, 5);
}

export function getSessionRunStatus(results: readonly TaskEvent[], taskStatus?: TaskStatus): SessionChainRun['status'] {
  if (taskStatus === 'working') return 'working';
  if (taskStatus === 'aborted' || results.some(event => event.kind === 'system' &&
      (event.id.endsWith('_abort') || event.text.startsWith('已手动中止 Codex 进程')))) return 'aborted';
  if (taskStatus === 'failed' || results.some(event => event.kind === 'error')) return 'failed';
  if (taskStatus === 'done' || results.some(event => event.kind === 'codex')) return 'done';
  return 'neutral';
}

export function buildSessionReuseChain(
  tasks: readonly ChainTask[], targetSessionId: string | undefined, currentTaskId: string, currentRunId: string,
): SessionChainRun[] {
  if (!targetSessionId) return [];
  const chain: Array<Omit<SessionChainRun, 'resumed' | 'sessionRoundIndex' | 'sessionRoundCount' | 'crossTaskShared'>
    & { resumed?: boolean }> = [];
  for (const task of tasks) {
    if (!task.events.some(event => event.kind === 'run' && event.sessionId === targetSessionId)) continue;
    const rounds = groupTimelineRounds(task.events).filter(round => round.run);
    for (const [index, { run, results }] of rounds.entries()) {
      if (run?.sessionId !== targetSessionId) continue;
      const isLatest = index === rounds.length - 1 && (!task.startedAt || task.startedAt === run.timestamp);
      chain.push({
        taskId: task.id, taskTitle: task.title, runId: run.id, roundIndex: index + 1, taskRoundCount: rounds.length,
        sessionId: run.sessionId, resumed: run.launch?.resumed, timestamp: run.timestamp,
        status: getSessionRunStatus(results, isLatest ? task.status : undefined),
        isCurrentTask: task.id === currentTaskId, isCurrentRun: task.id === currentTaskId && run.id === currentRunId,
      });
    }
  }
  const sortTime = (timestamp: string) => {
    const time = timestampMs(timestamp);
    return Number.isFinite(time) ? time : Infinity;
  };
  const crossTaskShared = new Set(chain.map(run => run.taskId)).size > 1;
  return chain.sort((a, b) => sortTime(a.timestamp) - sortTime(b.timestamp) ||
    a.taskId.localeCompare(b.taskId) || a.runId.localeCompare(b.runId))
    .map((run, index) => ({
      ...run, resumed: run.resumed ?? index > 0, sessionRoundIndex: index + 1, sessionRoundCount: chain.length, crossTaskShared,
    }));
}

export function matchTurnsToReuseChain(
  turns: readonly Pick<SessionEntry, 'timestamp'>[], reuseChain: readonly SessionChainRun[],
): Array<SessionChainRun | undefined> {
  const matches = Array<SessionChainRun | undefined>(turns.length).fill(undefined);
  const turnTimes = turns.map(turn => timestampMs(turn.timestamp));
  const runTimes = reuseChain.map(run => timestampMs(run.timestamp));
  const anchors = [{ turn: turns.length, run: reuseChain.length }];
  let nextStart = Infinity;
  let laterStart = Infinity;
  for (let run = reuseChain.length - 1; run >= 0; run--) {
    const start = runTimes[run];
    if (!Number.isFinite(start)) continue;
    if (start < laterStart) nextStart = laterStart;
    laterStart = start;
    let previous = run - 1;
    while (previous >= 0 && !Number.isFinite(runTimes[previous])) previous--;
    const previousStart = runTimes[previous];
    let best = -1;
    let distance = Infinity;
    for (let turn = anchors.at(-1)!.turn - 1; turn >= 0; turn--) {
      const time = turnTimes[turn];
      if (!Number.isFinite(time) || time < start - START_TOLERANCE_MS || time >= nextStart) continue;
      if (time < start && previousStart < start && Math.abs(time - previousStart) <= start - time) continue;
      const delta = Math.abs(time - start);
      if (delta < distance) {
        best = turn;
        distance = delta;
      }
    }
    if (best >= 0) {
      matches[best] = reuseChain[run];
      anchors.push({ turn: best, run });
    }
  }
  anchors.push({ turn: -1, run: -1 });

  // Pages usually start at the tail, so align undated turns from the end of each gap between time matches.
  for (let i = 1; i < anchors.length; i++) {
    const later = anchors[i - 1];
    const earlier = anchors[i];
    let run = later.run - 1;
    for (let turn = later.turn - 1; turn > earlier.turn && run > earlier.run; turn--) {
      let candidate = run;
      if (Number.isFinite(turnTimes[turn])) {
        while (candidate > earlier.run && Number.isFinite(runTimes[candidate])) candidate--;
        if (candidate === earlier.run) continue;
      }
      matches[turn] = reuseChain[candidate];
      run = candidate - 1;
    }
  }
  return matches;
}
