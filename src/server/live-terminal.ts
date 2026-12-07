import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

function terminalText(text: string): string {
  // CLI output can contain terminal instructions, including clipboard and title escapes.
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export function planTerminalLaunches(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  viewerArgs: string[],
  title: string,
): Array<{ executable: string; args: string[] }> {
  if (platform === 'win32') {
    const conhost = {
      executable: path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe'),
      args: viewerArgs,
    };
    return env.LOCALAPPDATA ? [
      {
        executable: path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe'),
        args: ['-w', 'new', 'new-tab', ...viewerArgs],
      },
      conhost,
    ] : [conhost];
  }
  if (platform === 'darwin') {
    // Quote shell arguments first, then escape the entire command as AppleScript text.
    const command = viewerArgs.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
    const appleScriptText = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    return [{
      executable: 'osascript',
      args: ['-e', [
        'tell application "Terminal"',
        `  set viewerTab to do script ${appleScriptText(command)}`,
        `  set custom title of viewerTab to ${appleScriptText(title)}`,
        '  activate',
        'end tell',
      ].join('\n')],
    }];
  }
  if (platform === 'linux') {
    return [
      { executable: 'x-terminal-emulator', args: ['-e', ...viewerArgs] },
      { executable: 'gnome-terminal', args: ['--', ...viewerArgs] },
      { executable: 'konsole', args: ['-e', ...viewerArgs] },
      { executable: 'xfce4-terminal', args: ['-x', ...viewerArgs] },
      { executable: 'xterm', args: ['-e', ...viewerArgs] },
    ];
  }
  return [];
}

export async function launchTerminalCandidates(
  candidates: ReturnType<typeof planTerminalLaunches>,
  connected: Promise<unknown>,
): Promise<void> {
  let lastError: unknown = new Error('未找到当前平台可启动的终端程序。');
  for (const candidate of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const child = spawn(candidate.executable, candidate.args, { stdio: 'ignore', detached: true, windowsHide: false });
      child.unref();
      const exited = once(child, 'exit', { signal: controller.signal }).then(([code]) => {
        if (code !== 0) throw new Error(`${candidate.executable} 退出：${code}`);
        // A terminal client can hand off to an existing window and exit before the viewer connects.
        return connected;
      });
      const timedOut = once(controller.signal, 'abort').then(() => { throw new Error('终端连接超时'); });
      await Promise.race([connected, exited, timedOut]);
      return;
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  throw new Error(`无法打开实时终端：${lastError}`);
}

async function launchViewer(url: string, title: string, connected: Promise<unknown>): Promise<void> {
  const viewer = fileURLToPath(new URL('./viewer.mjs', import.meta.url));
  const args = [process.execPath, viewer, url, Buffer.from(title).toString('base64url')];
  await launchTerminalCandidates(planTerminalLaunches(process.platform, process.env, args, title), connected);
}

export class LiveTerminal {
  private history = '';
  private truncated = false;
  private ended = false;
  private readonly viewers = new Set<ServerResponse>();

  write(text: string): void {
    if (this.ended) return;
    const line = terminalText(text.replace(/\r\n/g, '\n')) + '\n';
    this.history += line;
    if (this.history.length > 256_000) {
      this.history = this.history.slice(-256_000);
      this.truncated = true;
    }
    for (const viewer of this.viewers) {
      // A paused or abandoned terminal must never back up CLI execution.
      if (viewer.writableLength > 1_000_000) viewer.destroy();
      else viewer.write(line);
    }
  }

  finish(status: string): void {
    this.write(`\n[结束] ${status}`);
    this.ended = true;
    for (const viewer of this.viewers) viewer.end();
    this.viewers.clear();
  }

  async open(title: string, launch = launchViewer): Promise<void> {
    const token = '/' + randomUUID();
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== token) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.write(`Codex · ${terminalText(title)}\n\n`);
      if (this.truncated) res.write('[较早输出已截断]\n');
      res.write(this.history);
      if (this.ended) res.end();
      else {
        this.viewers.add(res);
        res.on('close', () => this.viewers.delete(res));
      }
      server.emit('viewer-connected');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('无法启动实时查看器。');
      const connected = once(server, 'viewer-connected', launch === launchViewer ? {} : { signal: AbortSignal.timeout(15_000) });
      await Promise.all([
        connected,
        launch(`http://127.0.0.1:${address.port}${token}`, terminalText(title).replace(/\s+/g, ' '), connected),
      ]);
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw new Error('终端未能连接，请检查本机终端是否可启动。');
      throw err;
    } finally {
      // Stop accepting connections after this window attaches. Its existing stream stays open.
      server.close();
    }
  }
}
