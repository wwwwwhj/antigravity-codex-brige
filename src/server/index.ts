import fs from 'node:fs';
import net from 'node:net';
import { createHash } from 'node:crypto';
import os from 'node:os';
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
import { canonicalizeCwd, cleanupOrphanCodexPid, LocalGitHelper } from './git-utils.ts';
import { BridgeScheduler } from './scheduler.ts';
import { BridgeStore } from './store.ts';
import type {
  BridgeSettings,
  BridgeTask,
  ReasoningEffort,
  SandboxMode,
  TemplateSuite,
} from '../shared/types.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';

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
  const logTail = includeLogs ? getLatestLogTail(task, 3000) : '';

  return [
    `任务: ${task.title} (${task.id})`,
    `状态: ${task.status} | 耗时: ${elapsedSec}s | 规格: ${modelMeta} | 来源会话: ${task.conversationTitle} (#${task.conversationId})${procSummary}`,
    `目录: ${task.cwd} (分支: ${task.branch}) | Codex Session: ${task.codexSessionId || '无'}`,
    `\nCodex 摘要:\n${task.lastMessage || task.errorMessage || '(暂无)'}`,
    `\n改动文件:\n${filesSummary}`,
    verifySummary,
    diffBlocks ? `\nDiff 预览:\n${diffBlocks}` : '',
    logTail ? `\n最近执行日志:\n\`\`\`\n${logTail}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function summarizeTaskMeta(task: BridgeTask) {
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
    phase: task.process?.phase ?? 'idle',
    lastEventAt: task.process?.lastEventAt ?? null,
    errorMessage: task.errorMessage,
    updatedAt: task.updatedAt,
  };
}

const APP_URI = 'ui://codex-bridge/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function resolveDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return path.resolve(val);
    }
  }
  if (process.env.CODEX_BRIDGE_DATA_DIR) {
    return path.resolve(process.env.CODEX_BRIDGE_DATA_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'codex-bridge');
}

function loadAppHtml(): string {
  const overridePath = process.env.CODEX_BRIDGE_APP_HTML;
  if (overridePath && fs.existsSync(overridePath)) {
    return fs.readFileSync(overridePath, 'utf8');
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(__dirname, 'app.html'),
    path.join(__dirname, '..', 'dist', 'app.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return '<!DOCTYPE html><html><body><p>Codex Bridge UI bundle (dist/app.html) not found. Run npm run build.</p></body></html>';
}

async function probeSocketAlive(endpoint: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = net.createConnection(endpoint);
    const done = (alive: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(alive);
    };
    sock.once('connect', () => done(true));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        done(false);
      } else {
        done(true);
      }
    });
  });
}

async function acquireDataDirLock(dataDir: string): Promise<{ release: () => void }> {
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalDir = fs.realpathSync.native(dataDir);
  const dirId = createHash('sha256')
    .update(process.platform === 'win32' ? canonicalDir.toLowerCase() : canonicalDir)
    .digest('hex')
    .slice(0, 32);
  const pipeName = 'codex-bridge-' + dirId;
  const isFsSocket = process.platform !== 'win32' && process.platform !== 'linux';
  const endpoint =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\' + pipeName
      : process.platform === 'linux'
        ? '\0' + pipeName
        : path.join(os.tmpdir(), pipeName + '.sock');

  const listenOnce = () =>
    new Promise<net.Server>((resolve, reject) => {
      const srv = net.createServer((socket) => socket.destroy());
      srv.once('error', (err) => {
        try {
          srv.close();
        } catch {
          // ignore
        }
        reject(err);
      });
      srv.listen(endpoint, () => resolve(srv));
    });

  let owner: net.Server;
  try {
    owner = await listenOnce();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE' && isFsSocket) {
      const alive = await probeSocketAlive(endpoint);
      if (!alive) {
        try {
          fs.unlinkSync(endpoint);
        } catch {
          // ignore unlink race
        }
        try {
          owner = await listenOnce();
        } catch (retryErr) {
          if ((retryErr as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE') {
            throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
          }
          throw retryErr;
        }
      } else {
        throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
      }
    } else if (code === 'EADDRINUSE') {
      throw new Error(`数据目录已由另一个服务占用: ${dataDir}`);
    } else {
      throw error;
    }
  }
  owner.unref();

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        owner.close();
      } catch {
        // ignore
      }
      if (isFsSocket) {
        try {
          if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint);
        } catch {
          // ignore
        }
      }
    },
  };
}

let store!: BridgeStore;
let scheduler!: BridgeScheduler;

const server = new Server(
  {
    name: 'codex-bridge',
    version: '0.1.0',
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
      'Directly create (or update an existing non-running task via task_id) and IMMEDIATELY dispatch a task to the local official Codex CLI with ZERO manual approval gate. Automatically inherits panel presets (defaultModel, defaultReasoningEffort, defaultSandbox, timeout, queue policy, template settings) unless explicitly overridden. Use wait_seconds > 0 to wait inline or 0 (default) to run asynchronously and follow up with wait_codex_task.',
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
        wait_seconds: {
          type: 'number',
          description:
            'Optional seconds (0-300, default 0) to wait inline for task completion before returning. For long tasks, prefer 0 + wait_codex_task.',
        },
      },
    },
  },
  {
    name: 'wait_codex_task',
    title: 'Wait for Codex Task(s)',
    description:
      'Block cleanly (event-driven, zero polling) until one or more Codex tasks finish (done/failed/aborted) or until timeout_seconds elapses. For very long tasks, call repeatedly if timed_out is true; returns progress and recent log tail on timeout, or full summary and diff on completion.',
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
          description: 'Max seconds to wait in this slice (1-300, default 120).',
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
      'Abort a currently running Codex CLI task (terminating its process tree) or remove a queued task from the local FIFO queue.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string', description: 'The task ID to cancel.' },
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
    name: 'app_get_state',
    title: 'Get Bridge State',
    description: 'Internal UI tool to fetch latest tasks, templates, settings, and binary status.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_draft',
    title: 'Create Manual Draft',
    description: 'Internal UI tool to create a manual draft for a project.',
    inputSchema: {
      type: 'object',
      required: ['cwd'],
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        conversation_id: { type: 'string' },
        conversation_title: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write'] },
        verify_command: { type: 'string' },
        template_id: { type: 'string' },
        template_name: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: {
          type: 'string',
          enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
        },
      },
    },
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
      required: ['task_id', 'draft_prompt'],
      properties: {
        task_id: { type: 'string' },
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
      },
    },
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
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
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
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  const args = (rawArgs ?? {}) as Record<string, unknown>;

  const snapshotResult = (
    text: string,
    extra: Record<string, unknown> = {},
  ) => ({
    content: [{ type: 'text' as const, text }],
    structuredContent: {
      snapshot: scheduler.getSnapshot(),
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
      const dispatch = await scheduler.dispatchAutonomousTask({
        taskId: typeof args.task_id === 'string' ? args.task_id : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
        conversationId: typeof args.conversation_id === 'string' ? args.conversation_id : undefined,
        conversationTitle:
          typeof args.conversation_title === 'string' ? args.conversation_title : undefined,
        sandbox:
          args.sandbox === 'read-only' || args.sandbox === 'workspace-write'
            ? args.sandbox
            : undefined,
        verifyCommand: typeof args.verify_command === 'string' ? args.verify_command : undefined,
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
      const waitSeconds =
        typeof args.wait_seconds === 'number' && Number.isFinite(args.wait_seconds)
          ? Math.max(0, Math.min(300, args.wait_seconds))
          : 0;

      if (waitSeconds > 0 && (dispatch.status === 'started' || dispatch.status === 'queued')) {
        const waited = await scheduler.waitForTasks([task.id], {
          mode: 'all',
          timeoutMs: waitSeconds * 1000,
        });
        const latest = waited.tasks[0] ?? scheduler.getTask(task.id) ?? task;
        const header = waited.completed
          ? `任务已执行结束 (${latest.status})：`
          : `任务仍在执行中 (${latest.status}，已等待 ${waitSeconds}s，请继续调用 wait_codex_task 等待)：`;
        return {
          content: [{ type: 'text', text: `${header}\n\n${formatTaskDetail(latest)}` }],
          structuredContent: {
            ok: true,
            dispatchStatus: dispatch.status,
            completed: waited.completed,
            timedOut: waited.timedOut,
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
              `后续请使用 wait_codex_task(task_id="${task.id}") 等待完成，或 get_codex_task 查看实时进度与日志。`,
            ].join('\n'),
          },
        ],
        structuredContent: {
          ok: true,
          dispatchStatus: dispatch.status,
          taskId: task.id,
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
          : 120;

      const res = await scheduler.waitForTasks(ids, {
        mode,
        timeoutMs: timeoutSeconds * 1000,
      });

      const sections: string[] = [];
      sections.push(
        res.completed
          ? `等待条件已满足 (mode=${mode})。`
          : `等待超时 (${timeoutSeconds}s)，仍有 ${res.pendingIds.length} 个任务未结束（可继续调用 wait_codex_task 或 cancel_codex_task）。`,
      );
      if (res.missingIds.length > 0) {
        sections.push(`未找到的任务 ID: ${res.missingIds.join(', ')}`);
      }
      for (const t of res.tasks) {
        if (res.tasks.length === 1) {
          sections.push(formatTaskDetail(t));
        } else {
          const logTail = t.status === 'working' || t.status === 'failed' ? getLatestLogTail(t, 800) : '';
          sections.push(
            [
              `### ${t.title} (${t.id}) — ${t.status} | ${(t.elapsedMs / 1000).toFixed(1)}s | files=${t.files.length}${t.verifyResult ? ` | verify=${t.verifyResult.passed ? 'PASS' : 'FAIL'}` : ''}`,
              t.lastMessage ? `摘要: ${t.lastMessage.slice(0, 600)}` : '',
              t.errorMessage ? `错误: ${t.errorMessage}` : '',
              logTail ? `日志尾部:\n\`\`\`\n${logTail}\n\`\`\`` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }
      }

      return {
        content: [{ type: 'text', text: sections.join('\n\n') }],
        structuredContent: {
          completed: res.completed,
          timedOut: res.timedOut,
          pendingIds: res.pendingIds,
          missingIds: res.missingIds,
          tasks: res.tasks.map(summarizeTaskMeta),
        },
      };
    }

    case 'list_codex_tasks': {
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

      const header = `槽位: ${snap.runningCount}/${snap.settings.maxConcurrent} 运行中, ${snap.queuedCount} 排队中 | 策略: ${snap.settings.overflowPolicy} | 本小时派发: ${snap.hourlyCounter.count}/${snap.settings.hourlyCap === 0 ? '不限' : snap.settings.hourlyCap} | Codex CLI: ${snap.codexBinary.found ? `${snap.codexBinary.version || 'ready'} (${snap.codexBinary.source})` : 'missing'}`;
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
          tasks: filtered.map(summarizeTaskMeta),
        },
      };
    }

    case 'cancel_codex_task': {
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
      const includeLogs = typeof args.include_logs === 'boolean' ? args.include_logs : true;
      const maxDiffChars =
        typeof args.max_diff_chars === 'number' && Number.isFinite(args.max_diff_chars)
          ? args.max_diff_chars
          : 4000;

      return {
        content: [
          {
            type: 'text',
            text: formatTaskDetail(task, { includeLogs, maxDiffChars }),
          },
        ],
        structuredContent: { task },
      };
    }

    case 'list_codex_presets': {
      const snap = scheduler.getSnapshot();
      const s = snap.settings;
      const presetHeader = [
        '## 面板当前预设与护栏配置',
        `- Codex CLI: ${snap.codexBinary.found ? `${snap.codexBinary.version || 'ready'} (${snap.codexBinary.source})` : '未检测到'}`,
        `- 默认模型: ${s.defaultModel || '(跟随 ~/.codex/config.toml)'} | 默认思考强度: ${s.defaultReasoningEffort || '(跟随 config.toml)'}`,
        `- 可选模型列表: ${s.modelOptions.length ? s.modelOptions.join(', ') : '(空)'}`,
        `- 默认权限: ${s.defaultSandbox} | 默认 --ephemeral: ${s.defaultEphemeral} | 允许自动验收命令: ${s.allowAutoVerify}`,
        `- 并发槽位: ${snap.runningCount}/${s.maxConcurrent} 运行中, ${snap.queuedCount} 排队中 | 超限策略: ${s.overflowPolicy} | 同目录写锁: ${s.workspaceWriteLock}`,
        `- 单次超时上限: ${s.timeoutMinutes === 0 ? '不限' : `${s.timeoutMinutes} 分钟`} | 每小时软上限: ${snap.hourlyCounter.count}/${s.hourlyCap === 0 ? '不限' : s.hourlyCap}`,
      ].join('\n');

      const suites = snap.suites;
      const lines = suites.map(
        (suite) =>
          `## ${suite.name} (${suite.id})\n` +
          suite.templates
            .map(
              (t) =>
                `- [${t.id}] ${t.name} | sandbox=${t.sandbox}${t.model ? ` | model=${t.model}` : ''}${t.reasoningEffort ? ` | effort=${t.reasoningEffort}` : ''}${t.ephemeral ? ' | ephemeral=true' : ''}${t.verifyCommand ? ` | verify=\`${t.verifyCommand}\`` : ''}`,
            )
            .join('\n'),
      );
      return {
        content: [{ type: 'text', text: `${presetHeader}\n\n${lines.join('\n\n')}` }],
        structuredContent: {
          settings: s,
          codexBinary: snap.codexBinary,
          runningCount: snap.runningCount,
          queuedCount: snap.queuedCount,
          hourlyCounter: snap.hourlyCounter,
          suites,
        },
      };
    }

    // ---- App-only handlers ----
    case 'app_get_state':
      return snapshotResult('ok');

    case 'app_create_draft': {
      const task = await scheduler.pushDraft({
        title: String(args.title || '新建 Codex 任务'),
        prompt: String(args.prompt || ''),
        cwd: String(args.cwd || process.cwd()),
        conversationId: String(args.conversation_id || 'manual'),
        conversationTitle: String(args.conversation_title || '面板手动创建'),
        sandbox:
          args.sandbox === 'read-only' || args.sandbox === 'workspace-write'
            ? args.sandbox
            : undefined,
        verifyCommand: typeof args.verify_command === 'string' ? args.verify_command : '',
        templateId: typeof args.template_id === 'string' ? args.template_id : '',
        templateName: typeof args.template_name === 'string' ? args.template_name : '自由指令',
        model: typeof args.model === 'string' ? args.model : undefined,
        reasoningEffort:
          typeof args.reasoning_effort === 'string'
            ? normalizeReasoningEffort(args.reasoning_effort)
            : undefined,
      });
      return snapshotResult('created', { focusTaskId: task.id });
    }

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
      if (typeof args.draft_prompt !== 'string') {
        throw new Error('派发时必须提供本次确认的完整指令');
      }
      const res = scheduler.dispatchTask(String(args.task_id || ''), {
        draftPrompt: args.draft_prompt,
        approvedCommand: typeof args.approved_command === 'string' ? args.approved_command : undefined,
        approvedCwd: typeof args.approved_cwd === 'string' ? args.approved_cwd : undefined,
      });
      return snapshotResult(res.message, { dispatch: res });
    }

    case 'app_cancel_task': {
      const res = scheduler.cancelTask(String(args.task_id || ''));
      return snapshotResult(res.message, { dispatch: res });
    }

    case 'app_save_suites': {
      const suites = Array.isArray(args.suites) ? (args.suites as TemplateSuite[]) : [];
      scheduler.saveSuites(suites);
      return snapshotResult('saved suites');
    }

    case 'app_save_settings': {
      const patch = (args.settings ?? {}) as Partial<BridgeSettings>;
      scheduler.saveSettings(patch);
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
      onRecoverActivePid: (pid) => {
        cleanupOrphanCodexPid(pid);
      },
    });
    scheduler = new BridgeScheduler(store, new CodexCliRunner(), new LocalGitHelper());
  } catch (err) {
    lock.release();
    throw err;
  }

  let cleanedUp = false;
  const shutdown = (force = false) => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      scheduler.shutdown(force);
    } finally {
      lock.release();
    }
  };

  process.once('SIGINT', () => {
    shutdown(true);
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    shutdown(true);
    process.exit(0);
  });
  process.once('exit', () => {
    shutdown(true);
  });

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    shutdown(true);
  };
  process.stdin.once('end', () => shutdown(true));
  process.stdin.once('close', () => shutdown(true));

  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[codex-bridge] fatal error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
