import MarkdownIt from 'markdown-it';
import type { App } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { config as configureSdkValidation } from 'zod/v4/core';
import type { TaskStatus } from '../shared/types.ts';
import { buildFallbackLimitInfo, formatCountdown, formatResetTimeShort } from '../shared/rate-limit.ts';
import {
  buildModelContextText,
  buildReworkMessage,
  formatCardUsage,
  parseTaskCardToolResult,
  summarizeCardFiles,
  toFileUri,
  type TaskCardData,
  type TaskCardFile,
} from './task-card-model.ts';

const md = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink']);

const STATUS_META: Record<TaskStatus, { label: string; dot: string; badge: string }> = {
  waiting_approval: { label: '待确认', dot: 'dot-warn', badge: 'badge-warn' },
  queued: { label: '排队中', dot: 'dot-info', badge: 'badge-info' },
  working: { label: '执行中', dot: 'dot-info', badge: 'badge-info' },
  done: { label: '已完成', dot: 'dot-ok', badge: 'badge-ok' },
  failed: { label: '失败', dot: 'dot-danger', badge: 'badge-danger' },
  aborted: { label: '已中止', dot: 'dot-muted', badge: '' },
};

let app: App;

const state = {
  loadingTaskId: '' as string,
  task: null as TaskCardData | null,
  notice: '' as string,
  isError: false,
  canSendMessage: false,
  canUpdateContext: false,
  summaryExpanded: false,
  verifyExpanded: false,
  filesExpanded: false,
  expandedDiffs: new Set<string>(),
  selectedFiles: new Set<string>(),
  contextAttached: false,
  reworkOpen: false,
  reworkText: '',
  busyAction: '' as '' | 'refresh' | 'cancel' | 'diff' | 'rework',
  toast: '',
  toastTimer: null as ReturnType<typeof setTimeout> | null,
  diffFetchAttempted: false,
};

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message: string): void {
  state.toast = message;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  render();
  state.toastTimer = setTimeout(() => {
    state.toast = '';
    render();
  }, 2400);
}

function applyParsedResult(result: unknown): void {
  const parsed = parseTaskCardToolResult(result);
  if (parsed.task) {
    const prevId = state.task?.id;
    state.task = parsed.task;
    state.notice = '';
    state.isError = false;
    state.loadingTaskId = '';
    if (prevId !== parsed.task.id) {
      state.summaryExpanded = false;
      state.verifyExpanded = parsed.task.verifyResult ? !parsed.task.verifyResult.passed : false;
      state.filesExpanded = false;
      state.expandedDiffs.clear();
      state.selectedFiles.clear();
      state.contextAttached = false;
      state.reworkOpen = false;
      state.reworkText = '';
      state.diffFetchAttempted = false;
    }
  } else {
    state.task = null;
    state.loadingTaskId = '';
    state.notice = parsed.notice || '未能获取任务详情。';
    state.isError = Boolean(parsed.isError);
  }
  render();
}

function renderDiffLines(diff: string): string {
  if (!diff.trim()) return '<span class="diff-line">(空差异或二进制文件)</span>';
  return diff
    .split(/\r?\n/)
    .slice(0, 120)
    .map((line) => {
      const cls = line.startsWith('+') && !line.startsWith('+++')
        ? 'diff-add'
        : line.startsWith('-') && !line.startsWith('---')
          ? 'diff-del'
          : line.startsWith('@@')
            ? 'diff-hunk'
            : '';
      return `<span class="diff-line ${cls}">${esc(line)}</span>`;
    })
    .join('');
}

function renderStatus(task: TaskCardData): { label: string; dot: string; badge: string } {
  if (task.status === 'failed') {
    const limit = buildFallbackLimitInfo({
      status: task.status,
      errorMessage: task.errorMessage ?? '',
      finishedAt: null,
      updatedAt: task.updatedAt ?? '',
      limitInfo: task.limitInfo ?? null,
    });
    if (limit) {
      if (limit.kind === 'auth') return { label: '认证异常', dot: 'dot-danger', badge: 'badge-danger' };
      const cd = limit.retryAfterIso ? formatCountdown(limit.retryAfterIso) : null;
      return {
        label: cd?.recovered ? '限额待续' : '限额暂停',
        dot: 'dot-warn',
        badge: 'badge-warn',
      };
    }
  }
  return STATUS_META[task.status] ?? { label: task.status, dot: 'dot-muted', badge: '' };
}

function renderAlert(task: TaskCardData): string {
  const limit = buildFallbackLimitInfo({
    status: task.status,
    errorMessage: task.errorMessage ?? '',
    finishedAt: null,
    updatedAt: task.updatedAt ?? '',
    limitInfo: task.limitInfo ?? null,
  });
  if (limit) {
    const isAuth = limit.kind === 'auth';
    const resetText = limit.retryAfterIso
      ? `预计恢复：${formatResetTimeShort(limit.retryAfterIso)}（${formatCountdown(limit.retryAfterIso).label}）`
      : '';
    const title = isAuth
      ? 'Codex 认证或计费异常'
      : limit.kind === 'rate_limit'
        ? 'Codex 请求限流 (429)'
        : 'Codex 使用额度已满';
    const detail = task.errorMessage || (isAuth ? '请检查本机 Codex 登录态后重新派发。' : '已停止自动重试，请等待窗口恢复。');
    return `<div class="alert ${isAuth ? 'is-danger' : ''}">
      <div class="alert-title">${esc(title)}${resetText ? ` · ${esc(resetText)}` : ''}</div>
      <div>${esc(detail)}</div>
    </div>`;
  }
  if (task.status === 'failed' && task.errorMessage) {
    return `<div class="alert is-danger">
      <div class="alert-title">执行失败</div>
      <div>${esc(task.errorMessage)}</div>
    </div>`;
  }
  return '';
}

function renderFileRow(file: TaskCardFile): string {
  const expanded = state.expandedDiffs.has(file.path);
  const checked = state.selectedFiles.has(file.path);
  const canOpenNative = Boolean(toFileUri(file.absPath));
  return `<div class="file-item" data-file-path="${esc(file.path)}">
    <div class="file-row">
      ${state.canUpdateContext
        ? `<input type="checkbox" class="file-check" data-select-file="${esc(file.path)}" ${checked ? 'checked' : ''} aria-label="选中文件 ${esc(file.path)}" />`
        : ''}
      <span class="file-status mono">${esc(file.status || 'M')}</span>
      <button type="button" class="file-path-btn" data-open-file="${esc(file.path)}" title="${esc(canOpenNative ? '在侧栏打开原生文件视图（不支持时展开 Diff）' : '展开 Diff 预览')}">${esc(file.path)}</button>
      <span class="stat-add mono tabular shrink-0">+${file.additions}</span>
      <span class="stat-del mono tabular shrink-0">-${file.deletions}</span>
      <button type="button" class="btn-ghost shrink-0" data-toggle-diff="${esc(file.path)}">${expanded ? '收起' : 'Diff'}</button>
    </div>
    ${expanded ? `<div class="diff-box">${renderDiffLines(file.diff)}</div>` : ''}
  </div>`;
}

function render(): void {
  const root = document.getElementById('root');
  if (!root) return;

  if (!state.task) {
    if (state.loadingTaskId) {
      root.innerHTML = `<div class="empty-note">正在读取任务 <span class="mono">${esc(state.loadingTaskId)}</span>…</div>`;
      return;
    }
    const cls = state.isError ? 'empty-note is-error' : 'empty-note';
    root.innerHTML = `<div class="${cls}">${esc(state.notice || '等待任务结果…')}</div>`;
    return;
  }

  const task = state.task;
  const st = renderStatus(task);
  const elapsed = `${(Math.max(0, task.elapsedMs) / 1000).toFixed(1)}s`;
  const modelSpec = [task.sandbox, task.model || '默认模型', task.reasoningEffort || '默认思考'].join(' / ');
  const usageText = formatCardUsage(task.usage);
  const files = task.files ?? [];
  const fileStats = summarizeCardFiles(files);
  const shownFiles = state.filesExpanded ? files : files.slice(0, 6);
  const hiddenFileCount = Math.max(0, files.length - shownFiles.length);

  const verifyChip = task.verifyResult
    ? `<button type="button" class="chip ${task.verifyResult.passed ? 'chip-ok' : 'chip-danger'}" data-toggle-verify="1">${task.verifyResult.passed ? '✓ 验收通过' : `✕ 验收失败 (${task.verifyResult.exitCode ?? '?'})`}</button>`
    : '';

  const verifyDetail = state.verifyExpanded && task.verifyResult
    ? `<div class="verify-box">
        <div class="verify-cmd mono">
          <span class="truncate">${esc(task.verifyResult.command)}</span>
          <span class="shrink-0 tabular">${(Math.max(0, task.verifyResult.durationMs) / 1000).toFixed(1)}s</span>
        </div>
        ${task.verifyResult.output.trim()
          ? `<pre class="verify-out mono">${esc(task.verifyResult.output.trim().slice(-2400))}</pre>`
          : ''}
      </div>`
    : '';

  const summaryRaw = (task.lastMessage || '').trim();
  const showExpandSummary = summaryRaw.length > 260 || summaryRaw.split(/\r?\n/).length > 5;
  const summaryHtml = summaryRaw
    ? `<div class="summary-wrap">
        <div class="summary-body ${!state.summaryExpanded && showExpandSummary ? 'is-clamped' : ''}">${md.render(summaryRaw)}</div>
        ${showExpandSummary
          ? `<div style="margin-top:6px"><button type="button" class="link-btn" data-toggle-summary="1">${state.summaryExpanded ? '收起摘要' : '展开全文'}</button></div>`
          : ''}
      </div>`
    : '';

  const filesSection = files.length
    ? `<div>
        <div class="section-head">
          <span>改动文件 <strong class="tabular">${fileStats.count}</strong> 个（<span class="stat-add mono tabular">+${fileStats.additions}</span> / <span class="stat-del mono tabular">-${fileStats.deletions}</span>）</span>
          ${state.canUpdateContext
            ? `<button type="button" class="link-btn" data-toggle-select-all="1">${state.selectedFiles.size === files.length ? '清空选择' : '全选'}</button>`
            : ''}
        </div>
        <div class="files-list">
          ${shownFiles.map(renderFileRow).join('')}
        </div>
        ${hiddenFileCount > 0 || (state.filesExpanded && files.length > 6)
          ? `<div style="margin-top:6px"><button type="button" class="link-btn" data-toggle-files="1">${state.filesExpanded ? '仅显示前 6 个文件' : `展开其余 ${hiddenFileCount} 个文件`}</button></div>`
          : ''}
      </div>`
    : '';

  const limit = buildFallbackLimitInfo({
    status: task.status,
    errorMessage: task.errorMessage ?? '',
    finishedAt: null,
    updatedAt: task.updatedAt ?? '',
    limitInfo: task.limitInfo ?? null,
  });
  const isActive = task.status === 'working' || task.status === 'queued';
  const isTerminal = task.status === 'done' || task.status === 'failed' || task.status === 'aborted';
  const canRework = state.canSendMessage && isTerminal && !limit && !task.reworkStopReason;

  const reworkSection = state.reworkOpen && canRework
    ? `<div class="rework-panel">
        <textarea id="rework-input" class="rework-input" placeholder="输入返工修改意见，将通知 Antigravity 调用 dispatch_codex_task 续跑原任务…">${esc(state.reworkText)}</textarea>
        <div class="head-actions" style="justify-content:flex-end">
          <button type="button" class="btn" data-close-rework="1">取消</button>
          <button type="button" class="btn btn-primary" data-submit-rework="1" ${state.busyAction === 'rework' ? 'disabled' : ''}>发送返工指令</button>
        </div>
      </div>`
    : '';

  root.innerHTML = `
    <div class="head">
      <div class="head-main">
        <span class="badge ${st.badge}"><span class="dot ${st.dot}"></span>${esc(st.label)}</span>
        <h2 class="title" title="${esc(task.title)}">${esc(task.title)}</h2>
      </div>
      <div class="head-actions">
        <span class="chip mono tabular">${esc(elapsed)}</span>
        <button type="button" class="btn-ghost" data-refresh-card="1" ${state.busyAction === 'refresh' ? 'disabled' : ''} title="刷新最新任务状态">↻ 刷新</button>
      </div>
    </div>

    <div class="meta-row">
      <span class="chip truncate" title="${esc(task.cwd)}">${esc(task.project)} · <span class="mono">${esc(task.branch)}</span></span>
      <span class="chip mono truncate">${esc(modelSpec)}</span>
      ${verifyChip}
      ${usageText ? `<span class="chip mono tabular">${esc(usageText)}</span>` : ''}
    </div>

    ${renderAlert(task)}
    ${verifyDetail}
    ${summaryHtml}
    ${filesSection}
    ${reworkSection}

    <div class="footer">
      <div class="footer-btns">
        ${isActive
          ? `<button type="button" class="btn btn-danger" data-cancel-task="1" ${state.busyAction === 'cancel' ? 'disabled' : ''}>中止任务</button>`
          : ''}
        ${state.canUpdateContext
          ? `<button type="button" class="btn" data-attach-context="1">${state.selectedFiles.size ? `附加已选 (${state.selectedFiles.size})` : '附加到对话'}</button>`
          : ''}
        ${state.canUpdateContext && state.contextAttached
          ? `<button type="button" class="btn-ghost" data-clear-context="1">清除附加</button>`
          : ''}
        ${canRework && !state.reworkOpen
          ? `<button type="button" class="btn btn-primary" data-open-rework="1">派回返工</button>`
          : ''}
        ${state.canSendMessage
          ? `<button type="button" class="btn-ghost" data-open-workbench="1">侧栏工作台</button>`
          : ''}
      </div>
      <div class="footer-status">
        ${state.toast ? `<span style="color:var(--tone-info)">${esc(state.toast)}</span>` : ''}
        <span class="mono" title="${esc(task.id)}">#${esc(task.id.slice(0, 8))}</span>
      </div>
    </div>
  `;
}

async function refreshCard(maxDiffChars = 8000): Promise<void> {
  if (!state.task) return;
  const result = await app.callServerTool({
    name: 'app_get_task_card',
    arguments: { task_id: state.task.id, max_diff_chars: maxDiffChars },
  });
  applyParsedResult(result);
}

async function toggleFileDiff(filePath: string): Promise<void> {
  if (state.expandedDiffs.has(filePath)) {
    state.expandedDiffs.delete(filePath);
    render();
    return;
  }
  const current = state.task?.files?.find((f) => f.path === filePath);
  if (current && !current.diff && !state.diffFetchAttempted && state.task) {
    state.diffFetchAttempted = true;
    state.busyAction = 'diff';
    render();
    try {
      await refreshCard(8000);
    } finally {
      state.busyAction = '';
    }
  }
  state.expandedDiffs.add(filePath);
  render();
}

async function openNativeOrDiff(filePath: string): Promise<void> {
  const file = state.task?.files?.find((f) => f.path === filePath);
  const uri = toFileUri(file?.absPath);
  if (uri) {
    try {
      const res = await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        } as unknown as Parameters<App['request']>[0],
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (!res?.isError) {
        showToast('已在侧栏打开文件');
        return;
      }
    } catch {
      // Host may not support toggle-aux-pane; fall back to inline diff preview.
    }
  }
  await toggleFileDiff(filePath);
}

function wireEvents(): void {
  const root = document.getElementById('root')!;

  root.addEventListener('change', (e) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.selectFile) {
      const p = target.dataset.selectFile;
      if (target.checked) state.selectedFiles.add(p);
      else state.selectedFiles.delete(p);
      render();
    }
  });

  root.addEventListener('input', (e) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLTextAreaElement && target.id === 'rework-input') {
      state.reworkText = target.value;
    }
  });

  root.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn || !state.task) return;

    if (btn.dataset.toggleVerify) {
      state.verifyExpanded = !state.verifyExpanded;
      render();
    } else if (btn.dataset.toggleSummary) {
      state.summaryExpanded = !state.summaryExpanded;
      render();
    } else if (btn.dataset.toggleFiles) {
      state.filesExpanded = !state.filesExpanded;
      render();
    } else if (btn.dataset.toggleSelectAll) {
      const files = state.task.files ?? [];
      if (state.selectedFiles.size === files.length) state.selectedFiles.clear();
      else files.forEach((f) => state.selectedFiles.add(f.path));
      render();
    } else if (btn.dataset.openFile) {
      await openNativeOrDiff(btn.dataset.openFile);
    } else if (btn.dataset.toggleDiff) {
      await toggleFileDiff(btn.dataset.toggleDiff);
    } else if (btn.dataset.refreshCard) {
      state.busyAction = 'refresh';
      render();
      try {
        await refreshCard();
        showToast('已刷新');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '刷新失败');
      } finally {
        state.busyAction = '';
        render();
      }
    } else if (btn.dataset.cancelTask) {
      state.busyAction = 'cancel';
      render();
      try {
        await app.callServerTool({ name: 'app_cancel_task', arguments: { task_id: state.task.id } });
        await refreshCard();
        showToast('已中止任务');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '中止失败');
      } finally {
        state.busyAction = '';
        render();
      }
    } else if (btn.dataset.attachContext) {
      try {
        const text = buildModelContextText(
          state.task,
          [...state.selectedFiles],
          Boolean(state.task.verifyResult && (!state.task.verifyResult.passed || state.verifyExpanded)),
        );
        await app.updateModelContext({ content: [{ type: 'text', text }] });
        state.contextAttached = true;
        showToast('已附加到下条对话');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '附加上下文失败');
      }
    } else if (btn.dataset.clearContext) {
      try {
        await app.updateModelContext({ content: [] });
        state.contextAttached = false;
        showToast('已清除附加');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '清除失败');
      }
    } else if (btn.dataset.openRework) {
      state.reworkOpen = true;
      render();
      (document.getElementById('rework-input') as HTMLTextAreaElement | null)?.focus();
    } else if (btn.dataset.closeRework) {
      state.reworkOpen = false;
      render();
    } else if (btn.dataset.submitRework) {
      const feedback = state.reworkText.trim();
      if (!feedback) {
        showToast('请先输入返工修改意见');
        return;
      }
      state.busyAction = 'rework';
      render();
      try {
        const text = buildReworkMessage(state.task, feedback, [...state.selectedFiles]);
        await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        state.reworkOpen = false;
        state.reworkText = '';
        showToast('已发送返工指令');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '发送失败');
      } finally {
        state.busyAction = '';
        render();
      }
    } else if (btn.dataset.openWorkbench) {
      try {
        await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: `请调用 open_codex_bridge(focus_task_id="${state.task.id}") 在侧栏打开任务工作台。` }],
        });
        showToast('已请求打开工作台');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '打开失败');
      }
    }
  });
}

async function init(): Promise<void> {
  configureSdkValidation({ jitless: true });
  const { App: McpApp, applyDocumentTheme, applyHostStyleVariables } = await import('@modelcontextprotocol/ext-apps');
  app = new McpApp({ name: 'Codex Task Card', version: '0.1.0' }, {});

  app.ontoolinput = ({ arguments: args }) => {
    const rawId = args && typeof args === 'object' ? (args as { task_id?: unknown }).task_id : undefined;
    state.loadingTaskId = typeof rawId === 'string' ? rawId : '';
    render();
  };

  app.ontoolresult = (result) => {
    applyParsedResult(result);
  };

  app.ontoolcancelled = () => {
    state.loadingTaskId = '';
    if (!state.task) {
      state.notice = '工具调用已取消。';
      state.isError = false;
      render();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  wireEvents();
  render();

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  render();
}

void init();
