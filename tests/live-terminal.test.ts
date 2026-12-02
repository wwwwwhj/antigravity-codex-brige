import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { it } from 'node:test';
import { LiveTerminal } from '../src/server/live-terminal.ts';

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
