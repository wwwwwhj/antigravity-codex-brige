import MarkdownIt from 'markdown-it';
import { openSessionView, type SessionReadResult, type SessionTurnContext, type SessionViewInitialState } from './session-view.ts';
import { buildSessionReuseChain, formatSessionClock, formatSessionRoundLabel, getSessionRunStatus, type SessionChainRun } from './session-reuse.ts';
import {
  conversationSessionQueueReason,
  getEffectiveRole,
  hasResumableSession,
  isReusableConversationId,
  participatesInConversationSession,
} from '../shared/task-guards.ts';
import type { App } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { config as configureSdkValidation } from 'zod/v4/core';
import type {
  BridgeSettings,
  BridgeSnapshot,
  BridgeTask,
  CodexRateLimitsSnapshot,
  DoctorReport,
  RateLimitWindow,
  ReasoningEffort,
  RunUsage,
  SandboxMode,
  TaskEvent,
  TaskLimitInfo,
  TaskProgress,
  TaskStatus,
  TemplateSuite,
} from '../shared/types.ts';
import {
  buildFallbackLimitInfo,
  formatCountdown,
  formatRateLimitSource,
  formatResetTimeShort,
  formatWindowLabel,
  isQuotaCoolingDown,
  isWindowExpired,
} from '../shared/rate-limit.ts';
import {
  DEFAULT_SETTINGS,
  MODEL_PRESETS,
  REASONING_EFFORT_OPTIONS,
  normalizeReasoningEffort,
} from '../shared/default-presets.ts';
import {
  aggregateTaskUsage,
  computeCacheHitRate,
  contextUsage,
  formatFirstStepHitRate,
  formatHitRate,
  formatTokenCount,
  formatUsageInline,
  uncachedInputTokens,
  type TaskUsageSummary,
} from '../shared/usage.ts';
import { renderContextRing } from './context-ring.ts';
import { groupTimelineRounds, timelineWithLogs, type TimelineRound } from './timeline-logs.ts';

const transcriptMarkdown = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink']);

interface ToolStructuredPayload {
  report?: DoctorReport;
  snapshot?: BridgeSnapshot;
  delta?: BridgeSnapshot;
  taskVersions?: Record<string, string>;
  progress?: TaskProgress[];
  focusTaskId?: string;
  currentConversationId?: string;
  currentConversationTitle?: string;
  dispatch?: {
    ok: boolean;
    status: string;
    message: string;
  };
}

let app: App;

const uiState = {
  snapshot: null as BridgeSnapshot | null,
  taskVersions: undefined as Record<string, string> | undefined,
  editingDispatchId: null as string | null,
  selectedTaskId: null as string | null,
  overviewProjectCwd: null as string | null,
  pendingFocusTaskId: null as string | null,
  currentConversationId: null as string | null,
  currentConversationTitle: null as string | null,
  viewportMode: 'wide' as 'wide' | 'medium' | 'narrow',
  leftOpen: false,
  inspectorOpen: true,
  inspectorTab: 'diff' as 'diff' | 'templates' | 'settings',
  searchQuery: '',
  collapsedProjects: new Set<string>(),
  expandedLogs: {} as Record<string, boolean>,
  expandedCards: new Map<string, boolean>(),
  activeSuiteId: '',
  showNewSuite: false,
  editingTemplateId: null as string | null,
  draftEdits: new Map<string, { prompt: string; timer: ReturnType<typeof setTimeout> }>(),
  pollTimer: null as ReturnType<typeof setTimeout> | null,
  pollInFlight: false,
  pollRefreshPending: null as 'panel' | 'session' | null,
  pollFailures: 0,
  countdownTimer: null as ReturnType<typeof setInterval> | null,
  manualDraftModalCwd: null as string | null,
  canSendMessage: false,
  doctorReport: null as DoctorReport | null,
  doctorRunning: false,
};

interface ActiveSession {
  taskId: string;
  runId: string;
  opener: string;
  observedSessionId?: string;
  navigationKey?: string;
  view: ReturnType<typeof openSessionView>;
}

let activeSession: ActiveSession | undefined;

const STATUS_META: Record<TaskStatus, { cn: string; dot: string; badge: string }> = {
  waiting_approval: { cn: '待确认', dot: 'dot-warn', badge: 'badge-warn' },
  queued: { cn: '排队中', dot: 'dot-info', badge: 'badge-info' },
  working: { cn: '执行中', dot: 'dot-info', badge: 'badge-info' },
  done: { cn: '已完成', dot: 'dot-ok', badge: 'badge-ok' },
  failed: { cn: '失败', dot: 'dot-danger', badge: 'badge-danger' },
  aborted: { cn: '已中止', dot: 'dot-muted', badge: '' },
};

function getTaskStatusDisplay(
  task: BridgeTask,
  nowMs = Date.now(),
): { cn: string; treeLabel: string; dot: string; badge: string } {
  if (task.status === 'failed') {
    const info = buildFallbackLimitInfo(task);
    if (info && (info.kind === 'usage_limit' || info.kind === 'rate_limit')) {
      if (info.retryAfterIso) {
        const cd = formatCountdown(info.retryAfterIso, nowMs);
        const shortReset = formatResetTimeShort(info.retryAfterIso, nowMs);
        return {
          cn: cd.recovered ? '限额待续' : '限额暂停',
          treeLabel: cd.recovered ? '限额待续' : (shortReset ? `${shortReset} 恢复` : '限额暂停'),
          dot: 'dot-warn',
          badge: 'badge-warn',
        };
      }
      return { cn: '限额暂停', treeLabel: '限额暂停', dot: 'dot-warn', badge: 'badge-warn' };
    }
    if (info && info.kind === 'auth') {
      return { cn: '认证异常', treeLabel: '认证异常', dot: 'dot-danger', badge: 'badge-danger' };
    }
  }
  const base = STATUS_META[task.status];
  return { ...base, treeLabel: base.cn };
}

function renderQuotaWindowRow(win: RateLimitWindow, nowMs: number, detailed = false): string {
  const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
  const expired = isWindowExpired(win, nowMs);
  const toneCls = expired ? 'is-muted' : pct >= 100 ? 'is-danger' : pct >= 85 ? 'is-warn' : '';
  const label = formatWindowLabel(win.windowMinutes);
  const resetShort = win.resetsAtIso ? formatResetTimeShort(win.resetsAtIso, nowMs) : '';

  if (!detailed) {
    const rightText = expired
      ? `${pct}% · 已过重置`
      : resetShort
        ? `${pct}% · ${resetShort}`
        : `${pct}%`;
    return `<div class="quota-meter-row">
      <div class="quota-meter-meta ${expired ? 'is-expired' : ''}">
        <span>${esc(label)}</span>
        <span class="mono tabular">${esc(rightText)}</span>
      </div>
      <div class="quota-bar-track"><div class="quota-bar-fill ${toneCls}" style="width:${pct}%"></div></div>
    </div>`;
  }

  let footer = '';
  if (win.resetsAtIso) {
    if (expired) {
      footer = `<span class="quiet">该窗口已于 ${esc(resetShort)} 重置（等待新会话刷新水位）</span>`;
    } else {
      const cd = formatCountdown(win.resetsAtIso, nowMs);
      footer = `<span>重置 ${esc(resetShort)}</span><span class="mono tabular" data-quota-countdown="${esc(win.resetsAtIso)}" data-quota-active="1">${esc(cd.label)}</span>`;
    }
  }
  return `<div class="quota-window-box">
    <div class="row-between">
      <span class="muted" style="font-size:11.5px">${esc(label)}</span>
      <span class="quota-window-pct mono tabular ${expired ? 'quiet' : toneCls}">${pct}%</span>
    </div>
    <div class="quota-bar-track"><div class="quota-bar-fill ${toneCls}" style="width:${pct}%"></div></div>
    ${footer ? `<div class="row-between" style="font-size:11px;color:var(--text-secondary)">${footer}</div>` : ''}
  </div>`;
}

function renderRateLimitsOverviewCard(rl: CodexRateLimitsSnapshot | null | undefined, nowMs = Date.now()): string {
  if (!rl || (!rl.primary && !rl.secondary)) return '';
  const cooling = isQuotaCoolingDown(rl, nowMs);
  const windows = [rl.primary, rl.secondary].filter((w): w is RateLimitWindow => Boolean(w));
  const captured = formatResetTimeShort(rl.capturedAt, nowMs) || formatClock(rl.capturedAt);
  const src = formatRateLimitSource(rl);
  const sourceTooltip = rl.sourceSessionId ? `${src.detail} · 会话 ${rl.sourceSessionId}` : src.detail;
  const planBadge = rl.planType ? `<span class="micro-chip mono">${esc(rl.planType)}</span>` : '';
  const statusBadge = cooling
    ? '<span class="badge badge-warn">额度冷却中</span>'
    : `<span class="micro-chip" title="${esc(sourceTooltip)}">来源：${esc(src.shortLabel)}</span>`;
  return `<section class="quota-overview-card ${cooling ? 'is-cooldown' : ''}">
    <div class="quota-overview-head">
      <span class="quota-overview-title">
        <span class="dot ${cooling ? 'dot-warn' : 'dot-ok'}"></span>
        <span>Codex 本地额度水位</span>
        ${planBadge}
      </span>
      <div class="row">
        ${statusBadge}
        <span class="quiet mono tabular" style="font-size:11px" title="${esc(rl.capturedAt)}">观测于 ${esc(captured)}</span>
      </div>
    </div>
    <div class="quota-grid">${windows.map((w) => renderQuotaWindowRow(w, nowMs, true)).join('')}</div>
    <div class="quota-source-bar">
      <span class="quota-source-text" title="${esc(sourceTooltip)}">数据来源：${esc(src.detail)}</span>
      <div class="row">
        <button class="link-btn shrink-0" data-refresh-quota="1">刷新</button>
        <button class="link-btn shrink-0" data-open-settings="1">观测设置</button>
      </div>
    </div>
  </section>`;
}

function renderTaskLimitAlert(task: BridgeTask, info: TaskLimitInfo, nowMs = Date.now()): string {
  const isAuth = info.kind === 'auth';
  const cd = info.retryAfterIso ? formatCountdown(info.retryAfterIso, nowMs) : null;
  const recovered = Boolean(cd?.recovered);
  const alertCls = isAuth ? 'is-danger' : recovered ? 'is-recovered' : '';
  const dotCls = isAuth ? 'dot-danger' : recovered ? 'dot-ok' : 'dot-warn';
  const titleText = isAuth
    ? 'Codex 认证或计费异常'
    : recovered
      ? '限额预计已恢复，可继续原会话'
      : info.kind === 'rate_limit'
        ? 'Codex 触发请求限流 (429)'
        : 'Codex 使用额度已满';

  const resetStr = info.retryAfterIso
    ? `${new Date(info.retryAfterIso).toLocaleString()} (${formatResetTimeShort(info.retryAfterIso, nowMs)})`
    : '';
  const sourceLabel =
    info.retryAfterSource === 'rollout'
      ? '来自本地 rollout 精确 resets_at'
      : info.retryAfterSource === 'message'
        ? '解析自 CLI 报错提示'
        : '';

  const windows = [info.rateLimits?.primary, info.rateLimits?.secondary].filter(
    (w): w is RateLimitWindow => Boolean(w),
  );
  const windowsHtml = windows.length
    ? `<div class="quota-grid">${windows.map((w) => renderQuotaWindowRow(w, nowMs, true)).join('')}</div>`
    : '';

  const canContinue = hasResumableSession(task);
  const hintText = isAuth
    ? '请检查本机 Codex 登录态（codex login）或账号计费状态，处理后可使用下方按钮继续或重新派发。'
    : recovered
      ? canContinue
        ? '重置窗口已过，可直接点击下方「继续执行」从原 Codex 会话续跑，或编辑后开启新会话。'
        : '重置窗口已过，可点击下方按钮重新派发执行。'
      : canContinue
        ? '遵守风控边界：已自动暂停且不后台重试。等待重置后点击下方「继续执行」即可从原 Codex 会话接续。'
        : '遵守风控边界：已自动暂停且不后台重试。等待重置后可点击下方按钮重新派发。';

  const pillHtml = info.retryAfterIso && cd
    ? `<span class="badge mono tabular ${isAuth ? 'badge-danger' : recovered ? 'badge-ok' : 'badge-warn'}" data-quota-countdown="${esc(info.retryAfterIso)}" ${cd.recovered ? '' : 'data-quota-active="1"'}>${esc(cd.label)}</span>`
    : info.codexErrorInfo
      ? `<span class="badge mono ${isAuth ? 'badge-danger' : 'badge-warn'}">${esc(info.codexErrorInfo)}</span>`
      : '';

  const key = `${task.id}:limit`;
  return `<details class="quota-disclosure" data-card="${esc(key)}" ${uiState.expandedCards.get(key) ? 'open' : ''}>
    <summary class="quota-alert-title ${alertCls}" title="${esc(titleText)}">${ico('chevron', 'ico-chev ico-xs')}<span class="truncate">${esc(titleText)}</span></summary>
    <section class="quota-alert ${alertCls}" aria-label="${esc(titleText)}">
      <div class="quota-alert-head">
        <span class="quota-alert-title"><span class="dot ${dotCls}"></span><span>${esc(titleText)}</span></span>
        ${pillHtml}
      </div>
      <div class="quota-alert-body">
        ${resetStr ? `<div class="quota-alert-meta"><span>预计恢复时间：<strong class="mono tabular">${esc(resetStr)}</strong></span>${sourceLabel ? `<span class="quiet">· ${esc(sourceLabel)}</span>` : ''}</div>` : ''}
        ${windowsHtml}
        ${task.errorMessage ? `<details class="sub-disclosure"><summary>${ico('chevron', 'ico-chev ico-xs')}查看原始报错</summary><pre class="code-box" tabindex="0">${esc(task.errorMessage)}</pre></details>` : ''}
      </div>
      <div class="quota-alert-hint">${esc(hintText)}</div>
    </section>
  </details>`;
}

function renderSidebarQuota(): void {
  const el = document.getElementById('left-quota-meter');
  if (!el) return;
  const rl = uiState.snapshot?.codexRateLimits;
  if (!rl || (!rl.primary && !rl.secondary)) {
    const observing = uiState.snapshot?.settings.observeLocalQuota === true;
    el.classList.toggle('hidden', !observing);
    el.innerHTML = observing ? `<div class="quota-sidebar-head">
      <span class="quota-sidebar-title">Codex 额度</span>
      <div class="row">
        <span class="quiet">暂无观测</span>
        <button class="link-btn shrink-0" data-refresh-quota="1">刷新</button>
      </div>
    </div>` : '';
    return;
  }
  const nowMs = Date.now();
  const cooling = isQuotaCoolingDown(rl, nowMs);
  const windows = [rl.primary, rl.secondary].filter((w): w is RateLimitWindow => Boolean(w));
  const captured = formatClock(rl.capturedAt);
  const src = formatRateLimitSource(rl);
  const sourceTooltip = rl.sourceSessionId ? `${src.detail} · 会话 ${rl.sourceSessionId}` : src.detail;
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="quota-sidebar-head">
      <span class="quota-sidebar-title"><span class="dot ${cooling ? 'dot-warn' : 'dot-ok'}"></span>Codex 额度</span>
      <div class="row">
        <span class="mono tabular quiet">${rl.planType ? `${esc(rl.planType)} · ` : ''}${esc(captured)}</span>
        <button class="link-btn shrink-0" data-refresh-quota="1">刷新</button>
      </div>
    </div>
    <div class="quota-sidebar-source" title="${esc(sourceTooltip)}"><span class="truncate">来源：${esc(src.shortLabel)}${src.isExternal ? ' · 本地日志' : ''}</span></div>
    ${windows.map((w) => renderQuotaWindowRow(w, nowMs, false)).join('')}
  `;
}

function syncCountdownTimer(): void {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-quota-countdown]'));
  const nowMs = Date.now();
  const hasFuture = nodes.some((node) => {
    const iso = node.dataset.quotaCountdown || '';
    const t = Date.parse(iso);
    return Number.isFinite(t) && t > nowMs;
  });

  if (!hasFuture) {
    if (uiState.countdownTimer) {
      clearInterval(uiState.countdownTimer);
      uiState.countdownTimer = null;
    }
    return;
  }

  if (uiState.countdownTimer) return;
  uiState.countdownTimer = setInterval(() => {
    const curNodes = Array.from(document.querySelectorAll<HTMLElement>('[data-quota-countdown]'));
    const curNow = Date.now();
    let anyCrossed = false;
    let stillFuture = false;
    for (const node of curNodes) {
      const iso = node.dataset.quotaCountdown || '';
      if (!iso) continue;
      const cd = formatCountdown(iso, curNow);
      if (node.textContent !== cd.label) {
        node.textContent = cd.label;
      }
      if (cd.recovered && node.dataset.quotaActive === '1') {
        anyCrossed = true;
      } else if (!cd.recovered) {
        stillFuture = true;
      }
    }
    if (anyCrossed || !stillFuture) {
      if (uiState.countdownTimer) {
        clearInterval(uiState.countdownTimer);
        uiState.countdownTimer = null;
      }
      if (anyCrossed) renderAll();
    }
  }, 1000);
}

const ICON_PATHS = {
  branch: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 8v8m12-8c0 5-4 7-12 7"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14m-7-7v14"/>',
};

function ico(name: keyof typeof ICON_PATHS, cls = ''): string {
  return `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function diffStats(files: BridgeTask['files']): string {
  const total = files.reduce((sum, file) => {
    sum.additions += file.additions;
    sum.deletions += file.deletions;
    return sum;
  }, { additions: 0, deletions: 0 });
  return `<span class="mono tabular shrink-0"><span class="diff-mini-add">+${total.additions}</span> <span class="diff-mini-del">-${total.deletions}</span></span>`;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${s}s`;
}

function formatClock(iso: string): string {
  return formatSessionClock(iso);
}

function showToast(msg: string): void {
  const box = document.getElementById('toast')!;
  document.getElementById('toast-text')!.textContent = msg;
  box.classList.remove('hidden');
  clearTimeout((window as unknown as { _toastT?: number })._toastT);
  (window as unknown as { _toastT?: number })._toastT = window.setTimeout(() => {
    box.classList.add('hidden');
  }, 4200);
}

function hideToast(): void {
  document.getElementById('toast')!.classList.add('hidden');
}

function getTasks(): BridgeTask[] {
  return uiState.snapshot?.tasks ?? [];
}

function getSelectedTask(): BridgeTask | null {
  return getTasks().find(task => task.id === uiState.selectedTaskId) ?? null;
}

function getSuites(): TemplateSuite[] {
  return uiState.snapshot?.suites ?? [];
}

function getActiveSuite(): TemplateSuite | null {
  const suites = getSuites();
  if (suites.length === 0) return null;
  const found = suites.find((s) => s.id === uiState.activeSuiteId);
  if (found) return found;
  uiState.activeSuiteId = suites[0].id;
  return suites[0];
}

// ==================== SERVER CALLS ====================
async function callAppTool(
  name: string,
  args: Record<string, unknown> = {},
  keepSelection = false,
): Promise<ToolStructuredPayload | null> {
  try {
    const base = uiState.snapshot;
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const detail = res.content?.find((item) => item.type === 'text');
      throw new Error(detail?.text ?? '后台未完成操作');
    }
    const payload = (res?.structuredContent ?? null) as ToolStructuredPayload | null;
    if (payload?.delta && payload.taskVersions) {
      // A user action can replace the snapshot while its older poll is still in flight.
      if (base && base === uiState.snapshot) applyPanelDelta(base, payload.delta, payload.taskVersions, payload.progress ?? []);
    } else if (payload) {
      applyPayload(keepSelection ? { ...payload, focusTaskId: undefined } : payload);
    }
    return payload;
  } catch (err) {
    showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function readSessionSnapshot(
  taskId: string,
  runId: string,
  cursor: { before?: number; after?: number },
): Promise<SessionReadResult> {
  const result = await app.callServerTool({
    name: 'app_session_snapshot',
    arguments: { task_id: taskId, run_id: runId, ...cursor },
  });
  const payload = result.structuredContent;
  if (result.isError || !payload || !('session' in payload)) {
    throw new Error('读取会话失败');
  }
  return payload as unknown as SessionReadResult;
}

function applyPanelDelta(base: BridgeSnapshot, delta: BridgeSnapshot, versions: Record<string, string>, progress: TaskProgress[]): void {
  const byId = new Map(base.tasks.map(task => [task.id, task]));
  for (const task of delta.tasks) byId.set(task.id, task);
  for (const item of progress) {
    const task = byId.get(item.id);
    if (task) Object.assign(task, item);
  }
  const ids = Object.keys(versions);
  uiState.taskVersions = versions;
  uiState.snapshot = { ...delta, tasks: ids.map(id => byId.get(id)!) };
  const metadata = (snap: BridgeSnapshot) => JSON.stringify({ ...snap, tasks: undefined, serverTime: undefined });
  if (delta.tasks.length || ids.length !== base.tasks.length || metadata(base) !== metadata(delta)) {
    renderAll();
    return;
  }
  for (const item of progress) {
    const elapsed = formatDuration(item.elapsedMs);
    for (const timer of document.querySelectorAll(`[data-elapsed-task="${CSS.escape(item.id)}"]`)) {
      timer.textContent = elapsed;
    }
    if (uiState.selectedTaskId === item.id) {
      document.getElementById('stage-timer')?.replaceChildren(elapsed);
      const badge = document.getElementById('stage-process');
      const task = byId.get(item.id);
      if (badge && task) badge.innerHTML = renderProcessBadge(task);
    }
  }
}

function applyPayload(payload: ToolStructuredPayload): void {
  if (payload.currentConversationId !== undefined) {
    uiState.currentConversationId = payload.currentConversationId;
  }
  if (payload.currentConversationTitle) {
    uiState.currentConversationTitle = payload.currentConversationTitle;
  }
  if (payload.snapshot) {
    uiState.snapshot = payload.snapshot;
    uiState.taskVersions = payload.taskVersions;
    if (!uiState.activeSuiteId && payload.snapshot.suites.length > 0) {
      uiState.activeSuiteId = payload.snapshot.suites[0].id;
    }
  }
  if (payload.focusTaskId) {
    const existsInSnapshot = Boolean(
      uiState.snapshot?.tasks.some((t) => t.id === payload.focusTaskId),
    );
    if (existsInSnapshot) {
      uiState.selectedTaskId = payload.focusTaskId;
      uiState.pendingFocusTaskId = null;
    } else {
      uiState.pendingFocusTaskId = payload.focusTaskId;
    }
    if (uiState.viewportMode === 'narrow') {
      uiState.leftOpen = false;
    }
  } else if (
    uiState.pendingFocusTaskId &&
    uiState.snapshot?.tasks.some((t) => t.id === uiState.pendingFocusTaskId)
  ) {
    uiState.selectedTaskId = uiState.pendingFocusTaskId;
    uiState.pendingFocusTaskId = null;
  }
  if (payload.dispatch && !payload.dispatch.ok) {
    showToast(payload.dispatch.message);
  }
  renderAll();
  schedulePollingIfNeeded();
}

function schedulePollingIfNeeded(): void {
  if (uiState.pollTimer !== null) {
    clearTimeout(uiState.pollTimer);
    uiState.pollTimer = null;
  }
  if (activeSession) return;
  const snap = uiState.snapshot;
  if (!snap || uiState.pollInFlight || document.visibilityState !== 'visible') return;
  if (!snap.runningCount && !snap.queuedCount) return;

  const intervalMs = snap.runningCount > 0 ? 1200 : 5000;
  const delayMs = Math.min(intervalMs * 2 ** uiState.pollFailures, 30_000);
  uiState.pollTimer = setTimeout(() => void refreshPanelState(), delayMs);
}

async function refreshPanelState(queueIfBusy = false, fromSession = false): Promise<void> {
  if ((activeSession && !fromSession) || document.visibilityState !== 'visible') return;
  if (uiState.pollInFlight) {
    // A host result or a return to the panel can make the in-flight snapshot stale.
    if (queueIfBusy) uiState.pollRefreshPending = fromSession ? 'session' : (uiState.pollRefreshPending ?? 'panel');
    return;
  }
  uiState.pollRefreshPending = null;
  uiState.pollInFlight = true;
  schedulePollingIfNeeded();
  try {
    const result = await callAppTool('app_get_state', { known_versions: uiState.taskVersions });
    uiState.pollFailures = result ? 0 : uiState.pollFailures + 1;
  } finally {
    uiState.pollInFlight = false;
    const fromSession = uiState.pollRefreshPending === 'session';
    if (uiState.pollRefreshPending && (!activeSession || fromSession) && document.visibilityState === 'visible') {
      void refreshPanelState(false, fromSession);
    } else {
      schedulePollingIfNeeded();
    }
  }
}

function handlePanelVisibilityChange(): void {
  if (document.visibilityState === 'visible') {
    void refreshPanelState(true);
  } else {
    schedulePollingIfNeeded();
  }
}

// ==================== RESPONSIVE ORCA LAYOUT ====================
function syncViewport(isInitial = false): boolean {
  const shell = document.getElementById('app-shell');
  const w = shell?.clientWidth || window.innerWidth;
  const next = w >= 1080 ? 'wide' : w >= 680 ? 'medium' : 'narrow';
  const changed = next !== uiState.viewportMode;
  uiState.viewportMode = next;

  if (isInitial || (changed && next === 'narrow')) {
    uiState.leftOpen = next !== 'narrow';
    uiState.inspectorOpen = isInitial && next === 'wide';
  }
  applyPaneClasses();
  return changed;
}

function applyPaneClasses(): void {
  const left = document.getElementById('left-rail')!;
  const right = document.getElementById('right-inspector')!;
  const backdrop = document.getElementById('drawer-backdrop')!;

  const leftOverlay = uiState.viewportMode === 'narrow';
  const rightOverlay = uiState.viewportMode !== 'wide';

  left.classList.toggle('hidden', !uiState.leftOpen);
  left.classList.toggle('is-overlay', leftOverlay && uiState.leftOpen);

  right.classList.toggle('hidden', !uiState.inspectorOpen);
  right.classList.toggle('is-overlay', rightOverlay && uiState.inspectorOpen);

  const anyOverlay = (leftOverlay && uiState.leftOpen) || (rightOverlay && uiState.inspectorOpen);
  backdrop.classList.toggle('hidden', !anyOverlay);

  const leftDocked = uiState.leftOpen && !leftOverlay;
  document.getElementById('slot-pill-top')!.classList.toggle('hidden', leftDocked);
  document.getElementById('btn-toggle-left')!.classList.toggle('hidden', leftDocked);
}

function closeOverlays(): void {
  if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
  if (uiState.viewportMode !== 'wide') uiState.inspectorOpen = false;
  applyPaneClasses();
  renderTopButtons();
}

function toggleLeft(): void {
  const focusedId = document.activeElement?.id;
  uiState.leftOpen = !uiState.leftOpen;
  if (uiState.leftOpen && uiState.viewportMode === 'narrow') uiState.inspectorOpen = false;
  applyPaneClasses();
  renderTopButtons();
  if (!uiState.leftOpen && focusedId === 'btn-close-left') {
    document.getElementById('btn-toggle-left')?.focus();
  } else if (uiState.leftOpen && uiState.viewportMode !== 'narrow' && focusedId === 'btn-toggle-left') {
    document.getElementById('btn-close-left')?.focus();
  }
}

let settingsOpener: HTMLElement | null = null;

function closeSessionPage(restoreFocus = true): void {
  if (!activeSession) return;
  const { opener, view } = activeSession;
  activeSession = undefined;
  view.dispose();
  (document.getElementById('session-reuse-menu') as HTMLDetailsElement).open = false;
  const page = document.getElementById('session-page')!;
  page.classList.add('hidden');
  page.parentElement!.classList.remove('session-open');
  if (restoreFocus) {
    (document.querySelector<HTMLElement>(opener) ?? document.getElementById('stage-title'))?.focus({ preventScroll: true });
  }
  void refreshPanelState(true);
}

function leaveSettings(): void {
  document.getElementById('right-inspector')!.append(document.getElementById('inspector-body')!);
  document.getElementById('settings-page')!.classList.add('hidden');
  document.getElementById('app-shell')!.classList.remove('settings-open');
  renderInspector();
  const opener = settingsOpener?.getClientRects().length ? settingsOpener : document.getElementById('btn-ins-settings');
  opener?.focus();
  settingsOpener = null;
}

function openInspector(tab: 'diff' | 'templates' | 'settings', toggleIfSame = false): void {
  if (tab === 'settings') {
    closeSessionPage(false);
    const page = document.getElementById('settings-page')!;
    settingsOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.getElementById('app-shell')!.classList.add('settings-open');
    page.classList.remove('hidden');
    page.append(document.getElementById('inspector-body')!);
    renderInspector();
    document.getElementById('inspector-body')!.scrollTop = 0;
    document.getElementById('settings-back')!.focus();
    return;
  }
  if (toggleIfSame && uiState.inspectorOpen && uiState.inspectorTab === tab) {
    uiState.inspectorOpen = false;
  } else {
    uiState.inspectorOpen = true;
    uiState.inspectorTab = tab;
    if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
  }
  applyPaneClasses();
  renderTopButtons();
  renderInspector();
}

// ==================== CLIENT-SIDE GUARD PREVIEW ====================
function computeGuard(task: BridgeTask, useConversationSession = true): { blocked: boolean; canQueue: boolean; reason: string } {
  const snap = uiState.snapshot;
  if (!snap) return { blocked: false, canQueue: false, reason: '' };
  const { settings, hourlyCounter, tasks } = snap;

  if (!snap.codexBinary.found) {
    return {
      blocked: true,
      canQueue: false,
      reason: '未检测到本地 codex.exe，请在「设置」中指定路径。',
    };
  }
  if (settings.hourlyCap > 0 && hourlyCounter.count >= settings.hourlyCap) {
    return {
      blocked: true,
      canQueue: false,
      reason: `已达本地每小时派发上限（${hourlyCounter.count}/${settings.hourlyCap}）`,
    };
  }
  const working = tasks.filter((t) => t.status === 'working');
  const isolate = task.status === 'queued'
    ? task.isolatedRun
    : task.worktree || (settings.worktreeMode && task.sandbox === 'workspace-write');
  if (settings.conversationSessionReuse && useConversationSession && !task.ephemeral &&
      isReusableConversationId(task.conversationId)) {
    const cwdKey = (cwd: string) => /^[a-z]:[\\/]|^\\\\/i.test(cwd) ? cwd.toLowerCase() : cwd;
    const matches = (w: BridgeTask) =>
      w.id !== task.id && !w.ephemeral && participatesInConversationSession(w) &&
      w.conversationId.trim() === task.conversationId.trim() && cwdKey(w.cwd) === cwdKey(task.cwd) &&
      w.sandbox === task.sandbox && getEffectiveRole(w) === getEffectiveRole(task) &&
      (w.model || '') === (task.model || '');
    const conflict = working.find(matches) ?? tasks.find(w => w.status === 'queued' && matches(w));
    if (conflict) {
      return {
        blocked: true,
        canQueue: settings.overflowPolicy === 'queue',
        reason: conversationSessionQueueReason(conflict.title),
      };
    }
  }
  if (settings.workspaceWriteLock && (task.sandbox === 'workspace-write' || Boolean(task.verifyCommand))) {
    const conflict = working.find(
      (w) =>
        w.id !== task.id &&
        (w.sandbox === 'workspace-write' || Boolean(w.verifyCommand)) &&
        !(isolate && w.isolatedRun) &&
        w.cwd.toLowerCase() === task.cwd.toLowerCase(),
    );
    if (conflict) {
      return {
        blocked: true,
        canQueue: settings.overflowPolicy === 'queue',
        reason: `同目录写保护：${task.project} 正被「${conflict.conversationTitle}」写入中`,
      };
    }
  }
  if (working.length >= settings.maxConcurrent) {
    const who = working.map((w) => `「${w.conversationTitle}」`).join('、');
    return {
      blocked: true,
      canQueue: settings.overflowPolicy === 'queue',
      reason: `已达全局最大并发上限（${working.length}/${settings.maxConcurrent}），当前占用：${who}`,
    };
  }
  return { blocked: false, canQueue: false, reason: '' };
}

// ==================== RENDER ====================
function renderAll(): void {
  if (activeSession && activeSession.taskId !== getSelectedTask()?.id) closeSessionPage(false);
  applyPaneClasses();
  renderTopButtons();
  renderOrcaTree();
  renderSidebarQuota();
  renderStage();
  renderComposer();
  renderInspector();
  if (activeSession) refreshSessionNavigation(activeSession);
  syncCountdownTimer();
}

function renderConcurrencyPills(): void {
  const snap = uiState.snapshot;
  const run = snap?.runningCount ?? 0;
  const max = snap?.settings.maxConcurrent ?? 1;
  const activeCount = getTasks().filter((t) =>
    ['working', 'waiting_approval', 'queued'].includes(t.status),
  ).length;
  document.getElementById('left-running-count')!.textContent = String(run);
  const active = document.getElementById('left-active-count')!;
  active.textContent = String(activeCount);
  active.classList.toggle('hidden', uiState.leftOpen || activeCount === 0);

  const cli = document.getElementById('left-cli-dot')!;
  const binary = snap?.codexBinary;
  cli.className = `dot ${!binary ? 'dot-muted' : binary.found ? 'dot-ok' : 'dot-danger'}`;
  cli.title = !binary ? '本地 Codex CLI 尚未探测' : binary.found ? '本地 Codex CLI 已就绪' : '未检测到本地 Codex CLI';

  for (const id of ['slot-pill-left', 'slot-pill-top']) {
    const pill = document.getElementById(id)!;
    pill.textContent = `${run}/${max}`;
    pill.classList.toggle('is-full', run >= max);
    pill.classList.toggle('is-busy', run > 0 && run < max);
  }
}

function renderTopButtons(): void {
  renderConcurrencyPills();
  const count = countConversationTasks();
  const cancel = document.getElementById('btn-cancel-conversation')!;
  cancel.classList.toggle('hidden', count === 0);
  cancel.querySelector('.conversation-cancel-count')!.textContent = `(${count})`;
  cancel.title = `取消当前对话任务 (${count})`;
  cancel.setAttribute('aria-label', cancel.title);
  const task = getSelectedTask();
  for (const tab of ['diff', 'templates'] as const) {
    const selected = uiState.inspectorTab === tab;
    const button = document.getElementById(`btn-ins-${tab}`)!;
    button.classList.toggle('active', uiState.inspectorOpen && selected);
    button.setAttribute('aria-pressed', String(uiState.inspectorOpen && selected));
    const inspectorTab = document.getElementById(`ins-tab-${tab}`)!;
    inspectorTab.classList.toggle('active', selected);
    inspectorTab.setAttribute('aria-selected', String(selected));
  }
  const overview = document.getElementById('btn-overview')!;
  const isGlobalOverview = !task && uiState.overviewProjectCwd === null;
  overview.classList.toggle('active', isGlobalOverview);
  if (!isGlobalOverview) overview.removeAttribute('aria-current');
  else overview.setAttribute('aria-current', 'page');
  document.getElementById('btn-ins-diff')!.textContent =
    task && task.files.length > 0 ? `变更 ${task.files.length}` : '变更';
}

function countConversationTasks(): number {
  const id = uiState.currentConversationId?.trim();
  if (!isReusableConversationId(id)) return 0;
  return getTasks().filter(t =>
    t.conversationId?.trim() === id && (t.status === 'working' || t.status === 'queued'),
  ).length;
}

function renderOrcaTree(): void {
  const tree = document.getElementById('orca-tree')!;
  const tasks = getTasks();
  const q = uiState.searchQuery.trim().toLowerCase();
  const filtered = tasks.filter(
    (t) =>
      !q ||
      t.title.toLowerCase().includes(q) ||
      t.project.toLowerCase().includes(q) ||
      t.branch.toLowerCase().includes(q) ||
      t.conversationTitle.toLowerCase().includes(q),
  );

  if (filtered.length === 0) {
    tree.innerHTML = `<div class="empty-box">${q ? '没有匹配的任务' : '暂无任务'}</div>`;
    return;
  }

  tree.innerHTML = projectTree(filtered);
}

function projectTree(tasks: BridgeTask[]): string {
  const byProject = new Map<string, { name: string; branches: Map<string, BridgeTask[]> }>();
  for (const t of tasks) {
    let proj = byProject.get(t.cwd);
    if (!proj) {
      proj = { name: t.project, branches: new Map() };
      byProject.set(t.cwd, proj);
    }
    const list = proj.branches.get(t.branch) ?? [];
    list.push(t);
    proj.branches.set(t.branch, list);
  }

  const parts: string[] = [];
  for (const [cwd, data] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
    const collapsed = uiState.collapsedProjects.has(cwd);
    const total = Array.from(data.branches.values()).reduce((sum, arr) => sum + arr.length, 0);

    let branchesHtml = '';
    if (!collapsed) {
      const branchParts: string[] = [];
      for (const [branch, sessions] of [...data.branches].sort(([a], [b]) => a.localeCompare(b))) {
        const itemsHtml = sessions
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
          .map((t) => {
            const sel = t.id === uiState.selectedTaskId;
            const sm = getTaskStatusDisplay(t);
            const isCur =
              uiState.currentConversationId && t.conversationId === uiState.currentConversationId;
            const working = t.status === 'working';
            return `
              <button class="task-item ${sel ? 'selected' : ''}" data-select-task="${esc(t.id)}">
                <span class="row min-w-0">
                  <span class="dot ${sm.dot}"></span>
                  <span class="task-item-title truncate">${esc(t.title)}</span>
                  <span class="task-item-right mono tabular" ${working ? `data-elapsed-task="${esc(t.id)}"` : ''}>
                    ${working ? formatDuration(t.elapsedMs) : t.status === 'done' && t.files.length ? diffStats(t.files) : sm.treeLabel}
                  </span>
                </span>
                <span class="task-item-meta">
                  <span class="truncate">${esc(t.conversationTitle)}${isCur ? ' · 当前' : ''}</span>
                  <time class="mono tabular shrink-0">${formatClock(t.updatedAt || t.createdAt)}</time>
                </span>
              </button>
            `;
          })
          .join('');
        branchParts.push(`
          <div class="stack-sm">
            <div class="branch-label mono">${ico('branch', 'ico-sm')}<span class="truncate">${esc(branch)}</span></div>
            <div class="stack-sm">${itemsHtml}</div>
          </div>
        `);
      }
      branchesHtml = `<div class="branch-group">${branchParts.join('')}</div>`;
    }

    parts.push(`
      <div class="proj-group">
        <div class="proj-header">
          <button class="row min-w-0" data-toggle-proj="${esc(cwd)}" aria-expanded="${!collapsed}" title="${esc(cwd)}">
            ${ico('chevron', 'ico-chev ico-sm')}
            <span class="truncate">${esc(data.name)}</span>
            <span class="proj-count mono tabular">${total}</span>
          </button>
        </div>
        ${branchesHtml}
      </div>
    `);
  }

  return parts.join('');
}

function renderProcessBadge(task: BridgeTask): string {
  const proc = task.process;
  if (!proc || proc.phase === 'idle') return '-';
  const pidLabel = proc.pid ? `PID ${proc.pid}` : '启动中';
  if (task.status === 'working') {
    const phaseMap: Record<string, string> = {
      spawning: '拉起中',
      running: '运行中',
      exiting: '等待退出',
      verifying: '验收中',
      exited: '收尾中',
    };
    const idleSec = proc.lastEventAt
      ? Math.max(0, Math.round((Date.now() - Date.parse(proc.lastEventAt)) / 1000))
      : null;
    const idleHint = idleSec !== null ? ` · 活跃 ${idleSec}s 前` : '';
    const cls = idleSec !== null && idleSec >= 60 ? 'badge-warn' : 'badge-info';
    const label = `${pidLabel} · ${phaseMap[proc.phase] || proc.phase}${idleHint}`;
    return `<span class="badge mono truncate ${cls}" title="${esc(label)}">${esc(label)}</span>`;
  }
  if (proc.phase === 'exited') {
    if (proc.cleanExit === true) {
      const label = `${proc.pid ? `${pidLabel} · ` : ''}code ${proc.exitCode ?? 0}`;
      return `<span class="badge mono truncate badge-ok" title="${esc(label)} · 子进程正常退出">${esc(label)}</span>`;
    }
    const detail = proc.exitSignal
      ? `signal ${proc.exitSignal}`
      : `code ${proc.exitCode ?? 'unknown'}`;
    const label = `异常退出 · ${proc.pid ? `${pidLabel} · ` : ''}${detail}`;
    return `<span class="badge mono truncate badge-danger" title="${esc(label)}">${esc(label)}</span>`;
  }
  return '-';
}

function renderExecutionLog(taskId: string, run?: TaskEvent, label = '执行日志'): string {
  if (!run?.text) return '';
  const key = `${taskId}:${run.id}`;
  return `
    <details class="sub-disclosure" data-execution-log="${esc(key)}" ${uiState.expandedLogs[key] ? 'open' : ''}>
      <summary>${ico('chevron', 'ico-chev ico-xs')}${label}</summary>
      <pre class="code-box" tabindex="0">${esc(run.text)}</pre>
    </details>
  `;
}

function disclosure(taskId: string, section: string, header: string, body: string, cls = 'sub-disclosure', defaultOpen = false): string {
  const key = `${taskId}:${section}`;
  const open = uiState.expandedCards.get(key) ?? defaultOpen;
  const chevron = ico('chevron', 'ico-chev ico-xs');
  return `<details class="${cls}" data-card="${esc(key)}" ${open ? 'open' : ''}>
    <summary>${cls === 'timeline-card' ? `<span class="chev-wrap">${chevron}</span>` : chevron}${header}</summary>
    <div class="step-body">${body}</div>
  </details>`;
}

function isLongText(text: string): boolean {
  return text.length > 480 || text.split('\n').length > 8;
}

function renderPrompt(key: string, text: string): string {
  const long = isLongText(text);
  const expanded = uiState.expandedCards.get(key) === true;
  return `<div class="prompt-text ${long && !expanded ? 'is-clamped' : ''}">${esc(text)}</div>
    ${long ? `<button class="link-btn prompt-toggle" data-toggle-prompt="${esc(key)}" aria-expanded="${expanded}">${expanded ? '收起指令' : '展开指令'}</button>` : ''}`;
}

function snapshotButton(event: TaskEvent, reuseCount?: number): string {
  return `<button class="btn-ghost btn-sm" data-session-run="${esc(event.id)}"${reuseCount ? ` title="同会话共 ${reuseCount} 轮 · 跨任务复用"` : ''}>面板查看</button>`;
}

function renderContextPopover(key: string, usage: RunUsage, scope: '任务累计' | '本轮'): string {
  const context = contextUsage(usage);
  if (!context) return '';
  const { fraction, rate, used, remaining, limit, tone, status } = context;
  const ring = (size: number) => renderContextRing(fraction, size, tone);
  const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, cacheWriteInputTokens,
    resolvedModel, resolvedEffort, steps, source } = usage;
  const firstStep = formatFirstStepHitRate(usage);
  const output = [formatTokenCount(outputTokens),
    reasoningOutputTokens !== undefined ? `推理 ${formatTokenCount(reasoningOutputTokens)}` : '',
    cacheWriteInputTokens !== undefined ? `缓存写入 ${formatTokenCount(cacheWriteInputTokens)}` : '',
  ].filter(Boolean).join(' · ');
  const meta = [resolvedModel, resolvedEffort, steps !== undefined ? `${steps} 次请求` : '',
    source === 'rollout' ? '本地 rollout' : source === 'stdout' ? 'CLI stdout' : '',
  ].filter(Boolean).join(' · ');
  return `<details class="context-popover" data-context="${esc(key)}">
    <summary class="context-trigger" aria-label="${scope}上下文窗口 ${rate}">${ring(16)}<span class="mono tabular">${rate}</span></summary>
    <div class="context-popover-card ${tone}" popover="manual" role="group" aria-label="${scope}上下文窗口详情">
      <div class="context-card-head">${ring(28)}<strong>上下文窗口</strong>
        <span class="context-card-rate mono tabular">${rate}</span><span class="context-card-status">${status}</span></div>
      <div class="quota-bar-track" aria-hidden="true"><div class="quota-bar-fill ${tone}" style="width:${Math.min(1, fraction) * 100}%"></div></div>
      <dl class="context-counts">${[['已用', used], ['剩余', remaining], ['上限', limit]].map(([label, value]) =>
        `<div><dt>${label}</dt><dd class="mono tabular">${value}</dd></div>`).join('')}</dl>
      <dl class="context-breakdown tabular">
        <div><dt>缓存命中率</dt><dd>${formatHitRate(computeCacheHitRate(inputTokens, cachedInputTokens))}${firstStep ? ` · ${firstStep}` : ''}</dd></div>
        <div><dt>输入拆解</dt><dd>已缓存 ${formatTokenCount(cachedInputTokens)} · 未命中 ${formatTokenCount(uncachedInputTokens(usage))}</dd></div>
        <div><dt>输出</dt><dd>${output}</dd></div>
      </dl>
      ${meta ? `<div class="context-card-meta">${esc(meta)}</div>` : ''}
    </div>
  </details>`;
}

function closeContextPopover(popover: HTMLDetailsElement): void {
  popover.querySelector<HTMLElement>('.context-popover-card')!.hidePopover();
  popover.open = false;
}

function positionContextPopover(popover: HTMLDetailsElement): void {
  const trigger = popover.querySelector('summary')!.getBoundingClientRect();
  const card = popover.querySelector<HTMLElement>('.context-popover-card')!;
  const root = document.documentElement;
  const margin = 8;
  const gap = 6;
  const width = card.offsetWidth;
  const preferredLeft = popover.closest('.run-step-actions') ? trigger.right - width : trigger.left;
  const below = root.clientHeight - trigger.bottom - gap - margin;
  const above = trigger.top - gap - margin;
  const showAbove = below < card.scrollHeight + 2 && above > below;
  // The top layer lets an absolute card escape the scrolling stream and the docked panes.
  card.style.left = `${Math.max(margin, Math.min(preferredLeft, root.clientWidth - width - margin))}px`;
  card.style.maxHeight = `${Math.max(0, showAbove ? above : below)}px`;
  card.style.top = `${Math.max(margin, showAbove ? trigger.top - gap - card.offsetHeight : trigger.bottom + gap)}px`;
}

function openContextPopover(popover: HTMLDetailsElement): void {
  popover.open = true;
  popover.querySelector<HTMLElement>('.context-popover-card')!.showPopover();
  positionContextPopover(popover);
}

function runUsageBadge(usage?: RunUsage): string {
  if (!usage) return '';
  const rate = computeCacheHitRate(usage.inputTokens, usage.cachedInputTokens);
  const tone = rate === null ? '' : rate >= 0.7 ? ' is-ok' : rate < 0.3 ? ' is-warn' : '';
  return `<span class="run-usage-badge tabular${tone}">缓存 ${formatHitRate(rate)} · ${formatTokenCount(usage.totalTokens)}</span>`;
}

function renderTaskUsage(taskId: string, usage: TaskUsageSummary, latestRound?: SessionChainRun): string {
  const firstStep = formatFirstStepHitRate(usage);
  const items = [
    `缓存命中 ${formatHitRate(computeCacheHitRate(usage.inputTokens, usage.cachedInputTokens))}${firstStep ? ` · ${firstStep}` : ''}`,
    `输入 ${formatTokenCount(usage.inputTokens)}（未命中 ${formatTokenCount(uncachedInputTokens(usage))}）`,
    `输出 ${formatTokenCount(usage.outputTokens)}${usage.reasoningOutputTokens !== undefined ? `（推理 ${formatTokenCount(usage.reasoningOutputTokens)}）` : ''}`,
    latestRound?.crossTaskShared && latestRound.sessionRoundCount > latestRound.taskRoundCount
      ? `本任务 ${usage.runCount} 轮 · 会话共 ${latestRound.sessionRoundCount} 轮`
      : `累计 ${usage.runCount} 轮`,
  ];
  return `<div class="task-usage-strip tabular">
    ${renderContextPopover(`${taskId}:usage`, usage, '任务累计')}
    ${items.map(item => `<span class="truncate">${esc(item)}</span>`).join('')}
  </div>`;
}

function runUsageDetails(usage: RunUsage): [string, string][] {
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens, reasoningOutputTokens,
    cacheWriteInputTokens, resolvedModel, resolvedEffort, steps, sessionTotal } = usage;
  const rows: [string, string][] = [];
  if (resolvedModel) rows.push(['实际模型', [resolvedModel, resolvedEffort].filter(Boolean).join(' · ')]);
  const rates = [formatHitRate(computeCacheHitRate(inputTokens, cachedInputTokens)), formatFirstStepHitRate(usage)].filter(Boolean);
  rows.push(['缓存命中', [
    ...rates, `已缓存 ${formatTokenCount(cachedInputTokens)} / 未命中 ${formatTokenCount(uncachedInputTokens(usage))}`,
  ].join(' · ')]);
  const counts = [`总计 ${formatTokenCount(totalTokens)}`, `输入 ${formatTokenCount(inputTokens)}`, `输出 ${formatTokenCount(outputTokens)}`];
  if (reasoningOutputTokens !== undefined) counts.push(`推理 ${formatTokenCount(reasoningOutputTokens)}`);
  if (cacheWriteInputTokens !== undefined) counts.push(`缓存写入 ${formatTokenCount(cacheWriteInputTokens)}`);
  if (steps !== undefined) counts.push(`${steps} 次请求`);
  rows.push(['Token 消耗', counts.join(' · ')]);
  const context = contextUsage(usage);
  if (context) rows.push(['上下文窗口', `${context.used} / ${context.limit} (${context.rate}，余 ${context.remaining})`]);
  if (sessionTotal && sessionTotal.totalTokens !== totalTokens) {
    rows.push(['会话累计', formatUsageInline(sessionTotal)]);
  }
  rows.push(['用量来源', usage.source === 'rollout' ? '本地 rollout' : 'CLI stdout']);
  return rows;
}

function renderRunDetails(task: BridgeTask, run: TaskEvent, sessionRun?: SessionChainRun): string {
  const rows: [string, string][] = [
    ['Run ID', `${run.id.startsWith('legacy-') ? '旧记录未保存' : run.id}`],
    ['开始', `${new Date(run.timestamp).toLocaleString()}`],
  ];
  if (run.sessionId) rows.push(['Codex 会话', `${run.sessionId}`]);
  if (sessionRun && sessionRun.sessionRoundCount > 1) {
    rows.push(['会话轮次', `第 ${sessionRun.sessionRoundIndex} / ${sessionRun.sessionRoundCount} 轮`]);
  }
  if (run.launch) {
    const { role, resumed, model, reasoningEffort, sandbox } = run.launch;
    rows.push(['启动', `${role === 'review' ? '审核' : '执行'} CLI · ${resumed ? '续跑' : '新会话'} · ${sandbox}`],
      ['派发配置', `${model || 'CLI 默认模型'} · ${reasoningEffort || 'CLI 默认思考强度'}`]);
  }
  if (run.usage) rows.push(...runUsageDetails(run.usage));
  // 进程、验收和通知是任务上的最新状态，不能挪到早期轮次。
  if (run.timestamp === task.startedAt) {
    const proc = task.process;
    if (proc) {
      rows.push(['进程', `${proc.phase}${proc.pid ? ' · PID ' + proc.pid : ''}`]);
      if (proc.lastEventAt) rows.push(['最近进程事件', `${new Date(proc.lastEventAt).toLocaleString()}`]);
      if (proc.exitCode != null || proc.exitSignal) rows.push(['退出', `${[proc.exitCode != null ? 'code ' + proc.exitCode : '', proc.exitSignal].filter(Boolean).join(' · ')}`]);
    }
    if (task.finishedAt) rows.push(['结束', `${new Date(task.finishedAt).toLocaleString()}`]);
    const limitInfo = buildFallbackLimitInfo(task);
    if (limitInfo) {
      const kindMap = { usage_limit: '使用额度已满', rate_limit: '触发限流', auth: '认证或计费异常' } as const;
      rows.push(['异常分类', `${kindMap[limitInfo.kind]}${limitInfo.codexErrorInfo ? ` (${limitInfo.codexErrorInfo})` : ''}`]);
      if (limitInfo.retryAfterIso) rows.push(['预计恢复', `${new Date(limitInfo.retryAfterIso).toLocaleString()}`]);
    }
    if (task.errorMessage) rows.push(['任务错误', `${task.errorMessage}`]);
    if (task.verifyResult) {
      const v = task.verifyResult;
      rows.push(['验收', `${v.passed ? '通过' : '失败'} · ${v.command} · ${v.durationMs} ms${v.exitCode != null ? ' · code ' + v.exitCode : ''}`]);
    }
    const wake = task.desktopWake;
    if (wake?.runId === run.id) {
      const status = { pending: '等待发送', sent: '已发送，等待 AGY 读取', read: 'AGY 已读取', unconfirmed: '发送结果未确认', failed: '发送失败' };
      rows.push(['完成通知', `${wake.delivery ? status[wake.delivery] : '已登记'}`], ['目标 AGY 会话', `${wake.conversationId}`]);
    } else if (!wake) rows.push(['完成通知', '本轮未登记自动回传目标']);
  }
  return `<dl class="run-facts">${rows.map(([label, value]) =>
    `<div><dt>${esc(label)}</dt><dd class="tabular">${esc(value)}</dd></div>`,
  ).join('')}</dl>`;
}

function renderRunDisclosures(task: BridgeTask, run?: TaskEvent, sessionRun?: SessionChainRun): string {
  if (!run) return '';
  return `<div class="disclosure-row">
    ${disclosure(task.id, `facts:${run.id}`, '运行详情', renderRunDetails(task, run, sessionRun))}
    ${renderExecutionLog(task.id, run)}
  </div>`;
}

function taskSessionRuns(task: BridgeTask, tasks = getTasks()): Map<string, SessionChainRun> {
  const sessions = new Set(task.events.flatMap(event => event.kind === 'run' && event.sessionId ? [event.sessionId] : []));
  const runs = new Map<string, SessionChainRun>();
  for (const sessionId of sessions) {
    for (const run of buildSessionReuseChain(tasks, sessionId, task.id, '')) {
      if (run.isCurrentTask) runs.set(run.runId, run);
    }
  }
  return runs;
}

function sessionRounds(task: BridgeTask, sessionRuns = taskSessionRuns(task)) {
  const { events } = timelineWithLogs(task);
  const rounds = groupTimelineRounds(events);
  const savedRuns = task.events.filter(event => event.kind === 'run');
  return rounds.flatMap((round, index) => {
    const event = round.run ?? round.results.find(result => result.kind === 'codex');
    if (!event) return [];
    const savedIndex = savedRuns.findIndex(run => run.id === event.id);
    const sessionRun = sessionRuns.get(event.id);
    const resumed = sessionRun?.resumed ?? event.launch?.resumed ?? false;
    const historical = index < rounds.length - 1 || Boolean(task.startedAt && round.run && event.timestamp < task.startedAt);
    const label = formatSessionRoundLabel(index + 1, event.launch?.resumed, sessionRun);
    return [{ event, round, label, resumed, historical, saved: savedIndex >= 0 }];
  });
}

function refreshSessionNavigation(session: ActiveSession, seek = false): SessionTurnContext | undefined {
  const original = getTasks().find(task => task.id === session.taskId);
  if (!original) return;
  const originalSessionId = original.events.find(event => event.id === session.runId)?.sessionId;
  const sessionId = session.observedSessionId ?? originalSessionId;
  const task = sessionId === originalSessionId ? original : {
    ...original, events: original.events.map(event => event.id === session.runId ? { ...event, sessionId } : event),
  };
  const tasks = task === original ? getTasks() : getTasks().map(item => item === original ? task : item);
  const rounds = sessionRounds(task, taskSessionRuns(task, tasks));
  const selected = rounds.find(round => round.event.id === session.runId);
  if (!selected) return;
  const chain = buildSessionReuseChain(tasks, sessionId, task.id, session.runId);
  const context: SessionTurnContext = {
    chain, taskId: task.id, runId: session.runId, roundCount: rounds.length,
    resumed: chain.find(run => run.isCurrentRun)?.resumed ?? selected.resumed,
  };
  const navigationKey = JSON.stringify([session.runId, rounds.map(round => [round.event.id, round.label]), chain]);
  if (navigationKey === session.navigationKey && !seek) return context;
  session.navigationKey = navigationKey;

  const title = document.getElementById('session-title')!;
  const select = document.getElementById('session-round-select') as HTMLSelectElement;
  title.hidden = rounds.length > 1;
  title.textContent = title.title = selected.label;
  select.hidden = rounds.length < 2;
  const options = rounds.map(round => `<option value="${esc(round.event.id)}">${esc(round.label)}</option>`).join('');
  if (select.innerHTML !== options) select.innerHTML = options;
  select.value = session.runId;
  select.title = selected.label;

  const reuse = document.getElementById('session-reuse-menu') as HTMLDetailsElement;
  reuse.hidden = chain.length < 2;
  if (reuse.hidden) reuse.open = false;
  const current = chain.find(run => run.isCurrentRun)?.sessionRoundIndex;
  const count = document.getElementById('session-reuse-count')!;
  count.textContent = current ? `${current}/${chain.length}` : String(chain.length);
  const labels = { ...STATUS_META, neutral: { cn: '已记录', dot: 'dot-muted' } };
  document.getElementById('session-reuse-list')!.innerHTML = chain.map(run => {
    const status = labels[run.status];
    return `<li><button type="button" data-reuse-task="${esc(run.taskId)}" data-reuse-run="${esc(run.runId)}"${run.isCurrentRun ? ' aria-current="true"' : ''}>
      <span class="dot ${status.dot}" title="${status.cn}" aria-label="${status.cn}" role="img"></span>
      <span class="session-reuse-item-text">
        <span class="session-reuse-task truncate" title="${esc(run.taskTitle)}">${esc(run.taskTitle)}</span>
        <span class="muted">会话第 ${run.sessionRoundIndex} 轮 · ${run.resumed ? '续跑' : '新会话'}${run.taskRoundCount > 1 ? ` · 任务第 ${run.roundIndex} 轮` : ''}</span>
      </span>
      <time class="mono tabular muted" datetime="${esc(run.timestamp)}">${formatClock(run.timestamp)}</time>
      ${run.isCurrentRun ? '<span class="session-turn-current">当前</span>' : ''}
    </button></li>`;
  }).join('');
  session.view.setTurnContext(context, (seek || sessionId !== originalSessionId) && chain.length > 1);
  return context;
}

function openTaskSession(taskId: string, runId: string, opener?: string): void {
  const task = getTasks().find(item => item.id === taskId);
  const selected = task && sessionRounds(task).find(round => round.event.id === runId);
  if (!task || !selected) return;
  const { event: run, round, historical, saved } = selected;
  const outcome = getSessionRunStatus(round.results);
  const completion = round.results.find(event => event.kind === 'error' || event.kind === 'codex' ||
    (outcome === 'aborted' && event.id.endsWith('_abort')));
  const state: SessionViewInitialState = {
    status: task.status,
    elapsedMs: historical
      ? Math.max(0, Date.parse(completion?.timestamp ?? '') - Date.parse(run.timestamp)) || 0 : task.elapsedMs,
    processPhase: task.process?.phase,
    lastEventAt: task.process?.lastEventAt,
    canOpenTerminal: saved && !historical && task.status === 'working',
    historicalStatus: historical ? (outcome === 'neutral' || outcome === 'working' ? null : outcome) : undefined,
  };
  const previous = activeSession;
  const reuse = document.getElementById('session-reuse-menu') as HTMLDetailsElement;
  reuse.open = false;
  if (previous?.taskId === task.id) {
    const sessionId = run.sessionId ?? (previous.runId === run.id ? previous.observedSessionId : undefined);
    if (sessionId && previous.view.hasTurn(sessionId, taskId, runId)) {
      previous.runId = runId;
      previous.observedSessionId = sessionId;
      if (opener) previous.opener = opener;
      const context = refreshSessionNavigation(previous);
      if (context) previous.view.selectLoadedTurn(context, state);
      return;
    }
  }
  previous?.view.dispose();
  activeSession = undefined;
  if (task.id !== uiState.selectedTaskId) {
    uiState.selectedTaskId = task.id;
    uiState.pendingFocusTaskId = null;
    if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
    renderAll();
    document.getElementById('timeline-stream')!.scrollTop = 0;
  }
  const page = document.getElementById('session-page')!;
  page.parentElement!.classList.add('session-open');
  page.classList.remove('hidden');
  document.getElementById('session-back')!.focus({ preventScroll: true });

  const currentTask = () => getTasks().find(item => item.id === task.id) ?? task;
  const currentRun = () => activeSession?.taskId === taskId ? activeSession.runId : runId;
  const view = openSessionView({
    read: saved ? cursor => readSessionSnapshot(taskId, currentRun(), cursor) : undefined,
    live: () => currentTask().status === 'working',
    initialState: state,
    fallback: () => ({
      kind: run.kind === 'codex' ? 'assistant' : 'output',
      text: timelineWithLogs(currentTask()).events.find(event => event.id === currentRun())?.text || run.text || '本轮暂无日志',
    }),
    markdown: text => transcriptMarkdown.render(text),
    onOpenTerminal: saved ? async () => {
      await callAppTool('app_open_live_terminal', { task_id: taskId, run_id: currentRun() });
    } : undefined,
    onStatusChange: () => void refreshPanelState(true, true),
    onSessionIdChange: sessionId => {
      if (activeSession?.view !== view) return;
      activeSession.observedSessionId = sessionId;
      refreshSessionNavigation(activeSession);
    },
    onOpenFile: file => {
      const cwd = currentTask().worktree?.cwd || currentTask().cwd;
      const absolute = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(file);
      void openWorkspaceFile(absolute ? file : `${cwd.replace(/[\\/]+$/, '')}/${file}`);
    },
  });
  activeSession = {
    taskId, runId, view,
    opener: opener ?? (previous?.taskId === taskId ? previous.opener : `.run-step [data-session-run="${CSS.escape(runId)}"]`),
  };
  refreshSessionNavigation(activeSession, true);
  schedulePollingIfNeeded();
}

function renderRunTimeline(task: BridgeTask, events: TaskEvent[], sessionRuns: Map<string, SessionChainRun>): string {
  const rounds = groupTimelineRounds(events);
  const matchesStart = ({ run, results }: TimelineRound) =>
    run ? run.timestamp === task.startedAt : results.some(event => !task.startedAt || event.timestamp >= task.startedAt);
  let current = task.startedAt ? rounds.filter(matchesStart).at(-1) : rounds.at(-1);
  if (task.status === 'working' && !current) {
    const pending = rounds.at(-1);
    current = pending && !pending.run && !pending.results.length ? pending : {
      key: `start:${task.startedAt ?? task.createdAt}`, followups: [], results: [],
    };
    if (current !== pending) rounds.push(current);
  }
  if (!rounds.length) return '';

  return `<div class="run-timeline">
    ${rounds.length > 1 ? `<div class="round-controls">
      <button class="btn-ghost btn-sm" data-toggle-rounds="open">全部展开</button>
      <button class="btn-ghost btn-sm" data-toggle-rounds="closed">全部收起</button>
    </div>` : ''}
    <div>${rounds.map(({ key, run, followups, results }, index) => {
      const isCurrent = rounds[index] === current;
      const working = isCurrent && task.status === 'working';
      const aborted = isCurrent && task.status === 'aborted';
      const failed = results.some(event => event.kind === 'error') || (isCurrent && task.status === 'failed');
      const reply = results.find(event => event.kind === 'codex');
      const verify = isCurrent ? task.verifyResult : null;
      const done = Boolean(reply) || (isCurrent && task.status === 'done');
      const state = working ? 'working' : failed || verify?.passed === false ? 'failed' : !aborted && (done || verify?.passed) ? 'done' : 'neutral';
      const label = working ? '执行中' : failed ? '执行失败' : aborted ? '已中止' :
        verify ? (verify.passed ? '验收通过' : '验收失败') : done ? '已完成' :
        results.length ? '系统记录' : run ? '已记录' : '待执行';
      const roundKey = `${task.id}:round:${key}`;
      const bodyId = `run-round-body-${index}`;
      const open = uiState.expandedCards.get(roundKey) ?? (working || index === rounds.length - 1);
      const resultEvents = failed && isCurrent && task.errorMessage && !results.some(event => event.kind === 'error')
        ? [...results, { id: `error:${key}`, kind: 'error', text: task.errorMessage }]
        : results;
      const time = results.at(-1)?.timestamp ?? run?.timestamp ?? followups.at(-1)?.timestamp ?? task.startedAt;
      // Older tasks can have a reply without a saved run event.
      const sessionEvent = run ?? reply;
      const sessionRun = run && sessionRuns.get(run.id);
      const preview = isCurrent && task.files.length ? `${task.files.length} 个改动文件` :
        (reply?.text || resultEvents.at(-1)?.text || followups.at(-1)?.text)?.trimStart().split(/\r?\n/, 1)[0];
      return `<section class="run-step">
        <span class="round-node is-${state}" aria-hidden="true">${state === 'done' ? ico('check', 'ico-xs') : ''}</span>
        <div class="run-step-head">
          <button class="run-step-label" data-toggle-round="${esc(roundKey)}" aria-expanded="${open}" aria-controls="${bodyId}">
            ${ico('chevron', 'ico-chev ico-xs')}${formatSessionRoundLabel(index + 1, run?.launch?.resumed, sessionRun)}<span class="round-status is-${state}">${label}</span>
          </button>
          <div class="run-step-actions">
            ${run?.usage ? renderContextPopover(roundKey, run.usage, '本轮') : ''}
            ${runUsageBadge(run?.usage)}
            ${time ? `<time class="muted mono tabular">${formatClock(time)}</time>` : ''}
            ${sessionEvent ? snapshotButton(sessionEvent, sessionRun?.crossTaskShared ? sessionRun.sessionRoundCount : undefined) : ''}
            ${working && run ? `<button class="btn live-action" data-live-run="${esc(run.id)}" data-task-id="${esc(task.id)}" title="在独立终端中查看本轮执行">终端打开</button>` : ''}
          </div>
        </div>
        ${preview ? `<div class="round-preview truncate" ${open ? 'hidden' : ''}>${esc(preview)}</div>` : ''}
        <div class="round-body" id="${bodyId}" ${open ? '' : 'hidden'}>
          ${followups.map(event => disclosure(task.id, `event:${event.id}`, '返工指令', `<div class="prompt-text">${esc(event.text)}</div>`)).join('')}
          ${verify ? `<div class="verify-strip ${verify.passed ? '' : 'is-fail'}">
            <div class="verify-head"><span class="verify-label">${ico(verify.passed ? 'check' : 'close', 'ico-sm')}${verify.passed ? '验收通过' : '验收失败'}</span>
              <code class="mono truncate" title="${esc(verify.command)}">${esc(verify.command)}</code></div>
            ${verify.output ? disclosure(task.id, `verify:${key}`, '验收输出', `<pre class="code-box" tabindex="0">${esc(verify.output)}</pre>`) : ''}
          </div>` : ''}
          ${isCurrent && task.files.length ? `<button class="diff-summary-bar" data-open-diff="1">
            <span>${task.files.length} 个改动文件</span><span class="row">${diffStats(task.files)}${ico('arrow', 'ico-sm')}</span>
          </button>` : ''}
          ${resultEvents.map(event => {
            const isReply = event.kind === 'codex';
            const title = isReply ? '会话回复' : event.kind === 'error' ? '执行错误' : '系统记录';
            const firstLine = event.text.trimStart().split(/\r?\n/, 1)[0];
            return disclosure(task.id, `event:${event.id}`,
              `<span class="shrink-0">${title}</span><span class="round-preview truncate">${esc(firstLine)}</span>`,
              isReply ? `<div class="md-prose">${transcriptMarkdown.render(event.text)}</div>` :
                `<pre class="pre-block">${esc(event.text)}</pre>`,
              'timeline-card');
          }).join('')}
          ${renderRunDisclosures(task, run, sessionRun)}
        </div>
      </section>`;
    }).join('')}</div>
  </div>`;
}

function projectName(cwd: string, task?: BridgeTask): string {
  return task?.project || cwd.split(/[\\/]+/).filter(Boolean).at(-1) || cwd || '-';
}

function renderOverview(): string {
  const cwd = uiState.overviewProjectCwd;
  const allTasks = getTasks();
  const tasks = cwd === null ? allTasks : allTasks.filter(task => task.cwd === cwd);
  const projects = cwd === null ? new Map(allTasks.map(task => [task.cwd, projectName(task.cwd, task)])) : null;
  const running = tasks.filter(task => task.status === 'working');
  const queued = tasks.filter(task => task.status === 'queued');
  const recent = tasks.filter(task => task.status !== 'working' && task.status !== 'queued')
    .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt) || a.id.localeCompare(b.id))
    .slice(0, cwd === null ? 8 : 20);
  const max = uiState.snapshot?.settings.maxConcurrent ?? 1;
  const list = (items: BridgeTask[]) => `<div class="overview-list">${items.map(task => {
    const sm = getTaskStatusDisplay(task);
    const working = task.status === 'working';
    return `<button class="overview-row" data-select-task="${esc(task.id)}">
      <span class="dot ${sm.dot}"></span>
      <span class="overview-row-main">
        <span class="overview-row-title truncate">${esc(task.title)}</span>
        <span class="overview-row-meta">${esc(task.project)} ${ico('branch', 'ico-xs')} ${esc(task.branch)} · ${esc(task.conversationTitle)}</span>
      </span>
      <span class="task-item-right mono tabular" ${working ? `data-elapsed-task="${esc(task.id)}"` : ''}>${working ? formatDuration(task.elapsedMs) : sm.treeLabel}</span>
    </button>`;
  }).join('')}</div>`;
  const quotaCard = renderRateLimitsOverviewCard(uiState.snapshot?.codexRateLimits);
  return `<div class="thread-inner">
    <header class="overview-head">
      <div class="overview-heading">
        <h1 class="overview-title truncate" title="${esc(cwd === null ? '正在运行' : projectName(cwd, tasks[0]))}">${esc(cwd === null ? '正在运行' : projectName(cwd, tasks[0]))}</h1>
        ${cwd === null ? '' : `<div class="overview-path mono">${esc(cwd)}</div>`}
        <div class="overview-sub tabular">运行 ${running.length} · 排队 ${queued.length} · ${cwd === null ? `槽位 ${running.length}/${max}` : `总任务 ${tasks.length}`}</div>
      </div>
      ${cwd === null ? '' : '<button class="btn" data-overview-all>返回全部总览</button>'}
    </header>
    ${projects && projects.size >= 2 ? `<div class="overview-projects" role="group" aria-label="按项目筛选">
      ${[...projects].sort(([a], [b]) => a.localeCompare(b)).map(([path, name]) =>
        `<button class="btn btn-sm" data-overview-project="${esc(path)}" title="${esc(path)}"><span class="truncate">${esc(name)}</span></button>`).join('')}
    </div>` : ''}
    ${quotaCard}
    ${running.length || queued.length ? list([...running, ...queued]) : ''}
    ${recent.length ? disclosure('overview', `recent:${cwd ?? ''}`, `最近任务 <span class="quiet tabular">${recent.length}</span>`,
      list(recent), 'overview-disclosure', true) : ''}
    ${tasks.length ? '' : `<div class="empty-box stack-sm">
      <span>${uiState.snapshot ? cwd === null ? '暂无任务' : '该项目暂无任务' : '正在加载任务…'}</span>
      ${uiState.snapshot && cwd === null ? '<button class="btn" data-open-settings="1">打开设置</button>' : ''}
    </div>`}
  </div>`;
}

function focusSelector(element: Element, attributes: string[], suffix = ''): string {
  const attribute = attributes.find(name => element.hasAttribute(name));
  return attribute ? `[${attribute}="${CSS.escape(element.getAttribute(attribute)!)}"]${suffix}` : '';
}

function renderStage(): void {
  const task = getSelectedTask();
  const stream = document.getElementById('timeline-stream')!;
  const active = stream.contains(document.activeElement) ? document.activeElement : null;
  const focusedRound = active?.closest('.round-body')?.closest('.run-step')
    ?.querySelector<HTMLButtonElement>('[data-toggle-round]');
  if (focusedRound) uiState.expandedCards.set(focusedRound.dataset.toggleRound!, true);
  const focus = active?.matches('summary')
    ? focusSelector(active.parentElement!, ['data-card', 'data-execution-log', 'data-context'], ' > summary')
    : active && focusSelector(active, ['data-toggle-prompt', 'data-toggle-round', 'data-toggle-rounds',
      'data-session-run', 'data-live-run', 'data-open-diff', 'data-select-task', 'data-overview-project', 'data-overview-all']);
  const openContext = stream.querySelector<HTMLDetailsElement>('.context-popover[open]')?.dataset.context;
  // Read the live DOM before replacing it, including toggles made just before a poll.
  for (const card of stream.querySelectorAll<HTMLDetailsElement>('details[data-card]')) {
    uiState.expandedCards.set(card.dataset.card!, card.open);
  }
  for (const log of stream.querySelectorAll<HTMLDetailsElement>('details[data-execution-log]')) {
    uiState.expandedLogs[log.dataset.executionLog!] = log.open;
  }

  const stageStatus = task ? getTaskStatusDisplay(task) : null;
  const cwd = task?.cwd ?? uiState.overviewProjectCwd;
  const project = cwd === null ? '' : projectName(cwd, task ?? getTasks().find(item => item.cwd === cwd));
  const stageDot = document.getElementById('stage-dot')!;
  stageDot.className = `dot ${stageStatus?.dot ?? 'dot-muted'}`;
  stageDot.hidden = !task && cwd !== null;
  const stageTitle = document.getElementById('stage-title-text')!;
  stageTitle.textContent = task?.title ?? (cwd === null ? '运行总览' : project);
  stageTitle.title = stageTitle.textContent;
  document.getElementById('stage-all-crumb')!.hidden = cwd === null;
  document.getElementById('stage-all-sep')!.hidden = cwd === null;
  const projectCrumb = document.getElementById('stage-project-crumb') as HTMLButtonElement;
  projectCrumb.hidden = !task;
  projectCrumb.dataset.overviewProject = cwd ?? '';
  projectCrumb.textContent = project;
  projectCrumb.title = cwd ?? '';
  document.getElementById('stage-project-sep')!.hidden = !task;
  document.getElementById('composer-wrap')!.classList.toggle('hidden', !task);
  if (!task) {
    stream.innerHTML = renderOverview();
    if (focus) stream.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
    syncCountdownTimer();
    return;
  }

  const sm = stageStatus!;
  const isCross = uiState.currentConversationId && task.conversationId !== 'manual' && task.conversationId !== uiState.currentConversationId;
  const taskId = esc(task.id);
  const conversation = task.conversationId
    ? `${task.conversationTitle || '-'} (#${task.conversationId.slice(-4)})`
    : '-';
  const worktree = task.worktree ? `${task.worktree.cwd} → ${task.worktree.target}` : '-';
  const { events, unassignedLogs } = timelineWithLogs(task);
  const limitInfo = buildFallbackLimitInfo(task);
  const usage = aggregateTaskUsage(task);
  const latestRun = task.events.filter(event => event.kind === 'run').at(-1);
  const sessionRuns = taskSessionRuns(task);
  const latestRound = latestRun && sessionRuns.get(latestRun.id);
  const reuseTitle = latestRound?.crossTaskShared ? `同会话共 ${latestRound.sessionRoundCount} 轮 · 跨任务复用`
    : Array.from(sessionRuns.values()).some(run => run.crossTaskShared) ? '历史轮次曾跨任务复用会话' : '';
  let html = `<header class="thread-header">
    <div class="thread-title-row">
      <h1 class="thread-title truncate" title="${esc(task.title)}">${esc(task.title)}</h1>
      <span class="badge truncate ${sm.badge}" title="${esc(sm.cn)}">${sm.cn}</span>
      <span class="muted mono tabular truncate" id="stage-timer">${formatDuration(task.elapsedMs)}</span>
    </div>
    <div class="thread-meta-row">
      <div class="thread-meta-items">
        <span class="truncate" title="${esc(task.project || '-')}">${esc(task.project || '-')}</span>
        <span class="row mono" title="${esc(task.branch || '-')}">${ico('branch', 'ico-sm')}<span class="truncate">${esc(task.branch || '-')}</span></span>
        <span class="truncate" title="${esc(`${conversation} · ${task.conversationId || '-'}`)}">${esc(conversation)}</span>
        <span class="truncate" id="stage-process">${renderProcessBadge(task)}</span>
        <span class="truncate ${isCross ? 'thread-cross-conversation' : ''}">${isCross ? '非当前窗口' : '-'}</span>
      </div>
      <div class="thread-meta-actions">
        <div>${limitInfo ? renderTaskLimitAlert(task, limitInfo) : ''}</div>
        <button id="thread-session" class="btn-ghost btn-sm" data-session-run="${esc(latestRun?.id ?? '')}" ${latestRun ? '' : 'hidden'}${reuseTitle ? ` title="${reuseTitle}" aria-label="完整会话 · ${reuseTitle}"` : ''}>完整会话</button>
        <button class="btn-ghost btn-sm" data-copy-task-id="${taskId}">复制 ID</button>
        <button class="btn-ghost btn-sm" data-edit-meta="${taskId}" title="编辑标题、工作目录与验收命令" ${task.status === 'working' || task.status === 'queued' ? 'hidden' : ''}>编辑</button>
        <button class="btn-ghost btn-sm" data-delete-task="${taskId}" ${task.status === 'working' ? 'hidden' : ''}>删除</button>
      </div>
    </div>
  </header>
  <section class="prompt-block">
    <div class="prompt-chips">
      ${[task.templateName || '自由指令', task.model || 'CLI 默认模型', task.reasoningEffort || 'CLI 默认思考强度', task.sandbox, `验收 ${task.verifyCommand || '-'}`]
        .map((value, i) => `<span class="micro-chip truncate ${i ? 'mono' : ''}" title="${esc(value)}">${esc(value)}</span>`).join('')}
    </div>
    ${renderPrompt(`${task.id}:spec`, task.draftPrompt || '请在下方输入任务指令')}
    ${usage ? renderTaskUsage(task.id, usage, latestRound) : ''}
    ${disclosure(task.id, 'spec:meta', '任务标识与目录', `
      <dl class="run-facts task-facts">
        <div><dt>cwd</dt><dd class="mono truncate" title="${esc(task.cwd)}">${esc(task.cwd)}</dd></div>
        <div><dt>任务工作树</dt><dd class="mono truncate" title="${esc(worktree)}">${esc(worktree)}</dd></div>
        <div><dt>Task ID</dt><dd class="row mono"><span class="truncate" title="${taskId}">${taskId}</span> <button class="link-btn shrink-0" data-copy-task-id="${taskId}" aria-label="复制 Task ID">复制</button></dd></div>
        <div><dt>来源会话 ID</dt><dd class="mono truncate" title="${esc(task.conversationId || '-')}">${esc(task.conversationId || '-')}</dd></div>
        <div><dt>Codex 会话 ID</dt><dd class="mono truncate" title="${esc(task.codexSessionId || '-')}">${esc(task.codexSessionId || '-')}</dd></div>
        ${usage ? `<div><dt>累计用量</dt><dd class="tabular">${esc(formatUsageInline(usage))}</dd></div>` : ''}
      </dl>
      ${unassignedLogs ? renderExecutionLog(task.id, { id: 'legacy-unassigned', kind: 'run', text: unassignedLogs, timestamp: task.createdAt }, '无法关联轮次的旧日志') : ''}
    `, 'prompt-meta-disclosure')}
  </section>`;

  html += renderRunTimeline(task, events, sessionRuns);

  if (task.status === 'queued') {
    html += `<div class="banner row-between"><span class="row"><span class="dot dot-info"></span>排队中，槽位释放后自动启动</span>
      <button class="link-btn shrink-0" data-cancel-task="${taskId}">取消排队</button></div>`;
  } else if (task.status === 'waiting_approval') {
    html += '<div class="banner banner-warn">草稿待确认。可调整参数后立即派发。</div>';
  }

  const delivery = task.desktopWake?.delivery;
  if (delivery) {
    const labels = {
      pending: '结果已就绪，等待桌面 Sidecar 回传。',
      unconfirmed: '桌面通知尚未确认。可在原会话按任务 ID 审查结果。',
      sent: '已发送通知，等待 AGY 读取。',
      read: 'AGY 已读取本轮任务结果。',
      failed: '桌面通知发送失败。可在原会话按任务 ID 审查结果。',
    };
    html += `<div class="delivery-note${delivery === 'failed' ? ' banner-danger' : ''}">${labels[delivery]} <span class="mono">${taskId}</span></div>`;
  }
  stream.innerHTML = `<div class="thread-inner">${html}</div>`;
  if (focus) stream.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
  if (openContext) {
    const popover = stream.querySelector<HTMLDetailsElement>(`[data-context="${CSS.escape(openContext)}"]`);
    if (popover) openContextPopover(popover);
  }
  syncCountdownTimer();
}
function renderComposer(): void {
  const task = getSelectedTask();
  if (!task) return;

  const tSelect = document.getElementById('composer-template-select') as HTMLSelectElement;
  const suites = getSuites();
  const locked = task.status === 'working' || task.status === 'queued';
  if (locked || uiState.editingDispatchId !== task.id) uiState.editingDispatchId = null;
  const editing = uiState.editingDispatchId === task.id;
  const editButton = document.getElementById('btn-edit-dispatch')!;
  editButton.classList.toggle('hidden', locked);
  editButton.setAttribute('aria-expanded', String(editing));
  editButton.textContent = editing ? '收起编辑' : task.startedAt ? '编辑并重新派发' : '编辑派单';
  document.getElementById('dispatch-editor')!.classList.toggle('hidden', !editing);
  tSelect.disabled = locked;
  tSelect.innerHTML =
    `<option value="">套用模板...</option>` +
    suites
      .map(
        (s) =>
          `<optgroup label="${esc(s.name)}">${s.templates
            .map(
              (t) =>
                `<option value="${esc(t.id)}" ${t.id === task.templateId ? 'selected' : ''}>${esc(t.name)}</option>`,
            )
            .join('')}</optgroup>`,
      )
      .join('');

  const mSelect = document.getElementById('composer-model-select') as HTMLSelectElement;
  const curModel = (task.model || '').trim();
  const configuredModels = Array.isArray(uiState.snapshot?.settings.modelOptions)
    ? uiState.snapshot.settings.modelOptions
    : [...MODEL_PRESETS];
  const modelChoices = Array.from(
    new Set([
      ...configuredModels,
      ...(uiState.snapshot?.settings.defaultModel ? [uiState.snapshot.settings.defaultModel] : []),
      ...(curModel ? [curModel] : []),
    ]),
  );
  mSelect.disabled = locked;
  mSelect.innerHTML =
    `<option value="" ${!curModel ? 'selected' : ''}>默认模型</option>` +
    modelChoices
      .map((m) => `<option value="${esc(m)}" ${m === curModel ? 'selected' : ''}>${esc(m)}</option>`)
      .join('') +
    `<option value="__manage__">管理模型列表...</option>`;

  const eSelect = document.getElementById('composer-effort-select') as HTMLSelectElement;
  const curEffort = normalizeReasoningEffort(task.reasoningEffort);
  eSelect.disabled = locked;
  eSelect.innerHTML = REASONING_EFFORT_OPTIONS.map(
    (opt) =>
      `<option value="${esc(opt.value)}" ${opt.value === curEffort ? 'selected' : ''}>${esc(opt.label)}</option>`,
  ).join('');

  const permBtn = document.getElementById('composer-perm-btn') as HTMLButtonElement;
  permBtn.disabled = locked;
  permBtn.textContent = task.sandbox === 'read-only' ? '只读沙箱' : '允许改文件';
  permBtn.classList.toggle('is-warn', task.sandbox === 'workspace-write');

  const ephBtn = document.getElementById('composer-ephemeral-btn') as HTMLButtonElement;
  ephBtn.disabled = locked;
  ephBtn.textContent = task.ephemeral ? '临时会话' : '保存历史';

  const ta = document.getElementById('composer-input') as HTMLTextAreaElement;
  const pending = uiState.draftEdits.get(task.id)?.prompt;
  const desired = pending ?? task.draftPrompt;
  if (ta.dataset.taskId !== task.id || (document.activeElement !== ta && ta.value !== desired)) {
    ta.dataset.taskId = task.id;
    ta.value = desired;
  }
  ta.placeholder = '填写完整任务指令。';

  const modelFlag = curModel ? ` -m ${curModel}` : '';
  const effortFlag = curEffort ? ` -c model_reasoning_effort=${curEffort}` : '';
  document.getElementById('composer-cli-hint')!.textContent =
    `codex exec --sandbox ${task.sandbox}${modelFlag}${effortFlag}${task.ephemeral ? ' --ephemeral' : ''} -C ${task.cwd}`;

  const guard = computeGuard(task, !task.startedAt || Boolean(task.worktree) ||
    Boolean(uiState.snapshot?.settings.worktreeMode && task.sandbox === 'workspace-write'));
  const guardEl = document.getElementById('composer-guard')!;
  const btn = document.getElementById('btn-primary-action') as HTMLButtonElement;
  const continueBtn = document.getElementById('btn-continue') as HTMLButtonElement;
  continueBtn.classList.toggle('hidden', locked || editing || !hasResumableSession(task));
  const continueGuard = continueBtn.classList.contains('hidden') ? guard : computeGuard(task);
  continueBtn.disabled = continueGuard.blocked && !continueGuard.canQueue;
  continueBtn.title = continueGuard.reason;
  const handoffBtn = document.getElementById('btn-handoff')!;
  const copyReviewBtn = document.getElementById('btn-copy-review')!;
  handoffBtn.classList.toggle('hidden', task.status !== 'done' || !uiState.canSendMessage);
  copyReviewBtn.classList.toggle('hidden', task.status !== 'done' || uiState.canSendMessage);

  if (task.status === 'working') {
    guardEl.classList.add('hidden');
    btn.disabled = false;
    btn.textContent = '中止';
    btn.className = 'btn-danger';
  } else if (task.status === 'queued') {
    guardEl.classList.add('hidden');
    btn.disabled = false;
    btn.textContent = '取消排队';
    btn.className = 'btn';
  } else if (guard.blocked && !guard.canQueue) {
    document.getElementById('composer-guard-text')!.textContent = guard.reason;
    guardEl.classList.remove('hidden');
    btn.disabled = true;
    btn.textContent = '已达上限';
    btn.className = 'btn';
  } else if (guard.blocked && guard.canQueue) {
    document.getElementById('composer-guard-text')!.textContent = `${guard.reason}（将自动排队）`;
    guardEl.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = '加入队列';
    btn.className = 'btn-primary';
  } else {
    guardEl.classList.add('hidden');
    btn.disabled = false;
    btn.textContent = task.startedAt ? '开启新会话并派发' : '立即派发';
    btn.className = 'btn-primary';
  }
  btn.classList.toggle('hidden', !!task.startedAt && !editing && !locked);
}

let lastInspectorFormHtml = '';

function renderDoctor(): void {
  const button = document.querySelector<HTMLButtonElement>('[data-run-doctor]');
  if (!button) return;
  button.disabled = uiState.doctorRunning;
  button.textContent = uiState.doctorRunning ? '诊断中…' : '一键诊断';
  const results = document.getElementById('doctor-results')!;
  const report = uiState.doctorReport;
  results.classList.toggle('hidden', !report);
  const status = {
    ok: { label: '通过', dot: 'dot-ok' },
    warn: { label: '警告', dot: 'dot-warn' },
    fail: { label: '失败', dot: 'dot-danger' },
  } as const;
  results.innerHTML = report?.checks.map(check => `<li class="doctor-check">
    <span class="dot ${status[check.status].dot}" aria-hidden="true"></span>
    <div>
      <div><strong>${esc(check.label)}</strong> <span class="setting-hint">· ${status[check.status].label}</span></div>
      <div>${esc(check.summary)}</div>
      ${check.detail ? `<div class="setting-hint doctor-detail">${esc(check.detail)}</div>` : ''}
      ${check.hint ? `<div class="setting-hint">${esc(check.hint)}</div>` : ''}
    </div>
  </li>`).join('') ?? '';
}

function renderUnifiedDiff(diff: string): string {
  if (!diff.trim()) return '<span class="diff-line">(binary or empty diff)</span>';
  return diff.replace(/\r?\n$/, '').split(/\r?\n/).map(line => {
    let cls = '';
    if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) cls = 'is-meta';
    else if (line.startsWith('@@')) cls = 'is-hunk';
    else if (line.startsWith('+') && !line.startsWith('+++')) cls = 'is-add';
    else if (line.startsWith('-') && !line.startsWith('---')) cls = 'is-del';
    return `<span class="diff-line ${cls}">${esc(line)}</span>`;
  }).join('\n');
}

function renderInspector(): void {
  const settingsOpen = !document.getElementById('settings-page')!.classList.contains('hidden');
  if (!settingsOpen && !uiState.inspectorOpen) return;
  const tab = settingsOpen ? 'settings' : uiState.inspectorTab;

  const body = document.getElementById('inspector-body')!;
  const task = getSelectedTask();
  const snap = uiState.snapshot;
  let formHtml: string;

  if (tab === 'diff') {
    formHtml = task?.files.length ? `
      <div class="row-between overview-sub">
        <span class="shrink-0">${task.files.length} 个改动文件</span>
        ${diffStats(task.files)}
        <span class="mono truncate" title="${esc(task.project)}">${esc(task.project)}</span>
      </div>
      ${task.files.map(f => `
        <details open class="diff-file">
          <summary>
            ${ico('chevron', 'ico-chev ico-xs')}
            <button class="diff-file-path mono truncate" data-open-file="${esc(f.absPath)}" title="${esc(f.path)}">${esc(f.path)}</button>
            ${diffStats([f])}
          </summary>
          <pre class="diff-code" tabindex="0">${renderUnifiedDiff(f.diff || '')}</pre>
        </details>
      `).join('')}
    ` : '<div class="empty-box">当前线程暂无文件变更</div>';
  } else if (tab === 'templates') {
    const suites = getSuites();
    const active = getActiveSuite();
    formHtml = `
      <div class="stack-sm">
        <div class="row-between">
          <span style="font-weight:600;font-size:12px">模板套装 (${suites.length})</span>
          <button class="link-btn row" data-toggle-new-suite="1">${ico('plus', 'ico-xs')}新建套装</button>
        </div>
        ${
          uiState.showNewSuite
            ? `<div class="editor-panel">
                <input id="new-suite-name" class="input" placeholder="套装名称" aria-label="套装名称" />
                <button class="btn-primary shrink-0" data-create-suite="1">创建</button>
              </div>`
            : ''
        }
        <div class="row wrap">
          ${suites
            .map(
              (s) => `
            <div class="suite-chip ${s.id === active?.id ? 'active' : ''}">
              <button class="truncate" title="${esc(s.name)}" data-select-suite="${esc(s.id)}" aria-pressed="${s.id === active?.id}">${esc(s.name)}</button>
              ${suites.length > 1 ? `<button class="row" data-delete-suite="${esc(s.id)}" aria-label="删除套装 ${esc(s.name)}">${ico('close', 'ico-xs')}</button>` : ''}
            </div>
          `,
            )
            .join('')}
        </div>
      </div>

      ${
        active
          ? `
        <div class="row-between">
          <span style="font-size:12px;color:var(--text-secondary)" class="truncate">${esc(active.name)}</span>
          <button class="btn shrink-0" data-open-tpl-editor="__new__">${ico('plus', 'ico-xs')}新建模板</button>
        </div>
        ${
          uiState.editingTemplateId
            ? (() => {
                const editing =
                  uiState.editingTemplateId === '__new__'
                    ? null
                    : active.templates.find((x) => x.id === uiState.editingTemplateId) ?? null;
                return `
                  <div class="editor-panel">
                      <input id="ed-tpl-name" class="input" placeholder="模板名称" value="${esc(editing?.name || '')}" />
                      <select id="ed-tpl-sandbox" class="select">
                        <option value="workspace-write" ${editing?.sandbox !== 'read-only' ? 'selected' : ''}>允许改文件 (workspace-write)</option>
                        <option value="read-only" ${editing?.sandbox === 'read-only' ? 'selected' : ''}>只读分析 (read-only)</option>
                      </select>
                      <div class="grid-2">
                        <select id="ed-tpl-model" class="select mono">
                          <option value="" ${!(editing?.model || '').trim() ? 'selected' : ''}>默认模型</option>
                          ${Array.from(
                            new Set([
                              ...(Array.isArray(snap?.settings.modelOptions)
                                ? snap.settings.modelOptions
                                : MODEL_PRESETS),
                              ...((editing?.model || '').trim() ? [(editing?.model || '').trim()] : []),
                            ]),
                          )
                            .map(
                              (m) =>
                                `<option value="${esc(m)}" ${m === (editing?.model || '').trim() ? 'selected' : ''}>${esc(m)}</option>`,
                            )
                            .join('')}
                        </select>
                        <select id="ed-tpl-effort" class="select mono">
                          ${REASONING_EFFORT_OPTIONS.map(
                            (opt) =>
                              `<option value="${esc(opt.value)}" ${opt.value === normalizeReasoningEffort(editing?.reasoningEffort) ? 'selected' : ''}>${esc(opt.label)}</option>`,
                          ).join('')}
                        </select>
                      </div>
                      <textarea id="ed-tpl-prompt" class="textarea" rows="4" placeholder="固定指令与约束...">${esc(editing?.prompt || '')}</textarea>
                      <input id="ed-tpl-verify" class="input mono" placeholder="默认验收命令（可选）" value="${esc(editing?.verifyCommand || '')}" />
                      <select id="ed-tpl-ephemeral" class="select">
                        <option value="" ${typeof editing?.ephemeral !== 'boolean' ? 'selected' : ''}>Codex 历史：跟随全局默认</option>
                        <option value="false" ${editing?.ephemeral === false ? 'selected' : ''}>保存 Codex 历史</option>
                        <option value="true" ${editing?.ephemeral === true ? 'selected' : ''}>不存 Codex 历史 (--ephemeral)</option>
                      </select>
                      <div class="row" style="justify-content:flex-end">
                        <button class="btn" data-close-tpl-editor="1">取消</button>
                        <button class="btn-primary" data-save-tpl="1">保存</button>
                      </div>
                  </div>
                `;
              })()
            : ''
        }
        <div class="stack-sm">
          ${
            active.templates.length === 0
              ? `<div class="empty-box">此套装暂无模板</div>`
              : active.templates
                  .map(
                    (t) => `
              <div class="tpl-item">
                  <div class="row-between">
                    <span style="font-weight:600;font-size:12px" class="truncate">${esc(t.name)}</span>
                    <div class="row shrink-0">
                      <button class="link-btn" data-apply-tpl="${esc(t.id)}">套用</button>
                      <button class="btn-ghost btn-sm" data-open-tpl-editor="${esc(t.id)}">编辑</button>
                      <button class="btn-ghost btn-sm" data-delete-tpl="${esc(t.id)}">删除</button>
                    </div>
                  </div>
                  <div class="tpl-prompt-preview">${esc(t.prompt)}</div>
                  ${t.model || t.reasoningEffort ? `<div class="mono truncate setting-hint">${esc([t.model || '默认模型', t.reasoningEffort || '默认思考'].join(' · '))}</div>` : ''}
                  ${t.verifyCommand ? `<div class="mono truncate setting-hint" title="${esc(t.verifyCommand)}">验收 ${esc(t.verifyCommand)}</div>` : ''}
              </div>
            `,
                  )
                  .join('')
          }
        </div>
      `
          : ''
      }
    `;
  } else {
    const s = snap?.settings;
    const bin = snap?.codexBinary;
    const hourly = snap?.hourlyCounter;
    if (!s || !bin || !hourly) {
      lastInspectorFormHtml = '';
      body.innerHTML = `<div class="empty-box">正在加载设置...</div>`;
      return;
    }

    const switchButton = (action: string, label: string, checked: boolean) =>
      `<button class="switch-btn" role="switch" aria-label="${label}" aria-checked="${checked}" data-${action}="1"></button>`;
    const loopMode = s.delegationLoopMode ?? 'strict';
    const modelOptions = Array.isArray(s.modelOptions) ? s.modelOptions : MODEL_PRESETS;
    const conversationIdleMinutes = Number.isInteger(s.conversationSessionIdleMinutes)
      ? s.conversationSessionIdleMinutes
      : DEFAULT_SETTINGS.conversationSessionIdleMinutes;
    const conversationIdleOptions = [...new Set([0, 15, 30, 60, 120, conversationIdleMinutes])];
    const conversationContextLimit = Number.isInteger(s.conversationSessionContextLimitPercent)
      ? s.conversationSessionContextLimitPercent
      : DEFAULT_SETTINGS.conversationSessionContextLimitPercent;
    const conversationContextOptions = [...new Set([0, 60, 70, 75, 80, 85, 90, conversationContextLimit])].sort((a, b) => a - b);
    formHtml = `
      <div class="settings-container">
        <section class="settings-group" aria-labelledby="settings-orchestration">
          <h2 id="settings-orchestration" class="settings-group-title">编排与闭环</h2>
          <div class="settings-panel">
            <div class="setting-row-stack">
              <div>
                <div class="setting-label">委派审核闭环模式</div>
                <div class="setting-hint">仅影响使用本插件的会话</div>
              </div>
              <div class="choice-grid-3" role="group" aria-label="委派审核闭环模式">
                ${[
                  ['strict', '严格闭环', '拦截改源码并回派 Codex'],
                  ['advisory', '软引导', '仅提供工具协议提示'],
                  ['off', '关闭', '仅使用工具'],
                ].map(([mode, title, hint]) => `
                  <button class="choice-card ${loopMode === mode ? 'selected' : ''}" data-set-loop-mode="${mode}" aria-pressed="${loopMode === mode}">
                    <span class="choice-card-title">${title}</span><span class="choice-card-desc">${hint}</span>
                  </button>`).join('')}
              </div>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">返工自动续跑原会话</div><div class="setting-hint">原会话不可用时启动新会话</div></div>
              ${switchButton('toggle-autoresume', '返工自动续跑原会话', s.autoResumeRework !== false)}
            </div>
            <div class="setting-row">
              <div><div class="setting-label">同对话复用 Codex 会话</div><div class="setting-hint">默认关闭。同一 AGY 对话中同目录、同权限、同角色且同模型的任务串行续跑 Codex 会话。同时开启「独立工作树」时，匹配的写任务在同一工作树中串行续跑。新写任务可传 resume_session=false，单次新开独立工作树与会话。</div></div>
              ${switchButton('toggle-conv-reuse', '同对话复用 Codex 会话', Boolean(s.conversationSessionReuse))}
            </div>
            <div class="setting-row">
              <div><label class="setting-label" for="set-conv-idle-min">会话空闲换新阈值</label><div class="setting-hint">距上次任务完成超过该空闲时间后自动开启全新 Codex 会话，避免续跑已过热缓存期的长上下文</div></div>
              <select id="set-conv-idle-min" class="select mono">
                ${conversationIdleOptions.map((minutes) => `
                  <option value="${minutes}" ${minutes === conversationIdleMinutes ? 'selected' : ''}>${minutes === 0 ? '不限' : `${minutes} 分钟`}</option>
                `).join('')}
              </select>
            </div>
            <div class="setting-row">
              <div><label class="setting-label" for="set-conv-context-limit">会话上下文换新阈值</label><div class="setting-hint">上一轮同对话任务的上下文占用达到该比例后，下一个新任务开启全新 Codex 会话。开启独立工作树时，仍可复用同步后的干净工作树。同任务返工与继续执行不受影响。</div></div>
              <select id="set-conv-context-limit" class="select mono">
                ${conversationContextOptions.map((pct) => `
                  <option value="${pct}" ${pct === conversationContextLimit ? 'selected' : ''}>${pct === 0 ? '不限' : `${pct}%`}</option>
                `).join('')}
              </select>
            </div>
          </div>
        </section>

        <section class="settings-group" aria-labelledby="settings-guards">
          <h2 id="settings-guards" class="settings-group-title">并发与护栏</h2>
          <div class="settings-panel">
            <div class="setting-row">
              <div><div class="setting-label">最大同时运行 Codex 数</div><div class="setting-hint">跨项目全局生效（1–8）</div></div>
              <div class="stepper mono tabular" role="group" aria-label="最大同时运行 Codex 数">
                <button data-adj-concurrent="-1" aria-label="减少并发数" ${s.maxConcurrent <= 1 ? 'disabled' : ''}>${ico('minus', 'ico-sm')}</button>
                <span>${s.maxConcurrent}</span>
                <button data-adj-concurrent="1" aria-label="增加并发数" ${s.maxConcurrent >= 8 ? 'disabled' : ''}>${ico('plus', 'ico-sm')}</button>
              </div>
            </div>
            <div class="setting-row-stack">
              <div class="setting-label">超出并发上限时</div>
              <div class="choice-grid-2" role="group" aria-label="超出并发上限时">
                ${[
                  ['queue', '本地排队', '槽位释放后按顺序执行'],
                  ['block', '严格阻止', '超限时拒绝派发'],
                ].map(([policy, title, hint]) => `
                  <button class="choice-card ${s.overflowPolicy === policy ? 'selected' : ''}" data-set-policy="${policy}" aria-pressed="${s.overflowPolicy === policy}">
                    <span class="choice-card-title">${title}</span><span class="choice-card-desc">${hint}</span>
                  </button>`).join('')}
              </div>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">同目录写保护锁</div><div class="setting-hint">禁止同仓库并发改文件</div></div>
              ${switchButton('toggle-wslock', '同目录写保护锁', s.workspaceWriteLock)}
            </div>
            <div class="setting-row">
              <div><div class="setting-label">独立工作树</div><div class="setting-hint">写任务在项目的 .worktree 目录中执行，验收后合入目标分支。失败保留工作树，Bridge 不自动安装依赖。同时开启「同对话复用 Codex 会话」时，同对话匹配的写任务复用同一工作树。空闲超时或关闭任一开关后清理干净的空闲工作树，不同对话仍可并发隔离。</div></div>
              ${switchButton('toggle-worktree', '独立工作树', s.worktreeMode)}
            </div>
            <div class="setting-row">
              <label class="setting-label" for="set-timeout-min">单次超时上限</label>
              <select id="set-timeout-min" class="select setting-select">
                ${[...new Set([0, 10, 30, 60, 120, 240, s.timeoutMinutes])].sort((a, b) => a - b).map(min =>
                  `<option value="${min}" ${s.timeoutMinutes === min ? 'selected' : ''}>${min === 0 ? '不限（推荐 /goal）' : min >= 60 && min % 60 === 0 ? `${min / 60} 小时` : `${min} 分钟`}</option>`,
                ).join('')}
              </select>
            </div>
            <div class="setting-row">
              <span class="setting-label">本小时本地派发计数</span>
              <div class="row"><span class="mono tabular" id="settings-hourly-count"></span><button class="link-btn" data-reset-hourly="1">重置</button></div>
            </div>
            <div class="setting-row">
              <label class="setting-label" for="set-hourly-cap">每小时软上限</label>
              <select id="set-hourly-cap" class="select setting-select">
                ${[...new Set([0, 20, 50, 100, 200, s.hourlyCap])].sort((a, b) => a - b).map(cap =>
                  `<option value="${cap}" ${s.hourlyCap === cap ? 'selected' : ''}>${cap === 0 ? '不限' : `${cap} 次/时`}</option>`,
                ).join('')}
              </select>
            </div>
          </div>
        </section>

        <section class="settings-group" aria-labelledby="settings-defaults">
          <h2 id="settings-defaults" class="settings-group-title">默认执行与模型</h2>
          <div class="settings-panel">
            <div class="setting-row">
              <div><label class="setting-label" for="set-default-sandbox">默认执行权限</label><div class="setting-hint">Antigravity 未指定沙箱时使用</div></div>
              <select id="set-default-sandbox" class="select setting-select">
                <option value="workspace-write" ${s.defaultSandbox !== 'read-only' ? 'selected' : ''}>允许改文件</option>
                <option value="read-only" ${s.defaultSandbox === 'read-only' ? 'selected' : ''}>只读分析</option>
              </select>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">允许自动执行验收命令</div><div class="setting-hint">Codex 完成后在宿主机运行验收命令</div></div>
              ${switchButton('toggle-autoverify', '允许自动执行验收命令', s.allowAutoVerify)}
            </div>
            <div class="setting-row">
              <div><div class="setting-label">默认临时会话</div><div class="setting-hint">临时会话不会写入 Codex Desktop 历史</div></div>
              ${switchButton('toggle-ephemeral-def', '默认临时会话', s.defaultEphemeral)}
            </div>
            <div class="setting-row-stack">
              <div class="row-between"><span class="setting-label">可用模型列表</span><button class="link-btn" data-reset-models="1">恢复默认</button></div>
              <div class="row wrap">
                ${modelOptions.map(m => `<span class="model-tag mono">
                  <span class="truncate" title="${esc(m)}">${esc(m)}</span>
                  <button data-remove-model="${esc(m)}" aria-label="移除模型 ${esc(m)}">${ico('close', 'ico-xs')}</button>
                </span>`).join('') || '<span class="setting-hint">暂无可选模型</span>'}
              </div>
              <div class="row">
                <input id="set-add-model" class="input mono" placeholder="添加模型名" aria-label="模型名" />
                <button class="btn shrink-0" data-add-model="1">添加</button>
              </div>
              <div class="role-defaults-grid">
                ${(['execute', 'review'] as const).map(role => {
                  const model = (role === 'review' ? s.reviewDefaultModel : s.defaultModel) || '';
                  const effort = role === 'review' ? s.reviewDefaultReasoningEffort : s.defaultReasoningEffort;
                  return `<div class="role-default-box" role="group" aria-labelledby="set-${role}-heading">
                    <div id="set-${role}-heading" class="role-default-title">${role === 'review' ? '审核 CLI 默认' : '执行 CLI 默认'}</div>
                    <div class="row-between wrap">
                      <label for="set-${role}-model">默认模型</label>
                      <select id="set-${role}-model" class="select mono setting-select">
                        <option value="">跟随 config.toml</option>
                        ${[...new Set([...modelOptions, ...(model ? [model] : [])])].map(m =>
                          `<option value="${esc(m)}" ${m === model ? 'selected' : ''}>${esc(m)}</option>`,
                        ).join('')}
                      </select>
                    </div>
                    <div class="row-between wrap">
                      <label for="set-${role}-effort">默认思考强度</label>
                      <select id="set-${role}-effort" class="select mono setting-select">
                        ${REASONING_EFFORT_OPTIONS.map(opt =>
                          `<option value="${esc(opt.value)}" ${opt.value === normalizeReasoningEffort(effort) ? 'selected' : ''}>${esc(opt.value ? opt.label : '跟随 config.toml')}</option>`,
                        ).join('')}
                      </select>
                    </div>
                  </div>`;
                }).join('')}
              </div>
            </div>
          </div>
        </section>

        <section class="settings-group" aria-labelledby="settings-cli">
          <h2 id="settings-cli" class="settings-group-title">本地 Codex CLI</h2>
          <div class="settings-panel">
            <div class="setting-row">
              <div class="stack-sm min-w-0">
                <span class="row"><span class="dot ${bin.found ? 'dot-ok' : 'dot-danger'}"></span>${bin.found ? `已就绪 · ${esc(bin.version || 'codex')} (${esc(bin.source)})` : '未检测到本地 Codex CLI'}</span>
                ${bin.path ? `<code class="mono truncate setting-hint" title="${esc(bin.path)}">${esc(bin.path)}</code>` : ''}
              </div>
              <div class="row shrink-0">
                <button class="link-btn shrink-0" data-detect-codex="1">重新探测</button>
                <button class="btn-ghost btn-sm shrink-0" data-run-doctor="1" aria-controls="doctor-results">一键诊断</button>
              </div>
            </div>
            <ul id="doctor-results" class="doctor-results hidden" aria-label="诊断结果" aria-live="polite"></ul>
            <div class="setting-row-stack">
              <label class="setting-label" for="set-codex-path">可执行文件路径</label>
              <div class="row">
                <input id="set-codex-path" class="input mono" placeholder="留空自动探测，或输入绝对路径" value="${esc(s.codexPath)}" />
                <button class="btn shrink-0" data-save-codex-path="1">保存</button>
              </div>
            </div>
            <div class="setting-row">
              <div>
                <div class="setting-label">自动扫描本机 Codex 额度</div>
                <div class="setting-hint">默认关闭。关闭时仅跟随 Bridge 派发任务读取该次会话额度，或由你手动点击刷新；开启后会在启动与面板刷新时自动只读扫描本机 CODEX_HOME 下的 sessions 目录（默认 ~/.codex/sessions，含 Codex Desktop / CLI，15 秒节流）</div>
              </div>
              <div class="row shrink-0">
                <button class="link-btn shrink-0" data-refresh-quota="1">手动刷新</button>
                ${switchButton('toggle-observe-quota', '自动扫描本机 Codex 额度', Boolean(s.observeLocalQuota))}
              </div>
            </div>
          </div>
        </section>
      </div>
    `;
  }
  // Replacing identical form markup discards live values, selection and IME composition.
  if (formHtml !== lastInspectorFormHtml) {
    body.innerHTML = formHtml;
    lastInspectorFormHtml = formHtml;
    renderDoctor();
  }
  const count = document.getElementById('settings-hourly-count');
  if (count && snap) count.textContent = `${snap.hourlyCounter.count}/${snap.settings.hourlyCap || '不限'}`;
}

// ==================== EVENT WIRING ====================
function discardDraftEdit(taskId: string): void {
  const edit = uiState.draftEdits.get(taskId);
  if (!edit) return;
  clearTimeout(edit.timer);
  uiState.draftEdits.delete(taskId);
}

async function openWorkspaceFile(absPath: string): Promise<void> {
  const normalized = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(absPath) ? absPath.replace(/\\/g, '/') : absPath;
  const encoded = normalized.split('/').map((part, index) =>
    index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part),
  ).join('/');
  const uri = encoded.startsWith('//') ? `file:${encoded}`
    : encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
  try {
    await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      } as unknown as Parameters<typeof app.request>[0],
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
  } catch {
    showToast(`文件路径: ${absPath}`);
  }
}

function openTaskFormDialog(opts: {
  heading: string;
  submitLabel: string;
  title?: string;
  cwd?: string;
  verifyCommand?: string;
}): Promise<{ title: string; cwd: string; verifyCommand: string } | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'form-dialog';
    dialog.innerHTML = `
      <div class="stack">
        <div style="font-weight:600;font-size:13px">${esc(opts.heading)}</div>
        <div>
          <label>任务标题</label>
          <input class="input" data-f-title="1" placeholder="例如：补齐边界单测" value="${esc(opts.title ?? '')}" />
        </div>
        <div>
          <label>项目绝对路径 (cwd)</label>
          <input class="input mono" data-f-cwd="1" placeholder="例如 E:\\codespace\\my-app" value="${esc(opts.cwd ?? '')}" />
        </div>
        <div>
          <label>验收命令（可选，Codex 完成后在宿主机自动运行）</label>
          <input class="input mono" data-f-verify="1" placeholder="例如 npm test" value="${esc(opts.verifyCommand ?? '')}" />
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:4px">
          <button type="button" class="btn" data-f-cancel="1">取消</button>
          <button type="button" class="btn-primary" data-f-submit="1">${esc(opts.submitLabel)}</button>
        </div>
      </div>
    `;
    const cleanup = (value: { title: string; cwd: string; verifyCommand: string } | null) => {
      dialog.remove();
      resolve(value);
    };
    const submit = () => {
      const cwdVal = (dialog.querySelector('[data-f-cwd]') as HTMLInputElement).value.trim();
      if (!cwdVal) {
        showToast('请填写项目绝对路径');
        return;
      }
      const titleVal = (dialog.querySelector('[data-f-title]') as HTMLInputElement).value.trim();
      const verifyVal = (dialog.querySelector('[data-f-verify]') as HTMLInputElement).value.trim();
      dialog.close('ok');
      cleanup({ title: titleVal, cwd: cwdVal, verifyCommand: verifyVal });
    };
    dialog.querySelector('[data-f-cancel]')!.addEventListener('click', () => {
      dialog.close('cancel');
      cleanup(null);
    });
    dialog.querySelector('[data-f-submit]')!.addEventListener('click', submit);
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      dialog.close('cancel');
      cleanup(null);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

function wireEvents(): void {
  document.getElementById('settings-back')!.addEventListener('click', leaveSettings);
  document.getElementById('drawer-backdrop')!.addEventListener('click', closeOverlays);
  document.getElementById('btn-toggle-left')!.addEventListener('click', toggleLeft);
  document.getElementById('btn-close-left')!.addEventListener('click', toggleLeft);
  document.getElementById('btn-close-right')!.addEventListener('click', () => {
    uiState.inspectorOpen = false;
    applyPaneClasses();
    renderTopButtons();
  });

  document.getElementById('btn-refresh')!.addEventListener('click', async () => {
    await callAppTool('app_get_state', {});
    showToast('已同步最新状态');
  });

  document.getElementById('app-shell')!.addEventListener('click', async (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>('button');
    if (button?.matches('#btn-overview, [data-overview-all], [data-overview-project]')) {
      uiState.selectedTaskId = null;
      uiState.overviewProjectCwd = button.dataset.overviewProject ?? null;
      uiState.pendingFocusTaskId = null;
      if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
      renderAll();
      document.getElementById('stage-title')!.focus({ preventScroll: true });
      document.getElementById('timeline-stream')!.scrollTop = 0;
      return;
    }
    if (!button?.hasAttribute('data-refresh-quota')) return;
    const res = await callAppTool('app_refresh_quota', {});
    if (!res) return;
    showToast(res.snapshot?.codexRateLimits ? '已更新本机 Codex 额度' : '未在本地会话日志中发现额度记录');
  });

  const cancelConversation = document.getElementById('btn-cancel-conversation') as HTMLButtonElement;
  cancelConversation.addEventListener('click', async () => {
    const conversationId = uiState.currentConversationId;
    if (!conversationId || !countConversationTasks() || cancelConversation.disabled) return;
    cancelConversation.disabled = true;
    try {
      const result = await callAppTool('app_cancel_conversation', { conversation_id: conversationId }, true);
      if (result?.dispatch) showToast(result.dispatch.message);
    } finally {
      cancelConversation.disabled = false;
    }
  });

  document.getElementById('slot-pill-left')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('slot-pill-top')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('btn-left-settings')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('composer-guard-btn')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('toast-close')!.addEventListener('click', hideToast);

  document.getElementById('btn-ins-diff')!.addEventListener('click', () => openInspector('diff', true));
  document.getElementById('btn-ins-templates')!.addEventListener('click', () => openInspector('templates', true));
  document.getElementById('btn-ins-settings')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('ins-tab-diff')!.addEventListener('click', () => openInspector('diff'));
  document.getElementById('ins-tab-templates')!.addEventListener('click', () => openInspector('templates'));

  document.getElementById('search-input')!.addEventListener('input', (e) => {
    uiState.searchQuery = (e.target as HTMLInputElement).value;
    renderOrcaTree();
  });

  // Composer controls
  document.getElementById('composer-template-select')!.addEventListener('change', async (e) => {
    const tplId = (e.target as HTMLSelectElement).value;
    const task = getSelectedTask();
    if (!tplId || !task || task.status === 'working' || task.status === 'queued') return;
    const tpl = getSuites()
      .flatMap((s) => s.templates)
      .find((t) => t.id === tplId);
    if (!tpl) return;
    discardDraftEdit(task.id);
    await callAppTool('app_update_draft', {
      task_id: task.id,
      template_id: tpl.id,
      template_name: tpl.name,
      sandbox: tpl.sandbox,
      verify_command: tpl.verifyCommand,
      prompt: tpl.prompt,
      ...(typeof tpl.model === 'string' && tpl.model.trim() ? { model: tpl.model.trim() } : {}),
      ...(tpl.reasoningEffort ? { reasoning_effort: tpl.reasoningEffort } : {}),
      ...(typeof tpl.ephemeral === 'boolean' ? { ephemeral: tpl.ephemeral } : {}),
    });
    showToast(`已套用模板「${tpl.name}」`);
  });

  document.getElementById('composer-model-select')!.addEventListener('change', async (e) => {
    const sel = e.target as HTMLSelectElement;
    const task = getSelectedTask();
    if (!task || task.status === 'working' || task.status === 'queued') return;
    if (sel.value === '__manage__') {
      renderComposer();
      openInspector('settings');
      return;
    }
    const nextModel = sel.value.trim();
    const res = await callAppTool('app_update_draft', { task_id: task.id, model: nextModel });
    const updated = res?.snapshot?.tasks.find((t) => t.id === task.id);
    if (updated && (updated.model || '') !== nextModel) {
      showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
    }
  });

  document.getElementById('composer-effort-select')!.addEventListener('change', async (e) => {
    const task = getSelectedTask();
    if (!task || task.status === 'working' || task.status === 'queued') return;
    const nextEffort = normalizeReasoningEffort((e.target as HTMLSelectElement).value);
    const res = await callAppTool('app_update_draft', {
      task_id: task.id,
      reasoning_effort: nextEffort,
    });
    const updated = res?.snapshot?.tasks.find((t) => t.id === task.id);
    if (updated && normalizeReasoningEffort(updated.reasoningEffort) !== nextEffort) {
      showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
    }
  });

  document.getElementById('composer-perm-btn')!.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task || task.status === 'working' || task.status === 'queued') return;
    const next: SandboxMode = task.sandbox === 'read-only' ? 'workspace-write' : 'read-only';
    await callAppTool('app_update_draft', { task_id: task.id, sandbox: next });
  });

  document.getElementById('composer-ephemeral-btn')!.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task || task.status === 'working' || task.status === 'queued') return;
    await callAppTool('app_update_draft', { task_id: task.id, ephemeral: !task.ephemeral });
  });

  document.getElementById('composer-input')!.addEventListener('input', (e) => {
    const task = getSelectedTask();
    if (!task || task.status === 'working' || task.status === 'queued') return;
    const val = (e.target as HTMLTextAreaElement).value;
    task.draftPrompt = val;
    clearTimeout(uiState.draftEdits.get(task.id)?.timer);
    const timer = setTimeout(async () => {
      const latest = getTasks().find(candidate => candidate.id === task.id);
      if (!latest || latest.status === 'working' || latest.status === 'queued') {
        discardDraftEdit(task.id);
        return;
      }
      const result = await callAppTool('app_update_draft', { task_id: task.id, prompt: val }, true);
      if (uiState.draftEdits.get(task.id)?.timer === timer && result) discardDraftEdit(task.id);
    }, 500);
    uiState.draftEdits.set(task.id, { prompt: val, timer });
  });

  async function runPanelAction(continueOnly: boolean) {
    const task = getSelectedTask();
    if (!task) return;
    if (task.status === 'working' || task.status === 'queued') {
      if (!continueOnly) await callAppTool('app_cancel_task', { task_id: task.id });
      return;
    }
    const prompt = (document.getElementById('composer-input') as HTMLTextAreaElement).value;
    if (!continueOnly && !prompt.trim()) {
      showToast('指令内容不能为空');
      return;
    }
    const approval = { approved_command: task.verifyCommand, approved_cwd: task.cwd };
    const allowAutoVerify = uiState.snapshot?.settings.allowAutoVerify !== false;
    if (task.verifyCommand && !allowAutoVerify) {
      const dialog = document.createElement('dialog');
      dialog.className = 'confirm-dialog';
      dialog.innerHTML =
        '<p>验收命令将在宿主机以当前用户权限运行，可修改沙箱外的文件。</p><pre></pre><div class="dialog-actions"><button type="button" class="btn" data-dialog-cancel="1" autofocus>取消</button><button type="button" class="btn-primary" data-dialog-approve="1">允许并派发</button></div>';
      dialog.querySelector('pre')!.textContent = task.cwd + '\n' + task.verifyCommand;
      dialog.querySelector('[data-dialog-cancel]')!.addEventListener('click', () => dialog.close('cancel'));
      dialog.querySelector('[data-dialog-approve]')!.addEventListener('click', () => dialog.close('approve'));
      document.body.append(dialog);
      const closed = new Promise<void>((resolve) =>
        dialog.addEventListener('close', () => resolve(), { once: true }),
      );
      dialog.showModal();
      await closed;
      const decision = dialog.returnValue;
      dialog.remove();
      if (decision !== 'approve' || getSelectedTask()?.id !== task.id) return;
    }
    if (continueOnly) {
      await callAppTool('app_dispatch_approved_task', { task_id: task.id, ...approval, continue_only: true });
      return;
    }
    const edit = uiState.draftEdits.get(task.id);
    clearTimeout(edit?.timer);
    const result = await callAppTool('app_dispatch_approved_task', { task_id: task.id, ...approval, draft_prompt: prompt });
    const saved = result?.snapshot?.tasks.some((updated) => updated.id === task.id && updated.draftPrompt === prompt);
    if (edit && edit === uiState.draftEdits.get(task.id) && saved) discardDraftEdit(task.id);
  }
  document.getElementById('btn-primary-action')!.addEventListener('click', () => runPanelAction(false));
  document.getElementById('btn-edit-dispatch')!.addEventListener('click', () => {
    const task = getSelectedTask();
    if (!task) return;
    uiState.editingDispatchId = uiState.editingDispatchId === task.id ? null : task.id;
    renderComposer();
    if (uiState.editingDispatchId) document.getElementById('composer-input')!.focus();
  });
  document.getElementById('btn-continue')!.addEventListener('click', () => runPanelAction(true));

  document.getElementById('btn-copy-review')!.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task) return;
    const text = `Codex Bridge 任务已完成（task_id: ${task.id}，项目：${task.project}，改动 ${task.files.length} 个文件）。请调用 get_codex_task 审查这次改动并告诉我结论。`;
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制审查指令，可粘贴到任意 Antigravity 对话');
    } catch {
      showToast(`请手动引用 task_id: ${task.id}`);
    }
  });

  document.getElementById('btn-handoff')!.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task) return;
    if (
      uiState.currentConversationId &&
      task.conversationId !== 'manual' &&
      task.conversationId !== uiState.currentConversationId
    ) {
      showToast(
        `防串台提醒：该任务来自「${task.conversationTitle} (#${task.conversationId.slice(-4)})」，请切回原会话再回传。`,
      );
      return;
    }
    try {
      await app.sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Codex Bridge 任务已完成（task_id: ${task.id}，项目：${task.project}，改动 ${task.files.length} 个文件）。请调用 get_codex_task 审查这次改动并告诉我结论。`,
          },
        ],
      });
      showToast('已发回当前 Antigravity 对话请求审查');
    } catch (err) {
      showToast(`无法发送消息: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Delegated click handlers for dynamic trees, stream, and inspector
  function handleTreeClick(e: Event) {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;
    if (target.dataset.selectTask) {
      uiState.selectedTaskId = target.dataset.selectTask;
      uiState.pendingFocusTaskId = null;
      if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
      renderAll();
      document.getElementById('timeline-stream')!.scrollTop = 0;
      document.getElementById('stage-title')!.focus({ preventScroll: true });
    } else if (target.dataset.toggleProj) {
      const p = target.dataset.toggleProj;
      if (uiState.collapsedProjects.has(p)) uiState.collapsedProjects.delete(p);
      else uiState.collapsedProjects.add(p);
      renderOrcaTree();
    }
  }
  document.getElementById('orca-tree')!.addEventListener('click', handleTreeClick);

  const timeline = document.getElementById('timeline-stream')!;
  const getOpenContext = () => timeline.querySelector<HTMLDetailsElement>('.context-popover[open]');
  document.addEventListener('click', e => {
    const target = e.target as Element;
    const open = getOpenContext();
    const trigger = target.closest('.context-trigger');
    if (trigger) {
      e.preventDefault();
      const popover = trigger.parentElement as HTMLDetailsElement;
      if (open) closeContextPopover(open);
      if (popover !== open) openContextPopover(popover);
    } else if (open && !open.contains(target)) {
      closeContextPopover(open);
    }
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const open = getOpenContext();
    if (!open) return;
    e.preventDefault();
    closeContextPopover(open);
    open.querySelector('summary')!.focus({ preventScroll: true });
  });
  const updateContextPosition = () => {
    const open = getOpenContext();
    if (!open) return;
    const trigger = open.querySelector('summary')!.getBoundingClientRect();
    const bounds = timeline.getBoundingClientRect();
    if (trigger.bottom <= bounds.top || trigger.top >= bounds.bottom) closeContextPopover(open);
    else positionContextPopover(open);
  };
  timeline.addEventListener('scroll', updateContextPosition);
  window.addEventListener('resize', updateContextPosition);
  timeline.addEventListener('toggle', (e) => {
    const details = e.target as HTMLDetailsElement;
    if (!details.isConnected) return;
    if (details.dataset.card) uiState.expandedCards.set(details.dataset.card, details.open);
    if (details.dataset.executionLog) {
      uiState.expandedLogs[details.dataset.executionLog] = details.open;
    }
  }, true);
  function toggleRound(button: HTMLButtonElement, open: boolean): void {
    uiState.expandedCards.set(button.dataset.toggleRound!, open);
    button.setAttribute('aria-expanded', String(open));
    document.getElementById(button.getAttribute('aria-controls')!)!.hidden = !open;
    button.closest('.run-step')?.querySelector<HTMLElement>(':scope > .round-preview')?.toggleAttribute('hidden', open);
  }
  const sessionPage = document.getElementById('session-page')!;
  const sessionBack = document.getElementById('session-back')!;
  const sessionReuse = document.getElementById('session-reuse-menu') as HTMLDetailsElement;
  const sessionRoundSelect = document.getElementById('session-round-select') as HTMLSelectElement;
  sessionBack.addEventListener('click', () => closeSessionPage());
  sessionRoundSelect.addEventListener('change', () => {
    if (activeSession) openTaskSession(activeSession.taskId, sessionRoundSelect.value);
  });
  sessionReuse.addEventListener('click', e => {
    const button = (e.target as Element).closest<HTMLButtonElement>('button[data-reuse-run]');
    if (button?.dataset.reuseTask && button.dataset.reuseRun) openTaskSession(button.dataset.reuseTask, button.dataset.reuseRun);
  });
  document.addEventListener('pointerdown', e => {
    if (sessionReuse.open && e.target instanceof Node && !sessionReuse.contains(e.target)) sessionReuse.open = false;
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented || sessionPage.classList.contains('hidden') ||
        document.querySelector('dialog[open], .context-popover[open]')) return;
    e.preventDefault();
    if (sessionReuse.open) {
      sessionReuse.open = false;
      sessionReuse.querySelector('summary')!.focus({ preventScroll: true });
      return;
    }
    closeSessionPage();
  });
  timeline.addEventListener('click', async (e) => {
    const target = (e.target as Element).closest<HTMLButtonElement>('button');
    if (!target) return;
    if (target.dataset.toggleRound) {
      toggleRound(target, target.getAttribute('aria-expanded') !== 'true');
      return;
    }
    if (target.dataset.toggleRounds) {
      for (const round of timeline.querySelectorAll<HTMLButtonElement>('[data-toggle-round]')) {
        toggleRound(round, target.dataset.toggleRounds === 'open');
      }
      return;
    }
    if (target.dataset.sessionRun) {
      e.preventDefault();
      const task = getSelectedTask();
      if (task) openTaskSession(task.id, target.dataset.sessionRun, target.id ? `#${CSS.escape(target.id)}` : undefined);
      return;
    }
    if (target.dataset.liveRun) {
      e.preventDefault();
      target.disabled = true;
      try {
        await callAppTool('app_open_live_terminal', { task_id: target.dataset.taskId, run_id: target.dataset.liveRun });
      } finally {
        target.disabled = false;
      }
      return;
    }
    if (target.dataset.selectTask) {
      handleTreeClick(e);
    } else if (target.dataset.openSettings) {
      openInspector('settings');
    } else if (target.dataset.togglePrompt) {
      const key = target.dataset.togglePrompt;
      const expanded = uiState.expandedCards.get(key) !== true;
      uiState.expandedCards.set(key, expanded);
      target.previousElementSibling?.classList.toggle('is-clamped', !expanded);
      target.setAttribute('aria-expanded', String(expanded));
      target.textContent = expanded ? '收起指令' : '展开指令';
    } else if (target.dataset.copyTaskId) {
      try {
        await navigator.clipboard.writeText(target.dataset.copyTaskId);
        showToast('已复制 Task ID');
      } catch {
        showToast('请选中 Task ID 手动复制');
      }
    } else if (target.dataset.openDiff) {
      openInspector('diff');
    } else if (target.dataset.cancelTask) {
      await callAppTool('app_cancel_task', { task_id: target.dataset.cancelTask });
    } else if (target.dataset.deleteTask) {
      await callAppTool('app_delete_task', { task_id: target.dataset.deleteTask });
    } else if (target.dataset.editMeta) {
      const task = getTasks().find((t) => t.id === target.dataset.editMeta);
      if (!task || task.status === 'working' || task.status === 'queued') return;
      const form = await openTaskFormDialog({
        heading: '编辑任务元信息',
        submitLabel: '保存',
        title: task.title,
        cwd: task.cwd,
        verifyCommand: task.verifyCommand,
      });
      if (!form) return;
      await callAppTool('app_update_draft', {
        task_id: task.id,
        title: form.title || task.title,
        cwd: form.cwd,
        verify_command: form.verifyCommand,
      });
      showToast('已更新任务信息');
    }
  });

  document.getElementById('inspector-body')!.addEventListener('click', async (e) => {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;

    if (target.dataset.openFile) {
      e.preventDefault();
      await openWorkspaceFile(target.dataset.openFile);
      return;
    }

    // Templates actions
    if (target.dataset.toggleNewSuite) {
      uiState.showNewSuite = !uiState.showNewSuite;
      renderInspector();
    } else if (target.dataset.createSuite) {
      const inp = document.getElementById('new-suite-name') as HTMLInputElement | null;
      const name = inp?.value.trim();
      if (!name) return;
      const next: TemplateSuite[] = [
        ...getSuites(),
        { id: `suite_${Date.now()}`, name, templates: [] },
      ];
      uiState.activeSuiteId = next[next.length - 1].id;
      uiState.showNewSuite = false;
      await callAppTool('app_save_suites', { suites: next });
    } else if (target.dataset.selectSuite) {
      uiState.activeSuiteId = target.dataset.selectSuite;
      uiState.editingTemplateId = null;
      renderInspector();
    } else if (target.dataset.deleteSuite) {
      const suites = getSuites().filter((s) => s.id !== target.dataset.deleteSuite);
      if (suites.length === 0) return;
      uiState.activeSuiteId = suites[0].id;
      await callAppTool('app_save_suites', { suites });
    } else if (target.dataset.openTplEditor) {
      uiState.editingTemplateId = target.dataset.openTplEditor;
      renderInspector();
    } else if (target.dataset.closeTplEditor) {
      uiState.editingTemplateId = null;
      renderInspector();
    } else if (target.dataset.saveTpl) {
      const name = (document.getElementById('ed-tpl-name') as HTMLInputElement)?.value.trim();
      const sandbox = (document.getElementById('ed-tpl-sandbox') as HTMLSelectElement)
        ?.value as SandboxMode;
      const model = (document.getElementById('ed-tpl-model') as HTMLSelectElement)?.value.trim() ?? '';
      const reasoningEffort: ReasoningEffort = normalizeReasoningEffort(
        (document.getElementById('ed-tpl-effort') as HTMLSelectElement)?.value,
      );
      const prompt = (document.getElementById('ed-tpl-prompt') as HTMLTextAreaElement)?.value.trim();
      const verifyCommand = (
        document.getElementById('ed-tpl-verify') as HTMLInputElement
      )?.value.trim();
      const ephRaw = (document.getElementById('ed-tpl-ephemeral') as HTMLSelectElement)?.value ?? '';
      const ephemeral = ephRaw === 'true' ? true : ephRaw === 'false' ? false : undefined;
      if (!name || !prompt) {
        showToast('模板名称和指令内容不能为空');
        return;
      }
      const suites = structuredClone(getSuites());
      const active = suites.find((s) => s.id === uiState.activeSuiteId);
      if (!active) return;
      if (uiState.editingTemplateId === '__new__') {
        active.templates.push({
          id: `tpl_${Date.now()}`,
          name,
          sandbox,
          model: model || undefined,
          reasoningEffort: reasoningEffort || undefined,
          ephemeral,
          prompt,
          verifyCommand,
        });
      } else {
        const idx = active.templates.findIndex((t) => t.id === uiState.editingTemplateId);
        if (idx >= 0) {
          active.templates[idx] = {
            ...active.templates[idx],
            name,
            sandbox,
            model: model || undefined,
            reasoningEffort: reasoningEffort || undefined,
            ephemeral,
            prompt,
            verifyCommand,
          };
        }
      }
      uiState.editingTemplateId = null;
      await callAppTool('app_save_suites', { suites });
      showToast(`已保存模板「${name}」`);
    } else if (target.dataset.deleteTpl) {
      const suites = structuredClone(getSuites());
      const active = suites.find((s) => s.id === uiState.activeSuiteId);
      if (!active) return;
      active.templates = active.templates.filter((t) => t.id !== target.dataset.deleteTpl);
      await callAppTool('app_save_suites', { suites });
    } else if (target.dataset.applyTpl) {
      const task = getSelectedTask();
      const tpl = getActiveSuite()?.templates.find((t) => t.id === target.dataset.applyTpl);
      if (!task || !tpl || task.status === 'working' || task.status === 'queued') return;
      discardDraftEdit(task.id);
      const res = await callAppTool('app_update_draft', {
        task_id: task.id,
        template_id: tpl.id,
        template_name: tpl.name,
        sandbox: tpl.sandbox,
        verify_command: tpl.verifyCommand,
        prompt: tpl.prompt,
        ...(typeof tpl.model === 'string' && tpl.model.trim() ? { model: tpl.model.trim() } : {}),
        ...(tpl.reasoningEffort ? { reasoning_effort: tpl.reasoningEffort } : {}),
        ...(typeof tpl.ephemeral === 'boolean' ? { ephemeral: tpl.ephemeral } : {}),
      });
      if (!res) return;
      if (uiState.viewportMode !== 'wide') uiState.inspectorOpen = false;
      renderAll();
      showToast(`已套用模板「${tpl.name}」`);
    }

    // Settings actions
    const curSettings = uiState.snapshot?.settings;
    if (!curSettings) return;
    if (target.dataset.adjConcurrent) {
      const delta = Number(target.dataset.adjConcurrent);
      const next = Math.max(1, Math.min(8, curSettings.maxConcurrent + delta));
      await callAppTool('app_save_settings', { settings: { maxConcurrent: next } as Partial<BridgeSettings> });
    } else if (target.dataset.setPolicy) {
      await callAppTool('app_save_settings', {
        settings: { overflowPolicy: target.dataset.setPolicy },
      });
    } else if (target.dataset.setLoopMode) {
      const nextMode = target.dataset.setLoopMode;
      const res = await callAppTool('app_save_settings', {
        settings: { delegationLoopMode: nextMode },
      });
      if (res && res.snapshot?.settings.delegationLoopMode !== nextMode) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    } else if (target.dataset.toggleAutoresume) {
      const nextResume = curSettings.autoResumeRework === false;
      const res = await callAppTool('app_save_settings', {
        settings: { autoResumeRework: nextResume },
      });
      if (res && res.snapshot?.settings.autoResumeRework !== nextResume) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    } else if (target.dataset.toggleConvReuse) {
      const nextReuse = !Boolean(curSettings.conversationSessionReuse);
      const res = await callAppTool('app_save_settings', {
        settings: { conversationSessionReuse: nextReuse },
      });
      if (!res) return;
      if (res.snapshot?.settings.conversationSessionReuse !== nextReuse) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      } else {
        showToast(nextReuse ? '已开启同对话会话复用' : '已关闭同对话会话复用');
      }
    } else if (target.dataset.toggleAutoverify) {
      await callAppTool('app_save_settings', {
        settings: { allowAutoVerify: !curSettings.allowAutoVerify },
      });
    } else if (target.dataset.toggleWslock) {
      await callAppTool('app_save_settings', {
        settings: { workspaceWriteLock: !curSettings.workspaceWriteLock },
      });
    } else if (target.dataset.toggleEphemeralDef) {
      await callAppTool('app_save_settings', {
        settings: { defaultEphemeral: !curSettings.defaultEphemeral },
      });
    } else if (target.dataset.toggleWorktree) {
      await callAppTool('app_save_settings', { settings: { worktreeMode: !curSettings.worktreeMode } });
    } else if (target.dataset.toggleObserveQuota) {
      const nextObserve = !Boolean(curSettings.observeLocalQuota);
      const res = await callAppTool('app_save_settings', {
        settings: { observeLocalQuota: nextObserve },
      });
      if (!res) return;
      if (res.snapshot?.settings.observeLocalQuota !== nextObserve) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      } else {
        showToast(nextObserve ? '已开启自动扫描本机 Codex 额度' : '已关闭自动扫描本机 Codex 额度');
      }
    } else if (target.dataset.resetHourly) {
      await callAppTool('app_reset_hourly', {});
      showToast('已重置本小时本地计数');
    } else if (target.dataset.detectCodex) {
      await callAppTool('app_detect_codex', {});
      showToast('已重新探测本地 Codex CLI');
    } else if (target.dataset.runDoctor) {
      if (uiState.doctorRunning) return;
      uiState.doctorRunning = true;
      renderDoctor();
      try {
        const result = await callAppTool('app_run_doctor', {});
        if (result?.report) uiState.doctorReport = result.report;
      } finally {
        uiState.doctorRunning = false;
        renderDoctor();
      }
    } else if (target.dataset.addModel) {
      const inp = document.getElementById('set-add-model') as HTMLInputElement | null;
      const val = inp?.value.trim() ?? '';
      if (!val) return;
      const curList = Array.isArray(curSettings.modelOptions)
        ? curSettings.modelOptions
        : [...MODEL_PRESETS];
      if (curList.includes(val)) {
        showToast(`模型「${val}」已在列表中`);
        return;
      }
      const nextList = [...curList, val];
      const res = await callAppTool('app_save_settings', {
        settings: { modelOptions: nextList },
      });
      if (res && !Array.isArray(res.snapshot?.settings.modelOptions)) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      } else {
        showToast(`已添加模型「${val}」`);
      }
    } else if (target.dataset.removeModel) {
      const targetModel = target.dataset.removeModel;
      const curList = Array.isArray(curSettings.modelOptions)
        ? curSettings.modelOptions
        : [...MODEL_PRESETS];
      const nextList = curList.filter((m) => m !== targetModel);
      const patch: Partial<BridgeSettings> = { modelOptions: nextList };
      if ((curSettings.defaultModel || '').trim() === targetModel) {
        patch.defaultModel = '';
      }
      if (curSettings.reviewDefaultModel === targetModel) patch.reviewDefaultModel = '';
      await callAppTool('app_save_settings', { settings: patch });
      showToast(`已移除模型「${targetModel}」`);
    } else if (target.dataset.resetModels) {
      await callAppTool('app_save_settings', {
        settings: { modelOptions: [...MODEL_PRESETS] },
      });
      showToast('已恢复默认模型列表');
    } else if (target.dataset.saveCodexPath) {
      const p = (document.getElementById('set-codex-path') as HTMLInputElement)?.value.trim() ?? '';
      await callAppTool('app_save_settings', { settings: { codexPath: p } });
      showToast('已保存 Codex 路径并重新探测');
    }
  });

  document.getElementById('inspector-body')!.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if (e.key === 'Enter' && target.id === 'set-add-model') {
      e.preventDefault();
      (document.querySelector('[data-add-model="1"]') as HTMLButtonElement | null)?.click();
    }
  });

  document.getElementById('inspector-body')!.addEventListener('change', async (e) => {
    const el = e.target as HTMLSelectElement;
    if (el.id === 'set-default-sandbox') {
      await callAppTool('app_save_settings', {
        settings: { defaultSandbox: el.value === 'read-only' ? 'read-only' : 'workspace-write' },
      });
    } else if (el.id === 'set-timeout-min') {
      await callAppTool('app_save_settings', {
        settings: { timeoutMinutes: Number(el.value) },
      });
    } else if (el.id === 'set-conv-idle-min') {
      const minutes = Number(el.value);
      const res = await callAppTool('app_save_settings', {
        settings: { conversationSessionIdleMinutes: minutes },
      });
      if (!res) return;
      showToast(res.snapshot?.settings.conversationSessionIdleMinutes === minutes
        ? '已保存会话空闲换新阈值'
        : '后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
    } else if (el.id === 'set-conv-context-limit') {
      const percent = Number(el.value);
      const res = await callAppTool('app_save_settings', {
        settings: { conversationSessionContextLimitPercent: percent },
      });
      if (!res) return;
      showToast(res.snapshot?.settings.conversationSessionContextLimitPercent === percent
        ? '已保存会话上下文换新阈值'
        : '后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
    } else if (el.id === 'set-hourly-cap') {
      await callAppTool('app_save_settings', {
        settings: { hourlyCap: Number(el.value) },
      });
    } else if (el.id === 'set-execute-model' || el.id === 'set-review-model') {
      const key = el.id === 'set-review-model' ? 'reviewDefaultModel' : 'defaultModel';
      const m = el.value.trim();
      const res = await callAppTool('app_save_settings', {
        settings: { [key]: m },
      });
      if (res && (res.snapshot?.settings[key] || '') !== m) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    } else if (el.id === 'set-execute-effort' || el.id === 'set-review-effort') {
      const key = el.id === 'set-review-effort' ? 'reviewDefaultReasoningEffort' : 'defaultReasoningEffort';
      const eff = normalizeReasoningEffort(el.value);
      const res = await callAppTool('app_save_settings', {
        settings: { [key]: eff },
      });
      if (res && normalizeReasoningEffort(res.snapshot?.settings[key]) !== eff) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    }
  });
}

// ==================== BOOTSTRAP ====================
async function init(): Promise<void> {
  // The SDK constructs protocol schemas during import. Disable their eval probe first.
  configureSdkValidation({ jitless: true });
  const { App: McpApp, applyDocumentTheme, applyHostStyleVariables } = await import('@modelcontextprotocol/ext-apps');
  app = new McpApp({ name: 'Codex Bridge', version: '0.1.0' }, {});
  app.ontoolresult = (result) => {
    const payload = (result?.structuredContent ?? null) as ToolStructuredPayload | null;
    if (payload) applyPayload(payload);
    void refreshPanelState(true);
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  wireEvents();

  const ro = new ResizeObserver(() => {
    const changed = syncViewport();
    renderTopButtons();
    if (changed) renderInspector();
  });
  ro.observe(document.getElementById('app-shell')!);
  syncViewport(true);
  renderAll();

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  uiState.canSendMessage = Boolean(caps?.message);

  document.addEventListener('visibilitychange', handlePanelVisibilityChange);
  window.addEventListener('focus', () => void refreshPanelState());

  if (!uiState.snapshot) {
    await refreshPanelState();
  } else {
    renderAll();
  }
}

void init();
