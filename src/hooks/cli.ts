import { handleHookEvent, type HookPayload } from './delegation-guard.ts';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  try {
    const raw = await readStdin();
    if (!raw) {
      process.stdout.write('{}');
      return;
    }
    const payload = JSON.parse(raw) as HookPayload;
    const event = process.argv.find((arg) => arg.startsWith('--event='))?.slice('--event='.length);
    if (event && ['PostToolUse', 'PreToolUse', 'Stop'].includes(event)) payload.hookEventName = event;
    const result = await handleHookEvent(payload);
    process.stdout.write(JSON.stringify(result));
  } catch {
    // Fail open: never break the agent loop on malformed input or transient IO error.
    process.stdout.write('{}');
  }
}

void main();
