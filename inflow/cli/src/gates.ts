import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';
import { runShell } from './exec.ts';
import { headTree, mergeInProgress, trackedChanges } from './git.ts';
import { hookEnv } from './hooks-env.ts';
import { ticketDir, worktreePath } from './paths.ts';

export type GateRecord = { gate: string; tree: string; passed: boolean; at: string; log: string; exitCode: number };

export type GateRunResult = {
  status: 'pass' | 'fail';
  tree: string;
  results: { gate: string; status: 'pass' | 'fail'; reused: boolean; log: string | null; exitCode: number | null }[];
  failure: { gate: string | null; reason: string; log: string } | null;
};

const recordsFile = (repo: string, runId: string, ticket: string) => join(ticketDir(repo, runId, ticket), 'gates.json');

export function readGateRecords(repo: string, runId: string, ticket: string): GateRecord[] {
  const file = recordsFile(repo, runId, ticket);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as GateRecord[]) : [];
}

function appendRecord(repo: string, runId: string, ticket: string, record: GateRecord) {
  const records = readGateRecords(repo, runId, ticket);
  records.push(record);
  writeFileSync(recordsFile(repo, runId, ticket), JSON.stringify(records, null, 2) + '\n');
}

export const hasPass = (records: GateRecord[], gate: string, tree: string) =>
  records.some((r) => r.gate === gate && r.tree === tree && r.passed);

function nextLogPath(dir: string, gate: string): string {
  mkdirSync(dir, { recursive: true });
  const n = readdirSync(dir).filter((f) => f.startsWith(`${gate}-`) && f.endsWith('.log')).length + 1;
  return join(dir, `${gate}-${n}.log`);
}

/**
 * Run gates in the ticket worktree, in order, stopping at the first failure. Gates only run on
 * committed content: uncommitted changes to tracked files, an unfinished merge, or a gate that changes
 * tracked files or HEAD all fail. Untracked files are ignored because they are not part of the merge.
 * With reuse, a gate that already passed on the same tree is not run again.
 */
export async function runGates(opts: {
  repo: string;
  cfg: Config;
  runId: string;
  ticket: string;
  gates: string[];
  reuse: boolean;
}): Promise<GateRunResult> {
  const { repo, cfg, runId, ticket } = opts;
  const worktree = worktreePath(repo, cfg, runId, ticket);
  if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
  for (const gate of opts.gates) if (!cfg.gates[gate]) throw new InflowError('unknown_gate', `no gate named "${gate}"`);
  const dir = join(ticketDir(repo, runId, ticket), 'gates');
  const results: GateRunResult['results'] = [];
  const failWith = (gate: string | null, reason: string, detail: string, tree: string): GateRunResult => {
    const log = nextLogPath(dir, gate ?? 'precheck');
    writeFileSync(log, `${reason}\n${detail}\n`);
    return { status: 'fail', tree, results, failure: { gate, reason, log } };
  };

  if (mergeInProgress(worktree)) return failWith(null, 'unfinished_merge', 'The worktree has an unfinished merge.', '');
  const dirty = trackedChanges(worktree);
  if (dirty.length) return failWith(null, 'uncommitted_changes', dirty.join('\n'), '');
  const tree = headTree(worktree);
  const records = opts.reuse ? readGateRecords(repo, runId, ticket) : [];

  for (const name of opts.gates) {
    if (opts.reuse && hasPass(records, name, tree)) {
      results.push({ gate: name, status: 'pass', reused: true, log: null, exitCode: null });
      continue;
    }
    const gate = cfg.gates[name]!;
    const log = nextLogPath(dir, name);
    const r = await runShell(gate.run, {
      cwd: worktree,
      env: hookEnv(repo, cfg, runId, ticket),
      timeoutMs: gate.timeoutMs,
      logPath: log,
    });
    const after = trackedChanges(worktree);
    const treeAfter = headTree(worktree);
    if (after.length || treeAfter !== tree) {
      results.push({ gate: name, status: 'fail', reused: false, log, exitCode: r.code });
      appendRecord(repo, runId, ticket, { gate: name, tree, passed: false, at: new Date().toISOString(), log, exitCode: r.code });
      return {
        status: 'fail',
        tree,
        results,
        failure: { gate: name, reason: 'gate_modified_worktree', log },
      };
    }
    const passed = r.code === 0;
    appendRecord(repo, runId, ticket, { gate: name, tree, passed, at: new Date().toISOString(), log, exitCode: r.code });
    results.push({ gate: name, status: passed ? 'pass' : 'fail', reused: false, log, exitCode: r.code });
    if (!passed) return { status: 'fail', tree, results, failure: { gate: name, reason: r.timedOut ? 'timeout' : 'exit_code', log } };
  }
  return { status: 'pass', tree, results, failure: null };
}
