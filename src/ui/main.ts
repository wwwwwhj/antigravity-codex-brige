import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  BridgeSettings,
  BridgeSnapshot,
  BridgeTask,
  ReasoningEffort,
  SandboxMode,
  TaskEvent,
  TaskProgress,
  TaskStatus,
  TemplateSuite,
} from '../shared/types.ts';
import {
  MODEL_PRESETS,
  REASONING_EFFORT_OPTIONS,
  normalizeReasoningEffort,
} from '../shared/default-presets.ts';
import { timelineWithLogs } from './timeline-logs.ts';

interface ToolStructuredPayload {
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

const app = new App({ name: 'Codex Bridge', version: '0.1.0' }, {});

const uiState = {
  snapshot: null as BridgeSnapshot | null,
  taskVersions: undefined as Record<string, string> | undefined,
  selectedTaskId: null as string | null,
  pendingFocusTaskId: null as string | null,
  currentConversationId: null as string | null,
  currentConversationTitle: null as string | null,
  viewportMode: 'wide' as 'wide' | 'medium' | 'narrow',
  leftOpen: true,
  inspectorOpen: true,
  inspectorTab: 'settings' as 'diff' | 'templates' | 'settings',
  searchQuery: '',
  collapsedProjects: {} as Record<string, boolean>,
  expandedLogs: {} as Record<string, boolean>,
  expandedCards: new Map<string, boolean>(),
  activeSuiteId: '',
  showNewSuite: false,
  editingTemplateId: null as string | null,
  draftEdits: new Map<string, { prompt: string; timer: ReturnType<typeof setTimeout> }>(),
  pollTimer: null as ReturnType<typeof setTimeout> | null,
  pollInFlight: false,
  manualDraftModalCwd: null as string | null,
  canSendMessage: false,
};

const STATUS_META: Record<TaskStatus, { label: string; cn: string; dot: string; pill: string }> = {
  waiting_approval: { label: 'WAITING', cn: '待确认', dot: 'dot-warn', pill: 'pill-warn' },
  queued: { label: 'QUEUED', cn: '排队中', dot: 'dot-info', pill: 'pill-info' },
  working: { label: 'WORKING', cn: '执行中', dot: 'dot-info', pill: 'pill-solid-info' },
  done: { label: 'DONE', cn: '已完成', dot: 'dot-ok', pill: 'pill-ok' },
  failed: { label: 'FAILED', cn: '失败', dot: 'dot-danger', pill: 'pill-danger' },
  aborted: { label: 'ABORTED', cn: '已中止', dot: 'dot-muted', pill: '' },
};

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${s}s`;
}

function formatClock(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toTimeString().slice(0, 5);
  } catch {
    return '';
  }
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
  const tasks = getTasks();
  if (tasks.length === 0) return null;
  if (uiState.selectedTaskId) {
    const found = tasks.find((t) => t.id === uiState.selectedTaskId);
    if (found) return found;
  }
  uiState.selectedTaskId = tasks[0].id;
  return tasks[0];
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

function applyPanelDelta(base: BridgeSnapshot, delta: BridgeSnapshot, versions: Record<string, string>, progress: TaskProgress[]): void {
  const byId = new Map(base.tasks.map(task => [task.id, task]));
  for (const task of delta.tasks) byId.set(task.id, task);
  for (const item of progress) Object.assign(byId.get(item.id)!, item);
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
    const treeTimer = document.querySelector(`[data-elapsed-task="${CSS.escape(item.id)}"]`);
    if (treeTimer) treeTimer.textContent = elapsed;
    if (uiState.selectedTaskId === item.id) {
      document.getElementById('stage-timer')!.textContent = elapsed;
      const badge = document.getElementById('stage-process');
      if (badge) badge.innerHTML = renderProcessBadge(byId.get(item.id)!);
    }
  }
}

function applyPayload(payload: ToolStructuredPayload): void {
  if (payload.currentConversationId) {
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
  if (uiState.pollTimer) {
    clearTimeout(uiState.pollTimer);
    uiState.pollTimer = null;
  }
  const snap = uiState.snapshot;
  if (!snap) return;
  const hasActive = snap.runningCount > 0 || snap.queuedCount > 0;
  if (!hasActive) return;

  uiState.pollTimer = setTimeout(async () => {
    if (uiState.pollInFlight) return;
    uiState.pollInFlight = true;
    try {
      await callAppTool('app_get_state', { known_versions: uiState.taskVersions });
    } finally {
      uiState.pollInFlight = false;
      schedulePollingIfNeeded();
    }
  }, 1200);
}

// ==================== RESPONSIVE ORCA LAYOUT ====================
function syncViewport(isInitial = false): void {
  const shell = document.getElementById('app-shell');
  const w = shell?.clientWidth || window.innerWidth;
  const next: 'wide' | 'medium' | 'narrow' = w >= 1000 ? 'wide' : w >= 660 ? 'medium' : 'narrow';
  const changed = next !== uiState.viewportMode;
  uiState.viewportMode = next;

  if (isInitial || changed) {
    if (next === 'wide') {
      uiState.leftOpen = true;
      uiState.inspectorOpen = true;
    } else if (next === 'medium') {
      uiState.leftOpen = true;
      uiState.inspectorOpen = false;
    } else {
      uiState.leftOpen = false;
      uiState.inspectorOpen = false;
    }
  }
  applyPaneClasses();
}

function applyPaneClasses(): void {
  const left = document.getElementById('left-rail')!;
  const right = document.getElementById('right-inspector')!;
  const backdrop = document.getElementById('drawer-backdrop')!;
  const topSlot = document.getElementById('slot-pill-top')!;

  const leftOverlay = uiState.viewportMode === 'narrow';
  const rightOverlay = uiState.viewportMode !== 'wide';

  left.classList.toggle('hidden', !uiState.leftOpen);
  left.classList.toggle('is-overlay', leftOverlay && uiState.leftOpen);

  right.classList.toggle('hidden', !uiState.inspectorOpen);
  right.classList.toggle('is-overlay', rightOverlay && uiState.inspectorOpen);

  const anyOverlay = (leftOverlay && uiState.leftOpen) || (rightOverlay && uiState.inspectorOpen);
  backdrop.classList.toggle('hidden', !anyOverlay);

  topSlot.classList.toggle('hidden', uiState.leftOpen && !leftOverlay);
}

function closeOverlays(): void {
  if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
  if (uiState.viewportMode !== 'wide') uiState.inspectorOpen = false;
  applyPaneClasses();
  renderTopButtons();
}

function toggleLeft(): void {
  uiState.leftOpen = !uiState.leftOpen;
  if (uiState.leftOpen && uiState.viewportMode === 'narrow') uiState.inspectorOpen = false;
  applyPaneClasses();
  renderTopButtons();
}

function openInspector(tab: 'diff' | 'templates' | 'settings', toggleIfSame = false): void {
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
function computeGuard(task: BridgeTask): { blocked: boolean; canQueue: boolean; reason: string } {
  const snap = uiState.snapshot;
  if (!snap) return { blocked: false, canQueue: false, reason: '' };
  const { settings, hourlyCounter, tasks } = snap;

  if (!snap.codexBinary.found) {
    return {
      blocked: true,
      canQueue: false,
      reason: '未检测到本地 codex.exe，请在「预设」中指定路径。',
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
  if (settings.workspaceWriteLock && (task.sandbox === 'workspace-write' || Boolean(task.verifyCommand))) {
    const conflict = working.find(
      (w) =>
        w.id !== task.id &&
        (w.sandbox === 'workspace-write' || Boolean(w.verifyCommand)) &&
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
  applyPaneClasses();
  renderConcurrencyPills();
  renderTopButtons();
  renderOrcaTree();
  renderStage();
  renderComposer();
  renderInspector();
}

function renderConcurrencyPills(): void {
  const snap = uiState.snapshot;
  const run = snap?.runningCount ?? 0;
  const max = snap?.settings.maxConcurrent ?? 1;
  const activeCount = getTasks().filter((t) =>
    ['working', 'waiting_approval', 'queued'].includes(t.status),
  ).length;
  document.getElementById('left-active-count')!.textContent = String(activeCount);

  const pillLeft = document.getElementById('slot-pill-left')!;
  const pillTop = document.getElementById('slot-pill-top')!;
  pillLeft.textContent = `${run}/${max}`;
  pillTop.textContent = `槽位 ${run}/${max}`;

  const extraCls = run >= max ? 'pill-warn' : run > 0 ? 'pill-info' : 'pill-ok';
  pillLeft.className = `pill mono ${extraCls}`;
  const hideTop = uiState.leftOpen && uiState.viewportMode !== 'narrow';
  pillTop.className = `pill mono ${extraCls} ${hideTop ? 'hidden' : ''}`;
}

function renderTopButtons(): void {
  const task = getSelectedTask();
  (['diff', 'templates', 'settings'] as const).forEach((tab) => {
    const b = document.getElementById(`btn-ins-${tab}`)!;
    const active = uiState.inspectorOpen && uiState.inspectorTab === tab;
    b.style.borderColor = active ? 'var(--border-info)' : '';
    b.style.fontWeight = active ? '600' : '';
  });
  document.getElementById('btn-ins-diff')!.textContent =
    task && task.files.length > 0 ? `变更(${task.files.length})` : '变更';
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
    tree.innerHTML = `<div class="empty-box">暂无任务记录。<br/>在右侧配置预设后，直接让 Antigravity 编排长任务并自动派发给 Codex CLI。</div>`;
    return;
  }

  const byProject = new Map<string, { cwd: string; branches: Map<string, BridgeTask[]> }>();
  for (const t of filtered) {
    let proj = byProject.get(t.project);
    if (!proj) {
      proj = { cwd: t.cwd, branches: new Map() };
      byProject.set(t.project, proj);
    }
    const list = proj.branches.get(t.branch) ?? [];
    list.push(t);
    proj.branches.set(t.branch, list);
  }

  const parts: string[] = [];
  for (const [projName, data] of byProject.entries()) {
    const collapsed = !!uiState.collapsedProjects[projName];
    const total = Array.from(data.branches.values()).reduce((sum, arr) => sum + arr.length, 0);

    let branchesHtml = '';
    if (!collapsed) {
      const branchParts: string[] = [];
      for (const [branch, sessions] of data.branches.entries()) {
        const itemsHtml = sessions
          .map((t) => {
            const sel = t.id === uiState.selectedTaskId;
            const sm = STATUS_META[t.status];
            const isCur =
              uiState.currentConversationId && t.conversationId === uiState.currentConversationId;
            return `
              <button class="task-item ${sel ? 'selected' : ''}" data-select-task="${esc(t.id)}">
                <div class="row min-w-0">
                  <span class="dot ${sm.dot}"></span>
                  <span class="truncate" style="flex:1;font-size:12px;font-weight:500">${esc(t.title)}</span>
                  <span class="mono shrink-0" data-elapsed-task="${esc(t.id)}" style="font-size:11px;color:var(--text-secondary)">
                    ${t.status === 'working' ? formatDuration(t.elapsedMs) : sm.cn}
                  </span>
                </div>
                <div class="row-between" style="padding-left:13px;font-size:11px;color:var(--text-secondary)">
                  <span class="truncate">${esc(t.conversationTitle)}${isCur ? ' · 当前' : ''}</span>
                  <span class="mono shrink-0" style="opacity:0.75">#${esc(t.conversationId.slice(-4))}</span>
                </div>
              </button>
            `;
          })
          .join('');
        branchParts.push(`
          <div class="stack-sm">
            <div class="branch-label mono"><span>⎇</span><span class="truncate">${esc(branch)}</span></div>
            <div class="stack-sm">${itemsHtml}</div>
          </div>
        `);
      }
      branchesHtml = `<div class="branch-group">${branchParts.join('')}</div>`;
    }

    parts.push(`
      <div class="stack-sm">
        <div class="proj-header">
          <button class="row min-w-0" data-toggle-proj="${esc(projName)}" style="flex:1;text-align:left">
            <span class="mono" style="color:var(--text-secondary)">${collapsed ? '▸' : '▾'}</span>
            <span class="mono truncate">${esc(projName)}</span>
            <span class="mono" style="font-size:11px;color:var(--text-tertiary);font-weight:400">${total}</span>
          </button>
          <button class="btn-ghost" data-add-proj-cwd="${esc(data.cwd)}" title="在此项目新建草稿">+</button>
        </div>
        ${branchesHtml}
      </div>
    `);
  }

  tree.innerHTML = parts.join('');
}

function renderProcessBadge(task: BridgeTask): string {
  const proc = task.process;
  if (!proc || proc.phase === 'idle') return '';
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
    const cls = idleSec !== null && idleSec >= 60 ? 'pill-warn' : 'pill-info';
    return `<span class="pill mono ${cls}">${esc(pidLabel)} · ${esc(phaseMap[proc.phase] || proc.phase)}${esc(idleHint)}</span>`;
  }
  if (proc.phase === 'exited') {
    if (proc.cleanExit === true) {
      return `<span class="pill mono pill-ok">子进程正常退出 · ${esc(pidLabel)} · code ${proc.exitCode ?? 0}</span>`;
    }
    const detail = proc.exitSignal
      ? `signal ${proc.exitSignal}`
      : `code ${proc.exitCode ?? 'unknown'}`;
    return `<span class="pill mono pill-danger">子进程异常退出 · ${esc(pidLabel)} · ${esc(detail)}</span>`;
  }
  return '';
}

function renderExecutionLog(taskId: string, run?: TaskEvent, label = '执行日志'): string {
  if (!run?.text) return '';
  const key = `${taskId}:${run.id}`;
  return `
    <details class="execution-log" data-execution-log="${esc(key)}" ${uiState.expandedLogs[key] ? 'open' : ''}>
      <summary class="link-btn">${label}</summary>
      <pre class="code-box" tabindex="0">${esc(run.text)}</pre>
    </details>
  `;
}

function timelineCard(taskId: string, section: string, header: string, body: string, text = ''): string {
  const key = `${taskId}:${section}`;
  const open = uiState.expandedCards.get(key) ?? (text.length <= 480 && text.split('\n').length <= 8);
  return `<details class="card timeline-card" data-card="${esc(key)}" ${open ? 'open' : ''}>
    <summary class="card-head">${header}</summary>
    <div class="card-body">${body}</div>
  </details>`;
}

function renderRunRecord(taskId: string, run: TaskEvent, text: string, failed = false): string {
  return timelineCard(taskId, `run:${run.id}`, `
        <div class="row min-w-0">
          <span class="dot ${failed ? 'dot-danger' : 'dot-muted'}"></span>
          <span>${failed ? 'Codex CLI 执行失败' : 'Codex CLI 执行记录'}</span>
        </div>
        <span class="mono shrink-0">${formatClock(run.timestamp)}</span>
      `, `
        ${text ? `<div class="pre-block">${esc(text)}</div>` : ''}
        ${renderExecutionLog(taskId, run)}
      `, text);
}

function renderStage(): void {
  const task = getSelectedTask();
  const subbar = document.getElementById('stage-subbar')!;
  const stream = document.getElementById('timeline-stream')!;
  const focusedCard = document.activeElement?.matches('.timeline-card > summary')
    ? document.activeElement.parentElement?.dataset.card : undefined;
  // Read the live DOM before replacing it, including toggles made just before a poll.
  for (const card of stream.querySelectorAll<HTMLDetailsElement>('details[data-card]')) {
    uiState.expandedCards.set(card.dataset.card!, card.open);
  }
  const composerWrap = document.getElementById('composer-wrap')!;

  if (!task) {
    document.getElementById('stage-dot')!.className = 'dot dot-muted';
    document.getElementById('stage-title')!.textContent = 'Codex Bridge';
    subbar.classList.add('hidden');
    composerWrap.classList.add('hidden');

    const bin = uiState.snapshot?.codexBinary;
    const s = uiState.snapshot?.settings;
    stream.innerHTML = `
      <div class="empty-box" style="margin-top:24px">
        <div style="font-weight:600;color:var(--text-primary);margin-bottom:6px">Codex Bridge 无人自动编排已就绪</div>
        <div style="margin-bottom:8px">
          本机 Codex CLI：${
            bin?.found
              ? `<span style="color:var(--text-success)">${esc(bin.version || '已检测到')} (${esc(bin.source)})</span>`
              : `<span style="color:var(--text-warning)">未检测到，请点右上角「预设」配置路径</span>`
          }
        </div>
        ${
          s
            ? `<div class="mono" style="font-size:11px;color:var(--text-secondary);margin-bottom:10px">
                默认模型: ${esc(s.defaultModel || '跟随 config.toml')} · 思考: ${esc(s.defaultReasoningEffort || '默认')} · 权限: ${esc(s.defaultSandbox)} · 闭环: ${esc((s.delegationLoopMode ?? 'strict') === 'strict' ? '严格拦截' : s.delegationLoopMode === 'advisory' ? '软引导' : '关闭')} · 续跑: ${s.autoResumeRework !== false ? '开' : '关'} · 并发: ${s.maxConcurrent} (${s.overflowPolicy === 'queue' ? '自动排队' : '严格阻止'}) · 超时: ${s.timeoutMinutes === 0 ? '不限' : `${s.timeoutMinutes}m`}
              </div>`
            : ''
        }
        <div>Antigravity 通过 <span class="mono">dispatch_codex_task</span> 派发任务。启用桌面完成通知后，执行与验收结果会送回派发会话。</div>
      </div>
    `;
    return;
  }

  subbar.classList.remove('hidden');
  composerWrap.classList.remove('hidden');

  const sm = STATUS_META[task.status];
  const isCross = Boolean(
    uiState.currentConversationId &&
      task.conversationId !== 'manual' &&
      task.conversationId !== uiState.currentConversationId,
  );

  document.getElementById('stage-dot')!.className = `dot ${sm.dot}`;
  document.getElementById('stage-title')!.textContent = task.title;
  const pill = document.getElementById('stage-state-pill')!;
  pill.textContent = sm.label;
  pill.className = `pill mono ${sm.pill}`;
  document.getElementById('stage-conv-name')!.textContent =
    `${task.conversationTitle} (#${task.conversationId.slice(-4)})`;
  document.getElementById('stage-cross-badge')!.classList.toggle('hidden', !isCross);
  document.getElementById('stage-repo-branch')!.textContent = `${task.project} ⎇ ${task.branch}`;
  document.getElementById('stage-timer')!.textContent = formatDuration(task.elapsedMs);

  const { events, unassignedLogs } = timelineWithLogs(task);
  const liveRun = task.status === 'working'
    ? events.find(event => event.kind === 'run' && event.timestamp === task.startedAt)
    : undefined;
  const terminalButton = document.getElementById('btn-live-terminal')!;
  terminalButton.classList.toggle('hidden', !liveRun);
  terminalButton.dataset.runId = liveRun?.id ?? '';
  let html = timelineCard(task.id, 'spec', `
        <div class="row min-w-0">
          <span style="font-weight:600" class="shrink-0">派单规格</span>
          <span class="pill truncate">${esc(task.templateName || '自由指令')}</span>
        </div>
        <div class="row shrink-0">
          ${task.model ? `<span class="pill mono">${esc(task.model)}</span>` : ''}
          ${task.reasoningEffort ? `<span class="pill mono">${esc(task.reasoningEffort)}</span>` : ''}
          <span class="mono" style="font-size:11px;color:var(--text-secondary)">${esc(task.sandbox)}</span>
          ${task.status !== 'working' && task.status !== 'queued' ? `<button class="btn-ghost" data-edit-meta="${esc(task.id)}" title="编辑标题、工作目录与验收命令" style="font-size:11px">编辑</button>` : ''}
          ${task.status !== 'working' ? `<button class="btn-ghost" data-delete-task="${esc(task.id)}" title="删除任务" style="font-size:11px">删除</button>` : ''}
        </div>
      `, `
        <div class="row-between" style="flex-wrap:wrap">
          <div style="font-size:11px;color:var(--text-secondary)" class="mono truncate" title="${esc(task.cwd)}">
            cwd: ${esc(task.cwd)}
          </div>
          <span id="stage-process">${renderProcessBadge(task)}</span>
        </div>
        <pre class="pre-block">${esc(task.draftPrompt || '(请在下方输入固定指令)')}</pre>
        ${
          task.verifyCommand
            ? `<div class="row-between" style="padding-top:6px;border-top:1px solid var(--border-secondary);font-size:12px">
                <span style="color:var(--text-secondary)" class="shrink-0">验收命令</span>
                <code class="mono truncate">${esc(task.verifyCommand)}</code>
              </div>`
            : ''
        }
        ${unassignedLogs ? renderExecutionLog(
          task.id, { id: 'legacy-unassigned', kind: 'run', text: unassignedLogs, timestamp: task.createdAt },
          '无法关联轮次的旧日志',
        ) : ''}
      `, task.draftPrompt);

  let run: TaskEvent | undefined;
  let hasCurrentResult = false;
  for (const ev of events) {
    if (ev.kind === 'spec') continue;
    if (ev.kind === 'run' || ev.kind === 'followup') {
      if (run) html += renderRunRecord(task.id, run, '');
      run = ev.kind === 'run' ? ev : undefined;
      if (ev.kind === 'run') continue;
    }
    if (ev.kind === 'followup') {
      html += timelineCard(task.id, `event:${ev.id}`, `<span>历史返工</span><span class="mono">${formatClock(ev.timestamp)}</span>`,
        `<pre class="pre-block">${esc(ev.text)}</pre>`, ev.text);
    } else if (ev.kind === 'codex') {
      const isCurrent = !task.startedAt || (run ? run.timestamp === task.startedAt : ev.timestamp >= task.startedAt);
      hasCurrentResult ||= isCurrent;
      html += timelineCard(task.id, `event:${ev.id}`, `
            <div class="row">
              <span class="dot dot-ok"></span>
              <span style="font-weight:600">Codex CLI 完成</span>
            </div>
            <span class="mono truncate" style="font-size:11px;color:var(--text-secondary)" title="${esc(ev.sessionId || '')}">${esc(ev.sessionId || '')} · ${formatClock(ev.timestamp)}</span>
          `, `
            <pre class="pre-block">${esc(ev.text)}</pre>
            ${
              isCurrent && task.verifyResult
                ? `<div style="padding:6px 8px;border-radius:6px;background:var(--bg-primary);border:1px solid ${task.verifyResult.passed ? 'var(--border-success)' : 'var(--border-danger)'}" class="stack-sm">
                    <div class="row-between" style="font-size:12px">
                      <span style="font-weight:600;color:${task.verifyResult.passed ? 'var(--text-success)' : 'var(--text-danger)'}">${task.verifyResult.passed ? 'VERIFY PASS' : 'VERIFY FAIL'}</span>
                      <code class="mono truncate">${esc(task.verifyResult.command)}</code>
                    </div>
                    ${task.verifyResult.output ? `<pre class="code-box" style="border-top:none;padding:4px 0;max-height:110px">${esc(task.verifyResult.output)}</pre>` : ''}
                  </div>`
                : ''
            }
            ${
              isCurrent && task.files.length > 0
                ? `<div class="row-between" style="font-size:12px">
                    <span style="color:var(--text-secondary)">检测到 ${task.files.length} 个改动文件</span>
                    <button class="link-btn" data-open-diff="1">在右侧检视 Diff →</button>
                  </div>`
                : ''
            }
            ${run === liveRun ? '' : renderExecutionLog(task.id, run)}
          `, ev.text);
      run = undefined;
    } else if (run) {
      hasCurrentResult ||= run.timestamp === task.startedAt;
      html += renderRunRecord(task.id, run, ev.text, ev.kind === 'error');
      run = undefined;
    } else {
      html += timelineCard(task.id, `event:${ev.id}`,
        `<span class="row"><span class="dot ${ev.kind === 'error' ? 'dot-danger' : 'dot-muted'}"></span>${ev.kind === 'error' ? '执行错误' : '系统记录'}</span><span class="mono">${formatClock(ev.timestamp)}</span>`,
        `<pre class="pre-block">${esc(ev.text)}</pre>`, ev.text);
    }
  }

  if (task.status === 'working' && !hasCurrentResult) {
    html += timelineCard(task.id, `working:${task.startedAt}`, `
            <div class="row">
              <span class="dot dot-info"></span>
              <span style="font-weight:600;font-size:12px">本机官方 Codex CLI 执行中...</span>
            </div>
          `, `
          <span class="mono truncate" style="font-size:11px;color:var(--text-secondary)">会话 ${esc((run ? run.sessionId : task.codexSessionId) || 'starting')}</span>
          ${run === liveRun ? '' : renderExecutionLog(task.id, run)}
        `);
  } else if (run) {
    html += renderRunRecord(task.id, run, task.errorMessage || '', task.status === 'failed');
  }

  if (task.status === 'queued') {
    html += timelineCard(task.id, 'queued', `
          <div class="row min-w-0">
            <span class="dot dot-info"></span>
            <span class="truncate">排队中</span>
          </div>
          <button class="link-btn shrink-0" data-cancel-task="${esc(task.id)}">取消排队</button>
        `, '已进入本地等待队列，槽位释放后自动启动');
  } else if (task.status === 'waiting_approval') {
    html += `<div class="banner">草稿待派发：可直接微调参数并点击「立即派发」手动触发。Antigravity 自动编排任务会直接跳过此阶段运行。</div>`;
  }

  const delivery = task.desktopWake?.delivery;
  if (delivery) {
    const labels = {
      pending: '结果已就绪，等待桌面 Sidecar 回传。',
      unconfirmed: '桌面通知尚未确认。若原会话没有收到，可在该会话中按任务 ID 审查结果。',
      sent: '已向派发会话发送审查通知。',
      failed: '桌面通知发送失败。请在派发会话中按任务 ID 审查结果。',
    };
    html += `<div class="banner${delivery === 'failed' ? ' banner-danger' : ''}">${labels[delivery]} <span class="mono">${esc(task.id)}</span></div>`;
  }
  stream.innerHTML = html;
  if (focusedCard) {
    stream.querySelector<HTMLElement>(`[data-card="${CSS.escape(focusedCard)}"] > summary`)?.focus({ preventScroll: true });
  }
}

function renderComposer(): void {
  const task = getSelectedTask();
  if (!task) return;

  const tSelect = document.getElementById('composer-template-select') as HTMLSelectElement;
  const suites = getSuites();
  const locked = task.status === 'working' || task.status === 'queued';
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
  permBtn.style.borderColor =
    task.sandbox === 'workspace-write' ? 'var(--border-warning)' : 'var(--border-primary)';

  const ephBtn = document.getElementById('composer-ephemeral-btn') as HTMLButtonElement;
  ephBtn.disabled = locked;
  ephBtn.textContent = task.ephemeral ? '不存 Codex 历史' : '保存 Codex 历史';

  const ta = document.getElementById('composer-input') as HTMLTextAreaElement;
  const pending = uiState.draftEdits.get(task.id)?.prompt;
  const desired = pending ?? task.draftPrompt;
  if (ta.dataset.taskId !== task.id || (document.activeElement !== ta && ta.value !== desired)) {
    ta.dataset.taskId = task.id;
    ta.value = desired;
  }
  ta.placeholder = '填写完整任务指令；每次派发都启动新的 Codex 会话。';

  const modelFlag = curModel ? ` -m ${curModel}` : '';
  const effortFlag = curEffort ? ` -c model_reasoning_effort=${curEffort}` : '';
  document.getElementById('composer-cli-hint')!.textContent =
    `codex exec --sandbox ${task.sandbox}${modelFlag}${effortFlag}${task.ephemeral ? ' --ephemeral' : ''} -C ${task.cwd}`;

  const guard = computeGuard(task);
  const guardEl = document.getElementById('composer-guard')!;
  const btn = document.getElementById('btn-primary-action') as HTMLButtonElement;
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
    btn.textContent = task.startedAt ? '重新派发' : '立即派发';
    btn.className = 'btn-primary';
  }
}

let lastInspectorFormHtml = '';

function renderInspector(): void {
  if (!uiState.inspectorOpen) return;

  (['diff', 'templates', 'settings'] as const).forEach((t) => {
    document.getElementById(`ins-tab-${t}`)!.classList.toggle('active', uiState.inspectorTab === t);
  });

  const body = document.getElementById('inspector-body')!;
  const task = getSelectedTask();
  const snap = uiState.snapshot;
  let formHtml: string;

  if (uiState.inspectorTab === 'diff') {
    lastInspectorFormHtml = '';
    if (!task || task.files.length === 0) {
      body.innerHTML = `<div class="empty-box">当前线程暂无文件变更。<br/>派发允许改文件的任务完成后，这里将展示真实 <span class="mono">git diff</span>。</div>`;
      return;
    }
    body.innerHTML = `
      <div class="row-between" style="font-size:12px;color:var(--text-secondary)">
        <span>改动文件 (${task.files.length})</span>
        <span class="mono">${esc(task.project)}</span>
      </div>
      ${task.files
        .map(
          (f) => `
        <div class="card">
          <div class="card-head">
            <button class="link-btn mono truncate" data-open-file="${esc(f.absPath)}" title="在侧边栏打开源文件">${esc(f.path)}</button>
            <span class="mono shrink-0" style="font-size:11px">
              <span style="color:var(--text-success)">+${f.additions}</span>
              <span style="color:var(--text-danger);margin-left:4px">-${f.deletions}</span>
            </span>
          </div>
          <pre class="code-box">${esc(f.diff || '(binary or empty diff)')}</pre>
        </div>
      `,
        )
        .join('')}
    `;
    return;
  } else if (uiState.inspectorTab === 'templates') {
    const suites = getSuites();
    const active = getActiveSuite();
    formHtml = `
      <div class="stack-sm">
        <div class="row-between">
          <span style="font-weight:600;font-size:12px">模板套装 (${suites.length})</span>
          <button class="link-btn" data-toggle-new-suite="1">+ 新建套装</button>
        </div>
        ${
          uiState.showNewSuite
            ? `<div class="row">
                <input id="new-suite-name" class="input" placeholder="套装名称..." />
                <button class="btn-primary shrink-0" data-create-suite="1">创建</button>
              </div>`
            : ''
        }
        <div class="row" style="flex-wrap:wrap">
          ${suites
            .map(
              (s) => `
            <div class="pill ${s.id === active?.id ? 'pill-solid-info' : ''}" style="padding:2px 8px">
              <button data-select-suite="${esc(s.id)}" style="color:inherit">${esc(s.name)}</button>
              ${suites.length > 1 ? `<button data-delete-suite="${esc(s.id)}" style="color:inherit;opacity:0.75;margin-left:3px">×</button>` : ''}
            </div>
          `,
            )
            .join('')}
        </div>
      </div>

      <div class="divider"></div>

      ${
        active
          ? `
        <div class="row-between">
          <span style="font-size:12px;color:var(--text-secondary)" class="truncate">${esc(active.name)}</span>
          <button class="btn shrink-0" data-open-tpl-editor="__new__">+ 模板</button>
        </div>
        ${
          uiState.editingTemplateId
            ? (() => {
                const editing =
                  uiState.editingTemplateId === '__new__'
                    ? null
                    : active.templates.find((x) => x.id === uiState.editingTemplateId) ?? null;
                return `
                  <div class="card" style="border-color:var(--border-info)">
                    <div class="card-body">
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
              <div class="card">
                <div class="card-body" style="gap:4px">
                  <div class="row-between">
                    <span style="font-weight:600;font-size:12px" class="truncate">${esc(t.name)}</span>
                    <div class="row shrink-0">
                      <button class="link-btn" data-apply-tpl="${esc(t.id)}">套用</button>
                      <button class="btn-ghost" data-open-tpl-editor="${esc(t.id)}" style="font-size:11px">改</button>
                      <button class="btn-ghost" data-delete-tpl="${esc(t.id)}" style="font-size:11px;color:var(--text-danger)">删</button>
                    </div>
                  </div>
                  <div style="font-size:11px;color:var(--text-secondary)" class="truncate">${esc(t.prompt)}</div>
                  ${t.model || t.reasoningEffort ? `<div class="mono truncate" style="font-size:11px;color:var(--text-info)">${esc([t.model || '默认模型', t.reasoningEffort || '默认思考'].join(' · '))}</div>` : ''}
                  ${t.verifyCommand ? `<div class="mono truncate" style="font-size:11px;color:var(--text-tertiary)">验收: ${esc(t.verifyCommand)}</div>` : ''}
                </div>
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

    formHtml = `
      <div class="stack">
        <div class="stack-sm">
          <div style="font-weight:600;font-size:12px">无人编排预设与并发护栏</div>
          <div style="font-size:11px;color:var(--text-secondary)">Antigravity 自动派发任务时直接沿用以下预设，无需人工二次确认。</div>
        </div>

        <div class="card">
          <div class="card-body stack">
            <div class="stack-sm">
              <div style="font-weight:600;font-size:12px">委派审核闭环模式（仅限使用本插件的会话）</div>
              <div style="font-size:11px;color:var(--text-secondary)">未调用本插件的普通对话零打扰；调用后控制 AGY 是否允许亲自改源码。</div>
              <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px">
                <button class="card" data-set-loop-mode="strict" style="text-align:left;padding:6px 7px;border-color:${(s.delegationLoopMode ?? 'strict') === 'strict' ? 'var(--border-info)' : 'var(--border-primary)'}">
                  <div style="font-weight:600;font-size:11px">严格闭环</div>
                  <div style="font-size:10px;color:var(--text-secondary)">拦截改源码并强制回派 Codex</div>
                </button>
                <button class="card" data-set-loop-mode="advisory" style="text-align:left;padding:6px 7px;border-color:${s.delegationLoopMode === 'advisory' ? 'var(--border-info)' : 'var(--border-primary)'}">
                  <div style="font-weight:600;font-size:11px">软引导</div>
                  <div style="font-size:10px;color:var(--text-secondary)">仅工具协议提示，不拦截</div>
                </button>
                <button class="card" data-set-loop-mode="off" style="text-align:left;padding:6px 7px;border-color:${s.delegationLoopMode === 'off' ? 'var(--border-info)' : 'var(--border-primary)'}">
                  <div style="font-weight:600;font-size:11px">关闭</div>
                  <div style="font-size:10px;color:var(--text-secondary)">纯工具模式，无闭环介入</div>
                </button>
              </div>
            </div>

            <div class="divider"></div>

            <div class="row-between">
              <div>
                <div style="font-weight:500;font-size:12px">返工自动续跑原会话</div>
                <div style="font-size:11px;color:var(--text-secondary)">同 task_id 返工优先 codex exec resume，会话不可用时回退新会话</div>
              </div>
              <button class="pill ${s.autoResumeRework !== false ? 'pill-solid-info' : ''}" data-toggle-autoresume="1">
                ${s.autoResumeRework !== false ? '已开启' : '已关闭'}
              </button>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-body row-between">
            <div>
              <div style="font-weight:500;font-size:12px">最大同时运行 Codex 数</div>
              <div style="font-size:11px;color:var(--text-secondary)">跨项目全局生效（1~8）</div>
            </div>
            <div class="row">
              <button class="btn" data-adj-concurrent="-1">-</button>
              <span class="mono" style="min-width:20px;text-align:center;font-weight:600">${s.maxConcurrent}</span>
              <button class="btn" data-adj-concurrent="1">+</button>
            </div>
          </div>
        </div>

        <div class="stack-sm">
          <div style="font-size:12px;font-weight:500">超出并发上限时</div>
          <div class="grid-2">
            <button class="card" data-set-policy="queue" style="text-align:left;padding:8px;border-color:${s.overflowPolicy === 'queue' ? 'var(--border-info)' : 'var(--border-primary)'}">
              <div style="font-weight:600;font-size:12px">本地排队（推荐）</div>
              <div style="font-size:11px;color:var(--text-secondary)">长任务顺位自动执行</div>
            </button>
            <button class="card" data-set-policy="block" style="text-align:left;padding:8px;border-color:${s.overflowPolicy === 'block' ? 'var(--border-info)' : 'var(--border-primary)'}">
              <div style="font-weight:600;font-size:12px">严格阻止</div>
              <div style="font-size:11px;color:var(--text-secondary)">超限直接返回拒绝</div>
            </button>
          </div>
        </div>

        <div class="card">
          <div class="card-body stack">
            <div class="row-between" style="font-size:12px">
              <div>
                <div style="font-weight:500;font-size:12px">默认执行权限</div>
                <div style="font-size:11px;color:var(--text-secondary)">AGY 未指定 sandbox 时默认沿用</div>
              </div>
              <select id="set-default-sandbox" class="select" style="width:auto;padding:2px 6px">
                <option value="workspace-write" ${s.defaultSandbox !== 'read-only' ? 'selected' : ''}>允许改文件</option>
                <option value="read-only" ${s.defaultSandbox === 'read-only' ? 'selected' : ''}>只读分析</option>
              </select>
            </div>

            <div class="divider"></div>

            <div class="row-between">
              <div>
                <div style="font-weight:500;font-size:12px">允许自动执行验收命令</div>
                <div style="font-size:11px;color:var(--text-secondary)">Codex 完成后自动在宿主机跑 verify_command</div>
              </div>
              <button class="pill ${s.allowAutoVerify ? 'pill-solid-info' : ''}" data-toggle-autoverify="1">
                ${s.allowAutoVerify ? '已开启' : '已关闭'}
              </button>
            </div>

            <div class="divider"></div>

            <div class="row-between">
              <div>
                <div style="font-weight:500;font-size:12px">同目录写保护锁</div>
                <div style="font-size:11px;color:var(--text-secondary)">禁止同仓库并发改文件</div>
              </div>
              <button class="pill ${s.workspaceWriteLock ? 'pill-solid-info' : ''}" data-toggle-wslock="1">
                ${s.workspaceWriteLock ? '已开启' : '已关闭'}
              </button>
            </div>

            <div class="divider"></div>

            <div class="row-between">
              <div>
                <div style="font-weight:500;font-size:12px">默认临时会话 (--ephemeral)</div>
                <div style="font-size:11px;color:var(--text-secondary)">不写入 Codex Desktop 历史</div>
              </div>
              <button class="pill ${s.defaultEphemeral ? 'pill-solid-info' : ''}" data-toggle-ephemeral-def="1">
                ${s.defaultEphemeral ? '开启' : '关闭'}
              </button>
            </div>

            <div class="divider"></div>

            <div class="stack-sm">
              <div class="row-between">
                <div style="font-weight:500;font-size:12px">可用模型列表</div>
                <button class="link-btn" data-reset-models="1">恢复默认</button>
              </div>
              <div style="font-size:11px;color:var(--text-secondary)">供派发栏与模板下拉选用；留空默认模型将沿用 ~/.codex/config.toml</div>
              <div class="row" style="flex-wrap:wrap">
                ${(() => {
                  const list = Array.isArray(s.modelOptions) ? s.modelOptions : [...MODEL_PRESETS];
                  if (list.length === 0) {
                    return `<span style="font-size:11px;color:var(--text-tertiary)">暂无自定义模型，点击下方添加</span>`;
                  }
                  return list
                    .map(
                      (m) => `
                        <div class="pill mono" style="padding:2px 7px">
                          <span>${esc(m)}</span>
                          <button data-remove-model="${esc(m)}" title="移除模型" style="color:inherit;opacity:0.75;margin-left:3px">×</button>
                        </div>
                      `,
                    )
                    .join('');
                })()}
              </div>
              <div class="row">
                <input id="set-add-model" class="input mono" placeholder="添加模型名，如 gpt-5.4..." />
                <button class="btn shrink-0" data-add-model="1">添加</button>
              </div>
              <div class="row-between" style="font-size:12px;margin-top:2px">
                <span style="color:var(--text-secondary)">默认模型</span>
                <select id="set-default-model" class="select mono" style="width:auto;max-width:155px;padding:2px 6px">
                  <option value="" ${!(s.defaultModel || '').trim() ? 'selected' : ''}>跟随 config.toml</option>
                  ${Array.from(
                    new Set([
                      ...(Array.isArray(s.modelOptions) ? s.modelOptions : MODEL_PRESETS),
                      ...((s.defaultModel || '').trim() ? [(s.defaultModel || '').trim()] : []),
                    ]),
                  )
                    .map(
                      (m) =>
                        `<option value="${esc(m)}" ${m === (s.defaultModel || '').trim() ? 'selected' : ''}>${esc(m)}</option>`,
                    )
                    .join('')}
                </select>
              </div>
              <div class="row-between" style="font-size:12px">
                <span style="color:var(--text-secondary)">默认思考强度</span>
                <select id="set-default-effort" class="select mono" style="width:auto;padding:2px 6px">
                  ${REASONING_EFFORT_OPTIONS.map(
                    (opt) =>
                      `<option value="${esc(opt.value)}" ${opt.value === normalizeReasoningEffort(s.defaultReasoningEffort) ? 'selected' : ''}>${esc(opt.value ? opt.label : '跟随 config.toml')}</option>`,
                  ).join('')}
                </select>
              </div>
            </div>

            <div class="divider"></div>

            <div class="row-between" style="font-size:12px">
              <span style="color:var(--text-secondary)">单次超时上限</span>
              <select id="set-timeout-min" class="select" style="width:auto;padding:2px 6px">
                ${[0, 10, 30, 60, 120, 240]
                  .concat([0, 10, 30, 60, 120, 240].includes(s.timeoutMinutes) ? [] : [s.timeoutMinutes])
                  .sort((a, b) => a - b)
                  .map(
                    (min) =>
                      `<option value="${min}" ${s.timeoutMinutes === min ? 'selected' : ''}>${min === 0 ? '不限（推荐 /goal）' : min >= 60 && min % 60 === 0 ? `${min / 60} 小时` : `${min} 分钟`}</option>`,
                  )
                  .join('')}
              </select>
            </div>

            <div class="row-between" style="font-size:12px">
              <span style="color:var(--text-secondary)">本小时本地派发计数</span>
              <div class="row">
                <span class="mono" id="settings-hourly-count"></span>
                <button class="link-btn" data-reset-hourly="1">重置</button>
              </div>
            </div>

            <div class="row-between" style="font-size:12px">
              <span style="color:var(--text-secondary)">每小时软上限</span>
              <select id="set-hourly-cap" class="select" style="width:auto;padding:2px 6px">
                ${[0, 20, 50, 100, 200]
                  .concat([0, 20, 50, 100, 200].includes(s.hourlyCap) ? [] : [s.hourlyCap])
                  .sort((a, b) => a - b)
                  .map(
                    (cap) =>
                      `<option value="${cap}" ${s.hourlyCap === cap ? 'selected' : ''}>${cap === 0 ? '不限' : `${cap} 次/时`}</option>`,
                  )
                  .join('')}
              </select>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-body stack-sm">
            <div class="row-between">
              <span style="font-weight:600;font-size:12px">本地官方 Codex CLI</span>
              <button class="link-btn" data-detect-codex="1">重新探测</button>
            </div>
            <div style="font-size:11px;color:${bin.found ? 'var(--text-success)' : 'var(--text-danger)'}">
              ${bin.found ? `已就绪 · ${esc(bin.version || 'codex')} (${esc(bin.source)})` : '未检测到本地 codex 可执行文件'}
            </div>
            ${bin.path ? `<div class="mono truncate" style="font-size:11px;color:var(--text-secondary)" title="${esc(bin.path)}">${esc(bin.path)}</div>` : ''}
            <div class="row" style="margin-top:4px">
              <input id="set-codex-path" class="input mono" placeholder="留空自动探测，或填绝对路径..." value="${esc(s.codexPath)}" />
              <button class="btn shrink-0" data-save-codex-path="1">保存</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }
  // Replacing identical form markup discards live values, selection and IME composition.
  if (formHtml !== lastInspectorFormHtml) {
    body.innerHTML = formHtml;
    lastInspectorFormHtml = formHtml;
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
  sandbox?: SandboxMode;
  showSandbox?: boolean;
}): Promise<{ title: string; cwd: string; verifyCommand: string; sandbox: SandboxMode } | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'form-dialog';
    const defaultSb: SandboxMode =
      opts.sandbox ?? uiState.snapshot?.settings.defaultSandbox ?? 'workspace-write';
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
        ${
          opts.showSandbox
            ? `<div>
                <label>执行权限</label>
                <select class="select" data-f-sandbox="1">
                  <option value="workspace-write" ${defaultSb === 'workspace-write' ? 'selected' : ''}>允许改文件 (workspace-write)</option>
                  <option value="read-only" ${defaultSb === 'read-only' ? 'selected' : ''}>只读分析 (read-only)</option>
                </select>
              </div>`
            : ''
        }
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
    const cleanup = (value: { title: string; cwd: string; verifyCommand: string; sandbox: SandboxMode } | null) => {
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
      const sbEl = dialog.querySelector('[data-f-sandbox]') as HTMLSelectElement | null;
      const sbVal: SandboxMode =
        sbEl?.value === 'read-only' ? 'read-only' : sbEl?.value === 'workspace-write' ? 'workspace-write' : defaultSb;
      dialog.close('ok');
      cleanup({ title: titleVal, cwd: cwdVal, verifyCommand: verifyVal, sandbox: sbVal });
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

  const terminalButton = document.getElementById('btn-live-terminal') as HTMLButtonElement;
  terminalButton.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task || !terminalButton.dataset.runId) return;
    terminalButton.disabled = true;
    try {
      await callAppTool('app_open_live_terminal', { task_id: task.id, run_id: terminalButton.dataset.runId });
    } finally {
      terminalButton.disabled = false;
    }
  });

  document.getElementById('slot-pill-left')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('slot-pill-top')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('btn-left-settings')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('composer-guard-btn')!.addEventListener('click', () => openInspector('settings'));
  document.getElementById('toast-close')!.addEventListener('click', hideToast);

  document.getElementById('btn-ins-diff')!.addEventListener('click', () => openInspector('diff', true));
  document.getElementById('btn-ins-templates')!.addEventListener('click', () => openInspector('templates', true));
  document.getElementById('btn-ins-settings')!.addEventListener('click', () => openInspector('settings', true));
  document.getElementById('ins-tab-diff')!.addEventListener('click', () => openInspector('diff'));
  document.getElementById('ins-tab-templates')!.addEventListener('click', () => openInspector('templates'));
  document.getElementById('ins-tab-settings')!.addEventListener('click', () => openInspector('settings'));

  document.getElementById('search-input')!.addEventListener('input', (e) => {
    uiState.searchQuery = (e.target as HTMLInputElement).value;
    renderOrcaTree();
  });

  document.getElementById('btn-new-manual')!.addEventListener('click', async () => {
    const existingCwd = getSelectedTask()?.cwd || '';
    const form = await openTaskFormDialog({
      heading: '手动新建 Codex 任务',
      submitLabel: '创建',
      title: '新建 Codex 任务',
      cwd: existingCwd,
      showSandbox: true,
    });
    if (!form) return;
    await callAppTool('app_create_draft', {
      cwd: form.cwd,
      title: form.title || '新建 Codex 任务',
      prompt: '',
      verify_command: form.verifyCommand,
      conversation_id: uiState.currentConversationId || 'manual',
      conversation_title: uiState.currentConversationTitle || '手动创建',
      sandbox: form.sandbox,
    });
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

  document.getElementById('btn-primary-action')!.addEventListener('click', async () => {
    const task = getSelectedTask();
    if (!task) return;
    if (task.status === 'working' || task.status === 'queued') {
      await callAppTool('app_cancel_task', { task_id: task.id });
      return;
    }
    const prompt = (document.getElementById('composer-input') as HTMLTextAreaElement).value;
    if (!prompt.trim()) {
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
    const edit = uiState.draftEdits.get(task.id);
    clearTimeout(edit?.timer);
    const result = await callAppTool('app_dispatch_approved_task', { task_id: task.id, ...approval, draft_prompt: prompt });
    const saved = result?.snapshot?.tasks.some((updated) => updated.id === task.id && updated.draftPrompt === prompt);
    if (edit && edit === uiState.draftEdits.get(task.id) && saved) discardDraftEdit(task.id);
  });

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
  document.getElementById('orca-tree')!.addEventListener('click', async (e) => {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;
    if (target.dataset.selectTask) {
      uiState.selectedTaskId = target.dataset.selectTask;
      if (uiState.viewportMode === 'narrow') uiState.leftOpen = false;
      renderAll();
    } else if (target.dataset.toggleProj) {
      const p = target.dataset.toggleProj;
      uiState.collapsedProjects[p] = !uiState.collapsedProjects[p];
      renderOrcaTree();
    } else if (target.dataset.addProjCwd) {
      await callAppTool('app_create_draft', {
        cwd: target.dataset.addProjCwd,
        title: '新建固定任务草稿',
        prompt: '',
        conversation_id: uiState.currentConversationId || 'manual',
        conversation_title: uiState.currentConversationTitle || '手动创建',
        sandbox: 'read-only',
      });
    }
  });

  const timeline = document.getElementById('timeline-stream')!;
  timeline.addEventListener('toggle', (e) => {
    const details = e.target as HTMLDetailsElement;
    if (details.dataset.executionLog && details.isConnected) {
      uiState.expandedLogs[details.dataset.executionLog] = details.open;
    }
  }, true);
  timeline.addEventListener('click', async (e) => {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;
    if (target.dataset.openDiff) {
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
    } else if (target.dataset.resetHourly) {
      await callAppTool('app_reset_hourly', {});
      showToast('已重置本小时本地计数');
    } else if (target.dataset.detectCodex) {
      await callAppTool('app_detect_codex', {});
      showToast('已重新探测本地 Codex CLI');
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
    } else if (el.id === 'set-hourly-cap') {
      await callAppTool('app_save_settings', {
        settings: { hourlyCap: Number(el.value) },
      });
    } else if (el.id === 'set-default-model') {
      const m = el.value.trim();
      const res = await callAppTool('app_save_settings', {
        settings: { defaultModel: m },
      });
      if (res && (res.snapshot?.settings.defaultModel || '') !== m) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    } else if (el.id === 'set-default-effort') {
      const eff = normalizeReasoningEffort(el.value);
      const res = await callAppTool('app_save_settings', {
        settings: { defaultReasoningEffort: eff },
      });
      if (res && normalizeReasoningEffort(res.snapshot?.settings.defaultReasoningEffort) !== eff) {
        showToast('后台 MCP 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge');
      }
    }
  });
}

// ==================== BOOTSTRAP ====================
app.ontoolresult = (result) => {
  const payload = (result?.structuredContent ?? null) as ToolStructuredPayload | null;
  if (payload) applyPayload(payload);
  void callAppTool('app_get_state');
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  wireEvents();

  const ro = new ResizeObserver(() => {
    syncViewport(false);
    renderConcurrencyPills();
    renderTopButtons();
  });
  ro.observe(document.getElementById('app-shell')!);
  syncViewport(true);

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  uiState.canSendMessage = Boolean(caps?.message);

  if (!uiState.snapshot) {
    await callAppTool('app_get_state', {});
  } else {
    renderAll();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !uiState.pollInFlight) {
      void callAppTool('app_get_state', {});
    }
  });
  window.addEventListener('focus', () => {
    if (!uiState.pollInFlight) {
      void callAppTool('app_get_state', {});
    }
  });
}

void init();
