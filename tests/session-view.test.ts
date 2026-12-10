import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { SessionEntry, TaskEvent } from '../src/shared/types.ts';
import { buildSessionReuseChain, formatSessionRoundLabel, matchTurnsToReuseChain } from '../src/ui/session-reuse.ts';
import {
  attachLegacyCommandOutput,
  classifyShellCommand,
  compactCommandLabel,
  computeNextPollDelay,
  countPatchDiffLines,
  formatDurationSec,
  mergeSessionOutput,
  partitionWorkRows,
  renderStandaloneOutput,
  splitCodexPatch,
  stripShellOutputWrapper,
  summarizeWorkGroup,
  tokenizeCode,
  truncateOutputPreview,
} from '../src/ui/session-view.ts';

const runTime = (seconds: number) => new Date(Date.UTC(2026, 11, 10, 8, 0, seconds)).toISOString();
function sessionEvent(id: string, kind: TaskEvent['kind'], seconds: number, sessionId?: string): TaskEvent {
  return { id, kind, timestamp: runTime(seconds), sessionId, text: '' };
}

it('builds a chronological reuse chain with task-local round numbers and per-run statuses', () => {
  const first = {
    id: 'a', title: '初次检查', status: 'working', startedAt: runTime(40),
    events: [
      sessionEvent('unrelated', 'run', 1, 'different'),
      sessionEvent('unrelated-result', 'codex', 2, 'different'),
      sessionEvent('opened', 'run', 10, 'shared'),
      sessionEvent('opened-result', 'codex', 13, 'shared'),
      sessionEvent('retry', 'run', 20, 'shared'),
      sessionEvent('retry-result', 'error', 24),
      sessionEvent('current', 'run', 40, 'shared'),
    ],
  } as const;
  const other = {
    id: 'b', title: '跨任务续跑', status: 'done', startedAt: runTime(50),
    events: [
      sessionEvent('other', 'run', 20, 'shared'),
      sessionEvent('manual_abort', 'system', 28),
      sessionEvent('no-result', 'run', 30, 'shared'),
      sessionEvent('different', 'run', 50, 'different'),
    ],
  } as const;
  const tasks = [
    { ...other, events: [...other.events] },
    { ...first, events: [...first.events] },
  ];
  const chain = buildSessionReuseChain(tasks, 'shared', 'a', 'current');
  assert.deepEqual(chain.map(({ taskId, runId, roundIndex, resumed, status, isCurrentTask, isCurrentRun }) =>
    [taskId, runId, roundIndex, resumed, status, isCurrentTask, isCurrentRun]), [
    ['a', 'opened', 2, false, 'done', true, false],
    ['a', 'retry', 3, true, 'failed', true, false],
    ['b', 'other', 1, true, 'aborted', false, false],
    ['b', 'no-result', 2, true, 'neutral', false, false],
    ['a', 'current', 4, true, 'working', true, true],
  ]);
  assert.equal(chain[2].taskTitle, '跨任务续跑');
  assert.deepEqual(chain.map(({ sessionRoundIndex, sessionRoundCount, taskRoundCount, crossTaskShared }) =>
    [sessionRoundIndex, sessionRoundCount, taskRoundCount, crossTaskShared]), [
    [1, 5, 4, true], [2, 5, 4, true], [3, 5, 3, true], [4, 5, 3, true], [5, 5, 4, true],
  ]);
  assert.equal(formatSessionRoundLabel(4, true, chain[4]), '第 4 轮（会话第 5 轮）· 续跑');
  const single = { ...tasks[0], events: [sessionEvent('single', 'run', 46, 'shared')] };
  const shared = buildSessionReuseChain([single, tasks[1]], 'shared', single.id, 'single');
  assert.equal(shared.at(-1)?.taskRoundCount, 1);
  assert.equal(formatSessionRoundLabel(1, undefined, shared.at(-1)), '会话第 4 轮 · 续跑');
  const local = buildSessionReuseChain([tasks[1]], 'shared', 'a', 'current');
  assert.equal(local[0].crossTaskShared, false);
  assert.equal(formatSessionRoundLabel(2, undefined, local[0]), '第 2 轮');
  assert.equal(formatSessionRoundLabel(4, true, local[2]), '第 4 轮 · 续跑');
  assert.deepEqual(buildSessionReuseChain(tasks, undefined, 'a', 'current'), []);
});

it('matches nearby user turns once and realigns after prepending history without absorbing external turns', () => {
  const tasks = [{
    id: 'task', title: '任务', status: 'done' as const, startedAt: runTime(60),
    events: [
      sessionEvent('r1', 'run', 10, 'shared'),
      sessionEvent('r2', 'run', 32, 'shared'),
      sessionEvent('r3', 'run', 60, 'shared'),
    ],
  }];
  const chain = buildSessionReuseChain(tasks, 'shared', 'task', 'r3');
  const turn = (timestamp?: string) => ({ timestamp });
  const match = (turns: { timestamp?: string }[]) =>
    matchTurnsToReuseChain(turns, chain).map(run => run?.runId);

  const tail = [turn(), turn(runTime(59))];
  assert.deepEqual(match(tail), ['r2', 'r3']);
  assert.deepEqual(match([turn(runTime(-20)), turn(runTime(8)), turn(runTime(33)), ...tail]),
    [undefined, 'r1', 'r2', undefined, 'r3']);
  assert.deepEqual(match([turn(), turn(), turn(), turn()]), [undefined, 'r1', 'r2', 'r3']);
  assert.deepEqual(match([turn(runTime(-10)), turn(runTime(12)), turn(runTime(21)), turn(runTime(61))]),
    [undefined, 'r1', undefined, 'r3']);

  const closeRuns = [{ ...chain[0] }, { ...chain[1], timestamp: runTime(14) }];
  assert.deepEqual(matchTurnsToReuseChain([turn(runTime(10))], closeRuns).map(run => run?.runId), ['r1']);
  closeRuns[1].timestamp = closeRuns[0].timestamp;
  assert.deepEqual(matchTurnsToReuseChain([turn(runTime(10)), turn(runTime(10))], closeRuns).map(run => run?.runId), ['r1', 'r2']);
});

it('summarizes exploration, unique files and output, and keeps failures visible after execution ends', () => {
  const steps = [
    { kind: 'explore', failed: true }, { kind: 'explore', running: true },
    { kind: 'command', failed: true }, { kind: 'reasoning' }, { kind: 'tool' },
    { kind: 'patch', files: ['first.ts', 'second.ts'], failed: true },
    { kind: 'patch', files: ['second.ts', ''] }, { kind: 'patch' },
    { kind: 'output', failed: true }, { kind: 'output' },
  ] as const;
  const text = '探索 2 项 · 运行 1 条命令 · 修改 4 个文件 · 1 次思考 · 1 个工具 · 2 段输出';
  assert.deepEqual(summarizeWorkGroup(steps, true), { text, running: true, failed: 4 });
  assert.deepEqual(summarizeWorkGroup(steps, false), { text, running: false, failed: 4 });
  assert.deepEqual(summarizeWorkGroup([{ kind: 'reasoning' }, { kind: 'reasoning' }, { kind: 'tool' }], true), {
    text: '2 次思考 · 1 个工具', running: false, failed: 0,
  });
});

it('groups patches and standalone output with work steps while respecting message, plan and status boundaries', () => {
  const expected = [
    ['user-turn'],
    ['session-command', 'session-reasoning', 'session-explore'],
    ['assistant-turn'],
    ['session-tool', 'session-patch-files', 'session-reasoning', 'session-output', 'session-reasoning'],
    ['session-plan'],
    ['session-command'],
    ['session-state'],
    ['session-output'],
    ['assistant-turn'],
  ];
  const rows = expected.flat().map(className => ({
    className, classList: { contains: (name: string) => className === name },
  }));
  assert.deepEqual(partitionWorkRows(rows).map(run => run.map(row => row.className)), expected);
  assert.deepEqual(partitionWorkRows(rows.slice(1, 2)), [[rows[1]]]);
  assert.deepEqual(partitionWorkRows([...rows.slice(1, 2), ...rows.slice(2, 4)]), [rows.slice(1, 4)]);
});

it('renders standalone output as a closed disclosure with a preview, size, duration and failure badge', t => {
  class TestElement {
    children: TestElement[] = [];
    textContent = '';
    className = '';
    open = false;
    attributes = new Set<string>();
    readonly tagName: string;
    constructor(tagName: string) { this.tagName = tagName; }
    append(...children: TestElement[]) { this.children.push(...children); }
    toggleAttribute(name: string, force: boolean) { if (force) this.attributes.add(name); }
  }
  const documentProperty = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true, value: { createElement: (tag: string) => new TestElement(tag) },
  });
  t.after(() => {
    if (documentProperty) Object.defineProperty(globalThis, 'document', documentProperty);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const text = '\n  first visible line\n' + 'x\n'.repeat(400);
  let truncated = false;
  const result = renderStandaloneOutput({ kind: 'output', text, durationSec: 103.1672, exitCode: 7 },
    (body, label, info) => {
      assert.equal(body, text);
      assert.equal(label, '命令输出');
      truncated = info.truncated;
      return new TestElement('pre') as unknown as HTMLElement;
    }) as unknown as TestElement;
  assert.equal(truncated, true);
  assert.equal(result.tagName, 'details');
  assert.equal(result.open, false);
  assert.equal(result.className, 'session-output');
  assert.ok(result.attributes.has('data-failed'));
  const [summary, body] = result.children;
  assert.equal(summary.tagName, 'summary');
  assert.deepEqual(summary.children.slice(1, 3).map(node => node.textContent), ['命令输出', 'first visible line']);
  assert.deepEqual(summary.children[3].children.map(node => node.textContent), ['共 403 行 · 822 B', '1m43s', 'exit 7']);
  assert.equal(summary.children[3].children[2].className, 'badge badge-danger');
  assert.equal(body.children[0].tagName, 'pre');
});

it('formats command durations and previews the content or pipeline of PowerShell here-strings', () => {
  for (const [duration, label] of [
    [0.02, '0.0s'], [0.3422, '0.3s'], [6.4215, '6.4s'], [12.4412, '12.4s'],
    [59.44, '59.4s'], [60, '1m0s'], [103.1672, '1m43s'],
  ] as const) {
    assert.equal(formatDurationSec(duration), label);
  }
  assert.equal(compactCommandLabel("@'\r\n\r\n  console.log('ready');\r\n'@"), "console.log('ready');");
  assert.equal(compactCommandLabel('$script = @"\n\n  print(1)\n"@\nInvoke-Expression $script'), 'print(1)');
  assert.equal(compactCommandLabel("@'\nconsole.log(1)\n'@ | node -"), 'node -');
  assert.equal(compactCommandLabel('@"\nprint(1)\n"@ | python -'), 'python -');
  assert.equal(compactCommandLabel("Get-Content file\n@'\nignored\n'@"), 'Get-Content file');
  assert.equal(compactCommandLabel(`@'\n${'x'.repeat(141)}\n'@`), `${'x'.repeat(140)}…`);
});

it('strips old shell headers and attaches an unkeyed output to the preceding unbound command', () => {
  const stdout = '  实际输出\r\nExit code: 99\r\n';
  const wrapped = `Chunk ID: a\r\nWall time: 1.25 seconds\r\nProcess exited with code -7\r\nOriginal token count: 5\r\nOutput:\r\n${stdout}`;
  const output: SessionEntry = { kind: 'output', ...stripShellOutputWrapper(wrapped) };
  assert.deepEqual(output, { kind: 'output', text: stdout, exitCode: -7, durationSec: 1.25 });
  assert.deepEqual(stripShellOutputWrapper(stdout), { text: stdout });
  assert.deepEqual(stripShellOutputWrapper('Chunk ID: b\nFinal output:'), { text: '' });

  const node = (className: string, lastElementChild: Element | null = null) => ({
    classList: { contains: (name: string) => className === name }, lastElementChild,
  }) as unknown as Element;
  const command = node('session-command');
  const explore = node('session-explore-item');
  const group = node('session-explore', explore);
  const outputs = new Map<Element, SessionEntry>();
  const pending = new WeakMap<Element, (entry: SessionEntry) => void>([
    [command, entry => outputs.set(command, entry)],
    [explore, entry => outputs.set(explore, entry)],
  ]);
  assert.equal(attachLegacyCommandOutput(node('assistant-turn'), pending, output), false);
  assert.equal(attachLegacyCommandOutput(command, pending, output), true);
  assert.equal(attachLegacyCommandOutput(command, pending, output), false);
  assert.equal(attachLegacyCommandOutput(node('session-work-group', group), pending, output), true);
  assert.deepEqual(outputs, new Map([[command, output], [explore, output]]));
});

it('merges chronological output fragments and prefers the completed aggregate in either page order', () => {
  const first: SessionEntry = { kind: 'output', callId: 'cmd', text: '第一行\n未', durationSec: 0.1 };
  const next: SessionEntry = { kind: 'output', callId: 'cmd', text: '完', durationSec: 0.2 };
  const last: SessionEntry = { kind: 'output', callId: 'cmd', text: '\n', exitCode: 0 };
  const merged = mergeSessionOutput(mergeSessionOutput(first, next), last);
  assert.deepEqual(merged, { kind: 'output', callId: 'cmd', text: '第一行\n未完\n', durationSec: 0.2, exitCode: 0 });
  const complete: SessionEntry = { ...merged, text: merged.text + '汇总', durationSec: 2, replaceOutput: true };
  assert.equal(mergeSessionOutput(merged, complete), complete);
  assert.equal(mergeSessionOutput(complete, last), complete);
});

it('paces live snapshots, backs off errors and stops after draining a finished task', () => {
  const base = { isLive: true, drain: false, fillHistory: false, finalDrain: false, failures: 0, unchangedPolls: 0 };
  assert.equal(computeNextPollDelay(base), 1_500);
  assert.equal(computeNextPollDelay({ ...base, unchangedPolls: 4 }), 1_500);
  assert.equal(computeNextPollDelay({ ...base, unchangedPolls: 5 }), 3_000);
  assert.equal(computeNextPollDelay({ ...base, unchangedPolls: 5, failures: 2 }), 6_000);
  assert.equal(computeNextPollDelay({ ...base, failures: 20 }), 30_000);
  assert.equal(computeNextPollDelay({ ...base, isLive: false, failures: 2 }), null);
  for (const trigger of ['drain', 'fillHistory', 'finalDrain'] as const) {
    assert.equal(computeNextPollDelay({ ...base, isLive: false, [trigger]: true }), 0);
  }
});

it('previews large output by keeping the head and tail within both budgets', () => {
  assert.deepEqual(truncateOutputPreview('中\n🙂', 4, 2), {
    truncated: false, preview: '中\n🙂', totalLines: 2, totalBytes: 8,
  });
  const lines = Array.from({ length: 10 }, (_, index) => `第 ${index + 1} 行`);
  const preview = truncateOutputPreview(lines.join('\n'), 1000, 4);
  assert.equal(preview.truncated, true);
  assert.equal(preview.totalLines, 10);
  assert.match(preview.preview, /^第 1 行\n第 2 行/);
  assert.match(preview.preview, /约 6 行/);
  assert.match(preview.preview, /第 9 行\n第 10 行$/);

  const longLine = `起🙂${'x'.repeat(40)}🙂尾`;
  const characterLimited = truncateOutputPreview(longLine, 5, 2);
  assert.match(characterLimited.preview, /^起\n.*\n尾$/s);
  assert.doesNotMatch(characterLimited.preview, /[\uD800-\uDFFF]/);
  assert.equal(characterLimited.totalBytes, Buffer.byteLength(longLine));
  assert.doesNotMatch(truncateOutputPreview('first\nsecond\nlast', 100, 1).preview, /second|last/);
  assert.doesNotMatch(truncateOutputPreview('first\nlast', 0, 2).preview, /first|last/);
});

it('counts patch content without counting file or hunk headers', () => {
  assert.deepEqual(countPatchDiffLines(''), { additions: 0, deletions: 0 });
  const gitDiff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+\n context';
  assert.deepEqual(countPatchDiffLines(gitDiff), { additions: 2, deletions: 1 });
  const codexPatch = '*** Begin Patch\r\n*** Update File: a.ts\r\n@@\r\n+++ b/literal\r\n--- literal\r\n*** End Patch';
  assert.deepEqual(countPatchDiffLines(codexPatch), { additions: 1, deletions: 1 });
});

it('unwraps common shells and identifies read, search and list activity', () => {
  assert.deepEqual(classifyShellCommand(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -NonInteractive -c "Get-Content 'src/my file.ts'"`), {
    displayCommand: "Get-Content 'src/my file.ts'", kind: 'read', target: 'my file.ts',
  });
  assert.deepEqual(classifyShellCommand(`cmd.exe /d /c "type src\\example.ts"`), {
    displayCommand: 'type src\\example.ts', kind: 'read', target: 'example.ts',
  });
  assert.deepEqual(classifyShellCommand(`bash -lc "rg -g '*.ts' 'hello > world' src | head -n 5"`), {
    displayCommand: "rg -g '*.ts' 'hello > world' src | head -n 5", kind: 'search', target: 'hello > world',
  });
  assert.equal(classifyShellCommand(`sh -c "sed -n '1,80p' src/main.ts"`).target, 'main.ts');
  assert.equal(classifyShellCommand(`'cat src/main.ts'`).displayCommand, 'cat src/main.ts');
  assert.equal(classifyShellCommand('git grep -e "work tree" -- src').target, 'work tree');
  assert.equal(classifyShellCommand('Select-String -Path src/main.ts -Pattern "hello world"').target, 'hello world');
  assert.equal(classifyShellCommand('findstr /i /c:"hello world" file.txt').target, 'hello world');
  for (const command of ['git status --short', 'git diff -- src', 'git branch --show-current', 'find . -name "*.ts"', 'rg --files src', 'gci src']) {
    assert.equal(classifyShellCommand(command).kind, 'list', command);
  }
});

it('classifies commands with writes or opaque execution as run', () => {
  for (const command of [
    'cat a > b', 'cat a | Set-Content b', 'Get-Content a | Out-File b', 'ls; rm -rf example',
    'cat a && mv a b', 'npm test', 'git status && git commit -m example', 'git branch new',
    'git branch -D old', 'git diff --output=changes.patch', 'find . -delete', 'find . -exec ls {} +',
    "sed -n '1w out' in", "sed -n -i '1p' file", 'rg --pre command needle src', 'cat "$(npm test)"', 'cat a &',
  ]) {
    assert.equal(classifyShellCommand(command).kind, 'run', command);
  }
  assert.deepEqual(classifyShellCommand('zsh -lc "npm run build"'), { kind: 'run', displayCommand: 'npm run build' });
});

it('splits Codex patches into independent file changes, including moves and deletions', () => {
  const patch = [
    '*** Begin Patch', '*** Update File: src/旧.ts', '*** Move to: src/新.ts',
    '@@', '--- literal', '+++ b/literal', '*** End of File',
    '*** Add File: a b.ts', '+export {}', '*** Delete File: unused.ts', '*** End Patch',
  ].join('\r\n');
  assert.deepEqual(splitCodexPatch(patch), [
    { path: 'src/旧.ts', action: 'rename', moveTo: 'src/新.ts', additions: 1, deletions: 1, diff: '@@\n--- literal\n+++ b/literal' },
    { path: 'a b.ts', action: 'add', additions: 1, deletions: 0, diff: '+export {}' },
    { path: 'unused.ts', action: 'delete', additions: 0, deletions: 0, diff: '' },
  ]);
});

it('splits Git unified diffs and falls back to an unlabelled patch', () => {
  const added = 'diff --git a/new file.ts b/new file.ts\n--- /dev/null\n+++ b/new file.ts\n@@ -0,0 +1 @@\n+++ literal';
  const removed = 'diff --git a/old b/old\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-old';
  const renamed = 'diff --git a/before b/after\nsimilarity index 100%\nrename from before\nrename to after';
  assert.deepEqual(splitCodexPatch([added, removed, renamed].join('\n')), [
    { path: 'new file.ts', action: 'add', additions: 1, deletions: 0, diff: added },
    { path: 'old', action: 'delete', additions: 0, deletions: 1, diff: removed },
    { path: 'before', action: 'rename', moveTo: 'after', additions: 0, deletions: 0, diff: renamed },
  ]);
  assert.equal(splitCodexPatch('--- a/one\n+++ b/one\n@@ -1 +1 @@\n-old\n+new')[0].path, 'one');
  const escaped = String.raw`"\346\226\207\344\273\266.ts"`;
  const quoted = `diff --git "a/file.ts" "b/${escaped.slice(1)}\nrename from file.ts\nrename to ${escaped}`;
  assert.equal(splitCodexPatch(quoted)[0].moveTo, '文件.ts');
  assert.deepEqual(splitCodexPatch('opaque patch'), [
    { path: '', action: 'update', additions: 0, deletions: 0, diff: 'opaque patch' },
  ]);
});

it('tokenizes code without interpreting markup and skips blocks over the UTF-8 byte limit', () => {
  const source = 'const item: Thing = "<b title=\\"demo\\">code</b>"; // comment\nlet n: number = 0x2a + 1.5e2;';
  const tokens = tokenizeCode(source, 'typescript');
  assert.equal(tokens.map(token => token.text).join(''), source);
  assert.deepEqual(tokens.filter(token => token.kind !== 'plain').map(({ kind, text }) => [kind, text]), [
    ['keyword', 'const'], ['type', 'Thing'], ['string', '"<b title=\\"demo\\">code</b>"'], ['comment', '// comment'],
    ['keyword', 'let'], ['type', 'number'], ['number', '0x2a'], ['number', '1.5e2'],
  ]);
  assert.deepEqual(tokenizeCode('# note\nreturn 2', 'python')[0], { kind: 'comment', text: '# note' });
  const large = '注'.repeat(7000);
  assert.deepEqual(tokenizeCode(large), [{ kind: 'plain', text: large }]);
});
