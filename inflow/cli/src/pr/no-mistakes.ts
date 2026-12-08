// The no-mistakes program, run in a bead's worktree. Written against 1.106.1.
import { InflowError } from '../errors.ts';
import { exec, type ExecResult } from '../exec.ts';

export type NoMistakesStep = { step: string; status: string };

export type NoMistakesRun = {
  id: string;
  status: string;
  head: string | null;
  prUrl: string | null;
  /** Set while the run waits at a gate for a decision, such as "parked 12s". */
  awaiting: string | null;
  steps: NoMistakesStep[];
  outcome: string | null;
};

export type NoMistakesStatus = {
  /** The last run on the worktree's branch, active or ended. */
  run: NoMistakesRun | null;
  /** no-mistakes offers to hand back the branch of a stopped run ("axi sync --recover"). */
  recoverCustody: boolean;
};

export type Finding = { id: string; action: 'auto-fix' | 'no-op' | 'ask-user'; severity: string; file?: string; line?: number; description: string };
export type Round = { round: number; findings: Finding[]; selected_finding_ids?: string[]; selection_source?: string; user_findings?: unknown[] };

/** A finding with where it was raised: ids are only unique within a round. */
export type OpenFinding = Finding & { step: string; round: number; runId: string };

const ENDED = ['completed', 'passed', 'failed', 'cancelled', 'canceled', 'aborted'];
const ENDED_OUTCOMES = ['failed', 'cancelled', 'canceled', 'aborted'];

/** Whether the daemon still works on the run. It stays active after checks pass, watching the pull request. */
export const isActive = (run: NoMistakesRun) => !ENDED.includes(run.status) && !ENDED_OUTCOMES.includes(run.outcome ?? '');

function unquote(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith('"')) return s;
  try {
    return String(JSON.parse(s));
  } catch {
    return s.replace(/^"|"$/g, '');
  }
}

/** Read the few fields inflow needs from "axi status". A run under other_branch_run belongs to another branch. */
export function parseStatus(text: string): NoMistakesStatus {
  const top: Record<string, string> = {};
  const fields: Record<string, string> = {};
  const steps: NoMistakesStep[] = [];
  let section = '';
  let table: { indent: number; columns: string[] } | null = null;
  let hasRun = false;
  let recoverCustody = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) section = /^\w+/.exec(line)?.[0] ?? '';
    if (section === 'other_branch_run') continue;
    if (/\brecover_custody\b/.test(line)) recoverCustody = true;
    if (table && indent > table.indent) {
      const cells = line.split(',').map(unquote);
      steps.push({ step: cells[table.columns.indexOf('step')] ?? '', status: cells[table.columns.indexOf('status')] ?? '' });
      continue;
    }
    table = null;
    const header = /^\s*steps\[\d+\]\{([^}]*)\}:\s*$/.exec(line);
    if (header && (section === 'run' || section === 'steps')) {
      table = { indent, columns: header[1]!.split(',') };
      continue;
    }
    const field = /^\s*(\w+):(.*)$/.exec(line);
    if (!field) continue;
    if (indent === 0) {
      top[field[1]!] = unquote(field[2]!);
      if (field[1] === 'run' && !field[2]!.trim()) hasRun = true;
    } else if (section === 'run' && indent === 2) {
      fields[field[1]!] = unquote(field[2]!);
    }
  }
  const value = (v: string | undefined) => (v && v !== 'null' ? v : null);
  if (!hasRun || !value(fields.id)) return { run: null, recoverCustody };
  return {
    run: {
      id: fields.id!,
      status: fields.status ?? '',
      head: value(fields.head_sha),
      prUrl: value(fields.pr),
      awaiting: value(fields.awaiting_agent),
      steps,
      outcome: value(top.outcome),
    },
    recoverCustody,
  };
}

/** The step a run waiting at a gate stopped on. */
export function gateStep(run: NoMistakesRun): string | null {
  const open = run.steps.filter((s) => !['completed', 'skipped', 'pending'].includes(s.status));
  return (open.find((s) => s.status !== 'running') ?? open[0])?.step ?? null;
}

/**
 * The ask-user findings of a step that someone approved or declined without a fix. One left out of an automatic fix
 * round is not decided yet: the next round raises it again if it still holds. When a later round raises the same one, what
 * happened there counts.
 */
export function unfixedAskUser(rounds: Round[]): (Finding & { round: number })[] {
  const same = (a: Finding, b: Finding) => a.description === b.description && a.file === b.file;
  const selected = (r: Round, f: Finding) => (r.selected_finding_ids ?? []).includes(f.id);
  return rounds.flatMap((r, i) => {
    if (i < rounds.length - 1 && /^auto/i.test(r.selection_source ?? '')) return [];
    const later = rounds.slice(i + 1);
    return (r.findings ?? [])
      .filter((f) => f.action === 'ask-user' && !selected(r, f))
      .filter((f) => !later.some((l) => (l.findings ?? []).some((x) => same(x, f) && (selected(l, x) || x.action === 'ask-user'))))
      .map((f) => ({ ...f, round: r.round }));
  });
}

const said = (r: ExecResult) => (r.stderr.trim() || r.stdout.trim()).slice(-2000);

export class NoMistakes {
  readonly worktree: string;

  constructor(worktree: string) {
    this.worktree = worktree;
  }

  private axi(args: string[], timeoutMs = 60_000): ExecResult {
    return exec('no-mistakes', ['axi', ...args], { cwd: this.worktree, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs });
  }

  status(): NoMistakesStatus {
    const r = this.axi(['status']);
    const s = parseStatus(r.stdout);
    if (r.code !== 0 && !s.run) throw new InflowError('no_mistakes_failed', `no-mistakes axi status failed: ${said(r)}`);
    return s;
  }

  /** Every review round of a step, oldest first. */
  rounds(step: string): Round[] {
    const r = this.axi(['rounds', '--step', step, '--json']);
    if (r.code !== 0 && /\bno (\w+ )?rounds\b/i.test(said(r))) return [];
    if (r.code !== 0) throw new InflowError('no_mistakes_failed', `no-mistakes axi rounds --step ${step} failed: ${said(r)}`);
    try {
      const rounds = (JSON.parse(r.stdout) as { rounds?: Round[] | null }).rounds ?? [];
      return [...rounds].sort((a, b) => a.round - b.round);
    } catch {
      throw new InflowError('no_mistakes_failed', `no-mistakes axi rounds --step ${step} returned something other than JSON`);
    }
  }

  /** Start a run on the worktree's HEAD. It goes on in the daemon. Returns what went wrong, or null. */
  start(base: string, intentFile: string): string | null {
    const r = this.axi(['run', '--base-branch', base, '--intent-file', intentFile, '--wait', '10s'], 5 * 60_000);
    return r.code === 0 ? null : said(r) || `exit code ${r.code}`;
  }

  abort(runId: string): ExecResult {
    return this.axi(['abort', '--run', runId]);
  }

  sync(recover = false): ExecResult {
    return this.axi(['sync', ...(recover ? ['--recover'] : [])], 5 * 60_000);
  }
}
