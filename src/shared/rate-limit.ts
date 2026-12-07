import type {
  BridgeTask,
  CodexRateLimitsSnapshot,
  RateLimitWindow,
  TaskFailureKind,
  TaskLimitInfo,
} from './types.ts';

const USAGE_LIMIT_RE =
  /(?:usage[\s_-]?limit|hit your usage limit|out of credits|quota|spending limit|no active spending window|budget[ _]exhausted|key_(?:(?:daily|weekly)_budget_exceeded|budget_window_inactive))/i;
const RATE_LIMIT_RE =
  /(?:\b429\b|rate[\s_-]?limit|too many requests|concurrency_queue_(?:full|timeout)|concurrency[ _]limit|request queue is full|timed out in the gateway queue)/i;
const AUTH_ERROR_RE =
  /(?:\b(?:401|403)\b|billing|unauthorized|forbidden|\bbanned\b|suspend|invalid[\s_-]?api[\s_-]?key|authentication|login required)/i;

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

/**
 * Classify a task failure into usage_limit, rate_limit, auth, or other.
 */
export function classifyFailureKind(
  errorMessage?: string | null,
  codexErrorInfo?: string | null,
): TaskFailureKind {
  const info = (codexErrorInfo || '').trim();
  const msg = (errorMessage || '').trim();
  if (USAGE_LIMIT_RE.test(info) || USAGE_LIMIT_RE.test(msg)) return 'usage_limit';
  if (RATE_LIMIT_RE.test(info) || RATE_LIMIT_RE.test(msg)) return 'rate_limit';
  if (AUTH_ERROR_RE.test(msg)) return 'auth';
  return 'other';
}

function toLocalClockDate(
  year: number,
  monthZeroBased: number,
  day: number,
  hour: number,
  minute: number,
): Date | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(monthZeroBased) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute)
  ) {
    return null;
  }
  if (monthZeroBased < 0 || monthZeroBased > 11 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  const d = new Date(year, monthZeroBased, day, hour, minute, 0, 0);
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== monthZeroBased ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

function parse12Or24Hour(hourRaw: number, minuteRaw: number, ampm?: string): { hour: number; minute: number } | null {
  if (!Number.isInteger(hourRaw) || !Number.isInteger(minuteRaw) || minuteRaw < 0 || minuteRaw > 59) {
    return null;
  }
  if (ampm) {
    if (hourRaw < 1 || hourRaw > 12) return null;
    const upper = ampm.toUpperCase();
    let hour = hourRaw % 12;
    if (upper === 'PM') hour += 12;
    return { hour, minute: minuteRaw };
  }
  if (hourRaw < 0 || hourRaw > 23) return null;
  return { hour: hourRaw, minute: minuteRaw };
}

/**
 * Parse retry-after timestamps from error messages (relative durations, Retry-After values, or clock/date times).
 */
export function parseRetryAfterFromMessage(message: string, referenceMs = Date.now()): string | null {
  const msg = (message || '').trim();
  if (!msg || !Number.isFinite(referenceMs)) return null;

  try {
    // 1. Relative durations: "try again in 2 hours 15 minutes", "try again in 45 minutes", "in 1h 20m"
    const relPhrase = msg.match(
      /(?:try\s+again\s+in|retry\s+in|wait(?:\s+for)?)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|ms|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,and]*)+)/i,
    );
    if (relPhrase) {
      const unitRe = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|ms|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
      let totalMs = 0;
      for (const m of relPhrase[1].matchAll(unitRe)) {
        const val = Number(m[1]);
        const unit = m[2].toLowerCase();
        if (!Number.isFinite(val)) continue;
        if (unit === 'ms') totalMs += val;
        else if (unit.startsWith('d')) totalMs += val * 86_400_000;
        else if (unit.startsWith('h')) totalMs += val * 3_600_000;
        else if (unit.startsWith('m')) totalMs += val * 60_000;
        else if (unit.startsWith('s')) totalMs += val * 1000;
      }
      if (totalMs > 0) {
        return new Date(referenceMs + Math.max(1, Math.round(totalMs))).toISOString();
      }
    }

    const retryAfter = msg.match(/\bretry-after\s*[:=]\s*(\d+)s?(?!\w|\.\d)/i);
    if (retryAfter) {
      return new Date(referenceMs + Number(retryAfter[1]) * 1000).toISOString();
    }

    // 2. ISO / numeric date + time: "try again on 2026-12-10 19:31" or "on 2026-12-10 at 7:31 PM"
    const isoDateMatch = msg.match(
      /(?:try\s+again\s+(?:on|at)|resets?\s+(?:on|at))\s+(\d{4})-(\d{1,2})-(\d{1,2})(?:[T,\s]+(?:at\s+)?)(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i,
    );
    if (isoDateMatch) {
      const hm = parse12Or24Hour(Number(isoDateMatch[4]), Number(isoDateMatch[5]), isoDateMatch[6]);
      if (hm) {
        const dt = toLocalClockDate(
          Number(isoDateMatch[1]),
          Number(isoDateMatch[2]) - 1,
          Number(isoDateMatch[3]),
          hm.hour,
          hm.minute,
        );
        if (dt) return dt.toISOString();
      }
    }

    // 3. Named month date + time: "try again on Dec 10, 2026 7:31 PM" or "try again on Dec 10 at 7:31 PM"
    const refDate = new Date(referenceMs);
    const monthDateMatch = msg.match(
      /(?:try\s+again\s+(?:on|at)|resets?\s+(?:on|at))\s+([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:[,\s]+(?:at\s+)?)(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i,
    );
    if (monthDateMatch) {
      const month = MONTH_MAP[monthDateMatch[1].toLowerCase()];
      const hm = parse12Or24Hour(Number(monthDateMatch[4]), Number(monthDateMatch[5]), monthDateMatch[6]);
      if (month !== undefined && hm) {
        const day = Number(monthDateMatch[2]);
        const explicitYear = monthDateMatch[3] ? Number(monthDateMatch[3]) : null;
        if (explicitYear !== null) {
          const dt = toLocalClockDate(explicitYear, month, day, hm.hour, hm.minute);
          if (dt) return dt.toISOString();
        } else {
          let dt = toLocalClockDate(refDate.getFullYear(), month, day, hm.hour, hm.minute);
          if (dt && dt.getTime() < referenceMs - 60_000) {
            dt = toLocalClockDate(refDate.getFullYear() + 1, month, day, hm.hour, hm.minute);
          }
          if (dt) return dt.toISOString();
        }
      }
    }

    // 4. Clock-only time: "try again at 7:31 PM" or "try again at 19:31"
    const clockMatch = msg.match(
      /(?:try\s+again\s+at|resets?\s+at)\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\b/i,
    );
    if (clockMatch) {
      const hm = parse12Or24Hour(Number(clockMatch[1]), Number(clockMatch[2]), clockMatch[3]);
      if (hm) {
        let dt = toLocalClockDate(
          refDate.getFullYear(),
          refDate.getMonth(),
          refDate.getDate(),
          hm.hour,
          hm.minute,
        );
        if (dt && dt.getTime() < referenceMs - 60_000) {
          dt = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + 1, hm.hour, hm.minute, 0, 0);
        }
        if (dt && !Number.isNaN(dt.getTime())) return dt.toISOString();
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Pick the most relevant reset ISO timestamp from a rate-limits snapshot.
 */
export function pickResetIsoFromRateLimits(
  rateLimits?: CodexRateLimitsSnapshot | null,
  nowMs = Date.now(),
): string | null {
  if (!rateLimits) return null;
  const sec = rateLimits.secondary;
  if (sec && sec.usedPercent >= 100 && sec.resetsAtIso) {
    const secMs = Date.parse(sec.resetsAtIso);
    if (Number.isFinite(secMs) && secMs > nowMs - 60_000) {
      return sec.resetsAtIso;
    }
  }
  if (rateLimits.primary?.resetsAtIso) {
    return rateLimits.primary.resetsAtIso;
  }
  return sec?.resetsAtIso ?? null;
}

export function isWindowExpired(win?: RateLimitWindow | null, nowMs = Date.now()): boolean {
  if (!win?.resetsAtIso) return false;
  const resetMs = Date.parse(win.resetsAtIso);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

export function isQuotaCoolingDown(
  snapshot?: CodexRateLimitsSnapshot | null,
  nowMs = Date.now(),
): boolean {
  if (!snapshot) return false;
  for (const win of [snapshot.primary, snapshot.secondary]) {
    if (!win || win.usedPercent < 100 || !win.resetsAtIso) continue;
    const resetMs = Date.parse(win.resetsAtIso);
    if (Number.isFinite(resetMs) && resetMs > nowMs) return true;
  }
  return false;
}

export function formatWindowLabel(windowMinutes: number): string {
  if (windowMinutes === 300) return '5h 窗口';
  if (windowMinutes === 10080) return '7d 周窗口';
  if (windowMinutes > 0 && windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d 窗口`;
  }
  if (windowMinutes > 0 && windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h 窗口`;
  }
  return `${Math.max(1, Math.round(windowMinutes))}m 窗口`;
}

export function formatCountdown(
  targetIso: string,
  nowMs = Date.now(),
): { remainingMs: number; label: string; recovered: boolean } {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) {
    return { remainingMs: 0, label: '时间未知', recovered: false };
  }
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    return { remainingMs: 0, label: '预计已恢复', recovered: true };
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) {
    return {
      remainingMs,
      label: `${days}天 ${hours}小时`,
      recovered: false,
    };
  }
  if (hours > 0) {
    return {
      remainingMs,
      label: `${hours}:${pad(mins)}:${pad(secs)}`,
      recovered: false,
    };
  }
  return {
    remainingMs,
    label: `${pad(mins)}:${pad(secs)}`,
    recovered: false,
  };
}

export function formatRateLimitSource(
  rl?: CodexRateLimitsSnapshot | null,
): { shortLabel: string; detail: string; isExternal: boolean } {
  if (rl?.sourceKind === 'bridge') {
    const title = (rl.sourceTaskTitle || '').trim();
    return {
      shortLabel: 'Bridge 任务',
      detail: title ? `Codex Bridge 任务「${title}」` : 'Codex Bridge 本地会话',
      isExternal: false,
    };
  }

  const originator = (rl?.sourceOriginator || '').trim();
  const client = (rl?.sourceClient || '').trim();
  let shortLabel: string;
  let clientDetail: string;

  if (/codex\s*desktop/i.test(originator)) {
    shortLabel = 'Codex Desktop';
    clientDetail = client === 'vscode' ? 'Codex Desktop / VS Code' : 'Codex Desktop';
  } else if (client === 'vscode') {
    shortLabel = 'VS Code Codex';
    clientDetail = 'VS Code Codex';
  } else if (originator === 'codex_cli_rs' || client === 'cli') {
    shortLabel = '本机 Codex CLI';
    clientDetail = '本机 Codex CLI';
  } else if (originator === 'codex_exec' || client === 'exec') {
    shortLabel = '本机 codex exec';
    clientDetail = '本机 codex exec';
  } else if (originator) {
    shortLabel = originator;
    clientDetail = originator;
  } else if (client) {
    shortLabel = client;
    clientDetail = client;
  } else {
    shortLabel = '本机 Codex 日志';
    clientDetail = '本地会话';
  }

  return {
    shortLabel,
    detail: `本机 ~/.codex/sessions · ${clientDetail}（非本插件派发）`,
    isExternal: true,
  };
}

export function formatResetTimeShort(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return timeStr;
  return `${d.getMonth() + 1}/${d.getDate()} ${timeStr}`;
}

export function buildFallbackLimitInfo(
  task: Pick<BridgeTask, 'status' | 'errorMessage' | 'finishedAt' | 'updatedAt' | 'limitInfo'>,
): TaskLimitInfo | null {
  if (task.limitInfo) return task.limitInfo;
  if (task.status !== 'failed') return null;
  const msg = (task.errorMessage || '').trim();
  if (!msg) return null;
  const kind = classifyFailureKind(msg, null);
  if (kind === 'other') return null;
  const refParsed = Date.parse(task.finishedAt || task.updatedAt || '');
  const refMs = Number.isFinite(refParsed) ? refParsed : Date.now();
  const retryAfterIso = parseRetryAfterFromMessage(msg, refMs);
  return {
    kind,
    retryAfterIso,
    retryAfterSource: retryAfterIso ? 'message' : null,
  };
}
