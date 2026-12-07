// Git guardrails. Pure: given a tool call and who makes it, say why it is refused, or null.
// Workflow agents work in their worktree and never move branches. While a run is active the
// main conversation may read the integration checkout but not change it: only the merge
// procedure moves the integration branch.

export type GuardContext =
  | { kind: 'agent'; worktree: string; integrationRoot: string; cwd: string }
  | { kind: 'main'; integrationRoot: string; cwd: string };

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
  return isInside(p, root)
    ? `A workflow run is active, so the integration checkout (${root}) is read-only here: only the run's merges change it. Read files freely, or drop or finish the run first.`
    : null;
}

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

/** One word of a command, quotes removed. A command substitution in it reads `$()`. */
type Word = { text: string; quoted: boolean };
/** A simple command: its words, and the files its redirections write. `grouped` when it follows a `{`. */
type Simple = { words: Word[]; writes: string[]; grouped?: boolean };
type Heredoc = { end: Word; tabs: boolean; reader: Simple; pipeline: Simple[] };
/** Shared by the nested scans of one command. The limits keep deep nesting from hanging the guard. */
type Scan = { out: Simple[]; depth: number; steps: number };
const MAX_DEPTH = 100;
const MAX_STEPS = 10_000;

/** Shell keywords that a command can follow. */
const KEYWORDS = ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'];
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

/**
 * Whether a command may run text found elsewhere in the line: `bash -c "..."`, `eval`, `... | sh`,
 * a script the line just wrote. Any argument naming a shell counts, since wrappers are many.
 */
function mayRunText(cmd: Simple, line: string): boolean {
  const ws = cmd.words.map((w) => w.text);
  const i = commandIndex(ws, [...SKIP_WORDS, ...KEYWORDS]);
  const name = ws[i] ?? '';
  if (STARTS_SHELL.test(line) && ws.slice(i).some((w) => INTERPRETER.test(w))) return true;
  return RUNS_TEXT.has(name) || SHELL.test(name) || (!ONLY_NAMES.has(name) && ws.slice(i).some((w) => SHELL.test(w)));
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

  const nested = (run: () => void) => {
    if (++scan.depth > MAX_DEPTH || ++scan.steps > MAX_STEPS) throw new Error('too much nesting');
    run();
    scan.depth--;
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
    if (!end.quoted) nested(() => scanShell(body, scan, true));
    // A shell later in the pipeline counts too: `cat <<EOF | bash`.
    if (pipeline.slice(pipeline.indexOf(reader)).some(isShell)) {
      nested(() => scanShell(end.quoted ? body : body.replace(/\\([$`\\])/g, '$1'), scan));
    }
  };

  /** Scan commands to the end of src or, in a substitution, past its closing parenthesis. */
  const commands = (inSubstitution: boolean): void => {
    const open: ('(' | 'case')[] = []; // in a case, a pattern's `)` closes nothing
    const heredocs: Heredoc[] = [];
    let cmd: Simple = { words: [], writes: [] };
    let pipeline = [cmd];
    let word = null as Word | null;
    let redirect = ''; // the operator waiting for its target
    scan.out.push(cmd);

    const add = (text: string, quoted: boolean) => {
      word = { text: (word?.text ?? '') + text, quoted: quoted || !!word?.quoted };
    };
    const endWord = () => {
      if (!word) return;
      const w = word;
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
          if (w.text === 'case' && cmd.words.every((k) => KEYWORDS.includes(k.text))) open.push('case');
        }
        cmd.words.push(w);
      }
    };
    const endCommand = (piped = false) => {
      endWord();
      if (redirect === '<<' || redirect === '<<-') throw new Error('heredoc without a delimiter');
      redirect = '';
      cmd = { words: [], writes: [] };
      scan.out.push(cmd);
      if (piped) pipeline.push(cmd);
      else pipeline = [cmd];
    };

    while (i < src.length) {
      const c = src[i]!;
      const next = src[i + 1];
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
        i++;
      } else if (c === ')') {
        endCommand();
        i++;
        if (open.at(-1) === '(') open.pop();
        else if (!open.length && inSubstitution) {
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

type Command = { words: string[]; writes: string[]; grouped?: boolean };

/**
 * The simple commands in a shell command, including those in substitutions. Best effort. When the
 * command may run text as shell, the loose split is a second reading, because it looks inside quotes
 * and heredocs.
 */
function readings(command: string): Command[][] {
  const scan: Scan = { out: [], depth: 0, steps: 0 };
  let found: Simple[][];
  try {
    scanShell(command, scan);
    found = scan.out.some((c) => mayRunText(c, command)) ? [scan.out, splitLoosely(command)] : [scan.out];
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
  let dirs = [cwd]; // the folders the command may be in
  const add = (path: string) => {
    if (resolvable(path)) out.push(...dirs.map((d) => normalize(path, d)));
  };
  for (const { words: ws, writes, grouped } of cmds) {
    writes.forEach(add);
    const i = commandIndex(ws, SKIP_WORDS);
    const cmd = (ws[i] ?? '').replace(/^.*\//, '');
    const args = ws.slice(i + 1);
    if (cmd === 'cd') {
      const next = dirs.map((d) => (args[0] && resolvable(args[0]) ? normalize(args[0], d) : '/unknown'));
      // A group may be a function never called or one side of a pipe, so its cd may not last.
      dirs = grouped ? [...new Set([...dirs, ...next])].slice(0, 20) : [...new Set(next)];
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

/** Why an agent may not run this git call, or null. */
function agentGit({ sub, args }: GitCall): string | null {
  switch (sub) {
    case 'push':
      return 'git push is not allowed: the run merges locally and pushes nothing.';
    case 'merge':
    case 'rebase':
    case 'pull':
      return `git ${sub} is not allowed: the run's merge step brings the integration branch in.`;
    case 'switch':
      return 'Stay on your ticket branch: git switch is not allowed.';
    case 'checkout':
      // Restoring files (`git checkout -- path`, `git checkout .`) is fine; changing branch is not.
      if (args.includes('--') || args.includes('.')) return null;
      return 'Stay on your ticket branch: git checkout to another branch is not allowed. To restore files use git restore or git checkout -- <path>.';
    case 'reset':
      return has(args, '--hard', '--merge', '--keep') ? `git reset ${args.find((a) => a.startsWith('--'))} is not allowed.` : null;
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
    ? `A workflow run is active, so git ${sub} is not allowed in the main conversation: only the run's merges change the integration branch. Read-only git (status, log, diff, show) is fine.`
    : null;
}

/** Whether a path is inside a beads folder: the plan's records, which only the orchestrator writes. */
export const inBeads = (path: string) => /(^|\/)\.beads(\/|$)/.test(path);

const BEADS_DENIED =
  'Workflow agents never run bd or change .beads/: embedded Dolt takes one writer, and the run itself keeps the plan in beads up to date.';

/** Whether a shell command runs bd, bare or by path, past env assignments and wrappers. Best effort. */
export function runsBd(command: string): boolean {
  return readings(command).flat().some(({ words }) => /(^|\/)bd$/.test(words[commandIndex(words, SKIP_WORDS)] ?? ''));
}

/** A Bash command: every git call in it, and every file it writes, as far as can be told. */
export function checkBash(command: string, ctx: GuardContext): string | null {
  if (ctx.kind === 'agent' && runsBd(command)) return BEADS_DENIED;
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
    if (ctx.kind === 'agent' && inBeads(p)) return BEADS_DENIED;
    if (ctx.kind === 'agent' && isInside(p, root) && !isInside(p, normalize(ctx.worktree, '/'))) {
      return `Workflow agents change files only inside their worktree (${ctx.worktree}). This command writes ${p}.`;
    }
  }
  return null;
}
