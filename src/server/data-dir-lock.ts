import fs from 'node:fs';
import net from 'node:net';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

async function probeSocketAlive(endpoint: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = net.createConnection(endpoint);
    const done = (alive: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(alive);
    };
    sock.once('connect', () => done(true));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        done(false);
      } else {
        done(true);
      }
    });
  });
}

export async function acquireDataDirLock(dataDir: string, scope: 'server' | 'sessions' = 'server'): Promise<{ release: () => void }> {
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalDir = fs.realpathSync.native(dataDir);
  const dirId = createHash('sha256')
    .update(process.platform === 'win32' ? canonicalDir.toLowerCase() : canonicalDir)
    .digest('hex')
    .slice(0, 32);
  const pipeName = 'codex-bridge-' + dirId + (scope === 'sessions' ? '-sessions' : '');
  const isFsSocket = scope === 'server' && process.platform !== 'win32' && process.platform !== 'linux';
  const endpoint =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\' + pipeName
      : process.platform === 'linux'
        ? '\0' + pipeName
        : path.join(os.tmpdir(), pipeName + '.sock');

  const listenOnce = () =>
    new Promise<net.Server>((resolve, reject) => {
      const srv = net.createServer((socket) => socket.destroy());
      srv.once('error', (err) => {
        try {
          srv.close();
        } catch {
          // ignore
        }
        reject(err);
      });
      if (scope === 'sessions' && process.platform !== 'win32' && process.platform !== 'linux') {
        // A loopback listener releases on process death, including while another hook is waiting.
        srv.listen({ host: '127.0.0.1', port: 49152 + parseInt(dirId.slice(0, 4), 16) % 16384, exclusive: true }, () => resolve(srv));
      } else {
        srv.listen(endpoint, () => resolve(srv));
      }
    });

  async function claim() {
    const deadline = Date.now() + 4000;
    for (;;) {
      try {
        return await listenOnce();
      } catch (err) {
        if (scope !== 'sessions' || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) throw err;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  }

  let owner: net.Server;
  try {
    owner = await claim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE' && isFsSocket) {
      const alive = await probeSocketAlive(endpoint);
      if (!alive) {
        try {
          fs.unlinkSync(endpoint);
        } catch {
          // ignore unlink race
        }
        try {
          owner = await listenOnce();
        } catch (retryErr) {
          if ((retryErr as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE') {
            throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
          }
          throw retryErr;
        }
      } else {
        throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
      }
    } else if (code === 'EADDRINUSE') {
      throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
    } else {
      throw error;
    }
  }
  owner.unref();

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        owner.close();
      } catch {
        // ignore
      }
      if (isFsSocket) {
        try {
          if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint);
        } catch {
          // ignore
        }
      }
    },
  };
}
