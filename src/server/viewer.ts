import { createInterface } from 'node:readline/promises';

const [url, encodedTitle] = process.argv.slice(2);
process.title = `Codex · ${Buffer.from(encodedTitle, 'base64url').toString()}`;
try {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error('无法读取任务输出');
  const reader = response.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!process.stdout.write(value)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
} catch {
  console.error('\n与 Bridge 的连接已断开。');
}
if (process.stdin.isTTY) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  await input.question('\n按 Enter 关闭窗口。');
  input.close();
}
