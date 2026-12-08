// Whether a folder holds a git repository apart from the run's: the one place a workflow agent or the
// main conversation may check out, switch or reset during a run.

/** The engine calls this needs. */
export type OtherRepoEngine = {
  process: { run: (argv: string[], opts: { cwd: string; timeoutMs: number }) => Promise<{ exitCode: number | null; stdout: string }> };
};

/** `heads` is where the branches are; it is elsewhere when .git/refs or .git/refs/heads is a link. */
type Where = { top: string; common: string; heads: string };

const lower = (p: string) => p.toLowerCase();
const strip = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${strip(dir)}/`);

/** The repository `folders` (each one a git -C) lead to, as git resolves it, or null. */
async function locate($: OtherRepoEngine, folders: string[]): Promise<Where | null> {
  const r = await $.process.run(
    ['git', ...folders.flatMap((f) => ['-C', f]), 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-path', 'refs/heads'],
    { cwd: '/', timeoutMs: 10_000 },
  );
  if (r.exitCode !== 0) return null;
  const lines = r.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length !== 3 || lines.some((l) => !l.startsWith('/'))) return null;
  return { top: strip(lines[0]!), common: strip(lines[1]!), heads: strip(lines[2]!) };
}

/**
 * True only if `folders` lead to a repository whose git directory and working tree are both apart from
 * the run's: not the checkout, any worktree of it, a symlink to one, a submodule or clone inside one,
 * or a repository whose working tree holds one. Any error or surprise is false.
 */
export async function isOtherRepo($: OtherRepoEngine, root: string, folders: string[]): Promise<boolean> {
  try {
    const mine = await locate($, [root]);
    const target = await locate($, folders);
    if (!mine || !target) return false;
    const list = await $.process.run(['git', '-C', root, 'worktree', 'list', '--porcelain'], { cwd: '/', timeoutMs: 10_000 });
    if (list.exitCode !== 0) return false;
    const trees = [mine.top, ...list.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length))].map((p) => lower(strip(p)));
    if (lower(target.common) === lower(mine.common)) return false;
    if (lower(target.heads) !== lower(`${target.common}/refs/heads`)) return false;
    const top = lower(target.top);
    return !trees.some((t) => inside(top, t) || inside(t, top));
  } catch {
    return false;
  }
}
