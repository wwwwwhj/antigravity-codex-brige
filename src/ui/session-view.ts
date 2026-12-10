import type { SessionEntry, SessionPage } from '../shared/types.ts';

interface SessionViewOptions {
  read?: (cursor: { before?: number; after?: number }) => Promise<SessionPage | null | undefined>;
  fallback: () => SessionEntry;
  live: () => boolean;
  markdown: (text: string) => string;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function openSessionView({ read, fallback, live, markdown }: SessionViewOptions) {
  const scroll = document.getElementById('session-scroll')!;
  const content = document.getElementById('session-content')!;
  const latest = document.getElementById('session-latest')!;
  const older = document.getElementById('session-older') as HTMLButtonElement;
  const status = document.getElementById('session-status')!;
  const calls = new Map<string, HTMLDetailsElement>();
  const outputs = new Map<string, string>();
  const events = new AbortController();
  const listener = { signal: events.signal };
  let sessionId: string | undefined;
  let before = 0;
  let after: number | undefined;
  let pending = false;
  let following = true;
  let timer: ReturnType<typeof setTimeout>;
  content.replaceChildren();
  older.hidden = latest.hidden = true;
  status.textContent = '正在读取会话…';

  function appendOutput(call: HTMLDetailsElement, text: string) {
    const output = element('pre', text);
    output.setAttribute('aria-label', '工具输出');
    call.append(output);
  }

  function render(entry: SessionEntry) {
    if (entry.kind === 'output' && entry.callId) {
      const call = calls.get(entry.callId);
      if (call) appendOutput(call, entry.text);
      else outputs.set(entry.callId, entry.text);
      return;
    }
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      const node = element('section');
      node.className = entry.kind + '-turn md-prose';
      if (entry.phase) node.dataset.phase = entry.phase;
      node.setAttribute('aria-label', entry.kind === 'user' ? '用户' : 'Codex');
      node.innerHTML = markdown(entry.text);
      return node;
    }
    if (entry.kind === 'output') return element('pre', entry.text);
    const call = element('details');
    const summary = element('summary');
    const label = entry.kind === 'command' ? '运行命令' : entry.kind === 'patch' ? '编辑文件' : entry.label ?? '运行日志';
    summary.append(element('span', label));
    if (entry.kind === 'command') summary.append(element('code', entry.text.split('\n', 1)[0]));
    call.append(summary);
    const body = element('pre', entry.text);
    if (entry.kind === 'patch') {
      body.replaceChildren();
      for (const line of entry.text.split('\n')) {
        const row = element('span', line + '\n');
        row.className = line.startsWith('+') ? 'patch-add' : line.startsWith('-') ? 'patch-del' : '';
        body.append(row);
      }
    }
    call.append(body);
    if (entry.callId) {
      calls.set(entry.callId, call);
      const output = outputs.get(entry.callId);
      if (output !== undefined) {
        appendOutput(call, output);
        outputs.delete(entry.callId);
      }
    }
    return call;
  }

  function pin() {
    following = true;
    scroll.scrollTop = scroll.scrollHeight;
    latest.hidden = true;
  }

  let fallbackText: string | undefined;
  async function load(history = false) {
    if (pending || events.signal.aborted || document.hidden) return;
    pending = true;
    older.disabled = true;
    clearTimeout(timer);
    let drain = false;
    let fillHistory = false;
    try {
      const page = await read?.(history ? { before } : after === undefined ? {} : { after });
      if (events.signal.aborted) return;
      const anchor = history ? content.firstElementChild : null;
      const anchorY = anchor?.getBoundingClientRect().top ?? 0;
      if (page && sessionId && sessionId !== page.sessionId) {
        // 自动重试可能把同一轮切到新会话；旧字节游标对新文件无效。
        calls.clear();
        outputs.clear();
        content.replaceChildren();
        sessionId = undefined;
        after = undefined;
        before = 0;
        older.hidden = true;
        drain = true;
        return;
      }
      if (page) {
        sessionId = page.sessionId;
        if (after === undefined) {
          content.replaceChildren();
          before = page.before;
        }
        if (history) before = page.before;
        else after = page.after;
        const batch = document.createDocumentFragment();
        for (const entry of page.entries) {
          const node = render(entry);
          if (node) batch.append(node);
        }
        // 跨页的相邻工具仍属于同一组，保留已展开的详情节点。
        const boundary = history ? content.firstElementChild : content.lastElementChild;
        let group: HTMLDetailsElement | null = null;
        const rows = document.createDocumentFragment();
        for (const node of Array.from(batch.children)) {
          if (!(node instanceof HTMLDetailsElement)) {
            group = null;
            rows.append(node);
            continue;
          }
          if (!group) {
            group = element('details');
            group.className = 'session-activity';
            group.append(element('summary'));
            rows.append(group);
          }
          group.append(node);
          group.firstElementChild!.textContent = '工具活动 · ' + (group.childElementCount - 1);
        }
        const edge = history ? rows.lastElementChild : rows.firstElementChild;
        if (edge?.classList.contains('session-activity') && boundary?.classList.contains('session-activity')) {
          const tools = Array.from(edge.children).slice(1);
          if (history) boundary.firstElementChild!.after(...tools);
          else boundary.append(...tools);
          boundary.firstElementChild!.textContent = '工具活动 · ' + (boundary.childElementCount - 1);
          edge.remove();
        }
        if (history) content.prepend(rows);
        else content.append(rows);
        older.hidden = before === 0;
        drain = !history && page.moreAfter;
        fillHistory = before > 0 && scroll.scrollHeight <= scroll.clientHeight;
        status.textContent = content.childElementCount ? '' : '暂无可显示的会话消息';
      } else if (after === undefined) {
        const entry = fallback();
        status.textContent = '未取得本地会话 · 本轮记录';
        if (fallbackText !== entry.text) {
          fallbackText = entry.text;
          const node = render(entry);
          content.replaceChildren(...(node ? [node] : []));
        }
      }
      if (history && anchor) scroll.scrollTop += anchor.getBoundingClientRect().top - anchorY;
      else if (following) pin();
    } finally {
      pending = false;
      older.disabled = false;
      if (!events.signal.aborted && !document.hidden && (read || live())) {
        timer = setTimeout(() => void load(fillHistory), drain || fillHistory ? 0 : live() ? 1000 : 6000);
      }
    }
  }

  scroll.addEventListener('scroll', () => {
    following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 8;
    latest.hidden = following;
    if (!following && scroll.scrollTop < 64 && before > 0) void load(true);
  }, listener);
  older.addEventListener('click', () => void load(true), listener);
  latest.addEventListener('click', pin, listener);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden) void load();
  }, listener);
  void load();
  return () => {
    events.abort();
    clearTimeout(timer);
    content.replaceChildren();
  };
}
