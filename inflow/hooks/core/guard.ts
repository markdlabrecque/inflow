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
/** Commands whose every path argument is changed. chmod and chown take a mode or owner first. */
const WRITES_ALL = new Set(['rm', 'rmdir', 'touch', 'mkdir', 'truncate', 'unlink', 'tee', 'mv', 'chmod', 'chown', 'shred']);
/** Commands that write only their last argument. */
const WRITES_LAST = new Set(['cp', 'ln', 'install', 'rsync']);
/** Commands that write their file arguments when given an in-place flag. */
const IN_PLACE = new Set(['sed', 'gsed', 'perl', 'ruby']);

const words = (seg: string) => seg.trim().match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^["']|["']$/g, '')) ?? [];
/** A path we can resolve: not a variable, home or process substitution. */
const resolvable = (w: string) => !!w && !/^[~$<]/.test(w) && !w.startsWith('/dev/');

/**
 * Paths a shell command writes, resolved against cwd (following `cd`). Best effort: it sees
 * redirections and common file commands, not what an interpreter or build tool does.
 */
export function shellWrites(command: string, cwd: string): string[] {
  const out: string[] = [];
  const segments = command.replace(/\$\(|`|\(|\)/g, ';').split(/&&|\|\||;|\n|\|(?!\|)|(?<![<>&])&(?![>&])/);
  let dir = cwd;
  for (const seg of segments) {
    // Redirections: quoted targets first, then the rest with quoted text removed.
    const add = (target: string) => {
      if (resolvable(target) && !target.startsWith('&')) out.push(normalize(target, dir));
    };
    for (const m of seg.matchAll(/(?:\d|&)?>>?\|?\s*(?:"([^"]*)"|'([^']*)')/g)) add(m[1] ?? m[2] ?? '');
    const bare = seg.replace(/"[^"]*"|'[^']*'/g, 'Q');
    for (const m of bare.matchAll(/(?:\d|&)?>>?\|?\s*([^\s<>|;&]+)/g)) if (m[1] !== 'Q') add(m[1]!);

    const ws = words(seg.replace(/(?:\d|&)?>>?\|?\s*("[^"]*"|'[^']*'|[^\s<>|;&]+)/g, ' '));
    let i = 0;
    while (i < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]!) || SKIP_WORDS.includes(ws[i]!))) i++;
    const cmd = (ws[i] ?? '').replace(/^.*\//, '');
    const args = ws.slice(i + 1);
    if (cmd === 'cd') {
      dir = args[0] && resolvable(args[0]) ? normalize(args[0], dir) : '/unknown';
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
    for (const p of paths) if (resolvable(p)) out.push(normalize(p, dir));
  }
  return out;
}

type GitCall = { sub: string; args: string[] };

/** Split a shell command into simple commands and pick out each git invocation. Best effort. */
export function gitCalls(command: string): GitCall[] {
  const calls: GitCall[] = [];
  const segments = command.replace(/\$\(|`|\(|\)/g, ';').split(/&&|\|\||[;|\n&]/);
  for (const seg of segments) {
    const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^["']|["']$/g, '')) ?? [];
    let i = 0;
    while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || ['sudo', 'env', 'command', 'exec', 'nice', 'time'].includes(words[i]!))) i++;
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
  const segments = command.replace(/\$\(|`|\(|\)/g, ';').split(/&&|\|\||[;|\n&]/);
  for (const seg of segments) {
    const ws = words(seg);
    let i = 0;
    while (i < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]!) || SKIP_WORDS.includes(ws[i]!))) i++;
    if (/(^|\/)bd$/.test(ws[i] ?? '')) return true;
  }
  return false;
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
