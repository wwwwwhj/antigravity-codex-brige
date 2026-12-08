import MarkdownIt from 'markdown-it';
import type { App } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { config as configureSdkValidation } from 'zod/v4/core';
import type { TaskStatus } from '../shared/types.ts';
import { buildFallbackLimitInfo, formatCountdown, formatResetTimeShort } from '../shared/rate-limit.ts';
import {
  contextUsage,
  formatFirstStepHitRate,
  formatHitRate,
  formatTokenCount,
  formatUsageInline,
  uncachedInputTokens,
} from '../shared/usage.ts';
import { renderContextRing } from './context-ring.ts';
import {
  buildModelContextText,
  buildReworkMessage,
  formatCardUsage,
  parseTaskCardToolResult,
  previewCardSummary,
  summarizeCardFiles,
  toFileUri,
  type TaskCardData,
  type TaskCardFile,
  type TaskCardUsage,
} from './task-card-model.ts';

const md = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink']);

const STATUS_META: Record<TaskStatus, { label: string; dot: string }> = {
  waiting_approval: { label: '待确认', dot: 'dot-warn' },
  queued: { label: '排队中', dot: 'dot-info' },
  working: { label: '执行中', dot: 'dot-info dot-working' },
  done: { label: '已完成', dot: 'dot-ok' },
  failed: { label: '失败', dot: 'dot-danger' },
  aborted: { label: '已中止', dot: '' },
};

const ICONS = {
  chevron: '<path d="m9 5 7 7-7 7"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  refresh: '<path d="M20 4v5h-5M4 20v-5h5M20 9a8 8 0 0 0-13.7-3M4 15a8 8 0 0 0 13.7 3"/>',
};

function icon(name: keyof typeof ICONS): string {
  return `<svg class="icon${name === 'chevron' ? ' chevron' : ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
}

const FILE_PREVIEW_COUNT = 8;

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
  usageExpanded: false,
  filesOpen: false,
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
      state.usageExpanded = false;
      state.filesOpen = false;
      state.filesExpanded = false;
      state.expandedDiffs.clear();
      state.selectedFiles.clear();
      state.contextAttached = false;
      state.reworkOpen = false;
      state.reworkText = '';
      state.diffFetchAttempted = false;
    } else {
      const paths = new Set(parsed.task.files?.map(file => file.path));
      for (const path of state.selectedFiles) {
        if (!paths.has(path)) state.selectedFiles.delete(path);
      }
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

function renderStatus(task: TaskCardData): { label: string; dot: string } {
  if (task.status === 'failed') {
    const limit = buildFallbackLimitInfo({
      status: task.status,
      errorMessage: task.errorMessage ?? '',
      finishedAt: null,
      updatedAt: task.updatedAt ?? '',
      limitInfo: task.limitInfo ?? null,
    });
    if (limit) {
      if (limit.kind === 'auth') return { label: '认证异常', dot: 'dot-danger' };
      const cd = limit.retryAfterIso ? formatCountdown(limit.retryAfterIso) : null;
      return {
        label: cd?.recovered ? '限额待续' : '限额暂停',
        dot: 'dot-warn',
      };
    }
  }
  return STATUS_META[task.status] ?? { label: task.status, dot: '' };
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

function renderFileStats(additions: number, deletions: number): string {
  return `<span class="file-stats mono tabular"><span class="stat-add">+${esc(additions)}</span><span class="stat-del">-${esc(deletions)}</span></span>`;
}

function renderFileRow(file: TaskCardFile, index: number): string {
  const expanded = state.expandedDiffs.has(file.path);
  const checked = state.selectedFiles.has(file.path);
  const path = esc(file.path);
  const basenameStart = file.path.lastIndexOf('/') + 1;
  const status = file.status?.trim() || '';
  const code = status === '??' || status.startsWith('A') ? 'A' : status.includes('D') ? 'D' : 'M';
  return `<div class="file-item">
    <div class="file-row">
      ${state.canUpdateContext
        ? `<label class="file-choice">
            <input type="checkbox" class="file-check" data-select-file="${path}" ${checked ? 'checked' : ''} aria-label="选中文件 ${path}" />
            <span class="file-checkmark">${icon('check')}</span>
          </label>`
        : ''}
      <span class="file-status mono status-${code}" title="${esc(status || code)}">${code}</span>
      <button type="button" class="file-path-btn mono" data-open-file="${path}" title="${path}"
        aria-label="${toFileUri(file.absPath) ? '在侧栏打开' : '预览'} ${path}"><span class="file-dir truncate">${esc(file.path.slice(0, basenameStart))}</span><span class="file-name truncate">${esc(file.path.slice(basenameStart))}</span></button>
      ${renderFileStats(file.additions, file.deletions)}
      <button type="button" class="btn btn-ghost diff-toggle" data-toggle-diff="${path}"
        aria-expanded="${expanded}" aria-controls="file-diff-${index}">${expanded ? '收起' : 'Diff'}</button>
    </div>
    <div class="diff-box" id="file-diff-${index}" role="region" aria-label="${path} Diff" tabindex="0" ${expanded ? '' : 'hidden'}>${expanded ? renderDiffLines(file.diff) : ''}</div>
  </div>`;
}

function updateSummaryToggle(): void {
  const summary = document.getElementById('summary-text');
  const trigger = document.querySelector<HTMLButtonElement>('[data-toggle-summary]');
  if (!summary || !trigger) return;
  trigger.hidden = !state.summaryExpanded && !summary.hasAttribute('data-preview-truncated') &&
    summary.scrollHeight <= summary.clientHeight;
}

function renderUsageDetail(usage: TaskCardUsage, context: ReturnType<typeof contextUsage>): string {
  const { cachedInputTokens, outputTokens, reasoningOutputTokens, cacheWriteInputTokens, cacheHitRate,
    totalTokens, sessionTotal, resolvedModel, resolvedEffort, runCount, steps, source } = usage;
  const firstStep = formatFirstStepHitRate(usage);
  const output = [`输出 ${formatTokenCount(outputTokens)}`];
  if (reasoningOutputTokens !== undefined) output.push(`推理 ${formatTokenCount(reasoningOutputTokens)}`);
  if (cacheWriteInputTokens !== undefined) output.push(`缓存写入 ${formatTokenCount(cacheWriteInputTokens)}`);
  const meta = [resolvedModel, resolvedEffort, runCount !== undefined ? `${runCount} 轮` : '',
    steps !== undefined ? `${steps} 次请求` : '',
    source === 'rollout' ? '本地 rollout' : source === 'stdout' ? 'CLI stdout' : '',
  ].filter(Boolean).join(' · ');

  return `<div class="usage-detail" id="usage-detail" role="group" aria-label="用量明细" aria-hidden="${!state.usageExpanded}">
    <div class="usage-detail-clip">
      <div class="usage-panel tabular">
        ${context ? `
          <div class="context-card-head">
            ${renderContextRing(context.fraction, 28, context.tone)}<strong>上下文窗口</strong>
            <span class="context-card-rate mono">${context.rate}</span><span class="context-card-status">${context.status}</span>
          </div>
          <div class="quota-bar-track" aria-hidden="true"><div class="quota-bar-fill" style="width:${Math.min(1, context.fraction) * 100}%"></div></div>
          <dl class="context-counts">${[['已用', context.used], ['剩余', context.remaining], ['上限', context.limit]].map(([label, value]) =>
            `<div><dt>${label}</dt><dd class="mono">${value}</dd></div>`).join('')}</dl>` : ''}
        <dl class="context-breakdown">
          <div><dt>缓存命中率</dt><dd>${formatHitRate(cacheHitRate)}${firstStep ? ` · ${firstStep}` : ''}</dd></div>
          <div><dt>输入拆解</dt><dd>已缓存 ${formatTokenCount(cachedInputTokens)} · 未命中 ${formatTokenCount(uncachedInputTokens(usage))}</dd></div>
          <div><dt>输出</dt><dd>${output.join(' · ')}</dd></div>
          ${sessionTotal && sessionTotal.totalTokens !== totalTokens
            ? `<div><dt>会话累计</dt><dd>${formatUsageInline(sessionTotal)}</dd></div>` : ''}
        </dl>
        ${meta ? `<div class="context-card-meta">${esc(meta)}</div>` : ''}
      </div>
    </div>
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
  const modelSpec = [task.model || '默认模型', task.reasoningEffort || '默认思考'];
  if (task.sandbox === 'read-only') modelSpec.push('只读');
  const usage = task.usage;
  const context = usage ? contextUsage(usage) : null;
  const cacheLabel = usage ? `缓存 ${formatHitRate(usage.cacheHitRate)}` : '';
  const usageTrigger = usage
    ? `<button type="button" class="btn btn-ghost usage-toggle tabular" data-toggle-usage="1"
        aria-expanded="${state.usageExpanded}" aria-controls="usage-detail"
        ${context ? `aria-label="上下文窗口 ${context.rate} · ${cacheLabel}"` : ''}>
        ${context ? `${renderContextRing(context.fraction, 16, context.tone)}<span class="mono">${context.rate}</span><span>·</span>` : ''}
        <span>${context ? cacheLabel : formatCardUsage(usage)}</span>
        ${icon('chevron')}
      </button>`
    : '';
  const files = task.files ?? [];
  const fileStats = summarizeCardFiles(files);
  const shownFiles = state.filesExpanded ? files : files.slice(0, FILE_PREVIEW_COUNT);
  const hiddenFileCount = Math.max(0, files.length - FILE_PREVIEW_COUNT);
  const verify = task.verifyResult;
  const verifyTrigger = verify
    ? `<button type="button" class="btn btn-ghost verify-toggle ${verify.passed ? 'is-passed' : 'is-failed'}" data-toggle-verify="1"
        aria-expanded="${state.verifyExpanded}" aria-controls="verify-detail">
        ${icon(verify.passed ? 'check' : 'close')}
        ${verify.passed ? '验收通过' : `验收失败 (${esc(verify.exitCode ?? '?')})`}
        ${icon('chevron')}
      </button>`
    : '';

  const verifyDetail = verify
    ? `<div class="verify-box" id="verify-detail" ${state.verifyExpanded ? '' : 'hidden'}>
        <div class="verify-cmd mono">
          <span class="truncate" title="${esc(verify.command)}">${esc(verify.command)}</span>
          <span class="tabular">${(Math.max(0, verify.durationMs) / 1000).toFixed(1)}s</span>
        </div>
        ${verify.output.trim()
          ? `<pre class="verify-out mono" tabindex="0" aria-label="验收输出">${esc(verify.output.trim().slice(-2400))}</pre>`
          : ''}
      </div>`
    : '';

  const summaryRaw = (task.lastMessage || '').trim();
  const summaryPreview = state.summaryExpanded ? summaryRaw : previewCardSummary(summaryRaw);
  const summaryHtml = summaryRaw
    ? `<div>
        <div class="md-prose ${state.summaryExpanded ? '' : 'is-clamped'}" id="summary-text"
          ${summaryPreview !== summaryRaw ? 'data-preview-truncated' : ''}>${md.render(summaryPreview)}</div>
        <button type="button" class="btn btn-ghost summary-toggle" data-toggle-summary="1" hidden
          aria-expanded="${state.summaryExpanded}" aria-controls="summary-text">${state.summaryExpanded ? '收起' : '展开全文'}</button>
      </div>`
    : '';

  const filesSection = files.length
    ? `<div class="files-disclosure">
        <div class="files-head">
          <button type="button" class="files-toggle" data-toggle-files="1" aria-expanded="${state.filesOpen}" aria-controls="files-body">
            ${icon('chevron')}<span>改动文件</span><span class="file-count tabular">${fileStats.count}</span>
          </button>
          ${renderFileStats(fileStats.additions, fileStats.deletions)}
          ${state.filesOpen && state.canUpdateContext
            ? `<button type="button" class="btn btn-ghost files-select" data-toggle-select-all="1">${state.selectedFiles.size === files.length ? '清空' : '全选'}</button>`
            : ''}
        </div>
        <div id="files-body" ${state.filesOpen ? '' : 'hidden'} aria-busy="${state.busyAction === 'diff'}">
          ${state.filesOpen ? shownFiles.map(renderFileRow).join('') : ''}
          ${state.filesOpen && hiddenFileCount > 0
            ? `<div class="files-more"><button type="button" class="btn btn-ghost" data-toggle-file-count="1">${state.filesExpanded ? `仅显示前 ${FILE_PREVIEW_COUNT} 个` : `显示其余 ${hiddenFileCount} 个文件`}</button></div>`
            : ''}
        </div>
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
        <textarea id="rework-input" class="rework-input" aria-label="返工意见" placeholder="输入返工意见">${esc(state.reworkText)}</textarea>
        <div class="rework-actions">
          <button type="button" class="btn" data-close-rework="1">取消</button>
          <button type="button" class="btn btn-primary" data-submit-rework="1" ${state.busyAction === 'rework' ? 'disabled' : ''}>发送返工指令</button>
        </div>
      </div>`
    : '';

  const focused = document.activeElement;
  const focusKey = focused && root.contains(focused)
    ? Array.from(focused.attributes).find(attr => attr.name === 'id' || attr.name.startsWith('data-'))
    : undefined;
  const selection = focused instanceof HTMLTextAreaElement ? [focused.selectionStart, focused.selectionEnd] as const : undefined;
  root.innerHTML = `
    <header class="card-header">
      <div class="head">
        <div class="head-main">
          <span class="dot ${st.dot}" role="img" aria-label="${esc(st.label)}" title="${esc(st.label)}"></span>
          <h2 class="title truncate" title="${esc(task.title)}">${esc(task.title)}</h2>
        </div>
        <div class="head-actions">
          <span class="elapsed mono tabular">${elapsed}</span>
          <button type="button" class="btn btn-ghost refresh-button" data-refresh-card="1"
            aria-disabled="${state.busyAction === 'refresh'}" title="刷新最新任务状态" aria-label="刷新最新任务状态">${icon('refresh')}</button>
        </div>
      </div>
      <div class="meta-row">
        <span class="meta-item" title="${esc(task.cwd)}">${esc(task.project)} / <span class="mono">${esc(task.branch)}</span></span>
        <span class="meta-item">${esc(modelSpec.join(' · '))}</span>
        ${usageTrigger}
        ${verifyTrigger ? `<span class="meta-item">${verifyTrigger}</span>` : ''}
      </div>
    </header>

    ${renderAlert(task)}
    ${verifyDetail}
    ${usage ? renderUsageDetail(usage, context) : ''}
    ${summaryHtml}
    ${filesSection}
    ${reworkSection}

    <div class="footer">
      <div class="footer-btns">
        ${isActive
          ? `<button type="button" class="btn btn-danger" data-cancel-task="1" ${state.busyAction === 'cancel' ? 'disabled' : ''}>中止任务</button>`
          : ''}
        ${canRework && !state.reworkOpen
          ? `<button type="button" class="btn btn-primary" data-open-rework="1">派回返工</button>`
          : ''}
        ${state.canUpdateContext
          ? `<button type="button" class="btn" data-attach-context="1">${state.selectedFiles.size ? `附加已选 (${state.selectedFiles.size})` : '附加到对话'}</button>`
          : ''}
        ${state.canUpdateContext && state.contextAttached
          ? `<button type="button" class="btn btn-ghost" data-clear-context="1">清除附加</button>`
          : ''}
        ${state.canSendMessage
          ? `<button type="button" class="btn btn-ghost" data-open-workbench="1">侧栏工作台</button>`
          : ''}
      </div>
      <div class="footer-status">
        ${state.toast ? `<span class="toast" role="status">${esc(state.toast)}</span>` : ''}
        <span class="mono" title="${esc(task.id)}">#${esc(task.id.slice(0, 8))}</span>
      </div>
    </div>
  `;
  updateSummaryToggle();
  if (focusKey) {
    const nextFocus = root.querySelector<HTMLElement>(`[${focusKey.name}="${CSS.escape(focusKey.value)}"]`);
    nextFocus?.focus({ preventScroll: true });
    if (selection && nextFocus instanceof HTMLTextAreaElement) nextFocus.setSelectionRange(...selection);
  }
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
    } catch (err) {
      state.diffFetchAttempted = false;
      state.busyAction = '';
      showToast(err instanceof Error ? err.message : '读取 Diff 失败');
      return;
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
  window.addEventListener('resize', updateSummaryToggle);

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

    if (btn.dataset.toggleUsage) {
      state.usageExpanded = !state.usageExpanded;
      btn.setAttribute('aria-expanded', String(state.usageExpanded));
      document.getElementById('usage-detail')?.setAttribute('aria-hidden', String(!state.usageExpanded));
    } else if (btn.dataset.toggleVerify) {
      state.verifyExpanded = !state.verifyExpanded;
      render();
    } else if (btn.dataset.toggleSummary) {
      state.summaryExpanded = !state.summaryExpanded;
      render();
    } else if (btn.dataset.toggleFiles) {
      state.filesOpen = !state.filesOpen;
      render();
    } else if (btn.dataset.toggleFileCount) {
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
      if (state.busyAction === 'refresh') return;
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
