import type {
  ProcessPhase,
  ReasoningEffort,
  SandboxMode,
  TaskLimitInfo,
  TaskStatus,
  VerifyResult,
} from '../shared/types.ts';
import { formatHitRate, formatTokenCount, type TaskUsageSummary } from '../shared/usage.ts';

export interface TaskCardFile {
  path: string;
  absPath: string;
  status: string;
  additions: number;
  deletions: number;
  diff: string;
}

type CardUsageCounts = Pick<TaskUsageSummary, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>;

export interface TaskCardUsage extends CardUsageCounts, Partial<Omit<TaskUsageSummary, keyof CardUsageCounts>> {
  cacheHitRate: number | null;
}

export interface TaskCardData {
  id: string;
  title: string;
  status: TaskStatus;
  project: string;
  branch: string;
  cwd: string;
  sandbox: SandboxMode;
  model: string;
  reasoningEffort: ReasoningEffort;
  conversationId?: string;
  conversationTitle?: string;
  elapsedMs: number;
  fileCount?: number;
  verifyPassed?: boolean | null;
  phase?: ProcessPhase;
  errorMessage?: string;
  lastMessage?: string;
  verifyResult?: VerifyResult | null;
  files?: TaskCardFile[];
  usage?: TaskCardUsage;
  limitInfo?: TaskLimitInfo;
  reworkStopReason?: string | null;
  updatedAt?: string;
}

export interface ParsedTaskCardResult {
  task?: TaskCardData;
  notice?: string;
  isError?: boolean;
}

export function toFileUri(absPath: string | undefined | null): string | null {
  const raw = typeof absPath === 'string' ? absPath.trim() : '';
  if (!raw) return null;

  // UNC path: \\server\share\... or //server/share/...
  const uncMatch = raw.match(/^(?:\\\\|\/\/)([^\\/]+)[\\/](.+)$/);
  if (uncMatch) {
    const host = uncMatch[1];
    const segments = uncMatch[2].split(/[\\/]+/).filter(Boolean).map(encodeURIComponent);
    return segments.length ? `file://${encodeURIComponent(host)}/${segments.join('/')}` : null;
  }

  // Windows drive path: C:\... or C:/...
  const winMatch = raw.match(/^([A-Za-z]):(?:[\\/](.*))?$/);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = (winMatch[2] ?? '').split(/[\\/]+/).filter(Boolean).map(encodeURIComponent);
    return `file:///${drive}:/${rest.join('/')}`;
  }

  // POSIX absolute path: /...
  if (raw.startsWith('/')) {
    const segments = raw.split('/').filter(Boolean).map(encodeURIComponent);
    return `file:///${segments.join('/')}`;
  }

  return null;
}

export function summarizeCardFiles(files: readonly TaskCardFile[] = []): {
  count: number;
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (Number.isFinite(file.additions)) additions += Math.max(0, file.additions);
    if (Number.isFinite(file.deletions)) deletions += Math.max(0, file.deletions);
  }
  return { count: files.length, additions, deletions };
}

export function formatCardUsage(usage?: TaskCardUsage | null): string {
  if (!usage || !Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens)) {
    return '';
  }
  const hit = formatHitRate(usage.cacheHitRate);
  const input = formatTokenCount(usage.inputTokens);
  const output = formatTokenCount(usage.outputTokens);
  return `缓存 ${hit} · 输入 ${input} · 输出 ${output}`;
}

export function previewCardSummary(markdown: string): string {
  const lines = markdown.split(/\r?\n/, 6);
  const characters = Array.from(lines.slice(0, 5).join('\n'));
  if (lines.length <= 5 && characters.length <= 260) return markdown;
  return `${characters.slice(0, 260).join('').trimEnd()}…`;
}

function extractFirstTextContent(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return '';
  for (const item of content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text;
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
  }
  return '';
}

export function parseTaskCardToolResult(result: unknown): ParsedTaskCardResult {
  if (!result || typeof result !== 'object') {
    return { notice: '未收到任务结果。', isError: true };
  }
  const rec = result as Record<string, unknown>;
  const sc = rec.structuredContent;
  const text = extractFirstTextContent(rec);

  if (sc && typeof sc === 'object') {
    const scObj = sc as Record<string, unknown>;
    const task = scObj.task;
    if (task && typeof task === 'object' && typeof (task as { id?: unknown }).id === 'string') {
      return { task: task as TaskCardData, isError: rec.isError === true };
    }
    if (scObj.nextAction === 'stop') {
      return { notice: text || '该通知已失效或属于其他会话。', isError: false };
    }
  }

  return {
    notice: text || '未能加载任务结果。',
    isError: rec.isError === true,
  };
}

export function buildModelContextText(
  task: TaskCardData,
  selectedPaths: readonly string[],
  includeVerifyOutput: boolean,
): string {
  const files = task.files ?? [];
  const selectedSet = new Set(selectedPaths);
  const picked = selectedPaths.length
    ? files.filter((file) => selectedSet.has(file.path))
    : files.slice(0, 8);

  const lines = [
    `[Codex Bridge 任务上下文]`,
    `任务: ${task.title} (task_id=${task.id}, 状态=${task.status})`,
    `工作区: ${task.project} (${task.branch})`,
  ];

  if (picked.length > 0) {
    const header = selectedPaths.length
      ? `已选关注文件 (${picked.length}/${files.length}):`
      : `改动文件 (${files.length}):`;
    lines.push(header);
    for (const file of picked) {
      lines.push(`- ${file.path} (+${file.additions}/-${file.deletions}) [${file.status}]`);
    }
    if (!selectedPaths.length && files.length > picked.length) {
      lines.push(`- ... 另有 ${files.length - picked.length} 个文件`);
    }
  } else {
    lines.push('改动文件: 无');
  }

  if (includeVerifyOutput && task.verifyResult) {
    const vr = task.verifyResult;
    const outputTail = vr.output.trim().slice(-1500);
    lines.push(
      `验收命令: ${vr.command} => ${vr.passed ? 'PASS' : `FAIL (exit ${vr.exitCode ?? '?'})`}`,
    );
    if (outputTail) {
      lines.push(`验收输出:\n\`\`\`\n${outputTail}\n\`\`\``);
    }
  }

  return lines.join('\n');
}

export function buildReworkMessage(
  task: TaskCardData,
  feedback: string,
  selectedPaths: readonly string[],
): string {
  const trimmed = feedback.trim();
  const focus = selectedPaths.length
    ? `\n重点关注文件: ${selectedPaths.join(', ')}`
    : '';
  return `请将任务「${task.title}」(task_id=${task.id}) 通过 dispatch_codex_task 派回 Codex 返工：${trimmed}${focus}`;
}
