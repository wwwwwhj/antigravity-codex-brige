import type { BridgeTask } from './types.ts';

export const MAX_IDLE_MS = 15 * 60 * 1000;
export const MAX_CONSECUTIVE_FAILURES = 4; // 首次失败 + 最多三次自动返工。
export const ACCOUNT_OR_RATE_LIMIT_ERROR_RE =
  /(?:\b(?:429|401|403)\b|rate[\s_-]?limit|too many requests|quota|usage[\s_-]?limit|billing|unauthorized|forbidden|\baccount\b|\bbanned\b|suspend|invalid[\s_-]?api[\s_-]?key|authentication|login required|spending (?:limit|window)|budget[ _]exhausted|key_(?:(?:daily|weekly)_budget_exceeded|budget_window_inactive)|concurrency_queue_(?:full|timeout)|concurrency[ _]limit|request queue is full|timed out in the gateway queue)/i;

export function hasResumableSession(task: BridgeTask): boolean {
  const meta = task.lastSessionMeta;
  return Boolean(task.codexSessionId?.trim() && !task.ephemeral &&
    (!task.isolatedRun || task.worktree || task.reusableWorktree) &&
    (!meta || (!meta.ephemeral &&
      meta.cwd === (task.worktree?.cwd ?? task.reusableWorktree?.cwd ?? task.cwd) && meta.sandbox === task.sandbox)));
}

export function participatesInConversationSession(task: BridgeTask): boolean {
  return task.useConversationSession ?? !task.isolatedRun;
}

export function isReusableConversationId(conversationId?: string): boolean {
  const id = conversationId?.trim().toLowerCase();
  return Boolean(id && !['autonomous', 'manual', 'unknown'].includes(id));
}

export function getEffectiveRole(task: Pick<BridgeTask, 'cliRole' | 'templateId'>): 'execute' | 'review' {
  return task.cliRole ?? (task.templateId === 'codex-review' ? 'review' : 'execute');
}

export function conversationSessionQueueReason(title: string): string {
  return `同对话会话复用串行保护：等待「${title}」完成后自动续跑同一 Codex 会话。`;
}

export function getWaitStopReason(
  tasks: BridgeTask[], now = Date.now(), activityTasks: BridgeTask[] = tasks,
): string | null {
  const lastWorkingActivity = Math.max(0, ...activityTasks
    .filter((task) => task.status === 'working')
    .map((task) => Date.parse(task.process?.lastEventAt || task.startedAt || task.updatedAt))
    .filter(Number.isFinite));
  for (const task of tasks) {
    if (task.status === 'waiting_approval') return `任务 ${task.id} 尚未派发，停止自动等待。`;
    if (task.status !== 'working' && task.status !== 'queued') continue;
    const lastActivity = task.status === 'working'
      ? task.process?.lastEventAt || task.startedAt || task.updatedAt
      : task.updatedAt;
    // 正常排队时以前序运行的活动为准，不能把等待执行槽位误判为卡死。
    const timestamp = task.status === 'queued'
      ? Math.max(Date.parse(lastActivity), lastWorkingActivity) : Date.parse(lastActivity);
    if (!Number.isFinite(timestamp) || now - timestamp >= MAX_IDLE_MS) {
      return `任务 ${task.id} 连续 15 分钟无可观测活动，停止 AGY 自动续等并向用户汇报；Codex 后台任务未被取消。`;
    }
  }
  return null;
}

export function getReworkStopReason(task: BridgeTask): string | null {
  if (task.status === 'failed' && ACCOUNT_OR_RATE_LIMIT_ERROR_RE.test(task.errorMessage || '')) {
    return `任务 ${task.id} 出现限流、额度或认证类错误，停止自动重试；请用户处理后从面板手动派发。`;
  }
  if ((task.consecutiveFailures ?? 0) >= MAX_CONSECUTIVE_FAILURES) {
    return `任务 ${task.id} 连续失败已达 ${MAX_CONSECUTIVE_FAILURES} 次，停止自动返工，请用户检查后从面板手动派发。不得新建任务绕过限制。`;
  }
  return null;
}
