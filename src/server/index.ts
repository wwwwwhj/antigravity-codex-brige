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
import { cleanupOrphanCodexPid, LocalGitHelper } from './git-utils.ts';
import { BridgeScheduler } from './scheduler.ts';
import { BridgeStore } from './store.ts';
import type { BridgeSettings, ReasoningEffort, SandboxMode, TemplateSuite } from '../shared/types.ts';
import { normalizeReasoningEffort } from '../shared/default-presets.ts';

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
      'Open or refresh the Orca-style Codex Bridge panel (side pane or full page) showing all cross-project Codex drafts, running sessions, templates, and concurrency settings.',
    inputSchema: {
      type: 'object',
      properties: {
        focus_task_id: {
          type: 'string',
          description: 'Optional task ID to focus in the workbench.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional current Antigravity conversation ID for cross-conversation warnings.',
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
    name: 'push_codex_draft',
    title: 'Push Codex Task Draft',
    description:
      'Push a structured fixed-instruction task draft into the Codex Bridge panel for manual user approval. NEVER executes Codex automatically; the user reviews and clicks Dispatch in the UI.',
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
          description: 'Optional Codex CLI model override (e.g. gpt-5.4, gpt-5.3-codex). Empty uses config.toml default.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
          description: 'Optional Codex CLI model_reasoning_effort override. Empty uses config.toml default.',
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
    title: 'Get Codex Task Result',
    description:
      'Retrieve the latest status, Codex summary, verification result, and local git diff for a specific Codex Bridge task so Antigravity can review the work.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string', description: 'The task ID to inspect.' },
      },
    },
  },
  {
    name: 'list_codex_presets',
    title: 'List Codex Template Suites',
    description:
      'List all user-configured template suites and fixed-instruction presets stored in Codex Bridge so Antigravity can align drafts with user standards.',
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
    description: 'Internal UI tool triggered only by explicit user button click to launch or resume Codex CLI.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        draft_prompt: { type: 'string' },
        followup_prompt: { type: 'string' },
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

    case 'push_codex_draft': {
      const task = await scheduler.pushDraft({
        title: String(args.title || 'Codex Task'),
        prompt: String(args.prompt || ''),
        cwd: String(args.cwd || process.cwd()),
        conversationId: String(args.conversation_id || 'unknown'),
        conversationTitle: String(args.conversation_title || 'Antigravity 会话'),
        sandbox: (args.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only') as SandboxMode,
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
        content: [{ type: 'text', text: `已推送草稿「${task.title}」(task_id=${task.id}, project=${task.project}, branch=${task.branch}, sandbox=${task.sandbox}${modelMeta ? `, ${modelMeta}` : ''}) 至 Codex Bridge 面板，等待用户手动确认后派发。` }],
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
      const filesSummary = task.files.length
        ? task.files.map((f) => `- ${f.path} (+${f.additions} / -${f.deletions}) [${f.status}]`).join('\n')
        : '(无文件改动)';
      const verifySummary = task.verifyResult
        ? `\n验收命令: ${task.verifyResult.command} => ${task.verifyResult.passed ? 'PASS' : `FAIL (exit ${task.verifyResult.exitCode})`}\n${task.verifyResult.output}`
        : '';
      const diffBlocks = task.files
        .slice(0, 8)
        .map((f) => `### ${f.path}\n\`\`\`diff\n${f.diff.slice(0, 4000)}\n\`\`\``)
        .join('\n\n');

      const procSummary = task.process?.pid
        ? ` | 子进程: PID ${task.process.pid} (${task.process.phase}${task.process.exitCode !== null ? `, exit=${task.process.exitCode}` : ''}${task.process.exitSignal ? `, signal=${task.process.exitSignal}` : ''}${task.process.cleanExit === true ? ', 正常退出' : task.process.cleanExit === false ? ', 异常退出' : ''})`
        : '';

      return {
        content: [
          {
            type: 'text',
            text: [
              `任务: ${task.title} (${task.id})`,
              `状态: ${task.status} | 来源会话: ${task.conversationTitle} (#${task.conversationId})${procSummary}`,
              `目录: ${task.cwd} (分支: ${task.branch}) | Codex Session: ${task.codexSessionId || '无'}`,
              `\nCodex 摘要:\n${task.lastMessage || task.errorMessage || '(暂无)'}`,
              `\n改动文件:\n${filesSummary}`,
              verifySummary,
              diffBlocks ? `\nDiff 预览:\n${diffBlocks}` : '',
            ].join('\n'),
          },
        ],
        structuredContent: { task },
      };
    }

    case 'list_codex_presets': {
      const suites = store.getSuites();
      const lines = suites.map(
        (s) =>
          `## ${s.name} (${s.id})\n` +
          s.templates
            .map(
              (t) =>
                `- [${t.id}] ${t.name} | sandbox=${t.sandbox}${t.model ? ` | model=${t.model}` : ''}${t.reasoningEffort ? ` | effort=${t.reasoningEffort}` : ''}${t.verifyCommand ? ` | verify=\`${t.verifyCommand}\`` : ''}`,
            )
            .join('\n'),
      );
      return {
        content: [{ type: 'text', text: lines.join('\n\n') }],
        structuredContent: { suites },
      };
    }

    // ---- App-only handlers ----
    case 'app_get_state':
      return snapshotResult('ok');

    case 'app_create_draft': {
      const task = await scheduler.pushDraft({
        title: String(args.title || '新建 Codex 草稿'),
        prompt: String(args.prompt || ''),
        cwd: String(args.cwd || process.cwd()),
        conversationId: String(args.conversation_id || 'manual'),
        conversationTitle: String(args.conversation_title || '面板手动创建'),
        sandbox: (args.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only') as SandboxMode,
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
      const draftPrompt = typeof args.draft_prompt === 'string' ? args.draft_prompt : undefined;
      const followupPrompt = typeof args.followup_prompt === 'string' ? args.followup_prompt : undefined;
      if ((draftPrompt === undefined) === (followupPrompt === undefined)) {
        throw new Error('派发时必须提供本次确认的固定指令或返工指令');
      }
      const res = scheduler.dispatchTask(
        String(args.task_id || ''),
        followupPrompt,
        typeof args.approved_command === 'string' ? args.approved_command : undefined,
        typeof args.approved_cwd === 'string' ? args.approved_cwd : undefined,
        draftPrompt,
      );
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
