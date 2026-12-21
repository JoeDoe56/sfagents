/**
 * The terminal interface's panes: what a page shows in its sheets and side
 * windows (agent threads, topics, search, artifacts, uncommitted changes,
 * usage and context, settings, the files), as lists to move through with
 * the arrow keys. Each pane reads and changes things through the same API
 * calls the pages make (WebServer.request, in-process).
 */

import { bar, bytesText, clean, color, percentText, stampText, timeText } from './ansi.js';
import { textWidth, truncate, wrap } from './width.js';
import { controlOptions, drawView, lookup, ViewModel, type ViewControl, type ViewDoc, type ViewEffects } from './genui-text.js';

/** One entry of a pane: a heading, some text, or something to pick. */
export interface Row {
  /** Already styled; the first line carries the selection mark. */
  lines: string[];
  /** Can be selected. */
  pick?: boolean;
  value?: unknown;
}

export interface Pane {
  title: string;
  /** The keys this pane takes, shown under it. */
  hint: string;
  rows(width: number): Row[];
  /** Enter on a row. */
  enter?(row: Row): void;
  /** Any other key (a printable character); true when the pane used it. */
  key?(ch: string, row: Row | undefined): boolean;
  /** A server event, for panes that follow something live. */
  event?(name: string, data: Record<string, unknown>): void;
  /** Index of the selected row. */
  selected: number;
  /** Top line, for panes with nothing to pick (text). */
  scroll: number;
  /** A form: Tab moves between its fields (not the tabs). */
  form?: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  size: number;
}

export interface ChatItem {
  kind: string;
  id: string;
  seq?: number;
  time: string;
  text?: string;
  agent?: string;
  status?: string;
  thread?: string;
  artifact?: string;
  replyTo?: string;
  attachments?: Attachment[];
  questions?: Question[];
  answered?: boolean;
}

export interface Question {
  question: string;
  options: string[];
  multiple?: boolean;
}

export interface ArtifactInfo {
  id: string;
  title: string;
  type: string;
  filename: string;
  mime?: string;
  rev: number;
  pinned: boolean;
  saved?: boolean;
  updated: string;
  url(): string;
  file?: string;
  missing?: boolean;
  target?: string;
}

export interface RepoInfo {
  id: string;
  name: string;
  path: string;
  branch: string;
  files: number;
  added: number;
  removed: number;
}

export interface SectionInfo {
  id: string;
  title: string;
  depth: number;
  first: { id: string; seq: number };
  messages: number;
  current: boolean;
}

/** What the panes need from the terminal interface. */
export interface PaneHost {
  /** A JSON API call; throws with the server's message when it fails. */
  api<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T>;
  /** An API call's raw body (artifact files). */
  raw(path: string): Promise<{ body: Buffer; type: string }>;
  open(pane: Pane): void;
  /** Closes this pane (back to the one under it, or to the chat). */
  back(): void;
  /** Closes every pane. */
  closeAll(): void;
  redraw(): void;
  notice(text: string, level?: string): void;
  fail(error: unknown): void;
  /** Asks for a line of text in the composer. */
  ask(label: string, initial: string, done: (text: string) => void): void;
  /** Asks yes or no. */
  confirm(question: string, yes: () => void): void;
  attach(a: Attachment): void;
  /** Copies text to the clipboard (the terminal's escape). */
  copy(text: string): void;
  /** Shows a message in the chat (loading earlier messages if needed). */
  jump(id: string, seq: number): void;
  send(text: string): void;
  /** The web interface's address (for things only a page can show). */
  url(): string;
  artifacts(): ArtifactInfo[];
  diffs(): RepoInfo[];
  sections(): SectionInfo[];
}

const pane = (p: Partial<Pane> & Pick<Pane, 'title' | 'rows'>): Pane => ({ hint: '', selected: 0, scroll: 0, ...p });
const heading = (text: string): Row => ({ lines: ['', `  ${color.cyan(color.bold(text))}`] });
const note = (text: string, w: number): Row => ({ lines: wrap(text, Math.max(10, w - 4)).map((l) => `  ${color.dim(l)}`) });
const blank: Row = { lines: [''] };

/** A pane that loads its data, shows "Reading…" until then, and reloads on request. */
function loading<T>(host: PaneHost, spec: Partial<Pane> & { title: string; load: () => Promise<T>; view: (data: T, w: number) => Row[] }): Pane & { data?: T; reload(): void } {
  let error: string | undefined;
  const p = pane({
    ...spec,
    rows: (w) => (p.data !== undefined ? spec.view(p.data, w) : error ? [note(`Couldn’t read it: ${error}`, w)] : [note('Reading…', w)]),
  }) as Pane & { data?: T; reload(): void };
  p.reload = () => {
    spec.load().then(
      (data) => {
        p.data = data;
        error = undefined;
        host.redraw();
      },
      (e: unknown) => {
        error = e instanceof Error ? e.message : String(e);
        host.redraw();
      },
    );
  };
  p.reload();
  return p;
}

/** Text to read: arrows scroll it. */
export function textPane(title: string, lines: string[], hint = 'Esc goes back'): Pane {
  return pane({ title, hint, rows: () => lines.map((l) => ({ lines: [l] })) });
}

/** Wrapped plain text, as a pane. */
export function plainPane(title: string, text: string, hint?: string): Pane {
  return pane({ title, hint: hint ?? 'Esc goes back', rows: (w) => wrap(clean(text), Math.max(10, w - 4)).map((l) => ({ lines: [`  ${l}`] })) });
}

// ------------------------------------------------------------------ messages

/** Messages as the chat shows them, read-only (threads between agents, reply threads). */
export function itemLines(items: readonly ChatItem[], w: number, you = 'You'): string[] {
  const out: string[] = [];
  const width = Math.max(10, w - 4);
  for (const it of items) {
    if (it.kind === 'user') {
      out.push('', `${color.cyan(color.bold(clean(it.agent ?? you)))} ${color.dim(timeText(it.time))}`);
      out.push(...wrap(clean(it.text ?? ''), width).map((l) => `  ${l}`));
      for (const a of it.attachments ?? []) out.push(`  ${color.dim(`📎 ${clean(a.name)} (${bytesText(a.size)})`)}`);
    } else if (it.kind === 'assistant') {
      out.push('', `${color.magenta(color.bold(clean(it.agent ?? 'agent')))} ${color.dim(timeText(it.time))}`);
      out.push(...wrap(clean(it.text ?? ''), width).map((l) => `  ${l}`));
    } else if (it.kind === 'activity') {
      out.push(activityText(it, width));
    } else if (it.kind === 'questions') {
      out.push(...questionLines(it.agent ?? 'agent', it.questions ?? [], !!it.answered, width));
    } else if (it.text) {
      out.push(...wrap(clean(it.text), width).map((l) => `  ${color.yellow(l)}`));
    }
  }
  return out;
}

export function activityText(seg: { text?: string; status?: string }, w: number): string {
  const mark = seg.status === 'ok' ? color.green('✓') : seg.status === 'error' ? color.red('✗') : seg.status === 'denied' ? color.red('⊘') : seg.status === 'running' ? color.yellow('…') : color.dim('·');
  return `  ${mark} ${color.dim(truncate(clean(seg.text ?? '').replace(/\s+/g, ' '), w - 4))}`;
}

/** An agent's questions, with numbered options. */
export function questionLines(agent: string, questions: readonly Question[], answered: boolean, w: number): string[] {
  const out = ['', color.yellow(color.bold(`  ? ${clean(agent)} asks`))];
  const width = Math.max(10, w - 6);
  questions.forEach((q, i) => {
    const num = questions.length > 1 ? `${i + 1}. ` : '';
    out.push(...wrap(`${num}${clean(q.question)}${q.multiple ? ' (pick any)' : ''}`, width).map((l) => `    ${color.bold(l)}`));
    q.options.forEach((o, j) => out.push(...wrap(`${j + 1}) ${clean(o)}`, width - 2).map((l, k) => `      ${k ? '   ' : ''}${answered ? color.dim(l) : l}`)));
  });
  out.push(
    answered
      ? `    ${color.dim('Answered')}`
      : `    ${color.dim(questions.length === 1 && questions[0]!.options.length ? `Send a number (${questions[0]!.multiple ? 'or several, like 1,3' : `1–${questions[0]!.options.length}`}) or your own answer · Ctrl+↑ then Enter to pick` : 'Ctrl+↑ then Enter to answer, or write your answer')}`,
  );
  return out;
}

/** The web interface's answer to questions (app.js): picks joined, one block per question. */
export function answerText(questions: readonly Question[], picks: ReadonlyArray<{ picked: Set<number>; other: string }>): string {
  return questions
    .map((q, i) => {
      const d = picks[i];
      const chosen = d ? [...[...d.picked].sort((a, b) => a - b).map((n) => q.options[n]!), ...(d.other.trim() ? [d.other.trim()] : [])] : [];
      const answer = chosen.join(', ') || '(no answer)';
      return questions.length === 1 ? answer : `${q.question}\n${answer}`;
    })
    .join('\n\n');
}

/**
 * A message of numbers answering questions: "2", "1,3" for one question, or
 * one number per question ("2 1") when each takes a single pick. Undefined
 * when the text is not that.
 */
export function numberedAnswer(questions: readonly Question[], text: string): string | undefined {
  if (!/^\s*\d+(\s*[,\s]\s*\d+)*\s*$/.test(text) || !questions.length) return undefined;
  const nums = text.trim().split(/[\s,]+/).map(Number);
  if (questions.length === 1) {
    const q = questions[0]!;
    if (!q.options.length || nums.some((n) => n < 1 || n > q.options.length) || (!q.multiple && nums.length > 1)) return undefined;
    return answerText(questions, [{ picked: new Set(nums.map((n) => n - 1)), other: '' }]);
  }
  if (nums.length !== questions.length || questions.some((q, i) => q.multiple || nums[i]! < 1 || nums[i]! > q.options.length)) return undefined;
  return answerText(
    questions,
    nums.map((n) => ({ picked: new Set([n - 1]), other: '' })),
  );
}

/** Answering questions option by option. */
export function questionsPane(host: PaneHost, agent: string, questions: readonly Question[]): Pane {
  const picks = questions.map(() => ({ picked: new Set<number>(), other: '' }));
  const toggle = (row: Row) => {
    const v = row.value as { q: number; o: number } | undefined;
    if (!v) return;
    const d = picks[v.q]!;
    if (v.o < 0) {
      host.ask(`Your answer to “${truncate(questions[v.q]!.question, 40)}”:`, d.other, (text) => {
        d.other = text;
        host.redraw();
      });
      return;
    }
    if (d.picked.has(v.o)) d.picked.delete(v.o);
    else {
      if (!questions[v.q]!.multiple) d.picked.clear();
      d.picked.add(v.o);
    }
    host.redraw();
  };
  const send = () => {
    host.send(answerText(questions, picks));
    host.back();
  };
  return pane({
    title: `${agent} asks`,
    hint: '↑↓ move · Enter or Space picks · s sends the answers · Esc goes back',
    rows: (w) => {
      const rows: Row[] = [];
      questions.forEach((q, i) => {
        rows.push({ lines: ['', ...wrap(`${questions.length > 1 ? `${i + 1}. ` : ''}${clean(q.question)}${q.multiple ? ' (pick any)' : ''}`, w - 4).map((l) => `  ${color.bold(l)}`)] });
        q.options.forEach((o, j) => {
          const on = picks[i]!.picked.has(j);
          const box = q.multiple ? (on ? '[x]' : '[ ]') : on ? '(•)' : '( )';
          rows.push({ pick: true, value: { q: i, o: j }, lines: [`  ${on ? color.green(box) : color.dim(box)} ${truncate(clean(o), w - 10)}`] });
        });
        const other = picks[i]!.other;
        rows.push({ pick: true, value: { q: i, o: -1 }, lines: [`  ${color.dim('  ✎')} ${other ? clean(other) : color.dim(q.options.length ? 'Something else…' : 'Your answer…')}`] });
      });
      rows.push(blank, { pick: true, value: 'send', lines: [`  ${color.bold(color.cyan('Send the answers'))}`] });
      return rows;
    },
    enter: (row) => (row.value === 'send' ? send() : toggle(row)),
    key: (ch, row) => {
      if (ch === ' ' && row) {
        if (row.value === 'send') send();
        else toggle(row);
        return true;
      }
      if (ch === 's') {
        send();
        return true;
      }
      return false;
    },
  });
}

// ------------------------------------------------------------------ threads

interface ThreadInfo {
  key: string;
  agents: [string, string];
  messages: number;
  updated?: string;
  busy: boolean;
}

/** The threads between agents. */
export function threadsPane(host: PaneHost): Pane {
  const p = loading(host, {
    title: 'Threads between agents',
    hint: '↑↓ move · Enter opens · Esc goes back',
    load: () => host.api<{ threads: ThreadInfo[] }>('GET', 'threads').then((r) => r.threads),
    view: (threads, w) =>
      threads.length
        ? [...threads]
            .sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')))
            .map((t) => ({
              pick: true,
              value: t,
              lines: [
                `  ${color.bold(`${clean(t.agents[0])} ↔ ${clean(t.agents[1])}`)}${t.busy ? color.yellow(' ● working') : ''} ${color.dim(truncate(`· ${t.messages} message${t.messages === 1 ? '' : 's'}${t.updated ? ` · ${stampText(t.updated)}` : ''}`, Math.max(10, w - 30)))}`,
              ],
            }))
        : [note('The agents haven’t written to each other yet.', w)],
    enter: (row) => host.open(threadPane(host, (row.value as ThreadInfo).key)),
    event: (name) => {
      if (name === 'threads') p.reload();
    },
  });
  return p;
}

/** One thread between agents, as its messages. */
export function threadPane(host: PaneHost, key: string): Pane {
  const p = loading(host, {
    title: 'Thread',
    hint: '↑↓ PgUp PgDn scroll · Esc goes back',
    load: async () => {
      const r = await host.api<{ thread?: ThreadInfo; items: ChatItem[] }>('GET', `threads/${encodeURIComponent(key)}`);
      if (r.thread) p.title = `${r.thread.agents[0]} ↔ ${r.thread.agents[1]}`;
      return r.items;
    },
    view: (items, w) => {
      const lines = itemLines(items, w);
      return (lines.length ? lines : ['', color.dim('  No messages yet.')]).map((l) => ({ lines: [l] }));
    },
    event: (name) => {
      if (name === 'threads') p.reload();
    },
  });
  // Opens at the end (the latest messages).
  p.scroll = Number.MAX_SAFE_INTEGER;
  return p;
}

// ------------------------------------------------------------------ topics and search

/** The conversation's topics (sections): Enter jumps to where one starts. */
export function topicsPane(host: PaneHost): Pane {
  return pane({
    title: 'Topics',
    hint: '↑↓ move · Enter jumps there · Esc goes back',
    rows: (w) => {
      const list = host.sections();
      if (!list.length) return [note('No topics yet: the agent names them as the conversation goes.', w)];
      return list.map((s) => ({
        pick: true,
        value: s,
        lines: [`  ${'  '.repeat(s.depth)}${s.current ? color.cyan('● ') : ''}${color.bold(truncate(clean(s.title), w - 20 - s.depth * 2))} ${color.dim(`${s.messages}`)}`],
      }));
    },
    enter: (row) => {
      const s = row.value as SectionInfo;
      host.jump(s.first.id, s.first.seq);
    },
    event: () => undefined,
  });
}

interface SearchResult {
  query: string;
  messages: Array<{ id: string; seq: number; role: string; agent?: string; time: string; excerpt: string; section: string | null }>;
  artifacts: Array<{ id: string; title: string; type: string; excerpt: string }>;
}

/** Messages and artifacts matching words. */
export function searchPane(host: PaneHost, query: string): Pane {
  return loading(host, {
    title: `Search: ${query}`,
    hint: '↑↓ move · Enter shows it · / searches again · Esc goes back',
    load: () => host.api<SearchResult>('GET', `search?q=${encodeURIComponent(query)}`),
    view: (r, w) => {
      const rows: Row[] = [];
      if (!r.messages.length && !r.artifacts.length) return [note(`Nothing matches “${query}”.`, w)];
      if (r.messages.length) rows.push(heading(`Messages (${r.messages.length})`));
      for (const m of r.messages) {
        const who = m.role === 'user' ? color.cyan('You') : color.magenta(clean(m.agent ?? 'agent'));
        rows.push({
          pick: true,
          value: { message: m },
          lines: [`  ${who} ${color.dim(`${stampText(m.time)}${m.section ? ` · ${clean(m.section)}` : ''}`)}`, ...wrap(clean(m.excerpt).replace(/\s+/g, ' '), w - 6).slice(0, 3).map((l) => `    ${l}`)],
        });
      }
      if (r.artifacts.length) rows.push(heading(`Artifacts (${r.artifacts.length})`));
      for (const a of r.artifacts) {
        rows.push({ pick: true, value: { artifact: a.id }, lines: [`  ${color.bold(truncate(clean(a.title), w - 20))} ${color.dim(a.type)}`, ...(a.excerpt ? [`    ${color.dim(truncate(clean(a.excerpt), w - 6))}`] : [])] });
      }
      return rows;
    },
    enter: (row) => {
      const v = row.value as { message?: { id: string; seq: number }; artifact?: string };
      if (v.message) host.jump(v.message.id, v.message.seq);
      else if (v.artifact) {
        const a = host.artifacts().find((x) => x.id === v.artifact);
        if (a) host.open(artifactPane(host, a));
      }
    },
    key: (ch) => {
      if (ch !== '/') return false;
      host.ask('Search for:', query, (q) => {
        if (!q.trim()) return;
        host.back();
        host.open(searchPane(host, q.trim()));
      });
      return true;
    },
  });
}

// ------------------------------------------------------------------ artifacts

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh|sql))|\+xml$|\+json$/;

/** The conversation's artifacts: open, pin, save views. */
export function artifactsPane(host: PaneHost): Pane {
  return pane({
    title: 'Artifacts',
    hint: '↑↓ move · Enter opens · p pins or unpins · s saves or unsaves a view · Esc goes back',
    rows: (w) => {
      // As the page lists them: pinned first, then the rest, newest first; views the person did not save stay in the chat.
      const all = host.artifacts().filter((a) => a.type !== 'genui' || a.saved);
      const pinned = all.filter((a) => a.pinned);
      const rest = all.filter((a) => !a.pinned);
      const views = host.artifacts().filter((a) => a.type === 'genui' && !a.saved);
      if (!all.length && !views.length) return [note('No artifacts yet.', w)];
      const row = (a: ArtifactInfo): Row => ({
        pick: true,
        value: a,
        lines: [
          `  ${a.pinned ? color.yellow('📌') : '  '} ${a.missing ? color.dim(color.red(truncate(clean(a.title), w - 30))) : color.bold(truncate(clean(a.title), w - 30))} ${color.dim(`${a.type}${a.type === 'genui' ? ' view' : ''} · ${stampText(a.updated)}${a.missing ? ' · file missing' : ''}`)}`,
        ],
      });
      const rows: Row[] = [];
      if (pinned.length) rows.push(heading('Pinned'), ...pinned.map(row));
      if (rest.length) rows.push(heading(pinned.length ? 'Others' : 'All'), ...rest.map(row));
      if (views.length) rows.push(heading('Views in the chat (s saves one here)'), ...views.map(row));
      return rows;
    },
    enter: (row) => host.open(artifactPane(host, row.value as ArtifactInfo)),
    key: (ch, row) => {
      const a = row?.value as ArtifactInfo | undefined;
      if (!a) return false;
      if (ch === 'p') {
        host.api('POST', `artifacts/${encodeURIComponent(a.id)}/pin`, { pinned: !a.pinned }).then(() => host.notice(a.pinned ? `Unpinned “${a.title}”.` : `Pinned “${a.title}”.`), host.fail);
        return true;
      }
      if (ch === 's') {
        if (a.type !== 'genui') host.notice('Only views are saved; every other artifact is kept already.');
        else host.api('POST', `artifacts/${encodeURIComponent(a.id)}/save`, { saved: !a.saved }).then(() => host.notice(a.saved ? `“${a.title}” is no longer saved.` : `Saved “${a.title}” to the artifacts.`), host.fail);
        return true;
      }
      return false;
    },
  });
}

/** One artifact: its text, or what it is and where. */
export function artifactPane(host: PaneHost, a: ArtifactInfo): Pane {
  // A view opens to be used.
  if (a.type === 'genui' && !a.missing) return genuiPane(host, a);
  const info = (w: number): Row[] =>
    [
      `${color.dim('Type')}     ${a.type}${a.mime ? color.dim(` (${a.mime})`) : ''}`,
      `${color.dim('Updated')}  ${stampText(a.updated)} ${color.dim(`· revision ${a.rev}`)}`,
      ...(a.file ? [`${color.dim('File')}     ${clean(a.file)}`] : []),
      ...(a.target ? [`${color.dim('App')}      ${clean(a.target)}`] : []),
      `${color.dim('Web')}      ${host.url().replace(/\/$/, '')}${a.url}`,
    ].map((l) => ({ lines: [`  ${truncate(l, w - 4)}`] }));
  return loading(host, {
    title: a.title,
    hint: '↑↓ PgUp PgDn scroll · p pins or unpins · Esc goes back',
    load: async (): Promise<string[] | null> => {
      if (a.missing) return null;
      if (a.type === 'app' || a.type === 'image') return null;
      if (a.mime && !TEXT_MIME.test(a.mime) && !/markdown|html|svg/.test(a.mime)) return null;
      const r = await host.raw(`artifacts/${encodeURIComponent(a.id)}/raw`);
      if (!TEXT_MIME.test(r.type.split(';')[0]!.trim()) && r.body.subarray(0, 8192).includes(0)) return null;
      return r.body.toString('utf8').split(/\r?\n/);
    },
    view: (text, w) => [
      ...info(w),
      blank,
      ...(text === null
        ? [note(a.missing ? 'The file was moved or deleted.' : 'This kind of artifact shows in the web interface.', w)]
        : text.flatMap((l) => wrap(clean(l), Math.max(10, w - 4)).map((x) => ({ lines: [`  ${x}`] })))),
    ],
    key: (ch) => {
      if (ch !== 'p') return false;
      const now = host.artifacts().find((x) => x.id === a.id) ?? a;
      host.api('POST', `artifacts/${encodeURIComponent(a.id)}/pin`, { pinned: !now.pinned }).then(() => host.notice(now.pinned ? 'Unpinned.' : 'Pinned.'), host.fail);
      return true;
    },
  });
}

// ------------------------------------------------------------------ uncommitted changes

interface DiffFile {
  path: string;
  status: string;
  added: number;
  removed: number;
  patch: string;
  binary?: boolean;
}

const counts = (added: number, removed: number) => `${color.green(`+${added}`)} ${color.red(`−${removed}`)}`;

/** Repositories with uncommitted changes. */
export function diffsPane(host: PaneHost): Pane {
  return pane({
    title: 'Uncommitted changes',
    hint: '↑↓ move · Enter shows the files · Esc goes back',
    rows: (w) => {
      const repos = host.diffs();
      if (!repos.length) return [note('No repository in the agents’ folders has uncommitted changes.', w)];
      return repos.map((r) => ({
        pick: true,
        value: r,
        lines: [`  ${color.bold(clean(r.name))} ${color.dim(clean(r.branch))}  ${r.files} file${r.files === 1 ? '' : 's'}  ${counts(r.added, r.removed)}`, `    ${color.dim(truncate(clean(r.path), w - 6))}`],
      }));
    },
    enter: (row) => host.open(repoPane(host, row.value as RepoInfo)),
  });
}

function repoPane(host: PaneHost, repo: RepoInfo): Pane {
  const p = loading(host, {
    title: `${repo.name} (${repo.branch})`,
    hint: '↑↓ move · Enter shows the changes · Esc goes back',
    load: () => host.api<{ files: DiffFile[]; truncated: boolean }>('GET', `diffs/${encodeURIComponent(repo.id)}`),
    view: (r, w) => {
      if (!r.files.length) return [note('No changes now.', w)];
      const mark: Record<string, string> = { modified: color.yellow('M'), added: color.green('A'), deleted: color.red('D'), renamed: color.cyan('R'), untracked: color.green('?') };
      const rows: Row[] = r.files.map((f) => ({ pick: true, value: f, lines: [`  ${mark[f.status] ?? ' '} ${truncate(clean(f.path), w - 24)}  ${f.binary ? color.dim('binary') : counts(f.added, f.removed)}`] }));
      if (r.truncated) rows.push(note('Some files are left out: the changes are too large to show all.', w));
      return rows;
    },
    enter: (row) => {
      const f = row.value as DiffFile;
      host.open(textPane(f.path, f.binary || !f.patch ? ['', color.dim('  A binary file: no changes to show.')] : patchLines(f.patch)));
    },
    event: (name) => {
      if (name === 'diffs') p.reload();
    },
  });
  return p;
}

export function patchLines(patch: string): string[] {
  return patch.split('\n').map((l) => {
    const t = clean(l);
    if (/^(\+\+\+|---|diff |index )/.test(l)) return color.bold(color.dim(t));
    if (l.startsWith('@@')) return color.cyan(t);
    if (l.startsWith('+')) return color.green(t);
    if (l.startsWith('-')) return color.red(t);
    return t;
  });
}

// ------------------------------------------------------------------ usage and context

interface ContextInfo {
  budget: number;
  reserve: number;
  used: number;
  free: number;
  categories: Array<{ id: string; label: string; tokens: number; items?: Array<{ name: string; tokens: number; detail?: string }> }>;
  exchanges: { included: number; omitted: number; recentLimit: number; sinceReset: number };
  sections: { shown: number; total: number };
  problem?: string;
  model?: string;
  account?: string;
  modelWindow?: number | null;
  lastRequest?: { usage: RequestUsage; at: number; estimatedTokens?: number };
  run?: { usage: RequestUsage; started: number; requests: number; running: boolean };
  calibration?: number;
}

interface RequestUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cost?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  requests?: number;
}

/** "120k in (98k cached, 2.1k written, 20k fresh) · 1.2k out · $0.01". */
export function requestUsageText(u: RequestUsage): string {
  const parts: string[] = [];
  if (u.promptTokens !== undefined) {
    const split: string[] = [];
    if (u.cacheReadTokens) split.push(`${tokens(u.cacheReadTokens)} cached`);
    if (u.cacheWriteTokens) split.push(`${tokens(u.cacheWriteTokens)} written to cache`);
    if (u.inputTokens !== undefined && (u.cacheReadTokens || u.cacheWriteTokens)) split.push(`${tokens(u.inputTokens)} fresh`);
    parts.push(`${tokens(u.promptTokens)} in${split.length ? ` (${split.join(', ')})` : ''}`);
  }
  if (u.completionTokens !== undefined) parts.push(`${tokens(u.completionTokens)} out${u.reasoningTokens ? ` (${tokens(u.reasoningTokens)} reasoning)` : ''}`);
  if (u.cost) parts.push(`$${u.cost.toFixed(4)}`);
  return parts.join(' · ');
}

interface UsageWindow {
  usedPercent: number;
  resetsAt?: number;
}

export interface UsageInfo {
  account: string;
  kind: string | null;
  supported: boolean;
  usage: { fiveHour?: UsageWindow; weekly?: UsageWindow; credits?: { used: number; limit?: number; remaining?: number; today?: number }; plan?: string; limitReached?: boolean; updated: number } | null;
  error?: string;
}

export const tokens = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));

function resetText(at: number | undefined): string {
  if (!at) return '';
  const ms = at - Date.now();
  if (ms <= 0) return 'resets now';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  return `resets in ${h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m}m` : `${m}m`}`;
}

/** The plan's usage windows, one line each (empty when the provider reports none). */
export function usageLines(u: UsageInfo | null): Array<[string, string]> {
  if (!u) return [];
  if (!u.supported) return [['Plan usage', color.dim(u.kind ? `${u.kind} accounts don’t report it` : 'no provider')]];
  const out: Array<[string, string]> = [];
  const win = (label: string, w: UsageWindow | undefined) => w && out.push([label, `${bar(w.usedPercent / 100)} ${percentText(w.usedPercent / 100)} ${color.dim(resetText(w.resetsAt))}`]);
  win('5-hour limit', u.usage?.fiveHour);
  win('Weekly limit', u.usage?.weekly);
  const cr = u.usage?.credits;
  if (cr) {
    const money = (n: number) => `$${n.toFixed(2)}`;
    out.push(['Credits', cr.limit ? `${bar(cr.used / cr.limit)} ${money(cr.used)} of ${money(cr.limit)} ${color.dim(`(${money(cr.remaining ?? cr.limit - cr.used)} left${cr.today !== undefined ? `, ${money(cr.today)} today` : ''})`)}` : `${money(cr.used)} spent${cr.today !== undefined ? color.dim(` (${money(cr.today)} today)`) : ''}`]);
  }
  if (u.usage?.limitReached) out.push(['Plan', color.red('at its limit now')]);
  if (!out.length) out.push(['Plan usage', color.dim(u.error ? `couldn’t read it: ${u.error}` : 'not reported yet (it shows after a reply)')]);
  return out;
}

/** What the next request carries, part by part, and the plan's limits. */
export function contextPane(host: PaneHost): Pane {
  const p = loading(host, {
    title: 'Usage and context',
    hint: '↑↓ PgUp PgDn scroll · r reads again · Esc goes back',
    load: async () => {
      const [context, usage] = await Promise.all([host.api<ContextInfo>('GET', 'agent/context'), host.api<UsageInfo>('GET', 'agent/usage?refresh=1').catch(() => null)]);
      return { context, usage };
    },
    view: ({ context: c, usage }, w) => {
      const out: string[] = [];
      const row = (label: string, value: string) => out.push(`  ${color.bold(label.padEnd(16))}${value}`);
      out.push('', `  ${color.cyan(color.bold('Plan'))}`);
      row('Account', clean(c.account || usage?.account || '—') + (usage?.usage?.plan ? color.dim(` (${usage.usage.plan})`) : ''));
      for (const [label, value] of usageLines(usage)) row(label, value);
      out.push('', `  ${color.cyan(color.bold('Working context'))}`);
      row('Model', `${clean(c.model ?? '—')}${c.modelWindow ? color.dim(` (a ${tokens(c.modelWindow)}-token window)`) : ''}`);
      row('In use', `${bar(c.budget ? c.used / c.budget : null, 20)} ${tokens(c.used)} of ${tokens(c.budget)} ${color.dim(`(${tokens(c.reserve)} kept for the turn)`)}`);
      row('Messages', `${c.exchanges.included} exchange${c.exchanges.included === 1 ? '' : 's'} included${c.exchanges.omitted ? `, ${c.exchanges.omitted} older ones left out (the agent can still look them up)` : ''}`);
      row('Topics', `${c.sections.shown} of ${c.sections.total} in the index`);
      if (c.lastRequest && (c.lastRequest.usage.promptTokens !== undefined || c.lastRequest.usage.completionTokens !== undefined)) {
        row('Last request', `${requestUsageText(c.lastRequest.usage)} ${color.dim(timeText(new Date(c.lastRequest.at).toISOString()))}`);
      }
      if (c.run && c.run.requests) row(c.run.running ? 'This reply' : 'Last reply', `${requestUsageText(c.run.usage)} ${color.dim(`over ${c.run.requests} request${c.run.requests === 1 ? '' : 's'}`)}`);
      row('Counts', color.dim(c.calibration ? `scaled to the provider's own token counts (×${c.calibration.toFixed(2)} the 4-characters-per-token estimate)` : 'estimates (about 4 characters per token) until the provider reports a request'));
      if (c.problem) out.push('', ...wrap(c.problem, w - 4).map((l) => `  ${color.red(l)}`));
      out.push('', `  ${color.cyan(color.bold('By part'))}`);
      for (const cat of c.categories) {
        out.push(`  ${bar(c.budget ? cat.tokens / c.budget : null, 10)} ${color.bold(tokens(cat.tokens).padStart(6))}  ${clean(cat.label)}`);
        const items = [...(cat.items ?? [])].sort((x, y) => y.tokens - x.tokens);
        for (const it of items.slice(0, 12)) out.push(`  ${' '.repeat(10)} ${color.dim(`${tokens(it.tokens).padStart(6)}  ${truncate(clean(it.name), w - 24)}`)}`);
        if (items.length > 12) out.push(`  ${' '.repeat(18)} ${color.dim(`and ${items.length - 12} more`)}`);
      }
      return out.map((l) => ({ lines: [l] }));
    },
    key: (ch) => {
      if (ch !== 'r') return false;
      p.reload();
      return true;
    },
  });
  return p;
}

// ------------------------------------------------------------------ settings

interface Setting {
  key: string;
  label: string;
  hint: string;
  group: string;
  type: string;
  value: unknown;
  running: unknown;
  restart: boolean;
  min?: number;
  max?: number;
}

interface Provider {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  account: string | null;
}

interface Speech {
  state: string;
  device?: string;
  error?: string;
  progress?: { label?: string; done: number; total: number };
  voice: { state: string; error?: string };
}

const valueText = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v === true ? 'on' : v === false ? 'off' : v === '' || v === null || v === undefined ? '—' : String(v));

/** Settings, providers and speech, as on the page's Settings sheet. */
export function settingsPane(host: PaneHost): Pane {
  type Data = { settings: Setting[]; file: string; version?: string; providers: { providers: Provider[]; keyring: { available: boolean; label: string; reason?: string }; suggestions: Record<string, string>; web: { brightData: boolean } }; speech: Speech };
  const load = async (): Promise<Data> => {
    const [s, providers, speech] = await Promise.all([
      host.api<{ settings: Setting[]; file: string; version?: string }>('GET', 'settings'),
      host.api<Data['providers']>('GET', 'providers'),
      host.api<Speech>('GET', 'dictation'),
    ]);
    return { ...s, providers, speech };
  };
  const p = loading(host, {
    title: 'Settings',
    hint: '↑↓ move · Enter changes or opens · Esc goes back',
    load,
    view: (d, w) => {
      const rows: Row[] = [];
      rows.push(heading('Providers'));
      for (const pr of d.providers.providers) {
        rows.push({ pick: true, value: { provider: pr }, lines: [`  ${color.bold(clean(pr.name))} ${color.dim(`${pr.kindLabel}${pr.account ? ` · ${clean(pr.account)}` : ''}`)}`] });
      }
      if (!d.providers.keyring.available) rows.push(note(`The keyring (${d.providers.keyring.label}) isn’t available: ${d.providers.keyring.reason ?? ''}`, w));
      rows.push(
        { pick: true, value: { add: 'openai' }, lines: [`  ${color.cyan('+')} Sign in with ChatGPT`] },
        { pick: true, value: { add: 'anthropic' }, lines: [`  ${color.cyan('+')} Sign in with Claude`] },
        { pick: true, value: { add: 'openrouter' }, lines: [`  ${color.cyan('+')} Add an OpenRouter key`] },
        { pick: true, value: { add: 'custom' }, lines: [`  ${color.cyan('+')} Add an OpenAI-compatible endpoint`] },
        { pick: true, value: { web: true }, lines: [`  ${color.bold('Bright Data key')} ${color.dim(d.providers.web.brightData ? 'set (for web search)' : 'not set (web search needs it)')}`] },
      );
      rows.push(heading('Speech'));
      const s = d.speech;
      const pct = s.progress ? ` ${Math.round((100 * s.progress.done) / Math.max(1, s.progress.total))}%` : '';
      rows.push({ pick: true, value: { speech: 'stt' }, lines: [`  ${color.bold('Speech to text'.padEnd(22))}${s.state === 'running' ? color.green(`running${s.device ? ` on ${s.device}` : ''}`) : s.state === 'error' ? color.red(`error: ${s.error ?? ''}`) : `${s.state}${pct}`} ${color.dim(s.state === 'running' ? '(Enter stops it)' : s.state === 'missing' ? '(Enter installs it)' : s.state === 'ready' || s.state === 'error' ? '(Enter starts it)' : '')}`] });
      rows.push({ pick: true, value: { speech: 'tts' }, lines: [`  ${color.bold('Text to speech voice'.padEnd(22))}${s.voice.state === 'error' ? color.red(`error: ${s.voice.error ?? ''}`) : s.voice.state} ${color.dim(s.voice.state === 'missing' ? '(Enter installs it)' : '')}`] });
      let group = '';
      for (const st of d.settings) {
        if (st.group !== group) rows.push(heading((group = st.group)));
        const pending = st.restart && JSON.stringify(st.running) !== JSON.stringify(st.value);
        rows.push({
          pick: true,
          value: { setting: st },
          lines: [`  ${color.bold(st.label.padEnd(22))}${truncate(clean(valueText(st.value)), Math.max(8, w - 40))}${pending ? color.yellow(' (after a restart)') : ''}`, ...wrap(st.hint, w - 8).map((l) => `    ${color.dim(l)}`)],
        });
      }
      rows.push(note(`Saved in ${d.file}${d.version ? ` · SF Agents ${d.version}` : ''}`, w));
      return rows;
    },
    enter: (row) => {
      const v = row.value as { provider?: Provider; add?: string; web?: boolean; speech?: string; setting?: Setting };
      if (v.setting) return editSetting(v.setting);
      if (v.provider) return host.open(providerPane(host, v.provider, () => p.reload()));
      if (v.add) return addProvider(v.add);
      if (v.web) {
        host.ask('Bright Data API key (empty removes it):', '', (key) => {
          host.api('POST', 'providers/web', key.trim() ? { apiKey: key.trim() } : { action: 'remove' }).then(() => {
            host.notice(key.trim() ? 'Saved the Bright Data key.' : 'Removed the Bright Data key.');
            p.reload();
          }, host.fail);
        });
        return;
      }
      if (v.speech && p.data) {
        const s = p.data.speech;
        const action = v.speech === 'tts' ? (s.voice.state === 'missing' ? 'install-voice' : null) : s.state === 'running' ? 'stop' : s.state === 'missing' ? 'install' : 'start';
        if (!action) return host.notice('The voice is installed. Speak a reply with Ctrl+↑, then s.');
        host.api('POST', 'dictation', { action }).then(() => {
          host.notice(action === 'stop' ? 'Speech to text stopped.' : action === 'start' ? 'Starting speech to text…' : 'Installing… (the Status tab shows the progress)');
          p.reload();
        }, host.fail);
      }
    },
    event: (name) => {
      if (name === 'settings' || name === 'providers' || name === 'dictation') p.reload();
      if (name === 'signin') p.reload();
    },
  });
  const save = (key: string, value: unknown) =>
    host.api('POST', 'settings', { values: { [key]: value } }).then(() => {
      host.notice('Saved.');
      p.reload();
    }, host.fail);
  const editSetting = (st: Setting) => {
    if (st.type === 'boolean') return void save(st.key, st.value !== true);
    const current = Array.isArray(st.value) ? st.value.join(', ') : st.value === null || st.value === undefined ? '' : String(st.value);
    host.ask(`${st.label}${st.type === 'origins' ? ' (separate with commas)' : ''}:`, current, (text) => {
      const t = text.trim();
      const value = st.type === 'origins' ? (t ? t.split(/[\s,]+/).filter(Boolean) : []) : st.type === 'number' || st.type === 'port' ? Number(t) : t;
      void save(st.key, value);
    });
  };
  const addProvider = (kind: string) => {
    const suggested = p.data?.providers.suggestions[kind] ?? '';
    host.ask('Name for this provider:', suggested, (name) => {
      if (kind === 'openai' || kind === 'anthropic') {
        host.api<{ opened: boolean }>('POST', 'providers/signin', { kind, name: name.trim() }).then(
          (r) => host.notice(r.opened ? 'Finish signing in in the browser on this computer.' : `Couldn’t open a browser on this computer. Sign in from the web interface: ${host.url()}`),
          host.fail,
        );
        return;
      }
      const finish = (baseUrl: string | undefined) =>
        host.ask('API key:', '', (apiKey) => {
          host.api('POST', 'providers', { kind, name: name.trim(), apiKey: apiKey.trim(), ...(baseUrl ? { baseUrl } : {}) }).then(() => {
            host.notice(`Added “${name.trim()}”.`);
            p.reload();
          }, host.fail);
        });
      if (kind === 'custom') host.ask('Base URL (like http://localhost:11434/v1):', '', (url) => finish(url.trim()));
      else finish(undefined);
    });
  };
  return p;
}

function providerPane(host: PaneHost, pr: Provider, changed: () => void): Pane {
  return pane({
    title: pr.name,
    hint: 'r renames · d removes · Esc goes back',
    rows: (w) => [
      blank,
      { lines: [`  ${color.dim('Kind')}     ${pr.kindLabel}`] },
      ...(pr.account ? [{ lines: [`  ${color.dim('Account')}  ${clean(pr.account)}`] }] : []),
      blank,
      { pick: true, value: 'rename', lines: [`  Rename`] },
      { pick: true, value: 'remove', lines: [`  ${color.red('Remove')}`] },
      note('An agent picks its provider with /agent and its own settings; the web interface’s agent menu does too.', w),
    ],
    enter: (row) => act(String(row.value)),
    key: (ch) => (ch === 'r' ? (act('rename'), true) : ch === 'd' ? (act('remove'), true) : false),
  });
  function act(what: string) {
    if (what === 'rename') {
      host.ask('New name:', pr.name, (name) => {
        host.api('POST', `providers/${encodeURIComponent(pr.id)}`, { action: 'rename', name: name.trim() }).then(() => {
          host.notice('Renamed.');
          changed();
          host.back();
        }, host.fail);
      });
    } else if (what === 'remove') {
      host.confirm(`Remove “${pr.name}”? Its sign-in or key is deleted.`, () => {
        host.api('POST', `providers/${encodeURIComponent(pr.id)}`, { action: 'remove' }).then(() => {
          host.notice(`Removed “${pr.name}”.`);
          changed();
          host.back();
        }, host.fail);
      });
    }
  }
}

// ------------------------------------------------------------------ files

interface FileEntry {
  name: string;
  path: string;
  kind: string;
  type: string;
  size: number | null;
  items?: number | null;
  modified: number;
}

interface Listing {
  path: string;
  parent: string | null;
  entries: FileEntry[];
  truncated: boolean;
}

/** The file manager: folders, text files, attach, rename, new folder, trash, copy and move. */
export function filesPane(host: PaneHost, start?: string): Pane {
  let at = start;
  let hidden = false;
  let clipboard: { mode: 'copy' | 'move'; paths: string[] } | null = null;
  const p = loading(host, {
    title: 'Files',
    hint: '↑↓ move · Enter opens · ← or Backspace up · a attaches · r renames · n new folder · d trash · y copy · x cut · v paste · g go to · . hidden · Esc closes',
    load: async () => {
      if (!at) at = (await host.api<{ home: string }>('GET', 'files/locations')).home;
      const r = await host.api<Listing>('GET', `files/list?path=${encodeURIComponent(at)}${hidden ? '&hidden=1' : ''}`);
      p.title = r.path;
      return r;
    },
    view: (r, w) => {
      const rows: Row[] = [];
      if (r.parent) rows.push({ pick: true, value: { up: r.parent }, lines: [`  ${color.dim('↰ ..')}`] });
      const sorted = [...r.entries].sort((a, b) => (a.kind === 'folder') === (b.kind === 'folder') ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'folder' ? -1 : 1);
      const nameWidth = Math.max(10, w - 34);
      for (const e of sorted) {
        const folder = e.kind === 'folder';
        const size = folder ? (typeof e.items === 'number' ? `${e.items} item${e.items === 1 ? '' : 's'}` : '') : bytesText(e.size);
        const when = new Date(e.modified).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' });
        const name = truncate(`${folder ? '📁 ' : '   '}${clean(e.name)}${folder ? '/' : ''}`, nameWidth);
        rows.push({ pick: true, value: e, lines: [`  ${folder ? color.bold(name) : name}${' '.repeat(Math.max(1, nameWidth - textWidth(name) + 1))}${color.dim(size.padStart(10))}  ${color.dim(when)}`] });
      }
      if (!r.entries.length) rows.push(note('This folder is empty.', w));
      if (r.truncated) rows.push(note('Only the first items are listed.', w));
      if (clipboard) rows.push(note(`${clipboard.paths.length} item${clipboard.paths.length === 1 ? '' : 's'} to ${clipboard.mode}: v pastes them here.`, w));
      return rows;
    },
    enter: (row) => {
      const v = row.value as FileEntry & { up?: string };
      if (v.up) return go(v.up);
      if (v.kind === 'folder') return go(v.path);
      host.api<{ text: string }>('GET', `files/text?path=${encodeURIComponent(v.path)}`).then(
        (r) => host.open(pane({ title: v.path, hint: '↑↓ PgUp PgDn scroll · a attaches it · Esc goes back', rows: (w) => r.text.split(/\r?\n/).flatMap((l) => wrap(clean(l), Math.max(10, w - 4)).map((x) => ({ lines: [`  ${x}`] }))), key: (ch) => (ch === 'a' ? (attach(v), true) : false) })),
        (e: unknown) => host.notice(`${e instanceof Error ? e.message : String(e)} It opens in the web interface’s Files window.`, 'error'),
      );
    },
    key: (ch, row) => {
      const e = row?.value as (FileEntry & { up?: string }) | undefined;
      const entry = e && !e.up ? e : undefined;
      const here = p.data?.path;
      switch (ch) {
        case '\b':
        case 'left':
          if (p.data?.parent) go(p.data.parent);
          return true;
        case '.':
          hidden = !hidden;
          p.reload();
          host.notice(hidden ? 'Showing hidden files.' : 'Hiding hidden files.');
          return true;
        case 'g':
          host.ask('Go to folder:', here ?? '', (to) => to.trim() && go(to.trim()));
          return true;
        case 'a':
          if (entry && entry.kind !== 'folder') attach(entry);
          else host.notice('Pick a file to attach.');
          return true;
        case 'r':
          if (entry) host.ask(`Rename “${entry.name}” to:`, entry.name, (name) => name.trim() && name !== entry.name && call('rename', { path: entry.path, name: name.trim() }, 'Renamed.'));
          return true;
        case 'n':
          if (here) host.ask('New folder name:', '', (name) => name.trim() && call('mkdir', { dir: here, name: name.trim() }, 'Folder made.'));
          return true;
        case 'd':
          if (entry) host.confirm(`Move “${entry.name}” to the trash?`, () => call('trash', { paths: [entry.path] }, 'Moved to the trash.'));
          return true;
        case 'y':
        case 'x':
          if (entry) {
            clipboard = { mode: ch === 'y' ? 'copy' : 'move', paths: [entry.path] };
            host.notice(`${ch === 'y' ? 'Copy' : 'Move'} “${entry.name}”: go to a folder and press v.`);
            host.redraw();
          }
          return true;
        case 'v':
          if (clipboard && here) {
            const c = clipboard;
            clipboard = null;
            call(c.mode, { paths: c.paths, dest: here, conflict: 'keep' }, c.mode === 'copy' ? 'Copied.' : 'Moved.');
          }
          return true;
        default:
          return false;
      }
    },
    event: (name) => {
      if (name === 'files') p.reload();
    },
  });
  function go(to: string) {
    at = to;
    p.selected = 0;
    p.data = undefined;
    p.reload();
    host.redraw();
  }
  function call(action: string, body: Record<string, unknown>, done: string) {
    host.api('POST', `files/${action}`, body).then(() => {
      host.notice(done);
      p.reload();
    }, host.fail);
  }
  function attach(e: FileEntry) {
    host.api<{ attachment: Attachment }>('POST', 'files/attach', { path: e.path }).then((r) => {
      host.attach(r.attachment);
      host.notice(`“${e.name}” was added to your message.`);
    }, host.fail);
  }
  return p;
}

// ------------------------------------------------------------------ GenUI views

/** A GenUI view to use: ↑↓ move between its controls, Enter presses, toggles, chooses or types. */
export function genuiPane(host: PaneHost, a: ArtifactInfo): Pane {
  let model: ViewModel | undefined;
  let errors: string[] | undefined;
  let failed: string | undefined;
  let rev = a.rev;
  let saving = 0;
  const load = () =>
    host.api<{ doc?: ViewDoc; errors?: string[] }>('GET', `artifacts/${encodeURIComponent(a.id)}/view`).then(
      (r) => {
        errors = r.doc ? undefined : r.errors?.length ? r.errors : ['The view could not be read.'];
        const ui = model?.ui;
        model = r.doc ? new ViewModel(r.doc) : undefined;
        if (model && ui) for (const [k, v] of ui) model.ui.set(k, v);
        failed = undefined;
        host.redraw();
      },
      (e: unknown) => {
        failed = e instanceof Error ? e.message : String(e);
        host.redraw();
      },
    );
  void load();
  const fx: ViewEffects = {
    send: (text) => {
      host.api('POST', 'messages', { text, view: a.id }).then(() => host.notice(`Sent from the view: ${truncate(text, 60)}`), host.fail);
    },
    copy: (text) => host.copy(text),
    open: (url) => host.notice(`The view links to ${url}`),
  };
  const save = () => {
    if (!model) return;
    saving++;
    host
      .api('POST', `artifacts/${encodeURIComponent(a.id)}/state`, { state: model.state })
      .catch(host.fail)
      .finally(() => saving--);
  };
  const changed = (touched: boolean) => {
    if (touched) save();
    host.redraw();
  };
  const ui = (c: ViewControl) => model!.ui.get(c.path) ?? {};
  const setUi = (c: ViewControl, patch: Record<string, unknown>) => {
    model!.ui.set(c.path, { ...ui(c), ...patch });
    host.redraw();
  };
  const current = (c: ViewControl) => (c.node.bind?.$ ? lookup(c.node.bind.$, c.scope as unknown as Record<string, unknown>) : undefined);
  /** Moves a control by one: the next tab, slide or page, or a step of a number. */
  const step = (c: ViewControl, by: number) => {
    const n = c.node;
    if (c.kind === 'tabs') return setUi(c, { tab: ((ui(c).tab ?? 0) + by + c.count!) % c.count! });
    if (c.kind === 'carousel') return setUi(c, { slide: ((ui(c).slide ?? 0) + by + c.count!) % c.count! });
    if (c.kind === 'pages') return setUi(c, { page: ((ui(c).page ?? 0) + by + c.count!) % c.count! });
    if (c.kind === 'control' && (n.kind === 'slider' || n.kind === 'number')) {
      const min = typeof n.min === 'number' ? n.min : n.kind === 'slider' ? 0 : -Infinity;
      const max = typeof n.max === 'number' ? n.max : n.kind === 'slider' ? 100 : Infinity;
      const d = typeof n.step === 'number' && n.step > 0 ? n.step : 1;
      const now = Number(current(c));
      const next = Math.min(max, Math.max(min, (Number.isFinite(now) ? now : Number.isFinite(min) ? min : 0) + by * d));
      return changed(model!.setBound(n, c.scope, Number(next.toFixed(10)), fx));
    }
    if (c.kind === 'control' && (n.kind === 'radio' || n.kind === 'segmented' || n.kind === 'select')) {
      const opts = controlOptions(n, c.scope);
      if (!opts.length) return;
      const at = opts.findIndex((o) => o.value === current(c) || String(o.value) === String(current(c)));
      return changed(model!.setBound(n, c.scope, opts[(at + by + opts.length) % opts.length]!.value, fx));
    }
  };
  const use = (c: ViewControl) => {
    const n = c.node;
    switch (c.kind) {
      case 'tabs':
      case 'carousel':
      case 'pages':
        return step(c, 1);
      case 'popover':
        return setUi(c, { open: !ui(c).open });
      case 'submit':
        return changed(model!.run(n, 'submit', c.scope, { value: JSON.parse(JSON.stringify(model!.state)) }, fx));
      case 'row': {
        const { key, value } = c.row!;
        let touched = false;
        if (n.bind?.$) {
          model!.setBound({ bind: n.bind }, c.scope, key, fx);
          touched = true;
        } else setUi(c, { selected: key });
        if (n.on?.select) touched = model!.run(n, 'select', c.scope, { value: key, id: key, row: value }, fx) || touched;
        return changed(touched);
      }
    }
    switch (n.kind) {
      case 'button':
        return changed(model!.run(n, 'click', c.scope, { value: current(c) }, fx));
      case 'checkbox':
      case 'switch':
        return changed(model!.setBound(n, c.scope, !current(c), fx));
      case 'select':
      case 'radio':
      case 'segmented': {
        const opts = controlOptions(n, c.scope);
        host.open(
          pane({
            title: String(n.label ?? 'Choose'),
            hint: '↑↓ move · Enter chooses · Esc goes back',
            selected: Math.max(0, opts.findIndex((o) => String(o.value) === String(current(c)))),
            rows: (w) => opts.map((o) => ({ pick: true, value: o.value, lines: [`  ${String(o.value) === String(current(c)) ? color.green('(•)') : color.dim('( )')} ${truncate(clean(o.label), w - 8)}`] })),
            enter: (row) => {
              host.back();
              changed(model!.setBound(n, c.scope, row.value, fx));
            },
          }),
        );
        return;
      }
      default: {
        // text, textarea, number, date, slider: typed in the composer.
        const now = current(c);
        const label = String(n.label ?? (n.kind === 'date' ? 'Date (YYYY-MM-DD)' : 'Value'));
        host.ask(`${truncate(clean(label), 40)}:`, now === undefined || now === null ? '' : String(now), (typed) => {
          const numeric = n.kind === 'number' || n.kind === 'slider';
          if (numeric && typed.trim() !== '' && !Number.isFinite(Number(typed))) return host.notice('That is not a number.', 'error');
          const value = numeric ? (typed.trim() === '' ? null : Number(typed)) : typed;
          changed(model!.setBound(n, c.scope, value, fx));
        });
      }
    }
  };
  return pane({
    title: a.title,
    hint: '↑↓ move · Enter uses it · + − change by a step · r reloads · Esc goes back',
    rows: (w) => {
      if (failed) return [note(`Couldn’t read the view: ${failed}`, w)];
      if (errors) return [note('This view has a mistake the agent has to fix:', w), ...errors.slice(0, 12).map((e) => ({ lines: [`  ${color.red('•')} ${truncate(clean(e), w - 6)}`] }))];
      if (!model) return [note('Reading…', w)];
      const lines = drawView(model, w - 4);
      return [blank, ...lines.map((l) => ({ lines: l.lines.map((x) => `  ${x}`), ...(l.control ? { pick: true, value: l.control } : {}) })), blank];
    },
    enter: (row) => row.value && model && use(row.value as ViewControl),
    key: (ch, row) => {
      if (ch === 'r') {
        void load();
        return true;
      }
      const c = row?.value as ViewControl | undefined;
      if (!c || !model) return false;
      if (ch === '+' || ch === '=' || ch === 'l') return (step(c, 1), true);
      if (ch === '-' || ch === 'h') return (step(c, -1), true);
      if (ch === ' ') return (use(c), true);
      return false;
    },
    event: (name, data) => {
      if (name !== 'artifacts' || !Array.isArray(data.artifacts)) return;
      const now = (data.artifacts as ArtifactInfo[]).find((x) => x.id === a.id);
      // The file changed (the agent rewrote it): read it again, unless this pane is saving.
      if (now && now.rev !== rev) {
        rev = now.rev;
        if (!saving) void load();
      }
    },
  });
}

// ------------------------------------------------------------------ one step

interface StepDetail {
  tool: string;
  command?: string;
  args: Record<string, unknown>;
  output: string;
  status: string;
}

const STATUS: Record<string, string> = { ok: '', error: ' · failed', denied: ' · not allowed', cancelled: ' · cancelled', running: ' · running', not_started: ' · not run' };

/** One of the agent's steps: the whole command (or call) and its output. */
export function stepPane(host: PaneHost, id: string, title = 'Step'): Pane {
  const p = loading(host, {
    title,
    hint: '↑↓ PgUp PgDn scroll · c copies the command · Esc goes back',
    load: () => host.api<StepDetail>('GET', `activity/${encodeURIComponent(id)}`),
    view: (d, w) => {
      const width = Math.max(10, w - 6);
      const block = (label: string, text: string): Row[] => [
        heading(label),
        ...text.split(/\r?\n/).flatMap((l) => (l ? wrap(clean(l), width) : [''])).map((l) => ({ lines: [`    ${l}`] })),
      ];
      const rest = Object.fromEntries(Object.entries(d.args).filter(([k]) => k !== 'command'));
      return [
        { lines: [`  ${color.dim(`${d.tool}${STATUS[d.status] ?? ` · ${d.status}`}`)}`] },
        ...(d.command !== undefined ? block('Command', d.command) : []),
        ...(Object.keys(rest).length ? block(d.command !== undefined ? 'Options' : 'Arguments', JSON.stringify(rest, null, 2)) : []),
        ...block('Output', d.output || '(no output)'),
        blank,
      ];
    },
    key: (ch) => {
      if (ch !== 'c' || !p.data) return false;
      host.copy(p.data.command ?? JSON.stringify(p.data.args, null, 2));
      return true;
    },
    event: (name) => {
      // A step still running: read it again when one ends.
      if (name === 'activity_end' && p.data?.status === 'running') p.reload();
    },
  });
  return p;
}

// ------------------------------------------------------------------ agents

interface AgentFormData {
  name: string;
  description: string;
  provider: string;
  model: string;
  maxInputTokens: number;
  oldMessagesPercent: number | null;
  sectionsPercent: number | null;
  instructions: string;
  network: string | null;
  folders: string[];
  mcpServers: string[];
  agents: Array<{ agent: string; max: number }>;
  memoryMb: number;
  cpus: number;
  speak: boolean;
}

interface AgentEditorData {
  original: string | null;
  form: AgentFormData;
  problem?: string;
  onlyAgent: boolean;
  voice: { clip: boolean; transcript?: string; corrected?: boolean; transcribing?: boolean };
  choices: {
    networkLevels: Array<{ value: string; text: string }>;
    mcpServers: string[];
    agents: string[];
    promptFiles: Array<{ name: string; chars: number }>;
    memoryMb: { min: number; max: number; step: number };
    cpus: { min: number; max: number; step: number };
    providers: Array<{ name: string; kind: string; models: string[] }>;
  };
}

const NETWORK_NAMES: Record<string, string> = { off: 'Off', pkg: 'Packages', git: 'Packages and Git', on: 'Internet' };
const memoryText = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB` : `${mb} MB`);

function nearestStop(stops: readonly number[], value: number): number {
  let near = 0;
  stops.forEach((s, i) => {
    if (Math.abs(s - value) < Math.abs(stops[near]! - value)) near = i;
  });
  return near;
}

/** 256000 → "256k", 1000000 → "1m". */
function contextText(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}m`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** The project's agents: Enter edits one, n makes a new one. */
export function agentsPane(host: PaneHost): Pane {
  type Info = { current: string; agents: Array<{ id: string; description: string; model: string }>; skipped: Array<{ file: string; error: string }> };
  const p = loading(host, {
    title: 'Agents',
    hint: '↑↓ move · Enter edits · n new agent · Esc goes back',
    load: () => host.api<Info>('GET', 'agents'),
    view: (d, w) => [
      blank,
      ...d.agents.map((a) => ({
        pick: true,
        value: a.id,
        lines: [`  ${color.bold(clean(a.id))}${a.id === d.current ? color.green(' (replying)') : ''} ${color.dim(clean(a.model ?? ''))}`, ...(a.description ? wrap(clean(a.description), w - 8).slice(0, 2).map((l) => `    ${color.dim(l)}`) : [])],
      })),
      ...d.skipped.map((sk) => ({ pick: true, value: sk.file.split(/[\\/]/).pop()!.replace(/\.json$/i, ''), lines: [`  ${color.red(clean(sk.file))} ${color.dim('did not load: Enter fixes it')}`] })),
      { pick: true, value: null, lines: [`  ${color.cyan('+')} New agent`] },
    ],
    enter: (row) => host.open(agentEditorPane(host, (row.value as string | null) ?? undefined, () => p.reload())),
    key: (ch) => (ch === 'n' ? (host.open(agentEditorPane(host, undefined, () => p.reload())), true) : false),
    event: (name) => {
      if (name === 'agents') p.reload();
    },
  });
  return p;
}

/**
 * The agent editor, as the web app's (agenteditor.js): the same fields and
 * the same checks, saved to the same file. Enter edits or chooses, ←/→
 * change a choice or a slider, Ctrl+S saves; d duplicates, r resets the
 * environment, x deletes.
 */
export function agentEditorPane(host: PaneHost, agent: string | undefined, changed: () => void): Pane {
  let data: AgentEditorData | undefined;
  let form: AgentFormData | undefined;
  let saved = '';
  let errors: Record<string, string> = {};
  let failed: string | undefined;
  const load = (name: string | undefined) =>
    host.api<AgentEditorData>('GET', `agent-editor${name ? `?agent=${encodeURIComponent(name)}` : ''}`).then(
      (d) => {
        data = d;
        form = structuredClone(d.form);
        saved = JSON.stringify(d.form);
        p.title = d.original ? `Agent: ${d.original}` : 'New agent';
        loadWindow();
        host.redraw();
      },
      (e: unknown) => {
        failed = e instanceof Error ? e.message : String(e);
        host.redraw();
      },
    );
  const dirty = () => !!form && (JSON.stringify(form) !== saved || !data?.original);
  // The context bar's stops, up to the model's own window.
  let window: { native: number | null; stops: number[] } = { native: null, stops: [32_000, 64_000, 100_000, 128_000, 200_000, 256_000, 400_000, 500_000, 1_000_000] };
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  const loadWindow = () => {
    if (!form) return;
    host.api<typeof window>('GET', `agent-context-window?provider=${encodeURIComponent(form.provider)}&model=${encodeURIComponent(form.model)}`).then((w) => {
      window = w;
      host.redraw();
    }, () => {});
  };
  const set = <K extends keyof AgentFormData>(k: K, v: AgentFormData[K]) => {
    form![k] = v;
    delete errors[k];
    if (k === 'provider' || k === 'model') {
      clearTimeout(windowTimer);
      windowTimer = setTimeout(loadWindow, 300);
    }
  };
  const field = (key: keyof AgentFormData | string, label: string, value: string, w: number, extra: string[] = []): Row => ({
    pick: true,
    value: key,
    lines: [
      `  ${color.bold(label.padEnd(14))}${truncate(value, Math.max(8, w - 20))}`,
      ...extra,
      ...(errors[key] ? wrap(errors[key]!, w - 8).map((l) => `    ${color.red(l)}`) : []),
    ],
  });
  const count = () => {
    let n = 0;
    for (const line of form!.instructions.split('\n')) {
      const t = line.trim();
      const ref = /^@[^\s/\\]+$/.test(t) ? data!.choices.promptFiles.find((f) => f.name === t.slice(1)) : undefined;
      n += (ref ? ref.chars : line.length) + 1;
    }
    return Math.max(0, n - 1);
  };
  const p: Pane = pane({
    title: agent ? `Agent: ${agent}` : 'New agent',
    hint: '↑↓/Tab move · Enter edits · ←→ change · Ctrl+S saves · d duplicate · r reset environment · x delete · Esc drops changes',
    form: true,
    rows: (w) => {
      if (!form || !data) return [note(failed ? `Couldn’t read it: ${failed}` : 'Reading…', w)];
      const f = form;
      const c = data.choices;
      const rows: Row[] = [];
      if (data.problem) rows.push(note(`This agent’s file did not load: ${data.problem}. Saving replaces what is wrong.`, w));
      rows.push(heading('Agent'));
      rows.push(field('name', 'Name', f.name || color.dim('(required)'), w));
      rows.push(field('description', 'Description', f.description || color.dim('(none)'), w));
      rows.push(heading('Model'));
      rows.push(field('provider', 'Provider', f.provider || 'Any (picked in the app)', w));
      const models = c.providers.find((x) => x.name.toLowerCase() === f.provider.toLowerCase())?.models ?? [];
      rows.push(field('model', 'Model', f.model || color.dim(f.provider ? '(required)' : 'the provider’s default'), w, models.length ? [`    ${color.dim(`Suggested: ${models.join(', ')}`)}`] : []));
      rows.push(heading('Context'));
      {
        // A bar like the reasoning one: a dot per stop, filled up to the chosen size.
        const at = nearestStop(window.stops, f.maxInputTokens);
        const bar = window.stops.map((_, i) => (i <= at ? color.cyan('●') : color.dim('○'))).join(' ');
        rows.push(field('maxInputTokens', 'Max context', `${bar}  ${color.bold(`${contextText(f.maxInputTokens)}/${window.native ? contextText(window.native) : '?'}`)}`, w, [`    ${color.dim('←→ change')}`]));
      }
      rows.push(field('oldMessagesPercent', 'Old messages %', f.oldMessagesPercent === null ? '(no extra limit)' : String(f.oldMessagesPercent), w));
      rows.push(field('sectionsPercent', 'Sections %', f.sectionsPercent === null ? '8 (default)' : String(f.sectionsPercent), w));
      rows.push(heading(`Instructions ${color.dim(`(${count().toLocaleString()} characters)`)}`));
      const lines = f.instructions ? f.instructions.split('\n') : [];
      rows.push(field('instructions', 'Instructions', lines.length ? `${color.dim(`${lines.length} line${lines.length === 1 ? '' : 's'}`)}` : color.dim('(required)'), w, lines.slice(0, 6).map((l) => `    ${color.dim(truncate(clean(l), w - 8))}`).concat(lines.length > 6 ? [`    ${color.dim('…')}`] : [])));
      if (c.promptFiles.length) rows.push({ pick: true, value: 'prompt', lines: [`  ${color.cyan('+')} Insert a prompt file ${color.dim(`(${c.promptFiles.map((x) => x.name).join(', ')})`)}`] });
      rows.push(heading('Network (required)'));
      for (const l of c.networkLevels) {
        rows.push({ pick: true, value: `network:${l.value}`, lines: [`  ${f.network === l.value ? color.green('●') : '○'} ${color.bold(NETWORK_NAMES[l.value] ?? l.value)} ${color.dim(truncate(l.text, Math.max(10, w - 30)))}`] });
      }
      if (errors['network']) rows.push({ lines: [`    ${color.red(errors['network'])}`] });
      rows.push(heading('Project folders (read-only)'));
      rows.push(field('folders', 'Folders', f.folders.length ? f.folders.join('; ') : '(none)', w,
        wrap('Only this agent sees these folders at /roots/<name>. Separate full paths with semicolons or new lines; clear to remove all.', w - 8).map((l) => `    ${color.dim(l)}`)));
      rows.push(heading('MCP servers'));
      if (!c.mcpServers.length) rows.push(note('No MCP servers are set up (mcp.json).', w));
      for (const s of [...new Set([...c.mcpServers, ...f.mcpServers])]) {
        rows.push({ pick: true, value: `mcp:${s}`, lines: [`  ${f.mcpServers.includes(s) ? color.green('[x]') : '[ ]'} ${clean(s)}${c.mcpServers.includes(s) ? '' : color.red(' not in mcp.json')}`] });
      }
      if (errors['mcpServers']) rows.push({ lines: [`    ${color.red(errors['mcpServers'])}`] });
      rows.push(heading('Agents it may message'));
      const selfName = (data.original ?? f.name).trim().toLowerCase();
      const others = c.agents.filter((a) => a.toLowerCase() !== selfName);
      const listed = f.agents.map((g) => g.agent);
      if (!others.length && !listed.length) rows.push(note('There are no other agents.', w));
      for (const a of [...new Set([...others, ...listed])]) {
        const g = f.agents.find((x) => x.agent.toLowerCase() === a.toLowerCase());
        const missing = !c.agents.some((x) => x.toLowerCase() === a.toLowerCase());
        rows.push({ pick: true, value: `agent:${a}`, lines: [`  ${g ? color.green('[x]') : '[ ]'} ${clean(a)}${g ? ` ${color.dim(`${g.max} thread${g.max === 1 ? '' : 's'} at once (←→)`)}` : ''}${missing ? color.red(' no such agent') : ''}`] });
      }
      if (errors['agents']) rows.push({ lines: [`    ${color.red(errors['agents'])}`] });
      rows.push(heading('Container'));
      const slider = (v: number, r: { min: number; max: number }) => bar((v - r.min) / Math.max(1e-9, r.max - r.min), 20);
      rows.push(field('memoryMb', 'Memory', `${slider(f.memoryMb, c.memoryMb)} ${memoryText(f.memoryMb)} ${color.dim(`(up to ${memoryText(c.memoryMb.max)}; ←→)`)}`, w));
      rows.push(field('cpus', 'Processors', `${slider(f.cpus, c.cpus)} ${f.cpus} ${color.dim(`(up to ${c.cpus.max}; ←→)`)}`, w));
      rows.push(heading('Voice'));
      rows.push(field('speak', 'Read aloud', f.speak ? color.green('on') : 'off', w));
      rows.push(note('Enables manual Speak Response and custom voices. Replies never play automatically.', w));
      if (f.speak) rows.push({ lines: [`  ${color.dim('Voice clip'.padEnd(14))}${data.voice.clip ? `set${data.voice.transcript ? `: “${truncate(clean(data.voice.transcript), w - 30)}”` : ''}` : 'none (set one in the web app’s agent editor)'}`] });
      if (f.speak && data.voice.clip) rows.push({ pick: true, value: 'transcript', lines: [`  ${color.cyan('✎')} Correct the transcript`] });
      rows.push(blank);
      rows.push({ pick: true, value: 'save', lines: [`  ${dirty() ? color.cyan(color.bold('Save')) : color.dim('Save')} ${color.dim('(Ctrl+S)')}`] });
      if (data.original) {
        rows.push({ pick: true, value: 'duplicate', lines: ['  Duplicate (d)'] });
        rows.push({ pick: true, value: 'reset', lines: ['  Reset environment (r)'] });
        if (!data.onlyAgent) rows.push({ pick: true, value: 'delete', lines: [`  ${color.red('Delete agent (x)')}`] });
      }
      return rows;
    },
    enter: (row) => act(String(row.value), 0),
    key: (ch, row) => {
      if (!form) return false;
      if (ch === 'save') return (save(), true);
      if (ch === 'left' || ch === 'right') return act(String(row?.value ?? ''), ch === 'left' ? -1 : 1, true);
      if (data?.original && ch === 'd') return (act('duplicate', 0), true);
      if (data?.original && ch === 'r') return (act('reset', 0), true);
      if (data?.original && ch === 'x') return (act('delete', 0), true);
      return false;
    },
  });

  function act(what: string, step: number, arrow = false): boolean {
    if (!form || !data) return false;
    const f = form;
    const c = data.choices;
    const ask = (k: 'name' | 'description' | 'model', label: string) => host.ask(label, f[k], (t) => (set(k, t.trim()), host.redraw()));
    if (what.startsWith('network:')) {
      if (arrow) {
        const levels = c.networkLevels.map((l) => l.value);
        const at = levels.indexOf(f.network ?? '');
        set('network', levels[Math.max(0, Math.min(levels.length - 1, (at < 0 ? 0 : at + step)))]!);
      } else set('network', what.slice(8));
      return true;
    }
    if (what.startsWith('mcp:')) {
      if (arrow) return false;
      const s = what.slice(4);
      set('mcpServers', f.mcpServers.includes(s) ? f.mcpServers.filter((x) => x !== s) : [...f.mcpServers, s].sort());
      return true;
    }
    if (what.startsWith('agent:')) {
      const a = what.slice(6);
      const at = f.agents.findIndex((x) => x.agent.toLowerCase() === a.toLowerCase());
      if (arrow) {
        if (at < 0) return false;
        set('agents', f.agents.map((x, i) => (i === at ? { ...x, max: Math.max(1, Math.min(999, x.max + step)) } : x)));
      } else set('agents', at < 0 ? [...f.agents, { agent: a, max: 1 }] : f.agents.filter((_, i) => i !== at));
      return true;
    }
    switch (what) {
      case 'name':
        if (!arrow) ask('name', 'Name (the file name in userdata/agents):');
        return !arrow;
      case 'description':
        if (!arrow) ask('description', 'Description:');
        return !arrow;
      case 'model':
        if (!arrow) ask('model', 'Model:');
        return !arrow;
      case 'maxInputTokens': {
        const stops = window.stops;
        const at = nearestStop(stops, f.maxInputTokens);
        // Enter steps up and wraps; arrows step either way.
        const next = arrow ? Math.max(0, Math.min(stops.length - 1, at + step)) : (at + 1) % stops.length;
        set('maxInputTokens', stops[next]!);
        return true;
      }
      case 'sectionsPercent':
        if (!arrow) host.ask('Sections % (0–50; blank for the default, 8):', f.sectionsPercent === null ? '' : String(f.sectionsPercent), (t) => (set('sectionsPercent', t.trim() ? Number(t) : null), host.redraw()));
        return !arrow;
      case 'oldMessagesPercent':
        if (!arrow) host.ask('Old messages % (0–100; blank for no extra limit):', f.oldMessagesPercent === null ? '' : String(f.oldMessagesPercent), (t) => (set('oldMessagesPercent', t.trim() ? Number(t) : null), host.redraw()));
        return !arrow;
      case 'provider': {
        const names = ['', ...c.providers.map((x) => x.name)];
        if (!arrow) step = 1;
        const at = names.findIndex((n) => n.toLowerCase() === f.provider.toLowerCase());
        const next = names[((at < 0 ? 0 : at) + step + names.length) % names.length]!;
        set('provider', next);
        if (!next) set('model', '');
        else if (!f.model) set('model', c.providers.find((x) => x.name === next)?.models[0] ?? '');
        return true;
      }
      case 'instructions':
        if (arrow) return false;
        host.ask('Instructions (Alt+Enter or Shift+Enter for a new line; a line @name.txt pulls in a prompt file):', f.instructions, (t) => (set('instructions', t.replace(/\r\n/g, '\n')), host.redraw()));
        return true;
      case 'folders':
        if (arrow) return false;
        host.ask('Project folders (full paths, separated by semicolons or new lines; empty removes all):', f.folders.join('; '), (t) => (set('folders', t.split(/[;\r\n]+/).map((s) => s.trim()).filter(Boolean)), host.redraw()));
        return true;
      case 'prompt':
        if (arrow) return false;
        host.ask(`Prompt file to add (${c.promptFiles.map((x) => x.name).join(', ')}):`, c.promptFiles[0]?.name ?? '', (t) => {
          const name = t.trim().replace(/^@/, '');
          if (!name) return;
          set('instructions', `${f.instructions}${f.instructions && !f.instructions.endsWith('\n') ? '\n' : ''}@${name}`);
          host.redraw();
        });
        return true;
      case 'memoryMb': {
        const r = c.memoryMb;
        if (!arrow) {
          host.ask(`Memory in MB (${r.min}–${r.max}):`, String(f.memoryMb), (t) => (set('memoryMb', Number(t.trim())), host.redraw()));
          return true;
        }
        set('memoryMb', Math.max(r.min, Math.min(r.max, f.memoryMb + step * r.step)));
        return true;
      }
      case 'cpus': {
        const r = c.cpus;
        if (!arrow) {
          host.ask(`Processors (${r.min}–${r.max}):`, String(f.cpus), (t) => (set('cpus', Number(t.trim())), host.redraw()));
          return true;
        }
        set('cpus', Math.max(r.min, Math.min(r.max, f.cpus + step * r.step)));
        return true;
      }
      case 'speak':
        set('speak', arrow ? step > 0 : !f.speak);
        return true;
      case 'transcript':
        if (arrow) return false;
        host.ask('What is said in the voice clip (empty goes back to Qwen3-ASR’s transcript):', data.voice.transcript ?? '', (t) => {
          host.api<{ voice: AgentEditorData['voice'] }>('POST', 'agent-editor', { action: 'voice-text', agent: data!.original, text: t }).then((r) => {
            data!.voice = r.voice;
            host.notice('Transcript saved.');
          }, host.fail);
        });
        return true;
      case 'save':
        if (!arrow) save();
        return !arrow;
      case 'duplicate':
        if (arrow) return false;
        host.api<AgentEditorData>('POST', 'agent-editor', { action: 'duplicate', agent: data.original }).then((d) => {
          host.notice(`Made “${d.original}”.`);
          changed();
          host.back();
          host.open(agentEditorPane(host, d.original ?? undefined, changed));
        }, host.fail);
        return true;
      case 'reset':
        if (arrow) return false;
        host.confirm(`Reset ${data.original}’s environment? Its container and home folder are made again; /workspaces stays.`, () => {
          host.api('POST', 'agent-editor', { action: 'reset', agent: data!.original }).then(() => host.notice('Environment reset.'), host.fail);
        });
        return true;
      case 'delete':
        if (arrow) return false;
        host.confirm(`Delete ${data.original}? Its agent file, container and voice are removed; /workspaces and the conversation stay.`, () => {
          host.api('POST', 'agent-editor', { action: 'delete', agent: data!.original }).then(() => {
            host.notice(`Deleted “${data!.original}”.`);
            changed();
            host.back();
          }, host.fail);
        });
        return true;
    }
    return false;
  }

  function save(): void {
    if (!form || !data) return;
    host.api<AgentEditorData>('POST', 'agent-editor', { action: 'save', form, ...(data.original ? { original: data.original } : {}) }).then(
      (d) => {
        host.notice(data!.original ? `Saved “${d.original}”.` : `Made “${d.original}”.`);
        errors = {};
        data = d;
        form = structuredClone(d.form);
        saved = JSON.stringify(d.form);
        p.title = `Agent: ${d.original}`;
        changed();
        host.redraw();
      },
      (e: unknown) => {
        const body = (e as { body?: { errors?: Record<string, string> } }).body;
        if (body?.errors) {
          errors = body.errors;
          host.notice(`Not saved: ${Object.values(errors).join(' ')}`, 'error');
          host.redraw();
        } else host.fail(e);
      },
    );
  }

  void load(agent);
  return p;
}

// ------------------------------------------------------------------ Git task workspaces

type WorkspaceRow = { repo: string; task: string; agent: string; branch: string; defaultBranch: string; ahead: number; behind: number; checkpoints: number; changed: number; added?: number; removed?: number; dirty: boolean; ci?: { state: string }; pr?: { number: number; checks: string; sha: string; comments: string } };
type WorkspaceReview = { message: string; files: Array<{ path: string; status: string; hunks: Array<{ header: string; lines: string[] }>; binary?: boolean }> };

const workspaceState = (w: WorkspaceRow) => `${w.ahead} ahead, ${w.behind} behind ${w.defaultBranch}${w.checkpoints ? ` · ${w.checkpoints} checkpoint(s)` : ''}${w.dirty ? ' · uncommitted' : ''}${w.ci ? ` · CI ${w.ci.state}` : ''}${w.pr ? ` · PR #${w.pr.number} ${w.pr.checks}` : ''}`;

/** The task workspaces (sfa-git), as the web app's Workspaces sheet. */
export function workspacesPane(host: PaneHost): Pane {
  const p = loading(host, {
    title: 'Workspaces',
    hint: '↑↓ move · Enter reviews · Esc goes back',
    load: () => host.api<{ workspaces: WorkspaceRow[]; foldersByAgent: Record<string, string[]> }>('GET', 'workspaces'),
    view: (d, w) =>
      d.workspaces.length
        ? [
            blank,
            ...d.workspaces.map((x) => ({
              pick: true,
              value: x,
              lines: [`  ${color.bold(clean(`${x.repo}/${x.task}`))} ${color.dim(clean(x.agent))}`, `    ${color.dim(truncate(`${x.changed} file(s) · ${workspaceState(x)}`, w - 6))}`],
            })),
          ]
        : [note('No task workspaces yet. An agent at network level Git or Internet starts one with sfa-git clone <url>, then sfa-git task <repo> <task>.', w)],
    enter: (row) => host.open(workspacePane(host, row.value as WorkspaceRow, p.data?.foldersByAgent[(row.value as WorkspaceRow).agent] ?? [], () => p.reload())),
    event: (name) => {
      if (name === 'workspaces') p.reload();
    },
  });
  return p;
}

/**
 * One task's review, as the web app's: the changes hunk by hunk (r rejects
 * the hunk at the cursor), s squashes with the drafted message, u undoes the
 * last run, m updates from main, p pushes the branch, P pushes to main, f
 * pulls into a Project Folder, x removes the workspace.
 */
export function workspacePane(host: PaneHost, w: WorkspaceRow, folders: string[], changed: () => void): Pane {
  const path = `workspaces/${encodeURIComponent(w.repo)}/${encodeURIComponent(w.task)}`;
  let current = w;
  const act = (action: string, extra: Record<string, unknown> = {}) => {
    const send = (approve: boolean) =>
      host.api<{ text?: string; question?: string; workspaces?: WorkspaceRow[] }>('POST', path, { action, ...extra, ...(approve ? { approve: true } : {}) }).then(
        (out) => {
          if (out.question) return host.confirm(out.question, () => void send(true));
          if (out.text) host.notice(out.text);
          changed();
          const next = out.workspaces?.find((x) => x.repo === w.repo && x.task === w.task);
          if (!next) return host.back();
          current = next;
          p.reload();
        },
        (e: unknown) => host.fail(e),
      );
    void send(false);
  };
  const p = loading(host, {
    title: `${w.repo}/${w.task}`,
    hint: 'r reject · s squash · u undo · m update · p push · P main · f pull · o open/refresh PR · v send reviews · M merge PR · x remove · Esc',
    load: () => host.api<WorkspaceReview>('GET', path),
    view: (d, width) => {
      const rows: Row[] = [{ lines: [`  ${color.dim(truncate(`${current.branch} · ${workspaceState(current)}`, width - 4))}`] }, blank];
      if (current.pr?.comments) rows.push(note(current.pr.comments, width), blank);
      if (!d.files.length) rows.push(note('No changes since the last commit.', width));
      for (const f of d.files) {
        rows.push({ lines: [`  ${color.bold(clean(f.path))} ${color.dim(f.status)}${f.binary ? color.dim(' (binary)') : ''}`] });
        f.hunks.forEach((h, i) =>
          rows.push({
            pick: true,
            value: { file: f.path, hunk: i },
            lines: [`  ${color.cyan(truncate(h.header, width - 4))}`, ...h.lines.slice(0, 40).map((l) => `  ${(l.startsWith('+') ? color.green : l.startsWith('-') ? color.red : color.dim)(truncate(clean(l), width - 4))}`), ...(h.lines.length > 40 ? [`  ${color.dim(`… ${h.lines.length - 40} more lines`)}`] : [])],
          }),
        );
      }
      rows.push(blank, { lines: [`  ${color.bold('Drafted message')}`] }, ...wrap(clean(d.message), Math.max(10, width - 6)).map((l) => ({ lines: [`    ${l}`] })));
      return rows;
    },
    key: (ch, row) => {
      switch (ch) {
        case 'o':
          act(current.pr ? 'pr-refresh' : 'pr-open');
          return true;
        case 'v':
          act('pr-reviews');
          return true;
        case 'M':
          if (current.pr) host.confirm(`Merge PR #${current.pr.number} at ${current.pr.sha.slice(0, 7)}?`, () => act('pr-merge', { sha: current.pr!.sha }));
          return true;
        case 'r': {
          const v = row?.value as { file: string; hunk: number } | undefined;
          if (v) host.confirm(`Reject this change in ${v.file}?`, () => act('reject', v));
          return true;
        }
        case 's':
          host.ask('Commit message (squashes the run checkpoints):', (p.data?.message ?? '').split('\n')[0] ?? '', (message) => message.trim() && act('finish', { message }));
          return true;
        case 'u':
          host.confirm('Undo the last run? Its changes stay recoverable in Git.', () => act('undo'));
          return true;
        case 'm':
          act('update');
          return true;
        case 'p':
          act('push');
          return true;
        case 'P':
          host.confirm(`Push to ${current.defaultBranch}? Only a fast-forward.`, () => act('push-main'));
          return true;
        case 'f':
          if (!folders.length) host.notice('Add the checkout under Project Folders in this workspace agent’s editor first.');
          else if (folders.length === 1) host.confirm(`Fast-forward ${folders[0]} to ${current.branch}?`, () => act('pull-into', { folder: folders[0] }));
          else host.ask(`Folder (${folders.join('; ')}):`, folders[0]!, (folder) => act('pull-into', { folder: folder.trim() }));
          return true;
        case 'x':
          host.confirm('Remove this workspace and its local branch?', () => act('remove'));
          return true;
      }
      return false;
    },
    event: (name) => {
      if (name === 'workspaces') p.reload();
    },
  });
  return p;
}

/** The same Stop and rollback actions as the web banner and journal sheet. */
export function fullControlPane(host: PaneHost): Pane {
  type Journal = { id: string; agent: string; started: string; ended?: string; reason?: string };
  const p = loading(host, {
    title: 'Full Control', hint: 's Stop · Enter review files · u undo selected session · Esc',
    load: () => host.api<{ status: { agent: string; expires: number } | null; journals: Journal[] }>('GET', 'full-control'),
    view: (d, w) => [note(d.status ? `${d.status.agent} has full control until ${new Date(d.status.expires).toLocaleTimeString()}. Press s to stop.` : 'No full-control session.', w), blank,
      ...d.journals.map((j) => ({ pick: true, value: j, lines: [`  ${clean(j.agent)} · ${j.started} · ${j.reason ?? 'Active'}`] }))],
    enter: (row) => {
      const j = row.value as Journal;
      host.api<{ files: Array<{ path: string; before: string | null; after: string | null }> }>('GET', `full-control-diff?id=${encodeURIComponent(j.id)}`).then((d) => host.open(plainPane('Session File Changes', d.files.map((f) => `${f.before === null ? '+' : f.after === null ? '−' : '~'} ${f.path}`).join('\n') || 'No file changes.')), (e) => host.fail(e));
    },
    key: (key, row) => {
      if (key === 's') { host.api('POST', 'full-control', { action: 'stop' }).then(() => p.reload(), (e) => host.fail(e)); return true; }
      if (key === 'u' && row) {
        const j = row.value as Journal;
        if (j.ended) host.confirm('Undo files changed in this session? Later edits stop the undo.', () => { host.api('POST', 'full-control', { action: 'undo', id: j.id }).then(() => p.reload(), (e) => host.fail(e)); });
        return true;
      }
      return false;
    },
    event: (name) => { if (name === 'full-control') p.reload(); },
  });
  return p;
}
