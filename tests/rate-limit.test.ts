import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildFallbackLimitInfo,
  classifyFailureKind,
  formatCountdown,
  formatRateLimitSource,
  formatResetTimeShort,
  formatWindowLabel,
  isQuotaCoolingDown,
  parseRetryAfterFromMessage,
  pickResetIsoFromRateLimits,
} from '../src/shared/rate-limit.ts';
import { ACCOUNT_OR_RATE_LIMIT_ERROR_RE } from '../src/shared/task-guards.ts';
import type { CodexRateLimitsSnapshot } from '../src/shared/types.ts';

describe('rate-limit shared helpers', () => {
  it('classifies usage_limit, rate_limit, auth, and other errors accurately', () => {
    assert.equal(classifyFailureKind('You’ve hit your usage limit.', 'usage_limit_exceeded'), 'usage_limit');
    assert.equal(classifyFailureKind('You hit your usage limit. Try again at 7:31 PM.'), 'usage_limit');
    assert.equal(classifyFailureKind('429 Too Many Requests: rate limit exceeded'), 'rate_limit');
    assert.equal(classifyFailureKind('Something happened', 'rate_limit_exceeded'), 'rate_limit');
    assert.equal(classifyFailureKind('401 Unauthorized: login required'), 'auth');
    assert.equal(classifyFailureKind('Billing issue on account'), 'auth');
    assert.equal(classifyFailureKind('TypeScript build failed with exit code 1'), 'other');
  });

  const proxyFailures = {
    usage_limit: [
      'usage_limit_reached',
      'budget_exhausted',
      'account_pool_quota_exhausted',
      'key_daily_budget_exceeded',
      'key_weekly_budget_exceeded',
      'key_budget_window_inactive',
      'Daily spending limit reached.',
      'Weekly spending limit reached.',
      'No active spending window.',
      'spending limit',
      'budget exhausted',
      'No eligible gateway account has quota for this request.',
      'Account quota is exhausted.',
    ],
    rate_limit: [
      'concurrency_queue_full',
      'concurrency_queue_timeout',
      'key_rate_limited',
      'key_concurrency_limited',
      "The API key's concurrency limit was reached.",
      'The gateway request queue is full.',
      'The request timed out in the gateway queue.',
    ],
  };

  it('classifies proxy failures from either the message or codexErrorInfo', () => {
    for (const [kind, failures] of Object.entries(proxyFailures)) {
      for (const failure of failures) {
        assert.equal(classifyFailureKind(failure), kind, failure);
        assert.equal(classifyFailureKind('Request failed', failure), kind, failure);
      }
    }
    assert.equal(classifyFailureKind('429 Too Many Requests', 'budget_exhausted'), 'usage_limit');
  });

  it('blocks automatic retries for proxy failures', () => {
    for (const failure of [...Object.values(proxyFailures).flat(), 'spending window']) {
      assert.match(failure, ACCOUNT_OR_RATE_LIMIT_ERROR_RE);
    }
    assert.doesNotMatch('session thr_123 not found', ACCOUNT_OR_RATE_LIMIT_ERROR_RE);
  });

  it('parses relative retry-after durations', () => {
    const ref = Date.parse('2026-12-06T08:00:00.000Z');
    assert.equal(
      parseRetryAfterFromMessage('Rate limit reached, try again in 2 hours 15 minutes.', ref),
      '2026-12-06T10:15:00.000Z',
    );
    assert.equal(
      parseRetryAfterFromMessage('Please try again in 45 minutes', ref),
      '2026-12-06T08:45:00.000Z',
    );
    assert.equal(
      parseRetryAfterFromMessage('Wait: try again in 30 seconds.', ref),
      '2026-12-06T08:00:30.000Z',
    );
  });

  it('parses proxy retry delays with milliseconds and Retry-After seconds', () => {
    const ref = Date.parse('2026-12-06T08:00:00.000Z');
    const retryDelays = [
      ['try again in 11.054s', 11_054],
      ['try again in 28ms', 28],
      ['try again in 0.0001s', 1],
      ['try again in 1m 28ms', 60_028],
      ['Retry-After: 120', 120_000],
      ['retry-after=90s', 90_000],
    ] as const;
    for (const [message, delayMs] of retryDelays) {
      assert.equal(parseRetryAfterFromMessage(message, ref), new Date(ref + delayMs).toISOString(), message);
    }
  });

  it('parses 12-hour and 24-hour clock times with same-day vs next-day rollover', () => {
    const afternoonRef = new Date(2026, 11, 6, 16, 34, 0, 0).getTime();
    const sameDayIso = parseRetryAfterFromMessage(
      'You’ve hit your usage limit. Upgrade to Pro or try again at 7:31 PM.',
      afternoonRef,
    );
    assert.ok(sameDayIso);
    const sameDay = new Date(sameDayIso);
    assert.equal(sameDay.getFullYear(), 2026);
    assert.equal(sameDay.getMonth(), 11);
    assert.equal(sameDay.getDate(), 6);
    assert.equal(sameDay.getHours(), 19);
    assert.equal(sameDay.getMinutes(), 31);

    const lateNightRef = new Date(2026, 11, 6, 22, 10, 0, 0).getTime();
    const nextDayIso = parseRetryAfterFromMessage('try again at 1:15 AM', lateNightRef);
    assert.ok(nextDayIso);
    const nextDay = new Date(nextDayIso);
    assert.equal(nextDay.getDate(), 7);
    assert.equal(nextDay.getHours(), 1);
    assert.equal(nextDay.getMinutes(), 15);
  });

  it('parses explicit date + time phrases and rejects garbage safely', () => {
    const ref = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
    const iso1 = parseRetryAfterFromMessage('try again on Dec 10, 2026 7:31 PM', ref);
    assert.ok(iso1);
    const d1 = new Date(iso1);
    assert.equal(d1.getFullYear(), 2026);
    assert.equal(d1.getMonth(), 11);
    assert.equal(d1.getDate(), 10);
    assert.equal(d1.getHours(), 19);
    assert.equal(d1.getMinutes(), 31);

    const iso2 = parseRetryAfterFromMessage('try again on 2026-12-11 08:05', ref);
    assert.ok(iso2);
    const d2 = new Date(iso2);
    assert.equal(d2.getFullYear(), 2026);
    assert.equal(d2.getMonth(), 11);
    assert.equal(d2.getDate(), 11);
    assert.equal(d2.getHours(), 8);
    assert.equal(d2.getMinutes(), 5);

    assert.equal(parseRetryAfterFromMessage('unrelated error', ref), null);
    assert.equal(parseRetryAfterFromMessage('try again at 29:99 PM', ref), null);
  });

  it('picks secondary reset when weekly window is saturated, otherwise primary', () => {
    const now = Date.parse('2026-12-06T08:34:38.000Z');
    const primaryReset = '2026-12-06T11:31:17.000Z';
    const secondaryReset = '2026-12-10T08:00:00.000Z';

    const primaryHit: CodexRateLimitsSnapshot = {
      capturedAt: '2026-12-06T08:34:38.000Z',
      primary: { usedPercent: 100, windowMinutes: 300, resetsAtIso: primaryReset },
      secondary: { usedPercent: 38, windowMinutes: 10080, resetsAtIso: secondaryReset },
    };
    assert.equal(pickResetIsoFromRateLimits(primaryHit, now), primaryReset);
    assert.equal(isQuotaCoolingDown(primaryHit, now), true);
    assert.equal(isQuotaCoolingDown(primaryHit, Date.parse(primaryReset) + 1000), false);

    const weeklyHit: CodexRateLimitsSnapshot = {
      capturedAt: '2026-12-06T08:34:38.000Z',
      primary: { usedPercent: 80, windowMinutes: 300, resetsAtIso: primaryReset },
      secondary: { usedPercent: 100, windowMinutes: 10080, resetsAtIso: secondaryReset },
    };
    assert.equal(pickResetIsoFromRateLimits(weeklyHit, now), secondaryReset);
    assert.equal(isQuotaCoolingDown(weeklyHit, now), true);
  });

  it('formats countdowns, labels, and fallback limitInfo for historical failed tasks', () => {
    const now = new Date(2026, 11, 6, 16, 30, 0, 0).getTime();
    const targetSameDay = new Date(2026, 11, 6, 19, 31, 0, 0).toISOString();
    const cd = formatCountdown(targetSameDay, now);
    assert.equal(cd.recovered, false);
    assert.equal(cd.label, '3:01:00');
    assert.equal(formatResetTimeShort(targetSameDay, now), '19:31');

    const pastCd = formatCountdown(new Date(now - 5000).toISOString(), now);
    assert.equal(pastCd.recovered, true);
    assert.equal(pastCd.label, '预计已恢复');

    assert.equal(formatWindowLabel(300), '5h 窗口');
    assert.equal(formatWindowLabel(10080), '7d 周窗口');

    const legacy = buildFallbackLimitInfo({
      status: 'failed',
      errorMessage: 'You’ve hit your usage limit. try again at 7:31 PM.',
      finishedAt: new Date(2026, 11, 6, 16, 34, 39, 0).toISOString(),
      updatedAt: new Date(2026, 11, 6, 16, 34, 39, 0).toISOString(),
    });
    assert.ok(legacy);
    assert.equal(legacy.kind, 'usage_limit');
    assert.equal(legacy.retryAfterSource, 'message');
    assert.ok(legacy.retryAfterIso);
    const parsedReset = new Date(legacy.retryAfterIso);
    assert.equal(parsedReset.getHours(), 19);
    assert.equal(parsedReset.getMinutes(), 31);
  });

  it('formats rate-limit source attribution for Bridge tasks and local Codex clients', () => {
    assert.deepEqual(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceKind: 'bridge',
        sourceTaskTitle: 'Fix scheduler lock',
      }),
      {
        shortLabel: 'Bridge 任务',
        detail: 'Codex Bridge 任务「Fix scheduler lock」',
        isExternal: false,
      },
    );
    assert.deepEqual(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceKind: 'bridge',
      }),
      {
        shortLabel: 'Bridge 任务',
        detail: 'Codex Bridge 本地会话',
        isExternal: false,
      },
    );
    assert.deepEqual(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceKind: 'local_codex',
        sourceOriginator: 'Codex Desktop',
        sourceClient: 'vscode',
      }),
      {
        shortLabel: 'Codex Desktop',
        detail: '本机 ~/.codex/sessions · Codex Desktop / VS Code（非本插件派发）',
        isExternal: true,
      },
    );
    assert.equal(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceOriginator: 'codex_cli_rs',
        sourceClient: 'cli',
      }).shortLabel,
      '本机 Codex CLI',
    );
    assert.equal(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceOriginator: 'codex_exec',
        sourceClient: 'exec',
      }).shortLabel,
      '本机 codex exec',
    );
    assert.equal(
      formatRateLimitSource({
        capturedAt: '2026-12-07T10:00:00.000Z',
        sourceOriginator: 'custom-ide',
      }).shortLabel,
      'custom-ide',
    );
    assert.equal(formatRateLimitSource(null).shortLabel, '本机 Codex 日志');
  });
});
