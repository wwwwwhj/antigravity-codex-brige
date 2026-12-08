import type { BridgeTask, RunUsage, TokenUsageCounts } from './types.ts';

export interface TaskUsageSummary extends RunUsage {
  runCount: number;
}

export function computeCacheHitRate(inputTokens: number, cachedInputTokens: number): number | null {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null;
  if (!Number.isFinite(cachedInputTokens)) return 0;
  return Math.max(0, Math.min(1, cachedInputTokens / inputTokens));
}

export function uncachedInputTokens(usage: Pick<TokenUsageCounts, 'inputTokens' | 'cachedInputTokens'>): number {
  return Math.max(0, usage.inputTokens - usage.cachedInputTokens);
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${Number((n / 1_000).toFixed(1))}k`;
  return `${Number((n / 1_000_000).toFixed(2))}M`;
}

export function formatHitRate(rate: number | null): string {
  return rate === null || !Number.isFinite(rate) ? '-' : `${Number((rate * 100).toFixed(1))}%`;
}

export function formatFirstStepHitRate(usage: Pick<RunUsage, 'firstStepInputTokens' | 'firstStepCachedInputTokens'>): string {
  const { firstStepInputTokens, firstStepCachedInputTokens } = usage;
  if (firstStepInputTokens === undefined || firstStepCachedInputTokens === undefined) return '';
  return `首步命中 ${formatHitRate(computeCacheHitRate(firstStepInputTokens, firstStepCachedInputTokens))}`;
}

export function contextOccupancy(contextTokens?: number, contextWindow?: number): number | null {
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens < 0 ||
      contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return contextTokens / contextWindow;
}

export function contextUsage(usage: Pick<RunUsage, 'contextTokens' | 'contextWindow'>) {
  const { contextTokens, contextWindow } = usage;
  const fraction = contextOccupancy(contextTokens, contextWindow);
  if (fraction === null || contextTokens === undefined || contextWindow === undefined) return null;
  const tone = fraction >= 0.9 ? 'is-danger' : fraction >= 0.7 ? 'is-warn' : '';
  return {
    fraction,
    rate: formatHitRate(fraction),
    used: formatTokenCount(contextTokens),
    remaining: formatTokenCount(Math.max(0, contextWindow - contextTokens)),
    limit: formatTokenCount(contextWindow),
    tone,
    status: tone === 'is-danger' ? '接近上限' : tone === 'is-warn' ? '偏高' : '充裕',
  };
}

export function tokenCount(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

export function normalizeTokenUsageCounts(raw: unknown): TokenUsageCounts | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<TokenUsageCounts>;
  const inputTokens = tokenCount(obj.inputTokens);
  const outputTokens = tokenCount(obj.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheWriteInputTokens = tokenCount(obj.cacheWriteInputTokens);
  const reasoningOutputTokens = tokenCount(obj.reasoningOutputTokens);
  return {
    inputTokens,
    cachedInputTokens: Math.min(tokenCount(obj.cachedInputTokens) ?? 0, inputTokens),
    outputTokens,
    totalTokens: tokenCount(obj.totalTokens) ?? inputTokens + outputTokens,
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

export function parseCodexUsageCounts(raw: unknown): TokenUsageCounts | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  return normalizeTokenUsageCounts({
    inputTokens: obj.input_tokens,
    cachedInputTokens: obj.cached_input_tokens,
    cacheWriteInputTokens: obj.cache_write_input_tokens,
    outputTokens: obj.output_tokens,
    reasoningOutputTokens: obj.reasoning_output_tokens,
    totalTokens: obj.total_tokens,
  });
}

export function sumTokenUsage(a: TokenUsageCounts, b: TokenUsageCounts): TokenUsageCounts {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(a.reasoningOutputTokens !== undefined || b.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: (a.reasoningOutputTokens ?? 0) + (b.reasoningOutputTokens ?? 0) } : {}),
    ...(a.cacheWriteInputTokens !== undefined || b.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0) } : {}),
  };
}

export function mergeRunUsages(usages: RunUsage[]): RunUsage | null {
  const first = usages[0];
  const last = usages.at(-1);
  if (!first || !last) return null;
  const {
    firstStepInputTokens: _lastFirstInput, firstStepCachedInputTokens: _lastFirstCached,
    ...latest
  } = last;
  const { firstStepInputTokens, firstStepCachedInputTokens } = first;
  return {
    ...latest,
    ...usages.reduce<TokenUsageCounts>(sumTokenUsage, {
      inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
    }),
    ...(usages.some(usage => usage.steps !== undefined)
      ? { steps: usages.reduce((sum, usage) => sum + (usage.steps ?? 0), 0) } : {}),
    ...(firstStepInputTokens !== undefined ? { firstStepInputTokens } : {}),
    ...(firstStepCachedInputTokens !== undefined ? { firstStepCachedInputTokens } : {}),
  };
}

export function aggregateTaskUsage(task: Pick<BridgeTask, 'events'>): TaskUsageSummary | null {
  const usages = task.events.flatMap(event => event.kind === 'run' && event.usage ? [event.usage] : []);
  const merged = mergeRunUsages(usages);
  const latest = usages.at(-1);
  if (!merged || !latest) return null;
  const { firstStepInputTokens: _firstInput, firstStepCachedInputTokens: _firstCached, ...totals } = merged;
  const { firstStepInputTokens, firstStepCachedInputTokens } = latest;
  return {
    ...totals,
    runCount: usages.length,
    ...(firstStepInputTokens !== undefined ? { firstStepInputTokens } : {}),
    ...(firstStepCachedInputTokens !== undefined ? { firstStepCachedInputTokens } : {}),
  };
}

export function formatUsageInline(usage: TokenUsageCounts): string {
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens, reasoningOutputTokens, cacheWriteInputTokens } = usage;
  const hitRate = formatHitRate(computeCacheHitRate(inputTokens, cachedInputTokens));
  return [
    `缓存命中 ${hitRate}`,
    `输入 ${formatTokenCount(inputTokens)}（已缓存 ${formatTokenCount(cachedInputTokens)}，未命中 ${formatTokenCount(uncachedInputTokens(usage))}）`,
    `输出 ${formatTokenCount(outputTokens)}${reasoningOutputTokens !== undefined ? `（推理 ${formatTokenCount(reasoningOutputTokens)}）` : ''}`,
    ...(cacheWriteInputTokens !== undefined ? [`缓存写入 ${formatTokenCount(cacheWriteInputTokens)}`] : []),
    `总计 ${formatTokenCount(totalTokens)}`,
  ].join(' · ');
}
