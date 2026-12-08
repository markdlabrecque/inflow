// Which checkout a run belongs to.

/** The engine calls this needs. Deliberately not session.repo(): for a linked worktree it answers the main checkout. */
export type RootEngine = {
  session: { root: () => Promise<string> };
  process: { run: (argv: string[], opts: { cwd?: string; timeoutMs: number }) => Promise<{ exitCode: number | null; stdout: string }> };
};

/**
 * The top of the working tree the session is in, linked worktrees included. A shell `cd` does not move it.
 * Where git can't say, the session's own folder, so a run never lands in another checkout.
 */
export async function repoRoot($: RootEngine): Promise<string> {
  const dir = await $.session.root();
  try {
    const r = await $.process.run(['git', '-C', dir, 'rev-parse', '--show-toplevel'], { cwd: '/', timeoutMs: 10_000 });
    const top = r.stdout.replace(/\r?\n$/, '');
    if (r.exitCode === 0 && top) return top;
  } catch {
    // git is missing or timed out.
  }
  return dir;
}
