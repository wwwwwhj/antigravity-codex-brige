import type { ProcessPhase, SessionEntry, SessionPlanStep, SessionSnapshotResponse, TaskStatus } from '../shared/types.ts';
import { parseShellOutput } from '../shared/shell-output.ts';
import { formatSessionClock, matchTurnsToReuseChain, type SessionChainRun } from './session-reuse.ts';

export type SessionReadResult = SessionSnapshotResponse;

export interface SessionViewInitialState {
  status: TaskStatus;
  elapsedMs: number;
  processPhase?: ProcessPhase;
  lastEventAt?: string | null;
  canOpenTerminal?: boolean;
  historicalStatus?: TaskStatus | null;
}

export interface SessionViewOptions {
  read?: (cursor: { before?: number; after?: number }) => Promise<SessionReadResult>;
  fallback: () => SessionEntry;
  live: () => boolean;
  initialState?: SessionViewInitialState;
  markdown: (text: string) => string;
  onOpenTerminal?: () => Promise<void>;
  onOpenFile?: (path: string) => void;
  onStatusChange?: (status: TaskStatus) => void;
  onSessionIdChange?: (sessionId: string) => void;
  onCopy?: (text: string) => void;
}

export interface SessionTurnContext {
  chain: SessionChainRun[];
  taskId: string;
  runId: string;
  roundCount: number;
  resumed: boolean;
}

export const BASE_LIVE_POLL_MS = 1_500;
export const IDLE_LIVE_POLL_MS = 3_000;
export const IDLE_POLL_THRESHOLD = 5;
export const MAX_BACKOFF_MS = 30_000;
export const MAX_AUTO_FILL_HISTORY = 3;
export const OUTPUT_MAX_CHARS = 12_000;
export const OUTPUT_MAX_LINES = 250;

const CHEVRON_SVG = '<svg class="ico ico-chev ico-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const CHECK_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
const LEGACY_SERVER_NOTICE = '后台 codex_bridge 服务仍为旧版本，请在 MCP Servers 设置中重启 codex_bridge 以启用完整会话体验';

type OutputReceiver = (output: SessionEntry) => void;
type WorkStepKind = 'command' | 'explore' | 'patch' | 'reasoning' | 'tool' | 'output';
type WorkStep = { kind: WorkStepKind; running?: boolean; failed?: boolean; files?: readonly string[] };
type WorkRow = { classList: Pick<DOMTokenList, 'contains'> };

function workStepKind(row: WorkRow): WorkStepKind | undefined {
  if (row.classList.contains('session-command')) return 'command';
  if (row.classList.contains('session-explore')) return 'explore';
  if (row.classList.contains('session-patch-files')) return 'patch';
  if (row.classList.contains('session-reasoning')) return 'reasoning';
  if (row.classList.contains('session-tool')) return 'tool';
  if (row.classList.contains('session-output')) return 'output';
}

export function partitionWorkRows<T extends WorkRow>(rows: Iterable<T>): T[][] {
  const runs: T[][] = [];
  let work: T[] | undefined;
  for (const row of rows) {
    if (workStepKind(row)) {
      if (!work) {
        work = [];
        runs.push(work);
      }
      work.push(row);
    } else {
      work = undefined;
      runs.push([row]);
    }
  }
  return runs;
}

export function summarizeWorkGroup(steps: readonly WorkStep[], live: boolean): {
  text: string; running: boolean; failed: number;
} {
  const count: Record<WorkStepKind, number> = { command: 0, explore: 0, patch: 0, reasoning: 0, tool: 0, output: 0 };
  const paths = new Set<string>();
  let unnamedFiles = 0;
  let running = false;
  let failed = 0;
  for (const step of steps) {
    count[step.kind]++;
    if ((step.kind === 'command' || step.kind === 'explore') && live && step.running) running = true;
    if (step.kind === 'patch') {
      for (const file of step.files?.length ? step.files : ['']) {
        if (file) paths.add(file);
        else unnamedFiles++;
      }
    }
    if (step.kind !== 'tool' && step.kind !== 'reasoning' && step.failed) failed++;
  }
  const fileCount = paths.size + unnamedFiles;
  const text = [
    count.explore && `探索 ${count.explore} 项`,
    count.command && `运行 ${count.command} 条命令`,
    fileCount && `修改 ${fileCount} 个文件`,
    count.reasoning && `${count.reasoning} 次思考`,
    count.tool && `${count.tool} 个工具`,
    count.output && `${count.output} 段输出`,
  ].filter(Boolean).join(' · ');
  return { text, running, failed };
}

export function stripShellOutputWrapper(text: string): Pick<SessionEntry, 'text' | 'exitCode' | 'durationSec'> {
  const { sessionId, ...output } = parseShellOutput(text);
  return output;
}

export function mergeSessionOutput(earlier: SessionEntry, later: SessionEntry): SessionEntry {
  if (later.replaceOutput) return later;
  if (earlier.replaceOutput) return earlier;
  return { ...earlier, ...later, text: earlier.text + later.text };
}

export function attachLegacyCommandOutput(
  previous: Element | null,
  unboundCommands: WeakMap<Element, OutputReceiver>,
  output: SessionEntry,
): boolean {
  if (previous?.classList.contains('session-work-group')) previous = previous.lastElementChild;
  if (previous?.classList.contains('session-explore')) previous = previous.lastElementChild;
  if (!previous) return false;
  const receive = unboundCommands.get(previous);
  if (!receive) return false;
  unboundCommands.delete(previous);
  receive(output);
  return true;
}

const STATUS_BADGE_META: Record<TaskStatus, { label: string; dot: string; badge: string }> = {
  waiting_approval: { label: '待确认', dot: 'dot-warn', badge: 'badge-warn' },
  queued: { label: '排队中', dot: 'dot-info', badge: 'badge-info' },
  working: { label: '执行中', dot: 'dot-info', badge: 'badge-info' },
  done: { label: '已完成', dot: 'dot-ok', badge: 'badge-ok' },
  failed: { label: '失败', dot: 'dot-danger', badge: 'badge-danger' },
  aborted: { label: '已中止', dot: 'dot-muted', badge: '' },
};

export function computeNextPollDelay(params: {
  isLive: boolean;
  drain: boolean;
  fillHistory: boolean;
  finalDrain: boolean;
  failures: number;
  unchangedPolls: number;
}): number | null {
  if (params.drain || params.fillHistory || params.finalDrain) return 0;
  if (!params.isLive) return null;
  if (params.failures > 0) {
    return Math.min(BASE_LIVE_POLL_MS * 2 ** params.failures, MAX_BACKOFF_MS);
  }
  return params.unchangedPolls >= IDLE_POLL_THRESHOLD ? IDLE_LIVE_POLL_MS : BASE_LIVE_POLL_MS;
}

export function truncateOutputPreview(
  text: string,
  maxChars = OUTPUT_MAX_CHARS,
  maxLines = OUTPUT_MAX_LINES,
): { truncated: boolean; preview: string; totalLines: number; totalBytes: number } {
  const lines = text.split('\n');
  const totalLines = lines.length;
  const totalBytes = new TextEncoder().encode(text).length;
  if (text.length <= maxChars && totalLines <= maxLines) {
    return { truncated: false, preview: text, totalLines, totalBytes };
  }
  const headCount = Math.max(0, Math.min(120, Math.ceil(maxLines / 2)));
  const tailCount = Math.max(0, Math.min(80, maxLines - headCount));
  const charBudget = Math.max(0, Math.floor(maxChars * 0.45));
  const head = lines.slice(0, headCount).join('\n').slice(0, charBudget).replace(/[\uD800-\uDBFF]$/u, '');
  const tail = tailCount > 0 && charBudget > 0
    ? lines.slice(-tailCount).join('\n').slice(-charBudget).replace(/^[\uDC00-\uDFFF]/u, '')
    : '';
  const omittedLines = Math.max(0, totalLines - (head ? head.split('\n').length : 0) - (tail ? tail.split('\n').length : 0));
  const marker = omittedLines > 0
    ? `\n\n… 已折叠中间约 ${omittedLines} 行输出 …\n\n`
    : '\n\n… 已折叠中间过长输出 …\n\n';
  return { truncated: true, preview: head + marker + tail, totalLines, totalBytes };
}

type ShellKind = 'read' | 'search' | 'list' | 'run';
type ShellCommand = { kind: ShellKind; displayCommand: string; target?: string };

function commandName(word: string): string {
  return word.split(/[\\/]/).at(-1)!.replace(/\.exe$/i, '').toLowerCase();
}

function unwrapQuote(word: string): string {
  return word.replace(/^(?:"(.*)"|'(.*)')$/s, (_, double, single) => double ?? single);
}

function classifyReadOnly(words: string[]): { kind: Exclude<ShellKind, 'run'>; target?: string } | undefined {
  const name = commandName(words[0]);
  const args = words.slice(1);
  const flags = args.filter(arg => arg.startsWith('-'));
  const operands = args.filter(arg => !arg.startsWith('-'));
  const unsafe = flags.some(arg => /^(?:--(?:pre|output|ext-diff|textconv|open-files-in-pager|in-place)|-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint\w*|fls))$/i.test(arg.split('=')[0]));
  if (unsafe) return;

  const lastPath = operands.at(-1)?.split(/[\\/]/).at(-1);
  if (/^(?:cat|head|tail|nl|get-content|gc|type)$/.test(name)) return { kind: 'read', target: lastPath };
  if (name === 'sed') {
    // Restrict sed to print scripts. Even with -n, sed supports writes and subprocesses.
    const script = operands[0];
    if (flags.includes('-n') && flags.every(arg => /^-(?:n|e|E|r)$/.test(arg)) &&
        script && /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?|\/(?:\\.|[^/\\])+\/)?p$/.test(script) && operands.length >= 2) {
      return { kind: 'read', target: lastPath };
    }
    return;
  }
  if (name === 'rg' && flags.includes('--files')) return { kind: 'list', target: operands[0] };
  if (/^(?:rg|grep|select-string|sls|findstr)$/.test(name) || (name === 'git' && args[0] === 'grep')) {
    const patternFlag = args.findIndex(arg => /^(?:-e|--regexp|-Pattern)$/i.test(arg));
    const inlinePattern = args.find(arg => /^(?:--regexp=|\/c:)/i.test(arg));
    const searchArgs = name === 'git' ? args.slice(1) : args;
    const optionsWithValues = /^(?:-g|--glob|-A|-B|-C|-m|--max-count|--type|-t|--exclude|--include|-Path|-LiteralPath)$/i;
    const target = inlinePattern?.replace(/^(?:--regexp=|\/c:)/i, '') ??
      (patternFlag >= 0 ? args[patternFlag + 1] : searchArgs.find((arg, i) =>
        !arg.startsWith('-') && !(name === 'findstr' && /^\/[a-z]+$/i.test(arg)) &&
        !optionsWithValues.test(searchArgs[i - 1] ?? '')));
    return { kind: 'search', target };
  }
  if (name === 'git') {
    const subcommand = args[0];
    if (/^(?:status|log|diff|show)$/.test(subcommand) || (subcommand === 'branch' &&
        args.slice(1).every(arg => /^(?:-[alrvv]+|--(?:all|list|remotes|show-current|verbose|no-color))$/.test(arg)))) {
      return { kind: 'list', target: args.join(' ') };
    }
  }
  if (/^(?:ls|dir|get-childitem|gci|find|tree)$/.test(name)) return { kind: 'list', target: operands[0] };
}

export function classifyShellCommand(rawCommand: string): ShellCommand {
  let displayCommand = rawCommand.trim();
  if (/^(?:"[^"]*"|'[^']*')$/s.test(displayCommand)) displayCommand = unwrapQuote(displayCommand);
  // Rollouts can contain stacked shells and either bare or quoted shell executable paths.
  const shell = /^(?:&\s+)?(?<exe>"[^"]+"|'[^']+'|\S+)\s+(?<args>[\s\S]+)$/;
  let cmdWrapper = false;
  while (true) {
    const match = displayCommand.match(shell)?.groups;
    if (!match) break;
    const name = commandName(unwrapQuote(match.exe));
    const flags = /^(?:powershell|pwsh)$/.test(name) ? /^(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*(?:-Command|-c)\s+/i
      : name === 'cmd' ? /^(?:\/[dsq]\s+)*\/c\s+/i
      : /^(?:bash|sh|zsh)$/.test(name) ? /^-(?:lc|cl|c)\s+/ : null;
    const prefix = flags && match.args.match(flags)?.[0];
    if (!prefix) break;
    cmdWrapper ||= name === 'cmd';
    displayCommand = unwrapQuote(match.args.slice(prefix.length).trim());
  }

  const run: ShellCommand = { kind: 'run', displayCommand };
  if (cmdWrapper && /[%^!]/.test(displayCommand)) return run;
  // Parse only simple word-based shell commands. Expansion, redirection and compound syntax are opaque.
  const tokens = /[ \t\r]+|&&|\|\||[\n;|]|(?:(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'<>|;&(){}$`])+)/gy;
  const words: string[] = [];
  let first: ReturnType<typeof classifyReadOnly>;
  let offset = 0;
  while (offset < displayCommand.length) {
    tokens.lastIndex = offset;
    const token = tokens.exec(displayCommand)?.[0];
    if (!token) return run;
    offset = tokens.lastIndex;
    if (/^[ \t\r]+$/.test(token)) continue;
    if (/^(?:&&|\|\||[\n;|])$/.test(token)) {
      if (token === '\n' && !words.length) continue;
      const classification = words.length ? classifyReadOnly(words.splice(0)) : undefined;
      if (!classification) return run;
      first ??= classification;
    } else {
      // Double quotes can still evaluate substitutions. Single-quoted search patterns remain literal.
      const quoted = token.matchAll(/"((?:\\.|[^"\\])*)"|'[^']*'/g);
      if (Array.from(quoted).some(match => match[1] && /[$`]|\\"/.test(match[1]))) return run;
      words.push(unwrapQuote(token).replace(/^([^"']+:)(["'])(.*)\2$/, '$1$3'));
    }
  }
  const last = words.length ? classifyReadOnly(words) : undefined;
  if (!last) return run;
  return { displayCommand, ...(first ?? last) };
}

type PatchAction = 'update' | 'add' | 'delete' | 'rename';
interface PatchFile {
  path: string;
  action: PatchAction;
  moveTo?: string;
  additions: number;
  deletions: number;
  diff: string;
}

function patchLineKind(line: string, inHunk: boolean): string {
  if (line.startsWith('@@')) return 'is-hunk';
  if (!inHunk && /^(?:\+\+\+ |--- |diff --git |index |(?:rename|copy) (?:from|to) |(?:new|deleted) file mode |similarity index )/.test(line)) return 'is-meta';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return '';
}

function isUnifiedDiff(text: string): boolean {
  return /^(?:diff --git |--- [^\n]+\r?\n\+\+\+ )/.test(text);
}

function decodeGitPatchPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  return raw.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (match, escape: string | undefined) => {
    if (escape !== undefined) return escapes[escape] ?? escape;
    // Git quotes non-ASCII paths as octal UTF-8 bytes when core.quotePath is enabled.
    const bytes = Array.from(match.matchAll(/\\([0-7]{3})/g), octet => parseInt(octet[1], 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

export function countPatchDiffLines(patchText: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = !isUnifiedDiff(patchText);
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) inHunk = false;
    const kind = patchLineKind(line, inHunk);
    if (kind === 'is-hunk') inHunk = true;
    else if (kind === 'is-add') additions++;
    else if (kind === 'is-del') deletions++;
  }
  return { additions, deletions };
}

export function splitCodexPatch(patchText: string): PatchFile[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const files: PatchFile[] = [];
  let path = '';
  let action: PatchAction = 'update';
  let moveTo: string | undefined;
  let body: string[] = [];
  let inHunk = false;
  const patchPath = (raw: string) => decodeGitPatchPath(raw.split('\t', 1)[0]).replace(/^[ab]\//, '');
  function flush(): void {
    if (path || body.some(Boolean)) {
      const diff = body.join('\n');
      files.push({ path, action, ...(moveTo ? { moveTo } : {}), ...countPatchDiffLines(diff), diff });
    }
    path = '';
    action = 'update';
    moveTo = undefined;
    body = [];
    inHunk = false;
  }

  for (const line of lines) {
    if (/^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line)) continue;
    const codex = line.match(/^\*\*\* (Update|Add|Delete) File:\s*(.+)$/);
    const git = line.match(/^diff --git (.*)$/);
    if (codex) {
      flush();
      path = codex[2].trim();
      action = codex[1].toLowerCase() as PatchAction;
      inHunk = true;
      continue;
    }
    if (git) {
      flush();
      const paths = git[1].match(/^("a\/.*?"|a\/.*?) ("b\/.*"|b\/.*)$/);
      if (paths) path = patchPath(paths[1]);
    }
    if (line.startsWith('*** Move to:') && path) {
      moveTo = line.slice('*** Move to:'.length).trim();
      action = 'rename';
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('new file mode ')) action = 'add';
      else if (line.startsWith('deleted file mode ')) action = 'delete';
      else if (line.startsWith('rename from ')) path = decodeGitPatchPath(line.slice(12));
      else if (line.startsWith('rename to ')) {
        action = 'rename';
        moveTo = decodeGitPatchPath(line.slice(10));
      } else if (line.startsWith('--- ')) {
        const old = patchPath(line.slice(4));
        if (old === '/dev/null') action = 'add';
        else path = old;
      } else if (line.startsWith('+++ ')) {
        const next = patchPath(line.slice(4));
        if (next === '/dev/null') action = 'delete';
        else if (!path || action === 'add') path = next;
      }
    }
    if (line.startsWith('@@')) inHunk = true;
    body.push(line);
  }
  flush();
  return files;
}

type CodeToken = { kind: 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'type'; text: string };
const CODE_HIGHLIGHT_MAX_BYTES = 20 * 1024;
const CODE_KEYWORDS = new Set('abstract as async await break case catch class const continue def default defer delete do else enum export extends false final finally fn for from func function if impl import in instanceof interface is lambda let match mod mut namespace new nil none null of package pass private protected pub public raise readonly return self static struct super switch this throw trait true try type typeof undefined use using var void while with yield'.split(' '));
const CODE_TYPES = new Set('any bigint bool boolean byte char double f32 f64 float i32 i64 int long never number object short str string u8 u32 u64 unknown usize'.split(' '));

export function tokenizeCode(text: string, language = ''): CodeToken[] {
  if (text.length > CODE_HIGHLIGHT_MAX_BYTES || new TextEncoder().encode(text).length > CODE_HIGHLIGHT_MAX_BYTES) {
    return [{ kind: 'plain', text }];
  }
  const hashComments = /^(?:py(?:thon)?|bash|sh|zsh|shell|powershell|pwsh|ps1|rb|ruby|yaml|yml|toml|dockerfile|r)$/i.test(language);
  const comments = hashComments ? /#[^\n]*/ : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/;
  const literals = /(?<string>"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$))|(?<number>\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)n?\b)|(?<word>[$\p{L}_][$\p{L}\p{N}_]*)/u;
  const pattern = new RegExp(`(?<comment>${comments.source})|${literals.source}`, 'gu');
  const result: CodeToken[] = [];
  const append = (kind: CodeToken['kind'], value: string) => {
    if (!value) return;
    const last = result.at(-1);
    if (kind === 'plain' && last?.kind === kind) last.text += value;
    else result.push({ kind, text: value });
  };
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const { comment, string, number, word } = match.groups!;
    const index = match.index;
    append('plain', text.slice(offset, index));
    const kind = comment ? 'comment' : string ? 'string' : number ? 'number' : CODE_KEYWORDS.has(word) ? 'keyword'
      : CODE_TYPES.has(word) || /^[A-Z]/.test(word) ? 'type' : 'plain';
    append(kind, match[0]);
    offset = index + match[0].length;
  }
  append('plain', text.slice(offset));
  return result;
}

export function formatDurationSec(sec: number): string {
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${s}s`;
}

function formatElapsed(ms: number): string {
  return formatDurationSec(Math.max(0, ms) / 1000);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isLongPrompt(text: string): boolean {
  return text.length > 480 || text.split('\n').length > 8;
}

export function compactCommandLabel(cmd: string): string {
  const trimmed = cmd.trim();
  let label = trimmed.split(/\r?\n/, 1)[0];
  const opening = label.match(/^(?:.*=[ \t]*)?@(['"])$/);
  if (opening) {
    const lines = trimmed.slice(label.length).split(/\r?\n/).map(line => line.trim());
    const closing = lines.findIndex(line => line.startsWith(`${opening[1]}@`));
    const body = closing === -1 ? lines : lines.slice(0, closing);
    const pipeline = closing === -1 ? undefined : lines[closing].slice(2).trim().match(/^\|\s*(.+)$/)?.[1];
    label = pipeline || body.find(Boolean) || 'PowerShell here-string';
  }
  return label.length > 140 ? `${label.slice(0, 140)}…` : label;
}

function formatJsonIfPossible(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function createChevronSpan(): HTMLSpanElement {
  const span = element('span');
  span.className = 'session-chev';
  span.innerHTML = CHEVRON_SVG;
  return span;
}

function appendOutputStatus(container: HTMLElement, { exitCode, durationSec }: SessionEntry): void {
  if (durationSec !== undefined) container.append(element('span', formatDurationSec(durationSec)));
  if (exitCode !== undefined) {
    const exit = element('span', `exit ${exitCode}`);
    if (exitCode !== 0) exit.className = 'badge badge-danger';
    container.append(exit);
  }
}

export function renderStandaloneOutput(
  entry: SessionEntry,
  createBlock: (text: string, label: string, info: ReturnType<typeof truncateOutputPreview>) => HTMLElement,
): HTMLDetailsElement {
  const details = element('details');
  details.className = 'session-output';
  details.toggleAttribute('data-failed', entry.exitCode !== undefined && entry.exitCode !== 0);
  const summary = element('summary');
  const label = element('span', '命令输出');
  label.className = 'shrink-0';
  const text = entry.text || (entry.exitCode === undefined ? '' : `exit ${entry.exitCode}`);
  const firstLine = text.match(/^[^\S\r\n]*(\S[^\r\n]*)/m)?.[1].trim() ?? '';
  const preview = element('code', firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine);
  preview.className = 'mono truncate session-output-preview';
  const info = truncateOutputPreview(text);
  const meta = element('span');
  meta.className = 'session-command-meta mono tabular shrink-0';
  meta.append(element('span', `共 ${info.totalLines} 行 · ${formatBytes(info.totalBytes)}`));
  appendOutputStatus(meta, entry);
  summary.append(createChevronSpan(), label, preview, meta);
  const body = element('div');
  body.className = 'session-command-body';
  body.append(createBlock(text, '命令输出', info));
  details.append(summary, body);
  return details;
}

function createCopyButton(getText: () => string, onCopy?: (text: string) => void): HTMLButtonElement {
  const btn = element('button', '复制');
  btn.type = 'button';
  btn.className = 'session-copy-btn';
  btn.setAttribute('aria-label', '复制内容');
  btn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const text = getText();
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '已复制';
      onCopy?.(text);
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = '复制';
      }, 1500);
    } catch {
      btn.textContent = '复制失败';
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = '复制';
      }, 1500);
    }
  });
  return btn;
}

export function openSessionView({
  read,
  fallback,
  live,
  initialState: initialRunState,
  markdown,
  onOpenTerminal,
  onOpenFile,
  onStatusChange,
  onSessionIdChange,
  onCopy,
}: SessionViewOptions) {
  const scroll = document.getElementById('session-scroll')!;
  const content = document.getElementById('session-content')!;
  const latest = document.getElementById('session-latest')!;
  const older = document.getElementById('session-older') as HTMLButtonElement;
  const statusEl = document.getElementById('session-status')!;
  const liveBar = document.getElementById('session-live-bar')!;
  const liveLabel = liveBar.querySelector<HTMLElement>('.session-live-label')!;
  const liveCommand = liveBar.querySelector('code')!;
  const liveIdle = liveBar.querySelector<HTMLElement>('.session-live-idle')!;
  const dotEl = document.getElementById('session-dot');
  const badgeEl = document.getElementById('session-badge');
  const elapsedEl = document.getElementById('session-elapsed');
  const refreshBtn = document.getElementById('session-refresh') as HTMLButtonElement | null;
  const terminalBtn = document.getElementById('session-terminal') as HTMLButtonElement | null;

  const calls = new Map<string, OutputReceiver>();
  const outputs = new Map<string, SessionEntry>();
  const unboundCommands = new WeakMap<Element, OutputReceiver>();
  const standaloneLegacyOutputs = new WeakMap<Element, SessionEntry>();
  const runningCommands = new Set<HTMLDetailsElement>();
  const turnDividers = new WeakMap<Element, HTMLElement>();
  const events = new AbortController();
  const listener = { signal: events.signal };

  let sessionId: string | undefined;
  let before = 0;
  let after: number | undefined;
  let pending = false;
  let following = true;
  let failures = 0;
  let unchangedPolls = 0;
  let autoFillCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let finalReadPending = false;
  let resumePendingLoad: boolean | undefined;
  let latestPlan: HTMLDetailsElement | undefined;
  let activeWorkGroup: HTMLDetailsElement | undefined;
  let legacyServer = false;
  let turnContext: SessionTurnContext | undefined;
  let pendingTurnFocus = false;
  let highlightedTurn: HTMLElement | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  let initialState = initialRunState;

  let taskStatus: TaskStatus | undefined = initialState?.status;
  let elapsedBaseMs = initialState?.elapsedMs ?? 0;
  let elapsedSyncedAt = Date.now();
  let processPhase: ProcessPhase | undefined = initialState?.processPhase;
  let lastEventAt: string | null | undefined = initialState?.lastEventAt;
  let wasLive = isCurrentlyLive();

  content.replaceChildren();
  scroll.scrollTop = 0;
  older.hidden = latest.hidden = true;
  liveBar.hidden = true;
  older.disabled = false;
  if (refreshBtn) refreshBtn.disabled = false;
  if (terminalBtn) terminalBtn.disabled = false;
  statusEl.textContent = '正在读取会话…';

  function setSessionStatus(message: string): void {
    statusEl.textContent = legacyServer ? [message, LEGACY_SERVER_NOTICE].filter(Boolean).join(' · ') : message;
  }

  function isCurrentlyLive(): boolean {
    return initialState?.historicalStatus === undefined &&
      (read && taskStatus ? taskStatus === 'working' : live());
  }

  function currentElapsedMs(): number {
    return isCurrentlyLive()
      ? elapsedBaseMs + Math.max(0, Date.now() - elapsedSyncedAt)
      : elapsedBaseMs;
  }

  function findActiveCommandSnippet(): string | undefined {
    if (!isCurrentlyLive()) return undefined;
    return Array.from(runningCommands).at(-1)?.dataset.commandPreview;
  }

  function refreshHeaderAndLiveBar(): void {
    const isLive = isCurrentlyLive();
    const historicalStatus = initialState?.historicalStatus;
    const resolvedStatus = historicalStatus === undefined ? taskStatus ?? (isLive ? 'working' : undefined) : historicalStatus;
    const meta = resolvedStatus ? STATUS_BADGE_META[resolvedStatus] : null;
    if (dotEl) dotEl.className = `dot shrink-0 ${meta?.dot ?? 'dot-muted'}`;
    if (badgeEl) {
      badgeEl.hidden = !meta;
      if (meta) {
        badgeEl.textContent = meta.label;
        badgeEl.className = `badge shrink-0 ${meta.badge}`.trim();
      }
    }
    if (elapsedEl) {
      const ms = currentElapsedMs();
      elapsedEl.textContent = ms > 0 || isLive ? formatElapsed(ms) : '';
    }
    if (terminalBtn) {
      terminalBtn.hidden = !isLive || !initialState?.canOpenTerminal || !onOpenTerminal;
    }
    if (!isLive) {
      liveBar.hidden = true;
      stopClock();
      return;
    }

    startClock();
    const activeCmd = findActiveCommandSnippet();
    const phaseLabel = activeCmd
      ? '正在执行命令'
      : processPhase === 'spawning'
        ? '正在启动 Codex 进程…'
        : processPhase === 'verifying'
          ? '正在运行验收命令…'
          : processPhase === 'exiting' || processPhase === 'exited'
            ? '正在收尾并保存结果…'
            : 'Codex 正在思考与执行…';
    const idleSec = lastEventAt
      ? Math.max(0, Math.round((Date.now() - Date.parse(lastEventAt)) / 1000))
      : null;

    liveBar.hidden = false;
    liveLabel.textContent = phaseLabel;
    liveCommand.textContent = activeCmd ?? '';
    liveCommand.hidden = !activeCmd;
    liveIdle.hidden = idleSec === null || !Number.isFinite(idleSec);
    if (idleSec !== null && Number.isFinite(idleSec)) {
      liveIdle.textContent = `活跃 ${idleSec}s 前`;
    }
  }

  function startClock(): void {
    if (clockTimer || events.signal.aborted || document.hidden) return;
    clockTimer = setInterval(() => {
      if (events.signal.aborted || document.hidden || !isCurrentlyLive()) {
        stopClock();
        return;
      }
      if (elapsedEl) elapsedEl.textContent = formatElapsed(currentElapsedMs());
      if (!liveIdle.hidden && lastEventAt) {
        const idleSec = Math.max(0, Math.round((Date.now() - Date.parse(lastEventAt)) / 1000));
        if (Number.isFinite(idleSec)) liveIdle.textContent = `活跃 ${idleSec}s 前`;
      }
    }, 1000);
  }

  function stopClock(): void {
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  }

  function updateExploreSummary(group: HTMLElement): void {
    const rows = Array.from(group.children).slice(1) as HTMLElement[];
    const reads = rows.filter(row => row.dataset.explore === 'read');
    const files = new Set(reads.map(row => row.dataset.target || row.dataset.commandPreview));
    const searches = rows.filter(row => row.dataset.explore === 'search').length;
    const lists = rows.length - reads.length - searches;
    const parts = [
      ...(files.size ? [`已探索 ${files.size} 个文件`] : []),
      ...(searches ? [`${searches} 次搜索`] : []),
      ...(lists ? [`浏览了 ${lists} 项`] : []),
    ];
    const errors = rows.filter(row => row.hasAttribute('data-failed')).length;
    if (errors) parts.push(`${errors} 项失败`);
    group.firstElementChild!.lastElementChild!.textContent = parts.join(' · ');
  }

  function createWorkGroup(): HTMLDetailsElement {
    const group = element('details');
    group.className = 'session-work-group';
    const summary = element('summary');
    const label = element('span');
    label.className = 'session-work-label truncate';
    const running = element('span', '执行中');
    running.className = 'session-work-running';
    running.hidden = true;
    const failed = element('span');
    failed.className = 'session-work-failed badge badge-danger';
    failed.hidden = true;
    summary.append(createChevronSpan(), label, running, failed);
    summary.addEventListener('click', () => { group.dataset.userToggled = '1'; }, listener);
    group.append(summary);
    return group;
  }

  function updateWorkGroupSummary(group: Element): void {
    const steps: WorkStep[] = [];
    for (const row of Array.from(group.children).slice(1)) {
      const kind = workStepKind(row);
      if (!kind) continue;
      const items = kind === 'explore' ? Array.from(row.children).slice(1) : [row];
      for (const item of items) {
        const files = kind === 'patch'
          ? Array.from(item.querySelectorAll<HTMLElement>('.session-patch-file[data-patch-path]'), card => card.dataset.patchPath ?? '')
          : undefined;
        steps.push({ kind, files, running: item.hasAttribute('data-running'), failed: item.hasAttribute('data-failed') });
      }
    }
    const { text, running, failed } = summarizeWorkGroup(steps, isCurrentlyLive());
    const summary = group.firstElementChild!;
    summary.querySelector('.session-work-label')!.textContent = text;
    summary.querySelector<HTMLElement>('.session-work-running')!.hidden = !running;
    const badge = summary.querySelector<HTMLElement>('.session-work-failed')!;
    badge.textContent = failed ? `${failed} 项失败` : '';
    badge.hidden = !failed;
  }

  function syncActiveWorkGroup(): void {
    const tail = content.lastElementChild;
    const next = isCurrentlyLive() && tail?.classList.contains('session-work-group') ? tail as HTMLDetailsElement : undefined;
    if (activeWorkGroup === next) return;
    if (activeWorkGroup && !activeWorkGroup.dataset.userToggled) activeWorkGroup.open = false;
    if (next && !next.dataset.userToggled) next.open = true;
    activeWorkGroup = next;
  }

  function clearStaleRunningBadges(): void {
    const groups = new Set<Element>();
    for (const node of runningCommands) {
      delete node.dataset.running;
      node.querySelector('.session-tool-status')?.remove();
      const group = node.closest('.session-work-group');
      if (group) groups.add(group);
    }
    runningCommands.clear();
    for (const group of groups) updateWorkGroupSummary(group);
  }

  function createPreBlock(text: string, ariaLabel: string, info = truncateOutputPreview(text)): HTMLElement {
    const wrap = element('div');
    wrap.className = 'session-pre-wrap';
    const pre = element('pre', info.preview);
    pre.setAttribute('aria-label', ariaLabel);
    pre.tabIndex = 0;
    wrap.append(createCopyButton(() => text, onCopy), pre);
    if (info.truncated) {
      const expand = element('button', `展开完整输出（共 ${info.totalLines} 行 · ${formatBytes(info.totalBytes)}）`);
      expand.type = 'button';
      expand.className = 'link-btn session-expand-output';
      expand.addEventListener('click', () => {
        pre.textContent = text;
        expand.remove();
      });
      wrap.append(expand);
    }
    return wrap;
  }

  function renderPatchPre(text: string): HTMLElement {
    const wrap = element('div');
    wrap.className = 'session-pre-wrap';
    const info = truncateOutputPreview(text, 24_000, 400);
    const pre = element('pre');
    pre.className = 'session-diff-code';
    pre.setAttribute('aria-label', '文件补丁');
    pre.tabIndex = 0;

    const fillDiffLines = (source: string) => {
      pre.replaceChildren();
      const frag = document.createDocumentFragment();
      let inHunk = !isUnifiedDiff(text);
      const lines = source.replace(/\r?\n$/, '').split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        const row = element('span', line);
        const kind = patchLineKind(line, inHunk);
        if (kind === 'is-hunk') inHunk = true;
        row.className = `diff-line ${kind}`.trim();
        // Keep the line break outside the inline-block so colored rows stack vertically.
        if (index > 0) frag.append('\n');
        frag.append(row);
      }
      pre.append(frag);
    };

    fillDiffLines(info.preview);
    wrap.append(createCopyButton(() => text, onCopy), pre);
    if (info.truncated) {
      const expand = element('button', `展开完整补丁（共 ${info.totalLines} 行 · ${formatBytes(info.totalBytes)}）`);
      expand.type = 'button';
      expand.className = 'link-btn session-expand-output';
      expand.addEventListener('click', () => {
        fillDiffLines(text);
        expand.remove();
      });
      wrap.append(expand);
    }
    return wrap;
  }

  function bindOutput(callId: string | undefined, receive: OutputReceiver): boolean {
    if (!callId) return false;
    calls.set(callId, receive);
    const output = outputs.get(callId);
    if (!output) return false;
    receive(output);
    return true;
  }

  function enhanceMarkdownCodeBlocks(container: HTMLElement): void {
    for (const pre of Array.from(container.querySelectorAll('pre'))) {
      if (pre.parentElement?.classList.contains('session-pre-wrap')) continue;
      const code = pre.querySelector('code');
      if (code) {
        const language = Array.from(code.classList).find(name => name.startsWith('language-'))?.slice(9);
        const tokens = tokenizeCode(code.textContent ?? '', language);
        if (tokens.some(token => token.kind !== 'plain')) {
          const nodes = document.createDocumentFragment();
          for (const token of tokens) {
            if (token.kind === 'plain') nodes.append(token.text);
            else {
              const span = element('span', token.text);
              span.className = `syntax-${token.kind}`;
              nodes.append(span);
            }
          }
          code.replaceChildren(nodes);
        }
      }
      const wrap = element('div');
      wrap.className = 'session-pre-wrap';
      pre.tabIndex = 0;
      pre.before(wrap);
      wrap.append(createCopyButton(() => pre.textContent ?? '', onCopy), pre);
    }
  }

  function renderPlanCard(text: string, steps: SessionPlanStep[]): HTMLDetailsElement {
    const card = element('details');
    card.className = 'session-plan';
    card.dataset.planKey = JSON.stringify(steps);
    card.setAttribute('aria-label', '执行计划');
    const doneCount = steps.filter(step => step.status === 'completed').length;
    const head = element('summary');
    head.append(createChevronSpan(), element('strong', '执行计划'));
    const count = element('span', `${doneCount}/${steps.length} 完成`);
    count.className = 'mono tabular muted';
    head.append(count);
    const note = element('div', text);
    note.className = 'session-plan-note';
    const list = element('ul');
    list.className = 'session-plan-list';
    for (const item of steps) {
      const li = element('li');
      li.className = `session-plan-item is-${item.status}`;
      const marker = element('span');
      marker.className = 'session-plan-marker';
      marker.setAttribute('aria-hidden', 'true');
      if (item.status === 'completed') marker.innerHTML = CHECK_SVG;
      else if (item.status === 'in_progress') marker.innerHTML = '<span class="dot dot-info"></span>';
      else marker.innerHTML = '<span class="dot dot-muted"></span>';
      li.append(marker, element('span', item.step));
      list.append(li);
    }
    card.append(head, note, list);
    return card;
  }

  function renderPatch(entry: SessionEntry): HTMLElement {
    const container = element('div');
    container.className = 'session-patch-files';
    const files = splitCodexPatch(entry.text);
    if (!files.length) container.append(createPreBlock(entry.text, '补丁'));
    const actionLabels = { add: '新增', delete: '删除', rename: '重命名' };
    for (const file of files) {
      const card = element('details');
      card.className = 'session-patch-file';
      card.dataset.patchPath = file.moveTo ?? file.path;
      const summary = element('summary');
      summary.append(createChevronSpan());
      if (file.action !== 'update') {
        const action = element('span', actionLabels[file.action]);
        action.className = `session-patch-action is-${file.action}`;
        summary.append(action);
      }
      const path = file.moveTo ? `${file.path} → ${file.moveTo}` : file.path;
      const label = onOpenFile && path ? element('button', path) : element('span', path || '文件补丁');
      label.className = 'session-patch-path mono truncate';
      if (label instanceof HTMLButtonElement && onOpenFile) {
        label.type = 'button';
        label.title = `在 Antigravity 打开 ${file.moveTo ?? file.path}`;
        label.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          onOpenFile(file.moveTo ?? file.path);
        }, listener);
      }
      const stats = element('span');
      stats.className = 'session-patch-stats mono tabular shrink-0';
      const additions = element('span', `+${file.additions}`);
      additions.className = 'diff-mini-add';
      const deletions = element('span', `-${file.deletions}`);
      deletions.className = 'diff-mini-del';
      stats.append(additions, ' ', deletions);
      summary.append(label, stats);
      card.append(summary);
      if (file.diff.trim()) card.append(renderPatchPre(file.diff));
      else {
        const empty = element('div', '无逐行补丁');
        empty.className = 'session-patch-empty muted';
        card.append(empty);
      }
      container.append(card);
    }
    const result = element('div');
    result.className = 'session-patch-result';
    container.append(result);
    bindOutput(entry.callId, output => {
      const failed = output.exitCode !== undefined && output.exitCode !== 0;
      container.toggleAttribute('data-failed', failed);
      const work = container.closest('.session-work-group');
      if (work) updateWorkGroupSummary(work);
      // Successful apply_patch output repeats the paths already shown in the cards.
      if (!failed && (!output.text.trim() || /^Success\. Updated the following files:/i.test(output.text))) result.replaceChildren();
      else result.replaceChildren(createPreBlock(output.text || `exit ${output.exitCode}`, '补丁结果'));
    });
    return container;
  }

  function renderCommand(entry: SessionEntry, history: boolean): HTMLDetailsElement {
    const cmd = classifyShellCommand(entry.text);
    const details = element('details');
    const preview = compactCommandLabel(cmd.displayCommand);
    details.className = cmd.kind === 'run' ? 'session-command' : 'session-explore-item';
    details.dataset.commandPreview = preview;
    if (cmd.kind !== 'run') {
      details.dataset.explore = cmd.kind;
      if (cmd.target) details.dataset.target = cmd.target;
    }
    const summary = element('summary');
    summary.append(createChevronSpan());
    if (cmd.kind !== 'run') {
      const labels = { read: '读取', search: '搜索', list: '浏览' };
      summary.append(element('span', labels[cmd.kind]));
    }
    const code = element('code', cmd.kind === 'run' ? `$ ${preview}` : cmd.target || preview);
    code.className = 'mono truncate';
    code.title = cmd.displayCommand;
    const meta = element('span');
    meta.className = 'session-command-meta mono tabular shrink-0';
    summary.append(code, meta);
    const body = element('div');
    body.className = 'session-command-body';
    if (cmd.kind !== 'run' || cmd.displayCommand !== preview) {
      const full = element('code', `$ ${cmd.displayCommand}`);
      full.className = 'session-command-full mono';
      body.append(full);
    }
    const result = element('div');
    const pendingLabel = element('div', '暂无命令输出');
    pendingLabel.className = 'muted session-empty-output';
    result.append(pendingLabel);
    body.append(result);
    details.append(summary, body);
    const receive: OutputReceiver = output => {
      unboundCommands.delete(details);
      runningCommands.delete(details);
      delete details.dataset.running;
      const { exitCode } = output;
      const failed = exitCode !== undefined && exitCode !== 0;
      details.toggleAttribute('data-failed', failed);
      meta.replaceChildren();
      appendOutputStatus(meta, output);
      result.replaceChildren(output.text ? createPreBlock(output.text, '命令输出') : pendingLabel);
      const group = details.parentElement?.closest<HTMLElement>('.session-explore');
      if (group?.isConnected) updateExploreSummary(group);
      const work = details.closest('.session-work-group');
      if (work) updateWorkGroupSummary(work);
    };
    const hasOutput = bindOutput(entry.callId, receive);
    if (!hasOutput) unboundCommands.set(details, receive);
    if (!hasOutput && entry.callId && !history && isCurrentlyLive()) {
      runningCommands.add(details);
      details.dataset.running = '';
      const state = element('span', '运行中');
      state.className = 'session-tool-status row';
      const dot = element('span');
      dot.className = 'dot dot-info';
      dot.setAttribute('aria-hidden', 'true');
      state.prepend(dot);
      meta.append(state);
    }
    return details;
  }

  function render(entry: SessionEntry, history = false): HTMLElement | undefined {
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      const node = element('section');
      node.className = `${entry.kind}-turn md-prose`;
      if (entry.kind === 'user' && entry.timestamp) node.dataset.turnTimestamp = entry.timestamp;
      if (entry.phase) node.dataset.phase = entry.phase;
      node.setAttribute('aria-label', entry.kind === 'user' ? '用户' : 'Codex');
      if (entry.kind === 'user' && isLongPrompt(entry.text)) {
        const body = element('div');
        body.className = 'user-turn-body is-clamped';
        body.innerHTML = markdown(entry.text);
        enhanceMarkdownCodeBlocks(body);
        const toggle = element('button', '展开全部指令');
        toggle.type = 'button';
        toggle.className = 'link-btn session-clamp-btn';
        toggle.setAttribute('aria-expanded', 'false');
        toggle.addEventListener('click', () => {
          const expanded = body.classList.toggle('is-clamped') === false;
          toggle.setAttribute('aria-expanded', String(expanded));
          toggle.textContent = expanded ? '收起指令' : '展开全部指令';
        });
        node.append(body, toggle);
      } else {
        node.innerHTML = markdown(entry.text);
        enhanceMarkdownCodeBlocks(node);
      }
      return node;
    }

    if (entry.kind === 'reasoning') {
      const details = element('details');
      details.className = 'session-reasoning';
      const summary = element('summary');
      const firstLine = entry.text.split(/\r?\n/, 1)[0].replace(/^#+\s*/, '').replace(/\*\*/g, '').trim();
      summary.append(createChevronSpan(), element('span', '思考'));
      if (firstLine) {
        const preview = element('span', `· ${firstLine}`);
        preview.className = 'session-reasoning-preview truncate';
        summary.append(preview);
      }
      const body = element('div');
      body.className = 'session-reasoning-body md-prose';
      body.innerHTML = markdown(entry.text);
      enhanceMarkdownCodeBlocks(body);
      details.append(summary, body);
      return details;
    }

    if (entry.kind === 'plan' && entry.plan?.length) {
      bindOutput(entry.callId, () => {});
      return renderPlanCard(entry.text, entry.plan);
    }

    if (entry.kind === 'error' || entry.kind === 'status') {
      const row = element('div', entry.text);
      row.className = `session-state is-${entry.kind}`;
      if (entry.kind === 'error') row.setAttribute('role', 'alert');
      return row;
    }
    if (entry.kind === 'output') {
      return renderStandaloneOutput(entry, createPreBlock);
    }
    if (entry.kind === 'patch') return renderPatch(entry);
    if (entry.kind === 'command') return renderCommand(entry, history);

    const call = element('details');
    call.className = 'session-tool';
    const summary = element('summary');
    const label = element('span', entry.label ?? '工具调用');
    label.className = 'truncate';
    summary.append(createChevronSpan(), label);
    const body = element('div');
    body.className = 'session-command-body';
    const result = element('div');
    body.append(createPreBlock(formatJsonIfPossible(entry.text), '工具参数'), result);
    call.append(summary, body);
    bindOutput(entry.callId, output => result.replaceChildren(createPreBlock(output.text, '工具输出')));
    return call;
  }

  function pin(): void {
    pendingTurnFocus = false;
    following = true;
    scroll.scrollTop = scroll.scrollHeight;
    latest.hidden = true;
  }

  let fallbackText: string | undefined;

  function refreshTurnDividers(): void {
    const users = Array.from(content.querySelectorAll<HTMLElement>(':scope > .user-turn'));
    const chain = turnContext?.chain ?? [];
    const show = users.length > 1 || chain.length > 1 || (turnContext?.roundCount ?? 0) > 1 || turnContext?.resumed;
    const matches = show ? matchTurnsToReuseChain(users.map(user => ({ timestamp: user.dataset.turnTimestamp })), chain) : [];
    for (const [index, user] of users.entries()) {
      let divider = turnDividers.get(user);
      if (!show) {
        divider?.remove();
        continue;
      }
      if (!divider) {
        divider = element('div');
        divider.className = 'session-turn-divider';
        divider.tabIndex = -1;
        const label = element('span');
        label.className = 'truncate';
        const time = element('time');
        time.className = 'mono tabular';
        const current = element('span', '当前轮');
        current.className = 'session-turn-current';
        divider.append(label, time, current);
        turnDividers.set(user, divider);
      }
      if (!divider.isConnected) user.before(divider);
      const match = matches[index];
      const label = divider.firstElementChild!;
      label.textContent = match
        ? `第 ${match.sessionRoundIndex} 轮 · ${match.isCurrentTask ? (match.resumed ? '续跑' : '新会话') : match.taskTitle}`
        : `回合 ${index + 1}`;
      (label as HTMLElement).title = label.textContent;
      const timestamp = user.dataset.turnTimestamp || match?.timestamp;
      const time = divider.querySelector('time')!;
      time.textContent = formatSessionClock(timestamp) || formatSessionClock(match?.timestamp);
      if (timestamp) time.dateTime = timestamp;
      else time.removeAttribute('datetime');
      const current = divider.lastElementChild as HTMLElement;
      current.hidden = !match?.isCurrentRun;
      if (match) {
        divider.dataset.turnTaskId = match.taskId;
        divider.dataset.turnRunId = match.runId;
      } else {
        delete divider.dataset.turnTaskId;
        delete divider.dataset.turnRunId;
      }
    }
  }

  function findTurn(taskId: string, runId: string): HTMLElement | null {
    return content.querySelector(`.session-turn-divider[data-turn-task-id="${CSS.escape(taskId)}"][data-turn-run-id="${CSS.escape(runId)}"]`);
  }

  function focusSelectedTurn(): boolean {
    const target = turnContext && findTurn(turnContext.taskId, turnContext.runId);
    if (!target) return false;
    pendingTurnFocus = false;
    following = false;
    highlightedTurn?.classList.remove('is-highlighted');
    highlightedTurn = target;
    target.classList.add('is-highlighted');
    target.focus({ preventScroll: true });
    const top = scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8;
    scroll.scrollTo({ top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => target.classList.remove('is-highlighted'), 1_500);
    return true;
  }

  function mergeWorkBoundary(boundary: HTMLElement, edge: HTMLElement, history: boolean): void {
    const existingGroup = boundary.classList.contains('session-work-group');
    const incomingGroup = edge.classList.contains('session-work-group');
    const existingStep = existingGroup
      ? (history ? boundary.firstElementChild!.nextElementSibling : boundary.lastElementChild) as HTMLElement
      : boundary;
    const incomingStep = incomingGroup
      ? (history ? edge.lastElementChild : edge.firstElementChild!.nextElementSibling) as HTMLElement
      : edge;
    const existingKind = workStepKind(existingStep);
    const incomingKind = workStepKind(incomingStep);
    if (!existingKind || !incomingKind) return;

    if (existingKind === 'explore' && incomingKind === 'explore') {
      // Keep the on-screen exploration disclosure and its own open state.
      const items = Array.from(incomingStep.children).slice(1);
      if (history) existingStep.firstElementChild!.after(...items);
      else existingStep.append(...items);
      updateExploreSummary(existingStep);
      incomingStep.remove();
      if (!incomingGroup) {
        if (existingGroup) updateWorkGroupSummary(boundary);
        return;
      }
    }

    const group = existingGroup ? boundary : createWorkGroup();
    if (!existingGroup) {
      boundary.before(group);
      group.append(boundary);
    }
    const steps = incomingGroup ? Array.from(edge.children).slice(1) : [edge];
    if (history) group.firstElementChild!.after(...steps);
    else group.append(...steps);
    if (incomingGroup) edge.remove();
    updateWorkGroupSummary(group);
  }

  function appendEntries(entries: SessionEntry[], history: boolean): void {
    const rows = document.createDocumentFragment();
    const pageOutputs = new Map<string, SessionEntry>();
    let group: HTMLDetailsElement | undefined;
    for (let entry of entries) {
      if (entry.kind === 'output' && entry.callId) {
        const earlier = pageOutputs.get(entry.callId);
        pageOutputs.set(entry.callId, earlier ? mergeSessionOutput(earlier, entry) : entry);
        continue;
      }
      if (legacyServer && entry.kind === 'output') {
        entry = { ...entry, ...stripShellOutputWrapper(entry.text) };
        const previous = rows.lastElementChild ?? (history ? null : content.lastElementChild);
        if (attachLegacyCommandOutput(previous, unboundCommands, entry)) continue;
      }
      const node = render(entry, history);
      if (!node) continue;
      if (legacyServer && entry.kind === 'output') standaloneLegacyOutputs.set(node, entry);
      if (node.dataset.explore) {
        if (!group) {
          group = element('details');
          group.className = 'session-explore';
          const summary = element('summary');
          summary.append(createChevronSpan(), element('span'));
          group.append(summary);
          rows.append(group);
        }
        group.append(node);
      } else {
        if (group) updateExploreSummary(group);
        group = undefined;
        rows.append(node);
      }
    }
    if (group) updateExploreSummary(group);

    if (legacyServer && history && content.firstElementChild) {
      const boundary = content.firstElementChild;
      const work = boundary.classList.contains('session-work-group') ? boundary : null;
      const first = work?.children[1] ?? boundary;
      const output = standaloneLegacyOutputs.get(first);
      if (output && attachLegacyCommandOutput(rows.lastElementChild, unboundCommands, output)) {
        first.remove();
        if (work?.childElementCount === 2 && !work.hasAttribute('data-user-toggled')) {
          work.replaceWith(work.lastElementChild!);
        } else if (work) updateWorkGroupSummary(work);
      }
    }
    for (const steps of partitionWorkRows(rows.children)) {
      if (steps.length < 2) continue;
      const work = createWorkGroup();
      steps[0].before(work);
      work.append(...steps);
      updateWorkGroupSummary(work);
    }

    const boundary = history ? content.firstElementChild : content.lastElementChild;
    const edge = history ? rows.lastElementChild : rows.firstElementChild;
    if (edge instanceof HTMLElement && boundary instanceof HTMLElement) {
      if (edge.dataset.planKey && edge.dataset.planKey === boundary.dataset.planKey) {
        const note = boundary.querySelector('.session-plan-note')!;
        const incoming = edge.querySelector('.session-plan-note')!.textContent;
        if (incoming && (!history || !note.textContent)) note.textContent = incoming;
        edge.remove();
      } else {
        mergeWorkBoundary(boundary, edge, history);
      }
    }

    const plans = rows.querySelectorAll<HTMLDetailsElement>('.session-plan');
    if (plans.length && (!history || !latestPlan)) {
      if (latestPlan) latestPlan.open = false;
      latestPlan = plans[plans.length - 1];
      latestPlan.open = true;
    }
    if (history) content.prepend(rows);
    else content.append(rows);
    for (const [callId, incoming] of pageOutputs) {
      const existing = outputs.get(callId);
      // History pages arrive in reverse order, but fragments within each page are chronological.
      const output = existing
        ? history ? mergeSessionOutput(incoming, existing) : mergeSessionOutput(existing, incoming)
        : incoming;
      outputs.set(callId, output);
      calls.get(callId)?.(output);
    }
  }

  async function load(history = false): Promise<void> {
    if (pending || events.signal.aborted || document.hidden) return;
    pending = true;
    resumePendingLoad = undefined;
    older.disabled = true;
    if (refreshBtn) refreshBtn.disabled = true;
    clearTimeout(timer);
    let drain = false;
    let fillHistory = false;
    try {
      const response = read
        ? await read(history ? { before } : after === undefined ? {} : { after })
        : null;
      if (events.signal.aborted) return;

      failures = 0;
      if (response) {
        if (response.taskStatus && response.taskStatus !== taskStatus) {
          taskStatus = response.taskStatus;
          onStatusChange?.(taskStatus);
        }
        if (initialState?.historicalStatus === undefined && typeof response.elapsedMs === 'number') {
          elapsedBaseMs = response.elapsedMs;
          elapsedSyncedAt = Date.now();
        }
        processPhase = response.processPhase;
        lastEventAt = response.lastEventAt;
      }

      if (!history) finalReadPending = false;
      const nowLive = isCurrentlyLive();
      if (wasLive && !nowLive) {
        clearStaleRunningBadges();
        // 任务刚结束时做一次最终尾读，确保最后一条回复落盘后被完整渲染。
        finalReadPending = Boolean(read);
      }
      wasLive = nowLive;

      const page = response?.session ?? null;
      if (page) legacyServer = response?.protocolVersion !== 2;
      let anchor: Element | undefined;
      if (page?.entries.length && !following) {
        const scrollTop = scroll.getBoundingClientRect().top;
        anchor = Array.from(content.children).find(row => row.getBoundingClientRect().bottom > scrollTop);
      }
      const anchorY = anchor?.getBoundingClientRect().top ?? 0;

      if (page && sessionId && (sessionId !== page.sessionId || (!history && after !== undefined && page.after < after))) {
        // 自动重试可能把同一轮切到新会话；旧字节游标对新文件无效。
        calls.clear();
        outputs.clear();
        runningCommands.clear();
        latestPlan = undefined;
        activeWorkGroup = undefined;
        content.replaceChildren();
        fallbackText = undefined;
        sessionId = undefined;
        after = undefined;
        before = 0;
        older.hidden = true;
        autoFillCount = 0;
        unchangedPolls = 0;
        setSessionStatus('正在重新读取会话…');
        refreshHeaderAndLiveBar();
        drain = true;
        return;
      }

      if (page) {
        const previousAfter = after;
        const sessionChanged = sessionId !== page.sessionId;
        sessionId = page.sessionId;
        if (sessionChanged) onSessionIdChange?.(page.sessionId);
        if (after === undefined) {
          content.replaceChildren();
          before = page.before;
        }
        if (history) before = page.before;
        else after = page.after;

        const changed = history || previousAfter === undefined || page.after !== previousAfter || page.entries.length > 0;
        unchangedPolls = changed ? 0 : unchangedPolls + 1;

        if (page.entries.length > 0) {
          appendEntries(page.entries, history);
          if (page.entries.some(entry => entry.kind === 'user')) refreshTurnDividers();
        }
        syncActiveWorkGroup();

        older.hidden = before === 0;
        drain = !history && page.moreAfter;
        if (pendingTurnFocus && turnContext && !findTurn(turnContext.taskId, turnContext.runId) &&
            !drain && !finalReadPending && before > 0) {
          fillHistory = true;
        } else if (!drain && !finalReadPending && before > 0 &&
            scroll.scrollHeight <= scroll.clientHeight && autoFillCount < MAX_AUTO_FILL_HISTORY) {
          fillHistory = true;
          autoFillCount++;
        } else if (scroll.scrollHeight > scroll.clientHeight) {
          autoFillCount = 0;
        }
        setSessionStatus(content.childElementCount ? '' : '暂无可显示的会话消息');
      } else if (after === undefined) {
        const serverFallback = response?.fallbackLog;
        const entry = serverFallback !== undefined && serverFallback.length > 0
          ? { kind: 'output' as const, text: serverFallback }
          : fallback();
        setSessionStatus(isCurrentlyLive()
          ? '等待本地会话 · 显示本轮实时日志'
          : '未取得本地会话 · 本轮记录');
        if (fallbackText !== entry.text) {
          fallbackText = entry.text;
          unchangedPolls = 0;
          const node = render(entry);
          if (node instanceof HTMLDetailsElement && node.classList.contains('session-output')) node.open = true;
          content.replaceChildren(...(node ? [node] : []));
        } else {
          unchangedPolls++;
        }
      } else {
        unchangedPolls++;
        setSessionStatus('暂时找不到本地会话');
      }

      if (!page) syncActiveWorkGroup();
      refreshHeaderAndLiveBar();
      if (pendingTurnFocus && focusSelectedTurn()) return;
      if (page && before === 0) pendingTurnFocus = false;
      if (anchor?.isConnected) {
        const visibleAnchor = anchor.closest('.session-work-group:not([open])') ?? anchor;
        scroll.scrollTop += visibleAnchor.getBoundingClientRect().top - anchorY;
      }
      else if (following) {
        scroll.scrollTop = scroll.scrollHeight;
        latest.hidden = true;
      }
    } catch {
      if (events.signal.aborted) return;
      failures++;
      finalReadPending = false;
      const retryDelay = computeNextPollDelay({
        isLive: isCurrentlyLive(),
        drain: false,
        fillHistory: false,
        finalDrain: false,
        failures,
        unchangedPolls,
      });
      setSessionStatus(retryDelay !== null
        ? `读取会话受阻，将在 ${Math.round(retryDelay / 1000)}s 后重试…`
        : '读取会话失败，可点击右上角刷新重试');
    } finally {
      pending = false;
      if (!events.signal.aborted) {
        older.disabled = false;
        if (refreshBtn) refreshBtn.disabled = false;
        const delay = computeNextPollDelay({
          isLive: isCurrentlyLive(),
          drain,
          fillHistory,
          finalDrain: finalReadPending,
          failures,
          unchangedPolls,
        });
        if (delay !== null) {
          resumePendingLoad = fillHistory;
          if (!document.hidden) timer = setTimeout(() => void load(resumePendingLoad), delay);
        }
      }
    }
  }

  scroll.addEventListener('scroll', () => {
    following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 8;
    latest.hidden = following;
    if (!following && scroll.scrollTop < 64 && before > 0) void load(true);
  }, listener);
  older.addEventListener('click', () => {
    autoFillCount = 0;
    void load(true);
  }, listener);
  latest.addEventListener('click', pin, listener);
  refreshBtn?.addEventListener('click', () => {
    failures = 0;
    unchangedPolls = 0;
    void load();
  }, listener);
  terminalBtn?.addEventListener('click', async () => {
    if (!onOpenTerminal || terminalBtn.disabled) return;
    terminalBtn.disabled = true;
    try {
      await onOpenTerminal();
    } finally {
      if (!events.signal.aborted) terminalBtn.disabled = false;
    }
  }, listener);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.hidden) {
      stopClock();
    } else {
      refreshHeaderAndLiveBar();
      if (isCurrentlyLive() || resumePendingLoad !== undefined ||
          (after === undefined && fallbackText === undefined && failures === 0)) {
        void load(isCurrentlyLive() ? false : resumePendingLoad);
      }
    }
  }, listener);

  refreshHeaderAndLiveBar();
  void load();

  return {
    dispose() {
      events.abort();
      clearTimeout(timer);
      clearTimeout(highlightTimer);
      stopClock();
      calls.clear();
      outputs.clear();
      runningCommands.clear();
      content.replaceChildren();
      statusEl.textContent = '';
      liveBar.hidden = true;
    },
    hasTurn(targetSessionId: string, taskId: string, runId: string) {
      return sessionId === targetSessionId && Boolean(findTurn(taskId, runId));
    },
    setTurnContext(context: SessionTurnContext, seek = false) {
      turnContext = context;
      if (seek) pendingTurnFocus = true;
      refreshTurnDividers();
    },
    selectLoadedTurn(context: SessionTurnContext, state: SessionViewInitialState) {
      turnContext = context;
      initialState = state;
      taskStatus = state.status;
      elapsedBaseMs = state.elapsedMs;
      elapsedSyncedAt = Date.now();
      processPhase = state.processPhase;
      lastEventAt = state.lastEventAt;
      wasLive = isCurrentlyLive();
      if (!wasLive) clearStaleRunningBadges();
      syncActiveWorkGroup();
      refreshHeaderAndLiveBar();
      refreshTurnDividers();
      focusSelectedTurn();
      clearTimeout(timer);
      if (wasLive) void load();
    },
  };
}
