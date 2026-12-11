// Git guardrails. Pure: given a tool call and who makes it, say why it is refused, or null.
// Workflow agents work in their worktree and never move branches. While a run is active the
// main conversation may read the integration checkout but not change it: only the merge
// procedure moves the integration branch. The run's worktrees folder may sit outside the checkout: the
// main conversation may not change it either, and an agent only its own worktree in it.

export type GuardContext =
  /**
   * stage: the workflow stage the agent works in. pullRequests: whether the run uses them, which adds the pull_request
   * stage. mayApprove: no-mistakes is at its review step, or the person approved the failed step it stopped at.
   * runWorktrees: the folder holding every worktree of the run.
   */
  | { kind: 'agent'; worktree: string; integrationRoot: string; runWorktrees?: string; cwd: string; stage?: string; pullRequests?: boolean; mayApprove?: boolean }
  /** endedAgent: a workflow agent the run stopped waiting for, which may still be running. runWorktrees: as above, when known. */
  | { kind: 'main'; integrationRoot: string; runWorktrees?: string; cwd: string; endedAgent?: boolean };

/** Normalize a path: resolve against cwd, fold `.` and `..`, drop a trailing slash. */
export function normalize(path: string, cwd: string): string {
  const full = path.startsWith('/') ? path : `${cwd}/${path}`;
  const out: string[] = [];
  for (const part of full.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

export const isInside = (path: string, dir: string) => path === dir || path.startsWith(`${dir.replace(/\/$/, '')}/`);

/** A file edit (Edit, Write, NotebookEdit) at `path`. */
export function checkEdit(path: string, ctx: GuardContext): string | null {
  if (ctx.kind === 'agent') {
    const p = normalize(path, ctx.cwd);
    if (inBeads(p)) return BEADS_DENIED;
    const wt = normalize(ctx.worktree, '/');
    return isInside(p, wt) ? null : `Workflow agents edit only inside their worktree (${wt}). ${p} is outside it.`;
  }
  const p = normalize(path, ctx.cwd);
  const root = normalize(ctx.integrationRoot, '/');
  if (isInside(p, root)) {
    return `A workflow run is active, so the integration checkout (${root}) is read-only here: only the run's merges change it. Read files freely, or drop or finish the run first.`;
  }
  return inRunWorktrees(p, ctx) ? mainWorktreeDenied(ctx) : null;
}

/** Whether `p` is in the run's worktrees folder, when the context knows it. */
const inRunWorktrees = (p: string, ctx: GuardContext) => !!ctx.runWorktrees && isInside(p, normalize(ctx.runWorktrees, '/'));
const mainWorktreeDenied = (ctx: GuardContext) =>
  `A workflow run is active, so its worktrees (${normalize(ctx.runWorktrees!, '/')}) are read-only here: their agents change them. Read files freely, or drop or finish the run first.`;

const SKIP_WORDS = ['sudo', 'env', 'command', 'exec', 'nice', 'time', 'xargs'];
/** The same for git calls, which are not looked for behind xargs. */
const GIT_SKIP_WORDS = SKIP_WORDS.filter((w) => w !== 'xargs');
/** Commands whose every path argument is changed. chmod and chown take a mode or owner first. */
const WRITES_ALL = new Set(['rm', 'rmdir', 'touch', 'mkdir', 'truncate', 'unlink', 'tee', 'mv', 'chmod', 'chown', 'shred']);
/** Commands that write only their last argument. */
const WRITES_LAST = new Set(['cp', 'ln', 'install', 'rsync']);
/** Commands that write their file arguments when given an in-place flag. */
const IN_PLACE = new Set(['sed', 'gsed', 'perl', 'ruby']);

/** A path we can resolve: not a variable, home or process substitution. */
const resolvable = (w: string) => !!w && !/^[~$<]/.test(w) && !w.startsWith('/dev/');

/** One word of a command, quotes removed. A command substitution in it reads `$()`. `literal` when nothing in it is expanded. */
type Word = { text: string; quoted: boolean; literal?: boolean };
/** A subshell, a substitution or text a shell runs: a `cd` in it ends with it. */
type Scope = { parent?: Scope };
/**
 * A simple command: its words, and the files its redirections write. `grouped` when it follows a `{`.
 * `known` when it is a shell and all the text it runs was read.
 */
type Simple = { words: Word[]; writes: string[]; grouped?: boolean; scope?: Scope; known?: boolean };
type Heredoc = { end: Word; tabs: boolean; reader: Simple; pipeline: Simple[] };
/**
 * What the whole line mentions: calls that start a shell from other code, and changes to the files
 * or programs a shell starts with.
 */
type LineFacts = { startsShell: boolean; changesStartup: boolean };
/**
 * Shared by the nested scans of one command. The limits keep deep nesting from hanging the guard.
 * `unclear` when some text a shell runs could not be followed.
 */
type Scan = { out: Simple[]; depth: number; steps: number; scope: Scope; unclear: boolean; line: LineFacts };
const MAX_DEPTH = 100;
const MAX_STEPS = 10_000;

/** Shell keywords that a command can follow. */
const KEYWORDS = ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'];
/** Words that a `case` can follow. Missing one would end a subshell at a pattern's `)`. */
const BEFORE_CASE = [...KEYWORDS, 'time', '-p', 'coproc'];
const REDIRECT = /&>>?\|?|>>?[|&]?|<<<|<<-?|<[&>]?/y;

/** Where the command name is: past env assignments, the given wrapper words, `timeout 5`, and substitutions, which can be empty. */
function commandIndex(ws: string[], skip: string[]): number {
  let i = 0;
  for (; i < ws.length; i++) {
    if (ws[i] === 'timeout') {
      while (ws[i + 1]?.startsWith('-')) i++;
      i++; // the duration
    } else if (ws[i] !== '$()' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]!) && !skip.includes(ws[i]!)) break;
  }
  return i;
}

const SHELL = /^(\S*\/)?(ba|z|da|k)?sh$|^\$\{?(SHELL|BASH)\}?$/;
/** Builtins that run text they are given. */
const RUNS_TEXT = new Set(['eval', 'source', '.', 'trap', 'alias']);
/** Commands that only print, search or look up their arguments, so a shell's name there runs nothing. */
const ONLY_NAMES = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'which', 'type', 'man', 'ls', 'cat', 'git']);
/** An interpreter, and the calls with which its code starts a shell. */
const INTERPRETER = /^(\S*\/)?(python|node|perl|ruby|php|[gmn]?awk|deno|bun)[\d.]*$/;
const STARTS_SHELL = /\b(subprocess|child_process|popen)\b|\bsystem\s*[("'`]/i;
/** Settings and files that make a shell run more than its text, or run another program under a known name. */
const CHANGES_STARTUP = /\b(BASH_ENV|ENV|ZDOTDIR)\b|\b(HOME|PATH)=|\.(bash|zsh|zprofile|zlogin|profile)/;
/** Wrappers that build commands from their input, so a shell's text may not be what the line says. */
const BUILDS_COMMANDS = /^(\S*\/)?(xargs|parallel)$/;
/** Words that commandIndex doesn't skip and that run a command found among their arguments. */
const MORE_WRAPPERS = new Set(['nohup', 'setsid', 'stdbuf', 'ionice', 'doas', 'find', 'builtin', 'coproc', 'function']);

/**
 * Whether a command may run text found elsewhere in the line: `bash -c "..."`, `eval`, `... | sh`,
 * a script the line just wrote. Any argument naming a shell counts, since wrappers are many. It says
 * nothing about whether that text was read: see textIsKnown.
 */
function mayRunText(cmd: Simple, line: LineFacts): boolean {
  const ws = cmd.words.map((w) => w.text);
  const i = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
  const name = ws[i] ?? '';
  if (line.startsShell && ws.slice(i).some((w) => INTERPRETER.test(w))) return true;
  return RUNS_TEXT.has(name) || SHELL.test(name) || (!ONLY_NAMES.has(name) && ws.slice(i).some((w) => SHELL.test(w)));
}

/** The text in `bash -c "text"`, also behind wrappers and after simple options (`-lc`), or null. */
function shellText(cmd: Simple): Word | null {
  const ws = cmd.words.map((w) => w.text);
  const i = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
  if (ONLY_NAMES.has(ws[i] ?? '')) return null;
  for (let j = i; j < ws.length; j++) {
    if (!SHELL.test(ws[j]!)) continue;
    let k = j + 1;
    while (/^-[celixuvn]+$/.test(ws[k] ?? '')) k++;
    // After -c, a word like `+x` or `--` is one more option, not the text.
    if (k > j + 1 && ws[k - 1]!.includes('c') && k < ws.length && !/^[-+]/.test(ws[k]!)) return cmd.words[k]!;
  }
  return null;
}

/**
 * Whether a command may run a script by its path, which the line may have just written, or, behind
 * a wrapper, a builtin that runs text.
 */
function mayRunScript(cmd: Simple): boolean {
  const ws = cmd.words.map((w) => w.text);
  const i = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
  const name = ws[i] ?? '';
  if (name.includes('/')) return true;
  return (name.startsWith('-') || MORE_WRAPPERS.has(name)) && ws.slice(i).some((w) => w.includes('/') || RUNS_TEXT.has(w));
}

/** Whether `text`, which `cmd` gives a shell, is all that the shell runs. `inner` are the commands found in it. */
function textIsKnown(cmd: Simple, text: Word, inner: Simple[], line: LineFacts): boolean {
  const ws = cmd.words.map((w) => w.text);
  const name = ws[commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS])] ?? '';
  const shells = cmd.words.filter((w) => SHELL.test(w.text));
  if (line.changesStartup || !text.literal || text.text.includes('{}')) return false;
  if (shells.length !== 1 || !shells[0]!.literal) return false;
  if (RUNS_TEXT.has(name) || (name.includes('/') && !SHELL.test(name)) || ws.some((w) => BUILDS_COMMANDS.test(w))) return false;
  if (line.startsShell && ws.some((w) => INTERPRETER.test(w))) return false;
  return inner.every((c) => !mayRunScript(c) && (c.known || !mayRunText(c, line)));
}

/** Whether a command is a shell, which runs what it reads. After a wrapper's options (`sudo -u x bash`), any word counts. */
function isShell(cmd: Simple): boolean {
  const ws = cmd.words.map((w) => w.text);
  const i = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
  const names = i > 0 && ws[i]?.startsWith('-') ? ws.slice(i) : ws.slice(i, i + 1);
  return names.some((w) => SHELL.test(w));
}

/**
 * Add every simple command in `src` to `scan.out`, each before the commands substituted into it.
 * With `textOnly`, `src` is heredoc text: only its substitutions are commands. Throws on input it
 * can't follow, such as an unclosed quote.
 */
function scanShell(src: string, scan: Scan, textOnly = false): void {
  let i = 0;

  /** Run a nested scan in a new scope. */
  const nested = (run: () => void, parent = scan.scope) => {
    if (++scan.depth > MAX_DEPTH || ++scan.steps > MAX_STEPS) throw new Error('too much nesting');
    const before = scan.scope;
    scan.scope = { parent };
    run();
    scan.scope = before;
    scan.depth--;
  };

  /** Scan text that `cmd` runs as shell. Returns its commands, or null, leaving the scan unclear, if it can't be followed. */
  const runText = (text: string, cmd: Simple): Simple[] | null => {
    const { depth, scope } = scan;
    const start = scan.out.length;
    scan.steps += Math.floor(text.length / 100); // nested text is read again at each level
    try {
      nested(() => scanShell(text, scan), cmd.scope);
      return scan.out.slice(start);
    } catch {
      scan.depth = depth;
      scan.scope = scope;
      scan.unclear = true;
      return null;
    }
  };

  /** Add the commands in the text that a finished command runs: `bash -c "text"` or `eval text`. */
  const readText = (cmd: Simple): void => {
    const ws = cmd.words.map((w) => w.text);
    const at = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
    if (ws[at] === 'eval') {
      runText(ws.slice(at + 1).join(' '), cmd);
      scan.unclear = true;
      return;
    }
    const text = shellText(cmd);
    const inner = text && runText(text.text, cmd);
    if (text && inner) cmd.known = textIsKnown(cmd, text, inner, scan.line);
  };

  /** The index of the `))` that closes the `$((` at i, or -1 if it is a subshell in a substitution. */
  const arithmeticEnd = (): number => {
    let depth = 0;
    for (let j = i + 3; j < src.length; j++) {
      const c = src[j]!;
      if (c === '\\') j++;
      else if (c === '"' || c === "'") {
        j = src.indexOf(c, j + 1);
        if (j < 0) return -1;
      } else if (c === '(') depth++;
      else if (c === ')' && depth-- === 0) return src[j + 1] === ')' ? j : -1;
    }
    return -1;
  };

  /** Scan the substitutions in plain text, up to `end`. */
  const substitutions = (end: number): void => {
    while (i < end) {
      if (src[i] === '\\') i += 2;
      else if (expansion(true) === null) i++;
    }
  };

  /** Read the substitution or `${...}` at i and return its text for the word, or null if there is none. */
  const expansion = (inQuotes: boolean): string | null => {
    if (src[i] === '`') {
      const start = ++i;
      while (src[i] !== '`') {
        if (i >= src.length) throw new Error('unclosed backtick');
        i += src[i] === '\\' ? 2 : 1;
      }
      const inner = src.slice(start, i++).replace(inQuotes ? /\\([$`"\\])/g : /\\([$`\\])/g, '$1');
      nested(() => scanShell(inner, scan));
      return '$()';
    }
    if (src.startsWith('$(', i)) {
      const end = src[i + 2] === '(' ? arithmeticEnd() : -1;
      if (end >= 0) {
        i += 3;
        nested(() => substitutions(end));
        if (i !== end) throw new Error('unclear arithmetic');
        i += 2;
        return '$(())';
      }
      i += 2;
      const start = i;
      nested(() => commands(true));
      // The current folder, or one above it in the same checkout: close enough to resolve a path.
      return /^\s*(pwd|git rev-parse --show-toplevel)\s*\)$/.test(src.slice(start, i)) ? '.' : '$()';
    }
    if (src.startsWith('${', i)) {
      const start = i;
      i += 2;
      nested(() => {
        while (src[i] !== '}') {
          if (i >= src.length) throw new Error('unclosed ${');
          if (src[i] === '\\') i += 2;
          else if (src[i] === '"') doubleQuoted();
          else if (src[i] === "'" && !inQuotes) singleQuoted();
          else if (expansion(inQuotes) === null) i++;
        }
      });
      return src.slice(start, ++i);
    }
    return null;
  };

  const singleQuoted = (): string => {
    const end = src.indexOf("'", i + 1);
    if (end < 0) throw new Error('unclosed quote');
    const text = src.slice(i + 1, end);
    i = end + 1;
    return text;
  };

  const doubleQuoted = (): string => {
    let text = '';
    i++;
    while (src[i] !== '"') {
      if (i >= src.length) throw new Error('unclosed quote');
      if (src[i] === '\\') {
        const next = src[i + 1] ?? '';
        if (next !== '\n') text += '$`"\\'.includes(next) ? next : `\\${next}`;
        i += 2;
      } else text += expansion(true) ?? src[i++];
    }
    i++;
    return text;
  };

  /** `$'...'`, where a backslash escapes. Escapes such as \n are not decoded. */
  const ansiQuoted = (): string => {
    let text = '';
    i += 2;
    while (src[i] !== "'") {
      if (i >= src.length) throw new Error('unclosed quote');
      if (src[i] === '\\') i++;
      text += src[i++] ?? '';
    }
    i++;
    return text;
  };

  /** Read a heredoc's body, which starts at i. It is text, unless a shell reads it. */
  const heredoc = ({ end, tabs, reader, pipeline }: Heredoc) => {
    let body = '';
    let continued = false; // after a backslash-newline, the next line can't be the delimiter
    for (;;) {
      if (i >= src.length) throw new Error('unclosed heredoc');
      const eol = src.indexOf('\n', i);
      const raw = src.slice(i, eol < 0 ? src.length : eol);
      const line = tabs ? raw.replace(/^\t+/, '') : raw;
      i = eol < 0 ? src.length : eol + 1;
      if (line === end.text && !continued) break;
      continued = !end.quoted && /\\*$/.exec(raw)![0].length % 2 === 1;
      body += `${line}\n`;
    }
    // The reader's scope may have ended before the body starts: `(cd x && cat <<EOF)`.
    if (!end.quoted) nested(() => scanShell(body, scan, true), reader.scope);
    // A shell later in the pipeline counts too: `cat <<EOF | bash`.
    if (pipeline.slice(pipeline.indexOf(reader)).some(isShell)) {
      nested(() => scanShell(end.quoted ? body : body.replace(/\\([$`\\])/g, '$1'), scan), reader.scope);
    }
  };

  /** Scan commands to the end of src or, in a substitution, past its closing parenthesis. */
  const commands = (inSubstitution: boolean): void => {
    const open: ('(' | 'case')[] = []; // in a case, a pattern's `)` closes nothing
    const heredocs: Heredoc[] = [];
    let cmd: Simple = { words: [], writes: [], scope: scan.scope };
    let pipeline = [cmd];
    let word = null as Word | null;
    let wordStart = i;
    let redirect = ''; // the operator waiting for its target
    scan.out.push(cmd);

    const add = (text: string, quoted: boolean) => {
      word = { text: (word?.text ?? '') + text, quoted: quoted || !!word?.quoted };
    };
    const endWord = () => {
      if (!word) return;
      const w: Word = { ...word, literal: !/[$`]|[<>]\(/.test(src.slice(wordStart, i)) };
      const op = redirect;
      word = null;
      redirect = '';
      if (op === '<<' || op === '<<-') heredocs.push({ end: w, tabs: op === '<<-', reader: cmd, pipeline });
      else if (op.endsWith('&')) {
        // `>&file` writes; `2>&1`, `>&-` and `<&3` don't.
        if (op !== '<&' && !/^(\d+-?|-)$/.test(w.text)) cmd.writes.push(w.text);
      } else if (op.includes('>')) cmd.writes.push(w.text);
      else if (!op) {
        const first = cmd.words.length === 0;
        if (!w.quoted) {
          if (first && (w.text === '{' || w.text === '}')) {
            cmd.grouped = true;
            return;
          }
          if (first && w.text === 'esac' && open.at(-1) === 'case') open.pop();
          if (w.text === 'case' && cmd.words.every((k) => BEFORE_CASE.includes(k.text))) open.push('case');
        }
        cmd.words.push(w);
      }
    };
    const endCommand = (piped = false) => {
      endWord();
      if (redirect === '<<' || redirect === '<<-') throw new Error('heredoc without a delimiter');
      redirect = '';
      readText(cmd);
      cmd = { words: [], writes: [], scope: scan.scope };
      scan.out.push(cmd);
      if (piped) pipeline.push(cmd);
      else pipeline = [cmd];
    };

    while (i < src.length) {
      const c = src[i]!;
      const next = src[i + 1];
      if (!word) wordStart = i;
      if (c === '\n') {
        endCommand();
        i++;
        for (const h of heredocs.splice(0)) heredoc(h);
      } else if (c === ' ' || c === '\t') {
        endWord();
        i++;
      } else if (c === '#' && !word) {
        while (i < src.length && src[i] !== '\n') i++;
      } else if (c === '\\') {
        if (next !== '\n') add(next ?? '', true);
        i += 2;
      } else if (c === "'") add(singleQuoted(), true);
      else if (c === '"') add(doubleQuoted(), true);
      else if (c === '$' && next === "'") add(ansiQuoted(), true);
      else if (c === '$' && next === '"') i++;
      else if ((c === '<' || c === '>') && next === '(') {
        i += 2;
        nested(() => commands(true));
        add('<()', false);
      } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
        if (c !== '&' && word && !word.quoted && /^\d+$/.test(word.text)) word = null; // the 2 in `2>`
        endWord();
        REDIRECT.lastIndex = i;
        redirect = REDIRECT.exec(src)![0];
        i += redirect.length;
      } else if (c === '|') {
        endCommand(next !== '|');
        i += next === '|' || next === '&' ? 2 : 1;
      } else if (c === ';' || c === '&') {
        endCommand();
        i++;
      } else if (c === '(') {
        endCommand();
        open.push('(');
        cmd.scope = scan.scope = { parent: scan.scope };
        i++;
      } else if (c === ')') {
        endCommand();
        i++;
        if (open.at(-1) === '(') {
          open.pop();
          cmd.scope = scan.scope = scan.scope.parent!;
        } else if (!open.length && inSubstitution) {
          if (heredocs.length) throw new Error('unclosed heredoc');
          return;
        }
      } else add(expansion(false) ?? src[i++]!, false);
    }
    endCommand();
    if (inSubstitution || heredocs.length) throw new Error('unclosed substitution or heredoc');
  };

  if (textOnly) substitutions(src.length);
  else commands(false);
}

/** Split on separators wherever they are, even in quotes: stricter, for commands scanShell can't follow. */
function splitLoosely(command: string): Simple[] {
  const segments = command.replace(/\$\(|`|\(|\)/g, ';').split(/&&|\|\||;|\n|\|(?!\|)|(?<![<>&])&(?![>&])/);
  return segments.map((seg) => {
    // Redirections: quoted targets first, then the rest with quoted text removed.
    const writes: string[] = [];
    for (const m of seg.matchAll(/(?:\d|&)?>>?\|?\s*(?:"([^"]*)"|'([^']*)')/g)) writes.push(m[1] ?? m[2] ?? '');
    const bare = seg.replace(/"[^"]*"|'[^']*'/g, 'Q');
    for (const m of bare.matchAll(/(?:\d|&)?>>?\|?\s*([^\s<>|;&]+)/g)) if (m[1] !== 'Q') writes.push(m[1]!);
    const rest = seg.replace(/(?:\d|&)?>>?\|?\s*("[^"]*"|'[^']*'|[^\s<>|;&]+)/g, ' ');
    const words = (rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => ({ text: w.replace(/^["']|["']$/g, ''), quoted: /^["']/.test(w) }));
    return { words, writes };
  });
}

type Command = { words: string[]; writes: string[]; grouped?: boolean; scope?: Scope };

/**
 * The simple commands in a shell command, including those in substitutions and in `bash -c` text.
 * Best effort. When the command may run other text as shell (a script file, a variable, piped input,
 * `eval`), or text that can't be followed, the loose split is a second reading, because it looks
 * inside all quotes and heredocs.
 */
function readings(command: string): Command[][] {
  const line: LineFacts = { startsShell: STARTS_SHELL.test(command), changesStartup: CHANGES_STARTUP.test(command) };
  const scan: Scan = { out: [], depth: 0, steps: 0, scope: {}, unclear: false, line };
  let found: Simple[][];
  try {
    scanShell(command, scan);
    // A shell whose text was all read leaves quoted text harmless only if nothing else runs a
    // script the line may have written: `echo "..." > s.sh; bash -c "npm test"; ./s.sh`.
    const unread =
      scan.unclear ||
      scan.out.some((c) => !c.known && mayRunText(c, line)) ||
      (scan.out.some((c) => c.known) && scan.out.some(mayRunScript));
    found = unread ? [scan.out, splitLoosely(command)] : [scan.out];
  } catch {
    found = [splitLoosely(command)];
  }
  return found.map((cmds) => cmds.map((c) => ({ ...c, words: c.words.map((w) => w.text) })));
}

/**
 * Paths a shell command writes, resolved against cwd (following `cd`). Best effort: it sees
 * redirections and common file commands, not what an interpreter or build tool does.
 */
export function shellWrites(command: string, cwd: string): string[] {
  return [...new Set(readings(command).flatMap((cmds) => writesOf(cmds, cwd)))];
}

function writesOf(cmds: Command[], cwd: string): string[] {
  const out: string[] = [];
  const folders = new Map<Scope | undefined, string[]>(); // the folders each scope may be in
  /** A scope seen for the first time starts where its parent is now. */
  const foldersOf = (scope?: Scope): string[] => {
    const known = folders.get(scope) ?? (scope?.parent ? foldersOf(scope.parent) : [cwd]);
    folders.set(scope, known);
    return known;
  };
  let dirs = [cwd]; // those of the current command
  const add = (path: string) => {
    if (resolvable(path)) out.push(...dirs.map((d) => normalize(path, d)));
  };
  for (const { words: ws, writes, grouped, scope } of cmds) {
    dirs = foldersOf(scope);
    writes.forEach(add);
    const i = commandIndex(ws, SKIP_WORDS);
    const cmd = (ws[i] ?? '').replace(/^.*\//, '');
    const args = ws.slice(i + 1);
    if (cmd === 'cd') {
      const next = dirs.map((d) => (args[0] && resolvable(args[0]) ? normalize(args[0], d) : '/unknown'));
      // A group may be a function never called or one side of a pipe, so its cd may not last.
      folders.set(scope, grouped ? [...new Set([...dirs, ...next])].slice(0, 20) : [...new Set(next)]);
      continue;
    }
    let paths: string[] = [];
    if (WRITES_ALL.has(cmd)) {
      paths = args.filter((a) => !a.startsWith('-'));
      if (cmd === 'chmod' || cmd === 'chown') paths = paths.slice(1);
    } else if (WRITES_LAST.has(cmd)) {
      const p = args.filter((a) => !a.startsWith('-'));
      paths = p.length > 1 ? p.slice(-1) : [];
    } else if (IN_PLACE.has(cmd) && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
      const files: string[] = [];
      let script = false;
      for (let j = 0; j < args.length; j++) {
        const a = args[j]!;
        if (['-e', '-f', '--expression', '--file', '-E'].includes(a) && a !== '-E') {
          script = true;
          j++;
        } else if (a === '-i' && (args[j + 1] === '' || args[j + 1]?.startsWith('.'))) {
          j++; // BSD sed's suffix argument
        } else if (!a.startsWith('-')) files.push(a);
      }
      paths = script ? files : files.slice(1);
    }
    paths.forEach(add);
  }
  return out;
}

type GitCall = { sub: string; args: string[] };

/** Split a shell command into simple commands and pick out each git invocation. Best effort. */
export function gitCalls(command: string): GitCall[] {
  const calls: GitCall[] = [];
  for (const { words } of readings(command).flat()) {
    let i = commandIndex(words, GIT_SKIP_WORDS);
    if (!/(^|\/)git$/.test(words[i] ?? '')) continue;
    i++;
    // Global options before the subcommand.
    while (i < words.length && words[i]!.startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(words[i]!)) i++;
      i++;
    }
    const sub = words[i];
    if (sub) calls.push({ sub, args: words.slice(i + 1) });
  }
  return calls;
}

const has = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a));

const ELSEWHERE = (sub: string) => `In another repository, run it as git -C /absolute/path ${sub} ...`;

/** Why an agent may not run this git call, or null. */
function agentGit({ sub, args }: GitCall): string | null {
  switch (sub) {
    case 'push':
      return 'git push is not allowed: the run itself merges the work, and pushes it if it needs pushing.';
    case 'merge':
    case 'rebase':
    case 'pull':
      return `git ${sub} is not allowed: the run's merge step brings the integration branch in.`;
    case 'switch':
      return `Stay on your ticket branch: git switch is not allowed. ${ELSEWHERE('switch')}`;
    case 'checkout':
      // Restoring files (`git checkout -- path`, `git checkout .`) is fine; changing branch is not.
      if (args.includes('--') || args.includes('.')) return null;
      return 'Stay on your ticket branch: git checkout to another branch is not allowed. To restore files use git restore or git checkout -- <path>. ' + ELSEWHERE('checkout');
    case 'reset':
      return has(args, '--hard', '--merge', '--keep') ? `git reset ${args.find((a) => a.startsWith('--'))} is not allowed. ${ELSEWHERE('reset')}` : null;
    case 'worktree':
      return 'git worktree is not allowed: the run manages worktrees.';
    case 'branch':
      return has(args, '-D', '--force', '-f', '-M') || (has(args, '-d', '--delete') && has(args, '--force', '-f'))
        ? 'Force-deleting or moving branches is not allowed.'
        : null;
    default:
      return null;
  }
}

/** Git subcommands that change the checkout or the current branch. */
const MAIN_DENIED = new Set(['commit', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'pull', 'cherry-pick', 'revert', 'am', 'stash', 'restore', 'rm', 'mv', 'apply', 'clean', 'update-ref']);

function mainGit({ sub, args }: GitCall): string | null {
  const moves = MAIN_DENIED.has(sub) || (sub === 'branch' && has(args, '-f', '--force', '-D', '-M', '-m', '-d', '--delete'));
  return moves
    ? `A workflow run is active, so git ${sub} is not allowed in the main conversation: only the run's merges change the integration branch. Read-only git (status, log, diff, show) is fine.${['checkout', 'switch', 'reset'].includes(sub) ? ` ${ELSEWHERE(sub)}` : ''}`
    : null;
}

/** Whether a path is inside a beads folder: the plan's records, which only the orchestrator writes. */
export const inBeads = (path: string) => /(^|\/)\.beads(\/|$)/.test(path);

const BEADS_DENIED =
  'Workflow agents never run bd directly or change .beads/: embedded Dolt takes one writer, and the run itself keeps the plan in beads up to date. Tests and scripts may use bd on temporary repositories.';

/** Whether a shell command runs bd, bare or by path, past env assignments and wrappers. Best effort. */
export function runsBd(command: string): boolean {
  return readings(command).flat().some(({ words }) => /(^|\/)bd$/.test(words[commandIndex(words, SKIP_WORDS)] ?? ''));
}

/** The arguments of each no-mistakes call in a shell command, found like bd calls and also after a shell keyword. */
function noMistakesCalls(command: string): string[][] {
  return readings(command).flat().flatMap(({ words }) => {
    const i = commandIndex(words, [...SKIP_WORDS, ...KEYWORDS]);
    return /(^|\/)no-mistakes$/.test(words[i] ?? '') ? [words.slice(i + 1)] : [];
  });
}

const NM_READS = ['status', 'logs', 'rounds'];
const NM_READ_FLAGS = ['--help', '-h', '--version'];

/** Why an agent may not make this no-mistakes call, or null. */
function agentNoMistakes(args: string[], stage: string | undefined, pullRequests: boolean, mayApprove: boolean): string | null {
  const [group, sub = '', ...rest] = args;
  const reads = group === 'axi' && NM_READS.includes(sub);
  const inStage = pullRequests && stage === 'pull_request';
  if (!inStage) {
    if (!pullRequests && (reads || (args.length === 1 && NM_READ_FLAGS.includes(group!)))) return null;
    return 'no-mistakes is not allowed here: only the run starts it, and only the pull_request stage answers it.';
  }
  if (rest.some((a) => /^--yes(=|$)/.test(a) || /^-[A-Za-z]*y[A-Za-z]*$/.test(a))) return 'no-mistakes --yes is not allowed: it answers findings nobody looked at.';
  if (reads || (group === 'axi' && sub === 'answer')) return null;
  if (group === 'axi' && sub === 'respond') {
    const actions = rest.flatMap((a, i) => (a === '--action' ? [rest[i + 1] ?? ''] : a.startsWith('--action=') ? [a.slice('--action='.length)] : []));
    if (actions.includes('approve') && !mayApprove) {
      return 'no-mistakes axi respond --action approve is refused at this step: only the person can accept a step that did not pass. Have it fixed, or report ask_person.';
    }
    if (actions.length && actions.every((a) => a === 'fix' || a === 'approve')) return null;
    return 'no-mistakes axi respond is allowed only with --action fix or --action approve.';
  }
  return 'In this stage only no-mistakes axi status, logs, rounds, answer and respond are allowed.';
}

/** A Bash command: every git call in it, and every file it writes, as far as can be told. */
export function checkBash(command: string, ctx: GuardContext): string | null {
  if (ctx.kind === 'agent' && runsBd(command)) return BEADS_DENIED;
  if (ctx.kind === 'agent' || ctx.endedAgent) {
    const [stage, pullRequests] = ctx.kind === 'agent' ? [ctx.stage, ctx.pullRequests ?? false] : [undefined, true];
    for (const args of noMistakesCalls(command)) {
      const reason = agentNoMistakes(args, stage, pullRequests, ctx.kind === 'agent' && ctx.mayApprove === true);
      if (reason) return reason;
    }
  }
  const calls = gitCalls(command);
  for (const c of calls) {
    const reason = ctx.kind === 'agent' ? agentGit(c) : mainGit(c);
    if (reason) return reason;
  }
  const root = normalize(ctx.integrationRoot, '/');
  for (const p of shellWrites(command, ctx.cwd)) {
    if (ctx.kind === 'main' && isInside(p, root)) {
      return `A workflow run is active, so the integration checkout (${root}) is read-only here: this command writes ${p}. Only the run's merges change the checkout; a stray change there stops them. Read files freely, or drop or finish the run first.`;
    }
    if (ctx.kind === 'main' && inRunWorktrees(p, ctx)) return mainWorktreeDenied(ctx);
    if (ctx.kind === 'agent' && inBeads(p)) return BEADS_DENIED;
    if (ctx.kind === 'agent' && (isInside(p, root) || inRunWorktrees(p, ctx)) && !isInside(p, normalize(ctx.worktree, '/'))) {
      return `Workflow agents change files only inside their worktree (${ctx.worktree}). This command writes ${p}.`;
    }
  }
  return null;
}

/** A command split for the other-repository exception: the folders it works in, and the line without its one allowed call. */
export type OtherRepoCall = { folders: string[]; rest: string };

/** What a word may hold outside quotes. */
const PLAIN = /[A-Za-z0-9_@%+:,./^~=-]/;
const FETCH_OPTIONS = new Set(['-q', '--quiet', '--all', '--tags', '-p', '--prune']);
const CALL_END = /^(&&|\|\||\||;|\n|&|>)/;

/**
 * Read a command line strictly from its first character: `cd`s and fetches joined all by && or all by ; and
 * newlines, then one `git [-C path] checkout|switch|reset ...` call, then the end of the line or a separator.
 * Anything it does not expect gives null. `folders` are the paths the call may work in, in order; `rest` is
 * the line with the call replaced by `true`, so what follows it is still checked.
 */
export function otherRepoCall(command: string): OtherRepoCall | null {
  type W = { text: string; bare: boolean };
  let i = 0;
  const spaces = () => {
    while (command[i] === ' ') i++;
  };
  /** The word at i, or null. */
  const word = (): W | null => {
    let text = '';
    let bare = true;
    const start = i;
    for (;;) {
      const c = command[i];
      if (c !== undefined && PLAIN.test(c)) {
        text += c;
        i++;
      } else if (c === '"' || c === "'") {
        const end = command.indexOf(c, i + 1);
        if (end < 0) return null;
        const body = command.slice(i + 1, end);
        if (body.includes('\n') || (c === '"' && /[$`\\!]/.test(body))) return null;
        text += body;
        bare = false;
        i = end + 1;
      } else break;
    }
    if (i === start || /^[~=]/.test(text)) return null;
    return { text, bare };
  };
  /** The words after a space, up to the last one. */
  const words = (): W[] | null => {
    const out: W[] = [];
    for (;;) {
      const at = i;
      if (command[i] !== ' ') return out;
      spaces();
      if (i >= command.length || CALL_END.test(command.slice(i))) {
        i = at;
        return out;
      }
      const w = word();
      if (!w) return null;
      out.push(w);
    }
  };
  const bareWord = (name: string): boolean => {
    const at = i;
    const w = word();
    if (w?.bare && w.text === name) return true;
    i = at;
    return false;
  };

  const folders: string[] = [];
  let joiner: string | null = null;
  for (;;) {
    const stmt = i;
    const isCd = bareWord('cd');
    if (!isCd && !bareWord('git')) return null;
    const ws = words();
    if (!ws) return null;
    if (isCd) {
      const p = ws.length === 1 ? ws[0]!.text : '';
      if (!p.startsWith('/') || p.split('/').includes('..')) return null;
      folders.push(p);
    } else {
      const own: string[] = [];
      let k = 0;
      while (ws[k]?.bare && ws[k]!.text === '-C') {
        if (!ws[k + 1]) return null;
        own.push(ws[k + 1]!.text);
        k += 2;
      }
      const sub = ws[k];
      if (!sub?.bare) return null;
      const args = ws.slice(k + 1);
      if (sub.text === 'fetch') {
        if (args.some((a) => a.text.includes('::') || (a.text.startsWith('-') && !FETCH_OPTIONS.has(a.text)))) return null;
      } else if (['checkout', 'switch', 'reset'].includes(sub.text)) {
        const end = i;
        spaces();
        if (i < command.length && !CALL_END.test(command.slice(i))) return null;
        return { folders: [...folders, ...own], rest: `${command.slice(0, stmt)}true${command.slice(end)}` };
      } else return null;
    }
    const at = i;
    spaces();
    const kind = command.startsWith('&&', i) ? '&&' : command[i] === ';' || command[i] === '\n' ? ';' : null;
    if (!kind || (joiner && joiner !== kind)) {
      i = at;
      return null;
    }
    joiner = kind;
    i += kind === '&&' ? 2 : 1;
    spaces();
  }
}

/**
 * checkBash, with one exception: a git checkout, switch or reset that acts on another repository. It is judged as
 * checkBash does; only if that refuses, the one allowed call at the start of the line is replaced by `true`, after
 * `isOther` says the folders hold a repository apart from the run's, and the line is judged again.
 * `start` is the folder the shell starts in, when that counts (the main conversation).
 */
export async function checkBashIn(
  command: string,
  ctx: GuardContext,
  start: string | null,
  isOther: (folders: string[]) => Promise<boolean>,
): Promise<string | null> {
  const reason = checkBash(command, ctx);
  if (!reason) return null;
  const call = otherRepoCall(command);
  if (!call) return reason;
  const folders = start ? [start, ...call.folders] : call.folders;
  if (!folders[0]?.startsWith('/')) return reason;
  try {
    if (!(await isOther(folders))) return reason;
  } catch {
    return reason;
  }
  return checkBash(call.rest, ctx);
}
