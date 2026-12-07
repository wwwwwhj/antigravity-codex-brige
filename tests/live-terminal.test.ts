import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { it } from 'node:test';
import { LiveTerminal, launchTerminalCandidates, planTerminalLaunches } from '../src/server/live-terminal.ts';

it('prefers Windows Terminal and falls back to System32 conhost', () => {
  const viewerArgs = ['C:\\Program Files\\node.exe', 'C:\\Bridge\\viewer.mjs'];
  assert.deepEqual(planTerminalLaunches('win32', {
    LOCALAPPDATA: 'C:\\Apps', SystemRoot: 'D:\\Windows',
  }, viewerArgs, '任务'), [
    { executable: 'C:\\Apps\\Microsoft\\WindowsApps\\wt.exe', args: ['-w', 'new', 'new-tab', ...viewerArgs] },
    { executable: 'D:\\Windows\\System32\\conhost.exe', args: viewerArgs },
  ]);
  assert.deepEqual(planTerminalLaunches('win32', {}, viewerArgs, '任务'), [
    { executable: 'C:\\Windows\\System32\\conhost.exe', args: viewerArgs },
  ]);
});

it('escapes macOS shell argv and AppleScript strings independently', () => {
  const viewer = `/opt/O'Brien "Tools"/$bridge\`dir\`/viewer.mjs`;
  const title = `O'Brien "任务" $HOME \`date\` \\`;
  assert.deepEqual(planTerminalLaunches('darwin', {}, ['/opt/node bin/node', viewer, ''], title), [{
    executable: 'osascript',
    args: ['-e', [
      'tell application "Terminal"',
      '  set viewerTab to do script ' + String.raw`"'/opt/node bin/node' '/opt/O'\\''Brien \"Tools\"/$bridge` +
        '`dir`' + String.raw`/viewer.mjs' ''"`,
      '  set custom title of viewerTab to ' + String.raw`"O'Brien \"任务\" $HOME ` + '`date`' + String.raw` \\"`,
      '  activate',
      'end tell',
    ].join('\n')],
  }]);
});

it('passes Linux viewer argv directly in fallback order', () => {
  const viewerArgs = ['/opt/node bin/node', `/opt/O'Brien "Bridge"/viewer.mjs`, '$url', '`title`'];
  assert.deepEqual(planTerminalLaunches('linux', {}, viewerArgs, '任务'), [
    { executable: 'x-terminal-emulator', args: ['-e', ...viewerArgs] },
    { executable: 'gnome-terminal', args: ['--', ...viewerArgs] },
    { executable: 'konsole', args: ['-e', ...viewerArgs] },
    { executable: 'xfce4-terminal', args: ['-x', ...viewerArgs] },
    { executable: 'xterm', args: ['-e', ...viewerArgs] },
  ]);
});

it('opens a fallback viewer when a terminal starts but exits with an error', async () => {
  const run = new LiveTerminal();
  await run.open('Fallback', (url, _title, connected) => launchTerminalCandidates([
    { executable: process.execPath, args: ['-e', 'process.exit(1)'] },
    { executable: process.execPath, args: ['-e', 'fetch(process.argv[1]).then(r => r.text())', url] },
  ], connected));
  run.finish('done');
});

it('replays the selected run, follows CLI events, and allows reopening after a viewer exits', async (t) => {
  const run = new LiveTerminal();
  run.write('执行开始');
  async function openWindow() {
    let output = '';
    let child!: ReturnType<typeof spawn>;
    let closed!: Promise<unknown[]>;
    await run.open('任务 A', async (url, title) => {
      assert.equal((await fetch(new URL('/other', url))).status, 404);
      child = spawn(process.execPath, [
        '--experimental-strip-types', 'src/server/viewer.ts', url, Buffer.from(title).toString('base64url'),
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      t.after(() => { if (child.exitCode === null) child.kill(); });
      child.stdout!.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      closed = once(child, 'close');
    });
    return { child, closed, output: () => output };
  }
  const first = await openWindow();
  first.child.kill();
  await first.closed;
  run.write('窗口关闭后继续执行');
  const second = await openWindow();
  run.write('\x1b[31m测试输出\x1b[0m');
  run.finish('done');
  assert.equal((await second.closed)[0], 0);
  assert.equal(second.output(), 'Codex · 任务 A\n\n执行开始\n窗口关闭后继续执行\n测试输出\n\n[结束] done\n');
});
