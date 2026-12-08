import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { RunUsage, TaskEvent } from '../src/shared/types.ts';
import {
  aggregateTaskUsage,
  computeCacheHitRate,
  contextOccupancy,
  contextUsage,
  formatFirstStepHitRate,
  formatHitRate,
  formatTokenCount,
  formatUsageInline,
  mergeRunUsages,
  uncachedInputTokens,
} from '../src/shared/usage.ts';

it('formats token counts and rates without double-counting cached input or reasoning output', () => {
  assert.deepEqual([999, 1_000, 12_345, 1_250_000].map(formatTokenCount), ['999', '1k', '12.3k', '1.25M']);
  assert.deepEqual([null, 0, 0.855, 1].map(formatHitRate), ['-', '0%', '85.5%', '100%']);
  assert.equal(computeCacheHitRate(0, 100), null);
  assert.equal(computeCacheHitRate(-1, 100), null);
  assert.equal(computeCacheHitRate(100, 110), 1);
  assert.equal(computeCacheHitRate(100, -1), 0);
  const counts = {
    inputTokens: 200, cachedInputTokens: 171, outputTokens: 30, reasoningOutputTokens: 12,
    cacheWriteInputTokens: 4, totalTokens: 230,
  };
  assert.equal(uncachedInputTokens({ ...counts, cachedInputTokens: 210 }), 0);
  assert.equal(formatUsageInline(counts), '缓存命中 85.5% · 输入 200（已缓存 171，未命中 29） · 输出 30（推理 12） · 缓存写入 4 · 总计 230');
});

it('handles non-finite token counts and cache hit rates', () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.equal(computeCacheHitRate(value, 25), null);
    assert.equal(computeCacheHitRate(100, value), 0);
    assert.equal(formatTokenCount(value), '0');
    assert.equal(formatHitRate(value), '-');
  }
});

it('formats context occupancy from the actual ratio, with warnings at 70% and 90%', () => {
  for (const invalid of [undefined, NaN, Infinity, -1]) {
    assert.equal(contextOccupancy(invalid, 1000), null);
    assert.equal(contextOccupancy(0, invalid), null);
  }
  assert.equal(contextUsage({ contextTokens: 0, contextWindow: 0 }), null);
  assert.deepEqual(contextUsage({ contextTokens: 0, contextWindow: 1000 }), {
    fraction: 0, rate: '0%', used: '0', remaining: '1k', limit: '1k', tone: '', status: '充裕',
  });
  for (const [tokens, rate, tone, status] of [
    [6999, '70%', '', '充裕'],
    [7000, '70%', 'is-warn', '偏高'],
    [8999, '90%', 'is-warn', '偏高'],
    [9000, '90%', 'is-danger', '接近上限'],
  ] as const) {
    const context = contextUsage({ contextTokens: tokens, contextWindow: 10_000 });
    assert.equal(context?.rate, rate);
    assert.equal(context.tone, tone);
    assert.equal(context.status, status);
  }
  assert.deepEqual(contextUsage({ contextTokens: 1250, contextWindow: 1000 }), {
    fraction: 1.25, rate: '125%', used: '1.3k', remaining: '0', limit: '1k', tone: 'is-danger', status: '接近上限',
  });
});

it('formats first-step cache hit rate only when both counts are present', () => {
  assert.equal(formatFirstStepHitRate({ firstStepInputTokens: 100 }), '');
  assert.equal(formatFirstStepHitRate({ firstStepCachedInputTokens: 0 }), '');
  assert.equal(formatFirstStepHitRate({ firstStepInputTokens: 0, firstStepCachedInputTokens: 0 }), '首步命中 -');
  assert.equal(formatFirstStepHitRate({ firstStepInputTokens: 100, firstStepCachedInputTokens: 0 }), '首步命中 0%');
  assert.equal(formatFirstStepHitRate({ firstStepInputTokens: 200, firstStepCachedInputTokens: 171 }), '首步命中 85.5%');
  assert.equal(formatFirstStepHitRate({ firstStepInputTokens: 100, firstStepCachedInputTokens: 110 }), '首步命中 100%');
});

it('keeps the earliest first step when merging attempts and the latest first step when aggregating task runs', () => {
  const first: RunUsage = {
    source: 'stdout', steps: 2, inputTokens: 200, cachedInputTokens: 160, outputTokens: 50,
    cacheWriteInputTokens: 3, totalTokens: 250, firstStepInputTokens: 140, firstStepCachedInputTokens: 105,
    contextWindow: 100_000, resolvedEffort: 'low',
  };
  const last: RunUsage = {
    source: 'rollout', steps: 1, inputTokens: 100, cachedInputTokens: 90, outputTokens: 20,
    reasoningOutputTokens: 10, totalTokens: 120, firstStepInputTokens: 100, firstStepCachedInputTokens: 90,
    contextTokens: 100, contextWindow: 875_900, resolvedModel: 'model', resolvedEffort: 'medium',
    sessionTotal: { inputTokens: 400, cachedInputTokens: 250, outputTokens: 70, totalTokens: 470 },
  };
  const merged = mergeRunUsages([first, last]);
  assert.deepEqual(merged, {
    ...last, inputTokens: 300, cachedInputTokens: 250, outputTokens: 70, totalTokens: 370,
    cacheWriteInputTokens: 3, steps: 3, firstStepInputTokens: 140, firstStepCachedInputTokens: 105,
  });
  const event = (kind: TaskEvent['kind'], usage?: RunUsage): TaskEvent =>
    ({ kind, usage, id: kind, timestamp: '', text: '' });
  assert.deepEqual(aggregateTaskUsage({ events: [event('run', first), event('codex', first), event('run', last), event('run')] }), {
    ...merged, runCount: 2, firstStepInputTokens: 100, firstStepCachedInputTokens: 90,
  });
  const stdout: RunUsage = { source: 'stdout', inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, totalTokens: 12 };
  assert.equal(aggregateTaskUsage({ events: [event('run', last), event('run', stdout)] })?.firstStepInputTokens, undefined);
  assert.equal(mergeRunUsages([stdout, last])?.firstStepInputTokens, undefined);
  assert.deepEqual(mergeRunUsages([stdout]), stdout);
  assert.equal(mergeRunUsages([]), null);
  assert.equal(aggregateTaskUsage({ events: [event('run')] }), null);
});
