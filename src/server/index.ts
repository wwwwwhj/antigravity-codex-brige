import { readSessionSnapshot } from './session-snapshot.ts';
import fs from 'node:fs';
import { acquireDataDirLock, resolveDataDir } from './data-dir-lock.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { cleanupStaleOutputFiles, CodexCliRunner } from './codex-runner.ts';
import { formatDoctorReport, runDoctorReport } from './doctor.ts';
import { canonicalizeCwd, cleanupOrphanCodexPid, LocalGitHelper } from './git-utils.ts';
import { BridgeScheduler } from './scheduler.ts';
import { BridgeStore } from './store.ts';
import { acknowledgeDesktopRead, desktopConversationId, probeDesktopSidecar } from './desktop-wake.ts';
import type {
  BridgeSettings,
  BridgeTask,
  CodexRateLimitsSnapshot,
  ReasoningEffort,
  SandboxMode,
  SessionSnapshotResponse,
  TemplateSuite,
} from '../shared/types.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';
import {
  buildFallbackLimitInfo,
  formatRateLimitSource,
  formatResetTimeShort,
  formatWindowLabel,
  isWindowExpired,
} from '../shared/rate-limit.ts';
import { getReworkStopReason } from '../shared/task-guards.ts';
import { aggregateTaskUsage, computeCacheHitRate, formatUsageInline } from '../shared/usage.ts';

function getLatestLogTail(task: BridgeTask, maxChars = 3000): string {
  for (let i = task.events.length - 1; i >= 0; i--) {
    const ev = task.events[i];
    if (ev.kind === 'run' && ev.text.trim()) {
      const text = ev.text.trim();
      return text.length > maxChars ? `... [truncated]\n${text.slice(-maxChars)}` : text;
    }
  }
  const legacy = (task.logs || '').trim();
  if (!legacy) return '';
  return legacy.length > maxChars ? `... [truncated]\n${legacy.slice(-maxChars)}` : legacy;
}

function formatRateLimitsInline(rl?: CodexRateLimitsSnapshot | null): string {
  if (!rl || (!rl.primary && !rl.secondary)) return '';
  const now = Date.now();
  const parts: string[] = [];
  if (rl.primary) {
    const expired = isWindowExpired(rl.primary, now);
    const reset = rl.primary.resetsAtIso ? ` (重置 ${formatResetTimeShort(rl.primary.resetsAtIso, now)})` : '';
    parts.push(`${formatWindowLabel(rl.primary.windowMinutes)} ${Math.round(rl.primary.usedPercent)}%${expired ? ' [已过期]' : reset}`);
  }
  if (rl.secondary) {
    const expired = isWindowExpired(rl.secondary, now);
    const reset = rl.secondary.resetsAtIso ? ` (重置 ${formatResetTimeShort(rl.secondary.resetsAtIso, now)})` : '';
    parts.push(`${formatWindowLabel(rl.secondary.windowMinutes)} ${Math.round(rl.secondary.usedPercent)}%${expired ? ' [已过期]' : reset}`);
  }
  const source = formatRateLimitSource(rl);
  const metaParts = [rl.planType || '', `来源: ${source.shortLabel}`].filter(Boolean);
  const meta = metaParts.length ? ` [${metaParts.join(' · ')}]` : '';
  return `${parts.join(' | ')}${meta}`;
}

function formatLimitSummaryLine(task: BridgeTask): string {
  const info = buildFallbackLimitInfo(task);
  if (!info) return '';
  const labelMap = {
    usage_limit: '使用额度已满',
    rate_limit: '触发限流',
    auth: '认证或计费异常',
  } as const;
  const parts = [`限额/异常分类: ${labelMap[info.kind]}`];
  if (info.codexErrorInfo) parts.push(`错误码: ${info.codexErrorInfo}`);
  if (info.retryAfterIso) {
    parts.push(`预计恢复: ${formatResetTimeShort(info.retryAfterIso)}`);
  }
  const rlInline = formatRateLimitsInline(info.rateLimits);
  if (rlInline) parts.push(`窗口水位: ${rlInline}`);
  return parts.join(' | ');
}

function formatTaskDetail(
  task: BridgeTask,
  options: { includeLogs?: boolean; maxDiffChars?: number } = {},
): string {
  const includeLogs = options.includeLogs !== false;
  const maxDiffChars = Math.max(0, Math.min(12_000, Math.round(options.maxDiffChars ?? 4000)));
  const filesSummary = task.files.length
    ? task.files.map((f) => `- ${f.path} (+${f.additions} / -${f.deletions}) [${f.status}]`).join('\n')
    : '(无文件改动)';
  const verifySummary = task.verifyResult
    ? `\n验收命令: ${task.verifyResult.command} => ${task.verifyResult.passed ? 'PASS' : `FAIL (exit ${task.verifyResult.exitCode})`}\n${task.verifyResult.output}`
    : '';
  const diffBlocks =
    maxDiffChars > 0
      ? task.files
          .slice(0, 8)
          .map((f) => `### ${f.path}\n\`\`\`diff\n${f.diff.slice(0, maxDiffChars)}\n\`\`\``)
          .join('\n\n')
      : '';
  const procSummary = task.process?.pid
    ? ` | 子进程: PID ${task.process.pid} (${task.process.phase}${task.process.exitCode !== null ? `, exit=${task.process.exitCode}` : ''}${task.process.exitSignal ? `, signal=${task.process.exitSignal}` : ''}${task.process.cleanExit === true ? ', 正常退出' : task.process.cleanExit === false ? ', 异常退出' : ''})`
    : task.process && task.process.phase !== 'idle'
      ? ` | 阶段: ${task.process.phase}`
      : '';
  const modelMeta = [
    task.sandbox,
    task.model || '默认模型',
    task.reasoningEffort || '默认思考',
  ].join(' / ');
  const elapsedSec = (Math.max(0, task.elapsedMs) / 1000).toFixed(1);
  const limitSummary = formatLimitSummaryLine(task);
  const logTail = includeLogs ? getLatestLogTail(task, 3000) : '';
  const usage = aggregateTaskUsage(task);

  return [
    `任务: ${task.title} (${task.id})`,
    `状态: ${task.status} | 耗时: ${elapsedSec}s | 规格: ${modelMeta} | 来源会话: ${task.conversationTitle} (#${task.conversationId})${procSummary}`,
    `目录: ${task.cwd} (分支: ${task.branch}) | Codex Session: ${task.codexSessionId || '无'}`,
    usage ? `用量与缓存: ${formatUsageInline(usage)}${usage.runCount > 1 ? ` (累计 ${usage.runCount} 轮)` : ''}` : '',
    limitSummary,
    `\nCodex 摘要:\n${task.lastMessage || task.errorMessage || '(暂无)'}`,
    `\n改动文件:\n${filesSummary}`,
    verifySummary,
    diffBlocks ? `\nDiff 预览:\n${diffBlocks}` : '',
    logTail ? `\n最近执行日志:\n\`\`\`\n${logTail}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildPresetLoopGuidance(settings: BridgeSettings): string {
  if (settings.delegationLoopMode === 'off') return '';
  const strictNote =
    settings.delegationLoopMode === 'strict'
      ? '（严格闭环已开启：本会话内工作区代码编辑将被钩子拦截，所有修改与返工必须回派 Codex）'
      : '（软引导闭环已开启：请自觉遵守角色分工，不要亲手修改工作区业务代码）';
  const resumeNote = settings.autoResumeRework
    ? '重新派发同一 task_id 时将默认自动续跑原 Codex 会话（codex exec resume），上下文连续且返工更快。'
    : '重新派发同一 task_id 时将启动全新 Codex 会话。';
  return [
    `\n## 编排与审核闭环协议 ${strictNote}`,
    '- 角色分工：Antigravity 仅负责架构规划、轻量化定位、任务拆解、代码审查与验收；Codex CLI 负责所有源码编写、重构、测试补全与审查返工。',
    '- 独立任务可以并行派发。派发返回 end_turn 时结束当前回合，桌面完成通知会带回 task_id 和 run_id，届时读取一次结果。',
    '- 仅对返回 wait 的任务调用 wait_codex_task，长等待使用 timeout_seconds=300，后续仅等待 pendingIds。stop 时停止编排并汇报。',
    `- 审核返工闭环：仅对有证据且影响本次验收的缺陷回派，注明未满足项和复核方法。建议可随交付简述。通过 dispatch_codex_task(task_id="<id>", prompt="...") 交回 Codex 并遵循本轮 nextAction。${resumeNote}`,
  ].join('\n');
}

function buildReviewLoopFooter(tasks: BridgeTask[], settings: BridgeSettings): string {
  const blocked = tasks.map(getReworkStopReason).filter(Boolean);
  if (blocked.length) return `\n${blocked.join('\n')}`;
  if (settings.delegationLoopMode === 'off') return '';
  const terminal = tasks.filter((t) => t.status === 'done' || t.status === 'failed');
  if (terminal.length === 0) return '';

  const needsRework = terminal.filter(
    (t) => t.status === 'failed' || (t.verifyResult && !t.verifyResult.passed),
  );
  const resumeHint = settings.autoResumeRework
    ? '（默认自动续跑原 Codex 会话，无需重复解释全部背景，直接给出精确问题与期望修复即可）'
    : '';
  const hardRule =
    settings.delegationLoopMode === 'strict'
      ? '禁止直接调用 edit_file / write_file 修改工作区源码（严格闭环钩子会拦截）。'
      : '请勿直接手动编辑工作区源码。';

  if (needsRework.length > 0) {
    const ids = needsRework.map((t) => t.id).join(', ');
    const targetId = needsRework.length === 1 ? needsRework[0].id : '<id>';
    return [
      `\n[Codex Bridge 闭环指令 · 检查失败原因]`,
      `存在失败或验收未通过的任务 (${ids})。${hardRule}`,
      `安全红线：若失败原因为限流 (429)、配额耗尽、认证/登录失效或账号/计费异常，请立即停止自动重试并如实汇报给用户，切勿反复重试触发风控。`,
      `若有证据表明本次改动或测试存在影响验收的缺陷，请调用 dispatch_codex_task(task_id="${targetId}", prompt="...") 派回 Codex 返工${resumeHint}，按返回的 nextAction 接续复核（首次失败后最多自动返工 3 次）。`,
    ].join('\n');
  }

  const singleId = terminal.length === 1 ? terminal[0].id : '<id>';
  return [
    `\n[Codex Bridge 闭环指令 · 审查与返工]`,
    `请核查上述 Codex 摘要、git diff 与验收结果。`,
    `若有证据表明本次需求未满足，或改动引入正确性、安全或数据丢失风险，${hardRule}请调用 dispatch_codex_task(task_id="${singleId}", prompt="<具体文件/问题/期望修改>") 交回 Codex 返工${resumeHint}，遵循派发返回的 nextAction。返工只复核原问题和受影响行为。验收通过即交付或推进已计划的下一项。纯审核任务交付发现即结束，普通建议不触发返工。`,
  ].join('\n');
}

function summarizeTaskMeta(task: BridgeTask) {
  const usage = aggregateTaskUsage(task);
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    project: task.project,
    branch: task.branch,
    cwd: task.cwd,
    sandbox: task.sandbox,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    conversationId: task.conversationId,
    conversationTitle: task.conversationTitle,
    elapsedMs: task.elapsedMs,
    fileCount: task.files.length,
    verifyPassed: task.verifyResult ? task.verifyResult.passed : null,
    ...(task.desktopWake ? { runId: task.desktopWake.runId, desktopDelivery: task.desktopWake.delivery } : {}),
    phase: task.process?.phase ?? 'idle',
    lastEventAt: task.process?.lastEventAt ?? null,
    errorMessage: task.errorMessage,
    ...(usage ? { usage: {
      ...usage,
      cacheHitRate: computeCacheHitRate(usage.inputTokens, usage.cachedInputTokens),
    } } : {}),
    ...(task.limitInfo ? { limitInfo: task.limitInfo } : {}),
    updatedAt: task.updatedAt,
  };
}

const APP_URI = 'ui://codex-bridge/app.html';
const TASK_CARD_URI = 'ui://codex-bridge/task-card.html';
const APP_MIME = 'text/html;profile=mcp-app';

function loadHtmlBundle(envVar: string, filename: string, missingMessage: string): string {
  const overridePath = process.env[envVar];
  if (overridePath && fs.existsSync(overridePath)) {
    return fs.readFileSync(overridePath, 'utf8');
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(__dirname, filename),
    path.join(__dirname, '..', 'dist', filename),
    path.join(__dirname, '..', '..', 'dist', filename),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return `<!DOCTYPE html><html><body><p>${missingMessage}</p></body></html>`;
}

function loadAppHtml(): string {
  return loadHtmlBundle(
    'CODEX_BRIDGE_APP_HTML',
    'app.html',
    'Codex Bridge UI bundle (dist/app.html) not found. Run npm run build.',
  );
}

function loadTaskCardHtml(): string {
  return loadHtmlBundle(
    'CODEX_BRIDGE_TASK_CARD_HTML',
    'task-card.html',
    'Codex Bridge Task Card UI bundle (dist/task-card.html) not found. Run npm run build.',
  );
}

let store!: BridgeStore;
let scheduler!: BridgeScheduler;

const server = new Server(
  {
    name: 'codex-bridge',
    version: '0.8.2',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

const TOOLS = [
  // ---- Model + App visible tools ----
  {
    name: 'open_codex_bridge',
    title: 'Codex Bridge',
    description:
      'Open or refresh the Codex Bridge panel (side pane or full page) for configuring presets (models, templates, concurrency, timeouts) and monitoring running Codex tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        focus_task_id: {
          type: 'string',
          description: 'Optional task ID to focus in the workbench.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional current Antigravity conversation ID.',
        },
        conversation_title: {
          type: 'string',
          description: 'Optional human-readable title of the current Antigravity conversation.',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex Bridge' },
          { type: 'global', title: 'Codex Bridge' },
        ],
      },
    },
  },
  {
    name: 'dispatch_codex_task',
    title: 'Dispatch Codex Task Directly',
    description:
      'Dispatch a task to the local official Codex CLI using panel presets. Follow nextAction: end_turn ends this turn until the desktop completion notification arrives. Use wait_codex_task only for runs returning wait. Set wait_seconds > 0 to explicitly wait inline.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Optional existing task ID to update and re-dispatch as a new Codex CLI run.',
        },
        title: { type: 'string', description: 'Short descriptive task title (required when creating a new task).' },
        prompt: {
          type: 'string',
          description:
            'Self-contained task instruction with target files, constraints, and acceptance criteria. Optional only if template_id supplies a prompt.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target project working directory (required when creating a new task).',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional source Antigravity conversation ID.',
        },
        conversation_title: {
          type: 'string',
          description: 'Optional short label for the source Antigravity conversation.',
        },
        cli_role: { type: 'string', enum: ['execute', 'review'], description: 'Choose the CLI defaults by task purpose. Requirements and code audits use review.' },
        template_id: {
          type: 'string',
          description:
            'Optional preset template ID from list_codex_presets. Inherits template sandbox, model, reasoning_effort, verify_command, ephemeral, and prepends template rules unless use_template_prompt is false.',
        },
        template_name: { type: 'string', description: 'Optional template display name.' },
        use_template_prompt: {
          type: 'boolean',
          description: 'When template_id is set, prepend the template fixed rules to prompt (default true).',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: 'Optional sandbox override. Omit to inherit template or panel defaultSandbox preset.',
        },
        verify_command: {
          type: 'string',
          description:
            'Optional host verification command run automatically after Codex exits (when panel allowAutoVerify is enabled).',
        },
        model: {
          type: 'string',
          description: 'Optional Codex CLI model override. Omit to inherit template or panel defaultModel preset.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
          description:
            'Optional Codex CLI model_reasoning_effort override. Omit to inherit template or panel defaultReasoningEffort preset.',
        },
        ephemeral: {
          type: 'boolean',
          description: 'Optional --ephemeral override. Omit to inherit template or panel defaultEphemeral preset.',
        },
        resume_session: {
          type: 'boolean',
          description:
        'Optional: when re-dispatching an existing task_id for review fixes, resume its previous Codex session via `codex exec resume` (defaults to panel autoResumeRework preset when cwd/sandbox are unchanged and ephemeral is false). Matching new tasks can reuse a session when conversationSessionReuse is enabled and share a worktree for writes when worktreeMode is also enabled. Set false to start a fresh session, bypass the conversation reuse lock, and give a new isolated write task its own worktree.',
        },
        wait_seconds: {
          type: 'number',
          description:
            'Optional seconds (0-300, default 0). Use 0 for desktop completion notifications or asynchronous fallback. Positive values select inline waiting.',
        },
      },
    },
  },
  {
    name: 'wait_codex_task',
    title: 'Wait for Codex Task(s)',
    description:
      'Wait without polling (default 300 seconds), returning compact status only. Follow nextAction: wait with ONLY pendingIds; review completed tasks once using get_codex_task; stop means end automatic orchestration and report to user (background Codex is not cancelled). Stops after 15 minutes without observable activity. In any mode, previously completed tasks do not short-circuit pending work.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Single task ID to wait for.',
        },
        task_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple task IDs to wait for (for parallel orchestration).',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Wait until "all" tasks finish (default) or "any" single task finishes.',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Max seconds to wait in this slice (1-300, default 300). Use 300 for unattended tasks.',
        },
      },
    },
  },
  {
    name: 'list_codex_tasks',
    title: 'List Codex Tasks & Queue Status',
    description:
      'List recent Codex Bridge tasks (metadata only, no cross-project private prompts) and current concurrency slots, queue depth, and binary readiness.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['waiting_approval', 'queued', 'working', 'done', 'failed', 'aborted'],
          description: 'Optional status filter.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory filter.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional conversation ID filter.',
        },
        limit: {
          type: 'number',
          description: 'Max number of tasks to return (default 20, max 50).',
        },
      },
    },
  },
  {
    name: 'cancel_codex_task',
    title: 'Cancel Codex Task',
    description:
      'Cancel a running or queued Codex task by task_id, or cancel all running and queued tasks in a conversation by conversation_id. Supply at least one ID. task_id takes precedence.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The task ID to cancel.' },
        conversation_id: { type: 'string', description: 'The conversation ID whose active tasks should be cancelled.' },
      },
    },
  },
  {
    name: 'push_codex_draft',
    title: 'Save Unexecuted Codex Draft (Optional)',
    description:
      'Save a task draft into the panel WITHOUT executing it. Only use this when the user explicitly asks to stage a draft for manual review; for normal unattended execution, use dispatch_codex_task directly.',
    inputSchema: {
      type: 'object',
      required: ['title', 'prompt', 'cwd', 'conversation_id', 'conversation_title'],
      properties: {
        title: { type: 'string', description: 'Short descriptive task title.' },
        prompt: {
          type: 'string',
          description: 'Complete fixed-instruction prompt with target files, constraints, and expected output.',
        },
        cwd: { type: 'string', description: 'Absolute path to the target project working directory.' },
        conversation_id: {
          type: 'string',
          description: 'Source Antigravity conversation ID that originated this draft.',
        },
        conversation_title: {
          type: 'string',
          description: 'Short label for the source Antigravity conversation.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: 'Sandbox mode: read-only for analysis, workspace-write for file edits.',
        },
        verify_command: {
          type: 'string',
          description: 'Optional shell verification command (e.g. npm test, pytest -q).',
        },
        cli_role: { type: 'string', enum: ['execute', 'review'], description: 'Choose the CLI defaults by task purpose. Requirements and code audits use review.' },
        template_id: { type: 'string', description: 'Optional template ID if drafted from a preset.' },
        template_name: { type: 'string', description: 'Optional template display name.' },
        model: {
          type: 'string',
          description: 'Optional Codex CLI model override. Empty uses panel/config.toml default.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
          description: 'Optional Codex CLI model_reasoning_effort override.',
        },
        ephemeral: {
          type: 'boolean',
          description: 'If true, runs Codex with --ephemeral without saving to Codex Desktop history.',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  {
    name: 'get_codex_task',
    title: 'Get Codex Task Result & Logs',
    description:
      'Retrieve the latest status, process phase, Codex summary, verification result, local git diff, and recent execution logs for a specific Codex Bridge task.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string', description: 'The task ID to inspect.' },
        run_id: { type: 'string', description: 'Pass the run ID from a desktop completion notification to review that exact run in its dispatching conversation.' },
        include_logs: {
          type: 'boolean',
          description: 'Include tail of recent execution logs (default true).',
        },
        max_diff_chars: {
          type: 'number',
          description: 'Max diff characters per file (default 4000, set 0 to omit diffs).',
        },
      },
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI },
    },
  },
  {
    name: 'list_codex_presets',
    title: 'List Panel Presets & Template Suites',
    description:
      'Read all user-configured panel presets (defaultModel, defaultReasoningEffort, defaultSandbox, maxConcurrent, overflowPolicy, timeoutMinutes, hourlyCap, allowAutoVerify, codexBinary status) and template suites so Antigravity can orchestrate tasks according to panel configuration.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },

  // ---- App-only tools (UI drives backend directly without spending model tokens) ----
  {
    name: 'app_get_task_card',
    title: 'Get Inline Task Card Data',
    description: 'Internal UI tool to refresh a single task card and lazy-load file diffs.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        max_diff_chars: { type: 'number' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_session_snapshot',
    title: 'Read Codex session snapshot',
    description: 'Read a page of visible session events, optionally before or after a byte cursor.',
    inputSchema: { type: 'object', required: ['task_id', 'run_id'], properties: { task_id: { type: 'string' }, run_id: { type: 'string' },
      before: { type: 'integer', minimum: 0 }, after: { type: 'integer', minimum: 0 } } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_open_live_terminal',
    title: '实时查看',
    description: 'Open a read-only terminal for the selected active run.',
    inputSchema: {
      type: 'object',
      required: ['task_id', 'run_id'],
      properties: { task_id: { type: 'string' }, run_id: { type: 'string' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_get_state',
    title: 'Get Bridge State',
    description: 'Internal UI tool to fetch latest tasks, templates, settings, and binary status.',
    inputSchema: { type: 'object', properties: { known_versions: { type: 'object', additionalProperties: { type: 'string' } } } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_draft',
    title: 'Update Draft',
    description: 'Internal UI tool to edit draft fields before dispatching.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write'] },
        verify_command: { type: 'string' },
        cli_role: { type: 'string', enum: ['execute', 'review'], description: 'Choose the CLI defaults by task purpose. Requirements and code audits use review.' },
        template_id: { type: 'string' },
        template_name: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: {
          type: 'string',
          enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
        },
        ephemeral: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_delete_task',
    title: 'Delete Task',
    description: 'Internal UI tool to remove a task from the bridge.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_dispatch_approved_task',
    title: 'Dispatch Task to Codex',
    description: 'Internal UI tool triggered only by explicit user button click to start a new Codex CLI run.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        continue_only: { type: 'boolean' },
        draft_prompt: { type: 'string' },
        approved_command: { type: 'string' },
        approved_cwd: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_cancel_task',
    title: 'Cancel Task',
    description: 'Internal UI tool to abort a running Codex process or remove a queued task.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        run_id: { type: 'string', description: 'When provided, only cancel this active run.' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_cancel_conversation',
    title: 'Cancel Conversation Tasks',
    description: 'Internal UI tool to cancel running and queued tasks in a conversation.',
    inputSchema: {
      type: 'object',
      required: ['conversation_id'],
      properties: { conversation_id: { type: 'string' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_run_doctor',
    title: 'Run Bridge Diagnostics',
    description: 'Internal UI tool to run read-only diagnostics for Codex Bridge.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_suites',
    title: 'Save Template Suites',
    description: 'Internal UI tool to save custom multi-set templates.',
    inputSchema: {
      type: 'object',
      required: ['suites'],
      properties: {
        suites: { type: 'array', items: { type: 'object' } },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_settings',
    title: 'Save Concurrency & Bridge Settings',
    description: 'Internal UI tool to persist concurrency limits, write locks, and codexPath.',
    inputSchema: {
      type: 'object',
      required: ['settings'],
      properties: {
        settings: { type: 'object' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_reset_hourly',
    title: 'Reset Hourly Counter',
    description: 'Internal UI tool to reset the local hourly dispatch counter.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_detect_codex',
    title: 'Re-detect Local Codex CLI',
    description: 'Internal UI tool to probe the local codex executable.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_refresh_quota',
    title: 'Refresh Local Codex Quota',
    description: 'Internal UI tool to read the latest local Codex quota snapshot once on demand.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Codex Bridge App',
      description: 'Orca-style interactive Codex CLI orchestrator UI.',
      mimeType: APP_MIME,
      _meta: {
        ui: { prefersBorder: false },
      },
    },
    {
      uri: TASK_CARD_URI,
      name: 'Codex Task Card',
      description: 'Inline chat result card for inspecting and acting on a Codex Bridge task.',
      mimeType: APP_MIME,
      _meta: {
        ui: { prefersBorder: true },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri === APP_URI) {
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: loadAppHtml(),
          _meta: {
            ui: { prefersBorder: false },
          },
        },
      ],
    };
  }
  if (request.params.uri === TASK_CARD_URI) {
    return {
      contents: [
        {
          uri: TASK_CARD_URI,
          mimeType: APP_MIME,
          text: loadTaskCardHtml(),
          _meta: {
            ui: { prefersBorder: true },
          },
        },
      ],
    };
  }
  throw new Error(`Unknown resource URI: ${request.params.uri}`);
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const desktopId = desktopConversationId(request.params._meta,
    Boolean(server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui']));

  const snapshotResult = (
    text: string,
    extra: Record<string, unknown> = {},
  ) => ({
    content: [{ type: 'text' as const, text }],
    structuredContent: {
      ...scheduler.getPanelState(),
      ...extra,
    },
  });

  switch (name) {
    case 'open_codex_bridge': {
      const snap = scheduler.getSnapshot();
      const focusTaskId = typeof args.focus_task_id === 'string' ? args.focus_task_id : undefined;
      const currentConversationId =
        typeof args.conversation_id === 'string' ? args.conversation_id : undefined;
      const currentConversationTitle =
        typeof args.conversation_title === 'string' ? args.conversation_title : undefined;
      return {
        content: [
          {
            type: 'text',
            text: `Codex Bridge is open. Running: ${snap.runningCount}/${snap.settings.maxConcurrent}, Queued: ${snap.queuedCount}, Total tasks: ${snap.tasks.length}. Codex CLI: ${snap.codexBinary.found ? `${snap.codexBinary.version || 'detected'} (${snap.codexBinary.source})` : 'not found'}.`,
          },
        ],
        structuredContent: {
          focusTaskId,
          currentConversationId,
          currentConversationTitle,
        },
      };
    }

    case 'dispatch_codex_task': {
      const waitSeconds = typeof args.wait_seconds === 'number' && Number.isFinite(args.wait_seconds)
        ? Math.max(0, Math.min(300, args.wait_seconds)) : 0;
      const canNotify = desktopId && waitSeconds === 0 && await probeDesktopSidecar(store.dataDir);
      const dispatch = await scheduler.dispatchAutonomousTask({
        taskId: typeof args.task_id === 'string' ? args.task_id : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
        conversationId: desktopId ?? (typeof args.conversation_id === 'string' ? args.conversation_id : undefined),
        desktopConversationId: canNotify ? desktopId : undefined,
        conversationTitle:
          typeof args.conversation_title === 'string' ? args.conversation_title : undefined,
        sandbox:
          args.sandbox === 'read-only' || args.sandbox === 'workspace-write'
            ? args.sandbox
            : undefined,
        verifyCommand: typeof args.verify_command === 'string' ? args.verify_command : undefined,
        cliRole: args.cli_role === 'review' || args.cli_role === 'execute' ? args.cli_role : undefined,
        templateId: typeof args.template_id === 'string' ? args.template_id : undefined,
        templateName: typeof args.template_name === 'string' ? args.template_name : undefined,
        useTemplatePrompt:
          typeof args.use_template_prompt === 'boolean' ? args.use_template_prompt : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        reasoningEffort:
          typeof args.reasoning_effort === 'string'
            ? normalizeReasoningEffort(args.reasoning_effort)
            : undefined,
        ephemeral: typeof args.ephemeral === 'boolean' ? args.ephemeral : undefined,
        resumeSession: typeof args.resume_session === 'boolean' ? args.resume_session : undefined,
      });

      if (!dispatch.ok || !dispatch.task) {
        return {
          content: [
            {
              type: 'text',
              text: `派发失败 (${dispatch.status}): ${dispatch.message}${dispatch.task ? ` (task_id=${dispatch.task.id})` : ''}`,
            },
          ],
          structuredContent: {
            ok: false,
            status: dispatch.status,
            message: dispatch.message,
            taskId: dispatch.task?.id ?? null,
          },
          isError: true,
        };
      }

      const task = dispatch.task;

      if (waitSeconds > 0 && (dispatch.status === 'started' || dispatch.status === 'queued')) {
        const waited = await scheduler.waitForTasks([task.id], {
          mode: 'all',
          timeoutMs: waitSeconds * 1000,
        });
        const latest = waited.tasks[0] ?? scheduler.getTask(task.id) ?? task;
        const settings = scheduler.getSnapshot().settings;
        const header = waited.stopReason ?? (waited.completed
          ? `任务已执行结束 (${latest.status})：`
          : `任务仍在执行中 (${latest.status}，已等待 ${waitSeconds}s，请调用 wait_codex_task(timeout_seconds=300) 等待)：`);
        const footer = waited.completed ? buildReviewLoopFooter([latest], settings) : '';
        return {
          content: [{ type: 'text', text: `${header}${waited.completed ? `\n\n${formatTaskDetail(latest)}${footer}` : ''}` }],
          structuredContent: {
            ok: true,
            dispatchStatus: dispatch.status,
            resumedSessionId: dispatch.resumedSessionId ?? null,
            completed: waited.completed,
            timedOut: waited.timedOut,
            stopReason: waited.stopReason,
            nextAction: waited.stopReason ? 'stop' : waited.completed ? 'review' : 'wait',
            task: summarizeTaskMeta(latest),
          },
        };
      }

      const snap = scheduler.getSnapshot();
      const modelMeta = [
        task.sandbox,
        task.model || '默认模型',
        task.reasoningEffort || '默认思考',
      ].join(' / ');
      return {
        content: [
          {
            type: 'text',
            text: [
              `已自动派发任务「${task.title}」(task_id=${task.id})`,
              `调度状态: ${dispatch.status} (${dispatch.message}) | 当前槽位: ${snap.runningCount}/${snap.settings.maxConcurrent} 运行中, ${snap.queuedCount} 排队中`,
              `项目: ${task.project} (${task.branch}) | 规格: ${modelMeta}${task.verifyCommand ? ` | 验收: ${task.verifyCommand}` : ''}`,
              task.desktopWake
                ? 'nextAction=end_turn。完成本批派发后结束当前回合。Codex 执行和验收结束后，桌面会话将收到本轮审查通知。'
                : `nextAction=wait。请使用 wait_codex_task(task_id="${task.id}") 等待完成。`,
            ].join('\n'),
          },
        ],
        structuredContent: {
          ok: true,
          dispatchStatus: dispatch.status,
          resumedSessionId: dispatch.resumedSessionId ?? null,
          taskId: task.id,
          nextAction: task.desktopWake ? 'end_turn' : 'wait',
          task: summarizeTaskMeta(task),
          runningCount: snap.runningCount,
          queuedCount: snap.queuedCount,
          maxConcurrent: snap.settings.maxConcurrent,
        },
      };
    }

    case 'wait_codex_task': {
      const ids: string[] = [];
      if (typeof args.task_id === 'string' && args.task_id.trim()) {
        ids.push(args.task_id.trim());
      }
      if (Array.isArray(args.task_ids)) {
        for (const item of args.task_ids) {
          if (typeof item === 'string' && item.trim()) ids.push(item.trim());
        }
      }
      if (ids.length === 0) {
        return {
          content: [{ type: 'text', text: '请提供 task_id 或 task_ids。' }],
          isError: true,
        };
      }
      const mode = args.mode === 'any' ? 'any' : 'all';
      const timeoutSeconds =
        typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
          ? Math.max(1, Math.min(300, args.timeout_seconds))
          : 300;

      const res = await scheduler.waitForTasks(ids, {
        mode,
        timeoutMs: timeoutSeconds * 1000,
      });

      const nextAction = res.stopReason ? 'stop' : res.completed ? 'review' : 'wait';
      const sections = [
        res.stopReason ?? (res.completed
          ? '等待条件已满足。仅对尚未审查的已结束任务调用 get_codex_task 获取结果。'
          : '本轮长等待结束。不要查询日志或分析等待过程，直接对 pendingIds 继续长等待。'),
        ...res.tasks.map((task) => `${task.id}: ${task.status}`),
      ];
      if (!res.stopReason && res.pendingIds.length) {
        sections.push(`后续仅等待未完成任务：wait_codex_task(task_ids=${JSON.stringify(res.pendingIds)}, timeout_seconds=300, mode="${mode}")。`);
      }

      return {
        content: [{ type: 'text', text: sections.join('\n\n') }],
        structuredContent: {
          completed: res.completed,
          timedOut: res.timedOut,
          stopReason: res.stopReason,
          nextAction,
          pendingIds: res.pendingIds,
          missingIds: res.missingIds,
          tasks: res.tasks.map((task) => ({
            id: task.id, status: task.status, lastEventAt: task.process?.lastEventAt ?? null,
            verifyPassed: task.verifyResult?.passed ?? null,
            reworkStopReason: getReworkStopReason(task),
          })),
        },
      };
    }

    case 'list_codex_tasks': {
      await scheduler.refreshLatestRateLimits();
      const snap = scheduler.getSnapshot();
      const statusFilter = typeof args.status === 'string' ? args.status : '';
      const cwdFilter =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? canonicalizeCwd(args.cwd).toLowerCase()
          : '';
      const convFilter = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(50, Math.round(args.limit)))
          : 20;

      const filtered = snap.tasks
        .filter((t) => (!statusFilter || t.status === statusFilter))
        .filter((t) => (!cwdFilter || canonicalizeCwd(t.cwd).toLowerCase() === cwdFilter))
        .filter((t) => (!convFilter || t.conversationId === convFilter))
        .slice(0, limit);

      const quotaSummary = formatRateLimitsInline(snap.codexRateLimits);
      const header = `槽位: ${snap.runningCount}/${snap.settings.maxConcurrent} 运行中, ${snap.queuedCount} 排队中 | 策略: ${snap.settings.overflowPolicy} | 本小时派发: ${snap.hourlyCounter.count}/${snap.settings.hourlyCap === 0 ? '不限' : snap.settings.hourlyCap} | Codex CLI: ${snap.codexBinary.found ? `${snap.codexBinary.version || 'ready'} (${snap.codexBinary.source})` : 'missing'}${quotaSummary ? `\n最近本地额度水位（只读观测）: ${quotaSummary}` : ''}`;
      const rows = filtered.length
        ? filtered
            .map(
              (t) =>
                `- [${t.status}] ${t.id} | ${t.title} | ${t.project} (${t.branch}) | ${t.sandbox} | ${(t.elapsedMs / 1000).toFixed(1)}s | files=${t.files.length}${t.verifyResult ? ` | verify=${t.verifyResult.passed ? 'PASS' : 'FAIL'}` : ''}`,
            )
            .join('\n')
        : '(暂无匹配任务)';

      return {
        content: [{ type: 'text', text: `${header}\n\n${rows}` }],
        structuredContent: {
          runningCount: snap.runningCount,
          queuedCount: snap.queuedCount,
          maxConcurrent: snap.settings.maxConcurrent,
          overflowPolicy: snap.settings.overflowPolicy,
          hourlyCounter: snap.hourlyCounter,
          hourlyCap: snap.settings.hourlyCap,
          codexBinary: snap.codexBinary,
          codexRateLimits: snap.codexRateLimits ?? null,
          tasks: filtered.map(summarizeTaskMeta),
        },
      };
    }

    case 'cancel_codex_task': {
      if (args.task_id === undefined) {
        if (typeof args.conversation_id !== 'string') {
          return {
            content: [{ type: 'text', text: '请提供 task_id 或 conversation_id。' }],
            isError: true,
          };
        }
        const res = scheduler.cancelConversationTasks(args.conversation_id);
        return {
          content: [{ type: 'text', text: res.message }],
          structuredContent: res,
          isError: !res.ok,
        };
      }
      const taskId = String(args.task_id || '').trim();
      const res = scheduler.cancelTask(taskId);
      return {
        content: [{ type: 'text', text: res.ok ? `已取消任务 ${taskId}: ${res.message}` : `取消失败: ${res.message}` }],
        structuredContent: {
          ok: res.ok,
          message: res.message,
          taskId,
          status: res.task?.status ?? null,
        },
        isError: !res.ok,
      };
    }

    case 'push_codex_draft': {
      const task = await scheduler.pushDraft({
        title: String(args.title || 'Codex Task'),
        prompt: String(args.prompt || ''),
        cwd: String(args.cwd || process.cwd()),
        conversationId: String(args.conversation_id || 'unknown'),
        conversationTitle: String(args.conversation_title || 'Antigravity 会话'),
        sandbox:
          args.sandbox === 'read-only' || args.sandbox === 'workspace-write'
            ? args.sandbox
            : undefined,
        verifyCommand: typeof args.verify_command === 'string' ? args.verify_command : '',
        cliRole: args.cli_role === 'review' || args.cli_role === 'execute' ? args.cli_role : undefined,
        templateId: typeof args.template_id === 'string' ? args.template_id : '',
        templateName: typeof args.template_name === 'string' ? args.template_name : '自定义指令',
        model: typeof args.model === 'string' ? args.model : undefined,
        reasoningEffort:
          typeof args.reasoning_effort === 'string'
            ? normalizeReasoningEffort(args.reasoning_effort)
            : undefined,
        ephemeral: typeof args.ephemeral === 'boolean' ? args.ephemeral : undefined,
      });

      const modelMeta = [
        task.model ? `model=${task.model}` : '',
        task.reasoningEffort ? `effort=${task.reasoningEffort}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return {
        content: [{ type: 'text', text: `已保存未执行草稿「${task.title}」(task_id=${task.id}, project=${task.project}, branch=${task.branch}, sandbox=${task.sandbox}${modelMeta ? `, ${modelMeta}` : ''})。如需直接执行请调用 dispatch_codex_task。` }],
        structuredContent: {
          focusTaskId: task.id,
          currentConversationId: task.conversationId,
          currentConversationTitle: task.conversationTitle,
        },
      };
    }

    case 'get_codex_task': {
      const taskId = String(args.task_id || '');
      const task = scheduler.getTask(taskId);
      if (!task) {
        return {
          content: [{ type: 'text', text: `未找到 task_id=${taskId} 对应的任务。` }],
          isError: true,
        };
      }
      if (args.run_id !== undefined && (!task.desktopWake || task.desktopWake.runId !== args.run_id ||
          task.desktopWake.conversationId !== desktopId || (task.status !== 'done' && task.status !== 'failed'))) {
        return {
          content: [{ type: 'text', text: '这条桌面通知已失效或属于其他会话。结束本次审查。' }],
          structuredContent: { nextAction: 'stop' },
        };
      }
      const includeLogs = typeof args.include_logs === 'boolean' ? args.include_logs : true;
      const maxDiffChars =
        typeof args.max_diff_chars === 'number' && Number.isFinite(args.max_diff_chars)
          ? args.max_diff_chars
          : 4000;

      const footer = buildReviewLoopFooter([task], scheduler.getSnapshot().settings);
      const result = {
        content: [
          {
            type: 'text',
            text: `${formatTaskDetail(task, { includeLogs, maxDiffChars })}${footer}`,
          },
        ],
        structuredContent: { task: {
          ...summarizeTaskMeta(task),
          lastMessage: task.lastMessage,
          verifyResult: task.verifyResult,
          files: task.files.map((file, index) => ({
            ...file,
            diff: index < 8 ? file.diff.slice(0, Math.max(0, Math.min(12_000, Math.round(maxDiffChars)))) : '',
          })),
          ...(includeLogs ? { logs: getLatestLogTail(task) } : {}),
        } },
      };
      if (typeof args.run_id === 'string') {
        acknowledgeDesktopRead(store.dataDir, args.run_id);
        result.structuredContent.task.desktopDelivery = 'read';
      }
      return result;
    }

    case 'list_codex_presets': {
      await scheduler.refreshLatestRateLimits();
      const snap = scheduler.getSnapshot();
      const s = snap.settings;
      const quotaSummary = formatRateLimitsInline(snap.codexRateLimits);
      const idleLimit = s.conversationSessionIdleMinutes > 0 ? `空闲 ${s.conversationSessionIdleMinutes} 分钟换新` : '不限空闲时长';
      const contextLimit = s.conversationSessionContextLimitPercent > 0 ? `上下文 ≥ ${s.conversationSessionContextLimitPercent}% 换新` : '不限上下文占用';
      const presetHeader = [
        '## 面板当前预设与护栏配置',
        `- Codex CLI: ${snap.codexBinary.found ? `${snap.codexBinary.version || 'ready'} (${snap.codexBinary.source})` : '未检测到'}`,
        `- 审核 CLI 默认模型: ${s.reviewDefaultModel || '(跟随 config.toml)'} | 默认思考强度: ${s.reviewDefaultReasoningEffort || '(跟随 config.toml)'}`,
        `- 执行 CLI 默认模型: ${s.defaultModel || '(跟随 ~/.codex/config.toml)'} | 默认思考强度: ${s.defaultReasoningEffort || '(跟随 config.toml)'}`,
        `- 可选模型列表: ${s.modelOptions.length ? s.modelOptions.join(', ') : '(空)'}`,
        `- 默认权限: ${s.defaultSandbox} | 默认 --ephemeral: ${s.defaultEphemeral} | 允许自动验收命令: ${s.allowAutoVerify}`,
        `- 委派闭环模式: ${s.delegationLoopMode} | 返工自动续跑原会话: ${s.autoResumeRework}`,
        `- 同对话复用 Codex 会话: ${s.conversationSessionReuse ? `开启（${idleLimit}，${contextLimit}）` : '关闭'}`,
        `- 独立工作树: ${s.worktreeMode ? '开启' : '关闭'}${s.worktreeMode && s.conversationSessionReuse ? '（同对话写任务串行复用同一工作树，不同对话并发隔离）' : ''}`,
        `- 并发槽位: ${snap.runningCount}/${s.maxConcurrent} 运行中, ${snap.queuedCount} 排队中 | 超限策略: ${s.overflowPolicy} | 同目录写锁: ${s.workspaceWriteLock}`,
        `- 单次超时上限: ${s.timeoutMinutes === 0 ? '不限' : `${s.timeoutMinutes} 分钟`} | 每小时软上限: ${snap.hourlyCounter.count}/${s.hourlyCap === 0 ? '不限' : s.hourlyCap}`,
        `- 自动扫描本机 Codex 额度: ${s.observeLocalQuota ? '开启' : '关闭'}`,
        ...(quotaSummary ? [`- 最近本地额度水位（只读观测）: ${quotaSummary}`] : []),
      ].join('\n');

      const suites = snap.suites;
      const lines = suites.map(
        (suite) =>
          `## ${suite.name} (${suite.id})\n` +
          suite.templates
            .map(
              (t) =>
                `- [${t.id}] ${t.name} | prompt=${t.prompt} | sandbox=${t.sandbox}${t.model ? ` | model=${t.model}` : ''}${t.reasoningEffort ? ` | effort=${t.reasoningEffort}` : ''}${t.ephemeral ? ' | ephemeral=true' : ''}${t.verifyCommand ? ` | verify=\`${t.verifyCommand}\`` : ''}`,
            )
            .join('\n'),
      );
      const loopGuidance = buildPresetLoopGuidance(s);
      return {
        content: [{ type: 'text', text: `${presetHeader}\n\n${lines.join('\n\n')}${loopGuidance}` }],
        structuredContent: {
          settings: s,
          codexBinary: snap.codexBinary,
          codexRateLimits: snap.codexRateLimits ?? null,
          runningCount: snap.runningCount,
          queuedCount: snap.queuedCount,
          hourlyCounter: snap.hourlyCounter,
          suites,
        },
      };
    }

    // ---- App-only handlers ----
    case 'app_get_task_card': {
      const taskId = String(args.task_id || '');
      const task = scheduler.getTask(taskId);
      if (!task) {
        return {
          content: [{ type: 'text', text: `未找到 task_id=${taskId} 对应的任务。` }],
          isError: true,
        };
      }
      const maxDiffChars =
        typeof args.max_diff_chars === 'number' && Number.isFinite(args.max_diff_chars)
          ? Math.max(0, Math.min(12_000, Math.round(args.max_diff_chars)))
          : 8000;
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          task: {
            ...summarizeTaskMeta(task),
            lastMessage: task.lastMessage,
            verifyResult: task.verifyResult,
            files: task.files.map((file, index) => ({
              ...file,
              diff: index < 12 ? file.diff.slice(0, maxDiffChars) : '',
            })),
            reworkStopReason: getReworkStopReason(task),
          },
        },
      };
    }

    case 'app_session_snapshot': {
      const task = scheduler.getTask(String(args.task_id));
      const run = task?.events.find(e => e.kind === 'run' && e.id === args.run_id);
      if (!task || !run) throw new Error('未找到所选运行');
      const cursor: { before?: number; after?: number } = {};
      for (const key of ['before', 'after'] as const) {
        const value = args[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('无效的会话游标');
        cursor[key] = value;
      }
      if (cursor.before !== undefined && cursor.after !== undefined) throw new Error('请选择一个翻页方向');
      const snapshot = await readSessionSnapshot(run.sessionId, cursor);
      // 文件读取期间任务可能已经结束，直接返回最新状态与本轮日志。
      const current = store.getTask(task.id) ?? task;
      const currentRun = current.events.find(e => e.kind === 'run' && e.id === run.id) ?? run;
      const elapsedMs = current.status === 'working' && current.startedAt
        ? Math.max(0, Date.now() - Date.parse(current.startedAt))
        : current.elapsedMs;
      const payload = {
        session: snapshot ?? null,
        protocolVersion: 2,
        ...(snapshot ? {} : { fallbackLog: currentRun.text }),
        taskStatus: current.status,
        elapsedMs,
        ...(current.process ? { processPhase: current.process.phase, lastEventAt: current.process.lastEventAt } : {}),
      } satisfies SessionSnapshotResponse;
      return {
        content: [],
        structuredContent: payload,
      };
    }

    case 'app_open_live_terminal':
      await scheduler.openLiveTerminal(String(args.task_id), String(args.run_id));
      return { content: [{ type: 'text', text: '实时终端已打开' }] };
    case 'app_get_state':
      await scheduler.refreshLatestRateLimits();
      if (args.known_versions && typeof args.known_versions === 'object' && !Array.isArray(args.known_versions)) {
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: scheduler.getPanelState(args.known_versions as Record<string, unknown>),
        };
      }
      return snapshotResult('ok');

    case 'app_update_draft': {
      const task = await scheduler.updateDraft({
        taskId: String(args.task_id || ''),
        title: typeof args.title === 'string' ? args.title : undefined,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
        sandbox:
          args.sandbox === 'workspace-write' || args.sandbox === 'read-only'
            ? args.sandbox
            : undefined,
        verifyCommand: typeof args.verify_command === 'string' ? args.verify_command : undefined,
        cliRole: args.cli_role === 'review' || args.cli_role === 'execute' ? args.cli_role : undefined,
        templateId: typeof args.template_id === 'string' ? args.template_id : undefined,
        templateName: typeof args.template_name === 'string' ? args.template_name : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        reasoningEffort:
          typeof args.reasoning_effort === 'string'
            ? (normalizeReasoningEffort(args.reasoning_effort) as ReasoningEffort)
            : undefined,
        ephemeral: typeof args.ephemeral === 'boolean' ? args.ephemeral : undefined,
      });
      return snapshotResult('updated', { focusTaskId: task.id });
    }

    case 'app_delete_task': {
      if (!scheduler.deleteTask(String(args.task_id || ''))) throw new Error('任务不存在或仍在执行，请刷新后重试');
      return snapshotResult('deleted');
    }

    case 'app_dispatch_approved_task': {
      if (args.continue_only !== true && typeof args.draft_prompt !== 'string') {
        throw new Error('派发时必须提供本次确认的完整指令');
      }
      const taskId = String(args.task_id || '');
      const task = scheduler.getTask(taskId);
      // 面板可从其他对话打开，续跑结果仍应交回原派单会话。
      const origin = task?.desktopWake?.conversationId ??
        (desktopId && desktopId === task?.conversationId ? desktopId : undefined);
      const res = scheduler.dispatchTask(taskId, {
        desktopConversationId: origin,
        continueOnly: args.continue_only === true,
        draftPrompt: typeof args.draft_prompt === 'string' ? args.draft_prompt : undefined,
        approvedCommand: typeof args.approved_command === 'string' ? args.approved_command : undefined,
        approvedCwd: typeof args.approved_cwd === 'string' ? args.approved_cwd : undefined,
      });
      return snapshotResult(res.message, { dispatch: res });
    }

    case 'app_cancel_task': {
      const taskId = String(args.task_id || '');
      if (args.run_id !== undefined) {
        const task = store.getTask(taskId);
        if (task?.status !== 'working' || task.events.filter(e => e.kind === 'run').at(-1)?.id !== args.run_id) {
          throw new Error('本轮任务已结束，请刷新面板。');
        }
      }
      const res = scheduler.cancelTask(taskId);
      return snapshotResult(res.message, { dispatch: res });
    }

    case 'app_cancel_conversation': {
      const res = scheduler.cancelConversationTasks(typeof args.conversation_id === 'string' ? args.conversation_id : '');
      return snapshotResult(res.message, { dispatch: res });
    }

    case 'app_run_doctor': {
      const report = await runDoctorReport({ dataDir: store.dataDir, customCodexPath: store.getSettings().codexPath });
      return {
        content: [{ type: 'text', text: formatDoctorReport(report) }],
        structuredContent: { report },
      };
    }

    case 'app_save_suites': {
      const suites = Array.isArray(args.suites) ? (args.suites as TemplateSuite[]) : [];
      scheduler.saveSuites(suites);
      return snapshotResult('saved suites');
    }

    case 'app_save_settings': {
      const patch = (args.settings ?? {}) as Partial<BridgeSettings>;
      const updated = scheduler.saveSettings(patch);
      if (updated.observeLocalQuota && patch.observeLocalQuota === true) {
        await scheduler.refreshLatestRateLimits(true);
      }
      return snapshotResult('saved settings');
    }

    case 'app_reset_hourly': {
      scheduler.resetHourlyCounter();
      return snapshotResult('hourly counter reset');
    }

    case 'app_detect_codex': {
      scheduler.refreshCodexBinary();
      return snapshotResult('codex binary refreshed');
    }

    case 'app_refresh_quota': {
      const rl = await scheduler.refreshLatestRateLimits(true, undefined, { manual: true });
      return snapshotResult(rl ? 'quota refreshed' : 'no local quota found');
    }

    default:
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
});

async function main(): Promise<void> {
  const dataDir = resolveDataDir();
  // Acquire ownership before startup recovery can modify another server's tasks.
  const lock = await acquireDataDirLock(dataDir);
  try {
    cleanupStaleOutputFiles();
    store = new BridgeStore(dataDir, {
      onRecoverActivePid: (pid, _taskId, pidStartTime, launcherName) => cleanupOrphanCodexPid(pid, pidStartTime, launcherName),
    });
    scheduler = new BridgeScheduler(store, new CodexCliRunner(), new LocalGitHelper());
  } catch (err) {
    lock.release();
    throw err;
  }

  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= scheduler.shutdown(true).finally(() => lock.release());
  const exitAfterShutdown = () => {
    void shutdown().then(() => process.exit(0), err => {
      console.error('[codex-bridge] Shutdown failed:', err);
      process.exit(1);
    });
  };
  process.on('SIGINT', exitAfterShutdown);
  process.on('SIGTERM', exitAfterShutdown);

  const transport = new StdioServerTransport();
  transport.onclose = exitAfterShutdown;
  process.stdin.once('end', exitAfterShutdown);
  process.stdin.once('close', exitAfterShutdown);

  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[codex-bridge] fatal error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
