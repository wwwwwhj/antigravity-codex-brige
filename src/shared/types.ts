export type SandboxMode = 'read-only' | 'workspace-write';

export type ReasoningEffort = '' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type TaskStatus =
  | 'waiting_approval'
  | 'queued'
  | 'working'
  | 'done'
  | 'failed'
  | 'aborted';

export type OverflowPolicy = 'block' | 'queue';

export type DelegationLoopMode = 'strict' | 'advisory' | 'off';

export type DesktopDelivery = 'pending' | 'unconfirmed' | 'sent' | 'read' | 'failed';

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail';

export type DoctorCheck = {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  detail?: string;
  hint?: string;
};

export type DoctorReport = {
  ok: boolean;
  generatedAt: string;
  checks: DoctorCheck[];
};

export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAtIso: string | null;
}

export type RateLimitSourceKind = 'bridge' | 'local_codex';

export interface CodexRateLimitsSnapshot {
  capturedAt: string;
  sourceSessionId?: string;
  sourceKind?: RateLimitSourceKind;
  sourceOriginator?: string | null;
  sourceClient?: string | null;
  sourceTaskId?: string | null;
  sourceTaskTitle?: string | null;
  planType?: string | null;
  limitId?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
}

export type TaskFailureKind = 'usage_limit' | 'rate_limit' | 'auth' | 'other';

export interface TaskLimitInfo {
  kind: Exclude<TaskFailureKind, 'other'>;
  retryAfterIso: string | null;
  retryAfterSource: 'rollout' | 'message' | null;
  codexErrorInfo?: string | null;
  rateLimits?: CodexRateLimitsSnapshot | null;
}

export interface SessionRunMeta {
  cwd: string;
  sandbox: SandboxMode;
  ephemeral: boolean;
}

export type ProcessPhase =
  | 'idle'
  | 'spawning'
  | 'running'
  | 'exiting'
  | 'verifying'
  | 'exited';

export interface ProcessState {
  pid: number | null;
  pidStartTime: string | null;
  launcherName?: string;
  phase: ProcessPhase;
  exitCode: number | null;
  exitSignal: string | null;
  cleanExit: boolean | null;
  lastEventAt: string | null;
  exitedAt: string | null;
}

export interface DiffFileEntry {
  path: string;
  absPath: string;
  status: string;
  additions: number;
  deletions: number;
  diff: string;
}

export interface VerifyResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

export interface SessionPlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface SessionEntry {
  kind: 'user' | 'assistant' | 'reasoning' | 'command' | 'tool' | 'patch' | 'plan' | 'output' | 'error' | 'status';
  text: string;
  callId?: string;
  label?: string;
  phase?: 'commentary' | 'final_answer';
  exitCode?: number;
  durationSec?: number;
  replaceOutput?: boolean;
  files?: string[];
  plan?: SessionPlanStep[];
  timestamp?: string;
}

export interface SessionPage {
  sessionId: string;
  entries: SessionEntry[];
  before: number;
  after: number;
  moreAfter: boolean;
}

export interface SessionSnapshotResponse {
  session: SessionPage | null;
  protocolVersion?: number;
  fallbackLog?: string;
  taskStatus?: TaskStatus;
  elapsedMs?: number;
  processPhase?: ProcessPhase;
  lastEventAt?: string | null;
}

export interface TokenUsageCounts {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
  totalTokens: number;
}

export interface RunUsage extends TokenUsageCounts {
  source: 'rollout' | 'stdout';
  steps?: number;
  firstStepInputTokens?: number;
  firstStepCachedInputTokens?: number;
  contextTokens?: number;
  contextWindow?: number;
  resolvedModel?: string;
  resolvedEffort?: string;
  sessionTotal?: TokenUsageCounts;
}

export interface TaskEvent {
  id: string;
  kind: 'spec' | 'followup' | 'run' | 'codex' | 'error' | 'system';
  timestamp: string;
  text: string;
  sessionId?: string;
  usage?: RunUsage;
  launch?: {
    role: 'execute' | 'review';
    model: string;
    reasoningEffort: ReasoningEffort;
    sandbox: SandboxMode;
    resumed: boolean;
  };
}

export interface TaskWorktree {
  root: string;
  target: string;
  branch: string;
  dir: string;
  cwd: string;
}

export interface BridgeTask {
  dispatchId?: string;
  isolatedRun?: boolean;
  useConversationSession?: boolean;
  worktree?: TaskWorktree;
  reusableWorktree?: TaskWorktree | null;
  id: string;
  conversationId: string;
  conversationTitle: string;
  project: string;
  cwd: string;
  branch: string;
  cliRole?: 'execute' | 'review';
  templateId: string;
  templateName: string;
  title: string;
  draftPrompt: string;
  verifyCommand: string;
  sandbox: SandboxMode;
  model: string;
  reasoningEffort: ReasoningEffort;
  ephemeral: boolean;
  codexSessionId: string | null;
  lastSessionMeta?: SessionRunMeta | null;
  desktopWake?: {
    conversationId: string;
    runId: string;
    delivery?: DesktopDelivery;
  };
  status: TaskStatus;
  consecutiveFailures?: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number;
  events: TaskEvent[];
  logs: string;
  lastMessage: string;
  errorMessage: string | null;
  limitInfo?: TaskLimitInfo | null;
  verifyResult: VerifyResult | null;
  files: DiffFileEntry[];
  process?: ProcessState;
}

export interface InstructionTemplate {
  id: string;
  name: string;
  sandbox: SandboxMode;
  verifyCommand: string;
  prompt: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  ephemeral?: boolean;
}

export interface TemplateSuite {
  id: string;
  name: string;
  templates: InstructionTemplate[];
}

export interface BridgeSettings {
  rolePresetsInitialized?: boolean;
  maxConcurrent: number;
  overflowPolicy: OverflowPolicy;
  workspaceWriteLock: boolean;
  worktreeMode: boolean;
  timeoutMinutes: number;
  hourlyCap: number;
  defaultSandbox: SandboxMode;
  allowAutoVerify: boolean;
  defaultEphemeral: boolean;
  delegationLoopMode: DelegationLoopMode;
  autoResumeRework: boolean;
  conversationSessionReuse: boolean;
  conversationSessionIdleMinutes: number;
  conversationSessionContextLimitPercent: number;
  modelOptions: string[];
  reviewDefaultModel: string;
  reviewDefaultReasoningEffort: ReasoningEffort;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  codexPath: string;
  observeLocalQuota: boolean;
}

export interface HourlyCounterState {
  windowStartIso: string;
  count: number;
}

export interface CodexBinaryInfo {
  found: boolean;
  path: string | null;
  source: 'custom' | 'path' | 'codex-desktop' | 'missing';
  version: string | null;
}

export interface BridgeSnapshot {
  tasks: BridgeTask[];
  suites: TemplateSuite[];
  settings: BridgeSettings;
  hourlyCounter: HourlyCounterState;
  codexBinary: CodexBinaryInfo;
  codexRateLimits?: CodexRateLimitsSnapshot | null;
  runningCount: number;
  queuedCount: number;
  serverTime: string;
}

export type TaskProgress = Pick<BridgeTask, 'id' | 'elapsedMs' | 'process'>;
