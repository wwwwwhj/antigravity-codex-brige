import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  buildModelContextText,
  buildReworkMessage,
  formatCardUsage,
  parseTaskCardToolResult,
  previewCardSummary,
  summarizeCardFiles,
  toFileUri,
  type TaskCardData,
} from '../src/ui/task-card-model.ts';

function sampleTask(overrides: Partial<TaskCardData> = {}): TaskCardData {
  return {
    id: 'task-12345678',
    title: '实现内联卡片',
    status: 'done',
    project: 'antigravity-codex-bridge',
    branch: 'main',
    cwd: 'E:\\codespace\\app',
    sandbox: 'workspace-write',
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
    elapsedMs: 4200,
    lastMessage: '已完成内联任务卡与测试。',
    files: [
      {
        path: 'src/server/index.ts',
        absPath: 'E:\\codespace\\app\\src\\server\\index.ts',
        status: 'M',
        additions: 12,
        deletions: 3,
        diff: '+added',
      },
      {
        path: 'src/ui/task-card.ts',
        absPath: 'E:\\codespace\\app\\src\\ui\\task-card.ts',
        status: 'A',
        additions: 40,
        deletions: 0,
        diff: '+new',
      },
    ],
    verifyResult: {
      command: 'npm test',
      passed: false,
      exitCode: 1,
      output: 'AssertionError: expected 1 to equal 2',
      durationMs: 1200,
    },
    usage: {
      inputTokens: 12_400,
      cachedInputTokens: 9_920,
      outputTokens: 1_800,
      cacheHitRate: 0.8,
    },
    ...overrides,
  };
}

it('converts Windows, UNC, and POSIX absolute paths to valid file URIs and rejects relative paths', () => {
  assert.equal(toFileUri('E:\\codespace\\my app\\file#1?.ts'), 'file:///E:/codespace/my%20app/file%231%3F.ts');
  assert.equal(toFileUri('c:/repo/index.ts'), 'file:///C:/repo/index.ts');
  assert.equal(toFileUri('\\\\fileserver\\share\\dir name\\a%b.ts'), 'file://fileserver/share/dir%20name/a%25b.ts');
  assert.equal(toFileUri('/Users/dev/my project/app#2.ts'), 'file:///Users/dev/my%20project/app%232.ts');
  assert.equal(toFileUri('src/ui/main.ts'), null);
  assert.equal(toFileUri('   '), null);
  assert.equal(toFileUri(undefined), null);
});

it('summarizes changed files and formats usage compactly', () => {
  const files = sampleTask().files ?? [];
  assert.deepEqual(summarizeCardFiles(files), { count: 2, additions: 52, deletions: 3 });
  assert.deepEqual(summarizeCardFiles([]), { count: 0, additions: 0, deletions: 0 });

  assert.equal(
    formatCardUsage({ inputTokens: 12_400, cachedInputTokens: 9_920, outputTokens: 1_800, cacheHitRate: 0.8 }),
    '缓存 80% · 输入 12.4k · 输出 1.8k',
  );
  assert.equal(formatCardUsage(null), '');
});

it('parses task card tool results for task payload, stale desktop stop, and errors', () => {
  const task = sampleTask();
  assert.deepEqual(parseTaskCardToolResult({
    content: [{ type: 'text', text: 'summary' }],
    structuredContent: { task },
  }), { task, isError: false });

  assert.deepEqual(parseTaskCardToolResult({
    content: [{ type: 'text', text: '这条桌面通知已失效或属于其他会话。结束本次审查。' }],
    structuredContent: { nextAction: 'stop' },
  }), { notice: '这条桌面通知已失效或属于其他会话。结束本次审查。', isError: false });

  assert.deepEqual(parseTaskCardToolResult({
    content: [{ type: 'text', text: '未找到 task_id=missing 对应的任务。' }],
    isError: true,
  }), { notice: '未找到 task_id=missing 对应的任务。', isError: true });

  assert.deepEqual(parseTaskCardToolResult(null), { notice: '未收到任务结果。', isError: true });
});

it('preserves full rollout tool usage and keeps the legacy summary format', () => {
  const legacyUsage = { inputTokens: 12_400, cachedInputTokens: 9_920, outputTokens: 1_800, cacheHitRate: 0.8 };
  const task = sampleTask({ usage: {
    ...legacyUsage, totalTokens: 14_200, contextTokens: 72_000, contextWindow: 100_000, runCount: 2,
    firstStepInputTokens: 9000, firstStepCachedInputTokens: 8000, reasoningOutputTokens: 800,
    cacheWriteInputTokens: 300, steps: 4, resolvedModel: 'test-model', resolvedEffort: 'high', source: 'rollout',
    sessionTotal: { inputTokens: 25_000, cachedInputTokens: 20_000, outputTokens: 2000, totalTokens: 27_000 },
  } });
  const parsed = parseTaskCardToolResult({ structuredContent: { task } });
  assert.deepEqual(parsed.task?.usage, task.usage);
  assert.equal(formatCardUsage(parsed.task?.usage), formatCardUsage(legacyUsage));
});

it('limits summary previews to five source lines and 260 whole Unicode characters', () => {
  const fiveLines = '一\r\n二\r\n三\r\n四\r\n五';
  assert.equal(previewCardSummary(fiveLines), fiveLines);
  assert.equal(previewCardSummary(`${fiveLines}\r\n六`), '一\n二\n三\n四\n五…');
  const text = '文'.repeat(259) + '𠮷';
  assert.equal(previewCardSummary(text), text);
  assert.equal(previewCardSummary(text + '末'), text + '…');
});

it('builds concise model context and rework messages with selected files and verify output', () => {
  const task = sampleTask();
  const ctx = buildModelContextText(task, ['src/ui/task-card.ts'], true);
  assert.match(ctx, /任务: 实现内联卡片 \(task_id=task-12345678, 状态=done\)/);
  assert.match(ctx, /已选关注文件 \(1\/2\):/);
  assert.match(ctx, /- src\/ui\/task-card\.ts \(\+40\/-0\) \[A\]/);
  assert.doesNotMatch(ctx, /src\/server\/index\.ts/);
  assert.match(ctx, /验收命令: npm test => FAIL \(exit 1\)/);
  assert.match(ctx, /AssertionError: expected 1 to equal 2/);

  const rework = buildReworkMessage(task, '请修复测试断言', ['src/ui/task-card.ts']);
  assert.match(rework, /task_id=task-12345678/);
  assert.match(rework, /dispatch_codex_task/);
  assert.match(rework, /请修复测试断言/);
  assert.match(rework, /重点关注文件: src\/ui\/task-card\.ts/);
});
