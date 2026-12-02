import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appPluginDataDir, watchDesktopResults } from '../server/desktop-wake.ts';

const exec = promisify(execFile);
function agentApi(args: string[]) {
  const options = { windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 };
  // The App puts agentapi.bat on the Windows sidecar PATH. Only fixed prose and validated IDs reach cmd.
  return process.platform === 'win32'
    ? exec('cmd.exe', ['/d', '/c', 'agentapi', ...args], options)
    : exec('agentapi', args, options);
}

await agentApi(['send-message', '--help']);
watchDesktopResults(appPluginDataDir(), async (conversationId, taskId, runId) => {
  const message = `Codex Bridge finished a run. Review it in this conversation using get_codex_task with task_id ${taskId} and run_id ${runId} and include_logs false.`;
  await agentApi(['send-message', conversationId, message]);
});
