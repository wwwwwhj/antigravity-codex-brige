import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DoctorCheck, DoctorReport } from '../shared/types.ts';
import { CodexCliRunner, probeNoDaemonSupport, supportsCodexExec, resolveLaunchTarget, type AgentRunner } from './codex-runner.ts';
import { probeDataDirLock, resolveDataDir } from './data-dir-lock.ts';

export function readDoctorOption(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.slice(2).find(arg => arg.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function checkCodex(runner: AgentRunner, customPath?: string): DoctorCheck {
  const id = 'codex';
  const label = 'Codex CLI';
  const binary = runner.detectBinary(customPath);
  if (!binary.found || !binary.path) {
    return {
      id, label, status: 'fail', summary: '未找到 Codex CLI',
      hint: '将 Codex CLI 加入 PATH，或通过 --codex-path 指定可执行文件。',
    };
  }

  const detail = [`来源: ${binary.source}`, `路径: ${binary.path}`];
  if (!binary.version) return { id, label, status: 'fail', summary: 'Codex CLI 版本探测失败', detail: detail.join('\n') };
  if (!/^codex(?:-cli)?\s/i.test(binary.version) && !supportsCodexExec(binary.path)) {
    return { id, label, status: 'fail', summary: '未识别为兼容的 Codex CLI', detail: [...detail, binary.version].join('\n') };
  }
  if (process.platform === 'win32') {
    const target = resolveLaunchTarget(binary.path);
    const shim = target.unwrappedShim ? '已展开' : /\.(cmd|bat)$/i.test(binary.path) ? '由 cmd.exe 启动' : '不适用';
    detail.push(`Windows shim: ${shim}`, `--no-daemon: ${probeNoDaemonSupport(binary.path, binary.version) ? '支持' : '未检测到支持'}`);
  }
  return { id, label, status: 'ok', summary: binary.version, detail: detail.join('\n') };
}

function checkGit(): DoctorCheck {
  const id = 'git';
  const label = 'Git';
  try {
    const version = execFileSync('git', ['--version'], {
      timeout: 3_000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { id, label, status: 'ok', summary: version };
  } catch {
    return { id, label, status: 'warn', summary: '无法获取 Git 版本', hint: '检查 Git 是否已安装并加入 PATH。' };
  }
}

async function checkDataDir(dataDir: string): Promise<DoctorCheck> {
  const id = 'dataDir';
  const label = '数据目录';
  try {
    if (!fs.statSync(dataDir).isDirectory()) {
      return { id, label, status: 'fail', summary: '目标路径不是目录', detail: dataDir };
    }
    const locked = await probeDataDirLock(dataDir);
    fs.accessSync(dataDir, fs.constants.W_OK | fs.constants.X_OK);
    return {
      id, label, status: locked ? 'warn' : 'ok',
      summary: locked ? '目录可写，已有服务持有数据目录锁' : '目录可写，未检测到活动锁',
      detail: dataDir,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { id, label, status: 'warn', summary: '数据目录尚未创建', detail: dataDir };
    }
    return { id, label, status: 'fail', summary: '无法访问或写入数据目录', detail: dataDir };
  }
}

function checkSidecar(configPath: string): DoctorCheck {
  const id = 'sidecar';
  const label = '桌面完成通知 Sidecar';
  try {
    // Use the enable flag because the liveness probe creates and removes a marker file.
    const configFile = fs.realpathSync.native(configPath);
    if (path.basename(configFile).toLowerCase() === 'auth.json') {
      return { id, label, status: 'warn', summary: 'Sidecar 配置路径无效' };
    }
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (config?.sidecars?.['codex-bridge/completion']?.enabled === true) {
      return { id, label, status: 'ok', summary: '配置中已启用', detail: configPath };
    }
    return { id, label, status: 'warn', summary: '未启用或未配置', detail: configPath };
  } catch {
    return { id, label, status: 'warn', summary: '无法读取 Sidecar 配置', detail: configPath };
  }
}

function checkPlugin(pluginDir: string): DoctorCheck {
  const id = 'plugin';
  const label = '已安装的插件';
  const artifacts = ['server.mjs', 'hook.mjs', 'completion.mjs', 'viewer.mjs', 'doctor.mjs', 'app.html'];
  const missing = artifacts.filter(file => {
    try {
      return !fs.statSync(path.join(pluginDir, 'dist', file), { throwIfNoEntry: false })?.isFile();
    } catch {
      return true;
    }
  });
  return missing.length
    ? {
        id, label, status: 'warn', summary: '插件未安装或构建产物不完整',
        detail: `${pluginDir}\n缺少: ${missing.map(file => `dist/${file}`).join(', ')}`,
        hint: '运行 npm run install-plugin。',
      }
    : { id, label, status: 'ok', summary: '已安装，构建产物齐全', detail: pluginDir };
}

export async function runDoctorReport(options: {
  customCodexPath?: string;
  dataDir?: string;
  pluginDir?: string;
  configPath?: string;
  runner?: AgentRunner;
} = {}): Promise<DoctorReport> {
  const geminiDir = path.join(os.homedir(), '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const dataDir = resolveDataDir(options.dataDir);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const checks: DoctorCheck[] = [
    {
      id: 'node', label: 'Node.js', status: nodeMajor >= 22 ? 'ok' : 'fail',
      summary: `v${process.versions.node}（要求 v22 或更高）`,
    },
    checkCodex(options.runner ?? new CodexCliRunner(), options.customCodexPath),
    checkGit(),
    await checkDataDir(dataDir),
    checkSidecar(options.configPath ?? path.join(configDir, 'config.json')),
    checkPlugin(options.pluginDir ?? path.join(configDir, 'plugins', 'codex-bridge')),
  ];
  return { ok: checks.every(check => check.status !== 'fail'), generatedAt: new Date().toISOString(), checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const statusLabel = { ok: '通过', warn: '警告', fail: '失败' };
  const lines = [`Codex Bridge 诊断（${report.generatedAt}）`];
  for (const check of report.checks) {
    lines.push(`[${statusLabel[check.status]}] ${check.label}：${check.summary}`);
    if (check.detail) lines.push(...check.detail.split('\n').map(line => `  ${line}`));
    if (check.hint) lines.push(`  建议：${check.hint}`);
  }
  return lines.join('\n');
}
