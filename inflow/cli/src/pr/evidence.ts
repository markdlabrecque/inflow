// The one inflow comment on a bead's pull request, and the check that a visual bead's pull request shows its picture.
// The pull request's description is never touched: no-mistakes rewrites it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { readGateRecords, type GateRecord } from '../gates.ts';
import { gitRaw } from '../git.ts';
import { beadDir, branchName, runDir, worktreePath } from '../paths.ts';
import type { RunState } from '../reconcile.ts';
import type { PullRequestHost } from './host.ts';
import { makePullRequestHost } from './index.ts';
import { NoMistakes, unfixedAskUser, type Finding, type Round } from './no-mistakes.ts';
import { readPrRecord, savedDecisions, type PrDecision } from './record.ts';

export const MARKER = '<!-- inflow-evidence:v1 -->';

export type Visual = 'screenshot' | 'video';

/** Text with code and what is never shown taken out: fenced, indented and inline code, <pre> and <code>, and HTML comments. */
function withoutCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  let inList = false;
  let prevBlank = true;
  let prevCode = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (m) {
      fence = m[1]!;
      prevBlank = false;
      continue;
    }
    const blank = !line.trim();
    const indented = /^( {4}|\t)/.test(line);
    if (!blank && indented && !inList && (prevBlank || prevCode)) {
      prevCode = true;
      prevBlank = false;
      continue;
    }
    if (!blank) {
      if (/^ {0,3}([-*+]|\d+[.)])\s/.test(line)) inList = true;
      else if (!/^\s/.test(line)) inList = false;
    }
    prevCode = false;
    prevBlank = blank;
    kept.push(line.replace(/(`+)(.+?)(?<!`)\1(?!`)/g, ''));
  }
  return kept
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(pre|code)\b[\s\S]*?<\/\1\s*>/gi, '');
}

const VIDEO_URL = /^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/;
const VIDEO_FILE = /https?:\/\/[^\s)<>"']+?\.(?:mp4|mov|webm|gif)(?:[?#][^\s)<>"']*)?(?=[\s)<>"']|$)/i;

/** What a piece of text holds: an image is ![..](url) or <img src>, a video is how no-mistakes adds one, a <video> tag, a .mp4, .mov or .webm link, or a GIF. */
export function mediaIn(text: string): { image: boolean; video: boolean } {
  const t = withoutCode(text);
  const image = /!\[[^\]]*\]\([^)\s]+/.test(t) || /<img\b[^>]*\bsrc\s*=/i.test(t);
  const video = /<video\b/i.test(t) || VIDEO_FILE.test(t) || t.split('\n').some((l) => VIDEO_URL.test(l.trim()));
  return { image, video };
}

/** Whether the description or a comment by someone other than inflow holds what the bead needs. */
export function checkMedia(description: string, comments: { body: string }[], need: Visual): boolean {
  const found = [description, ...comments.filter((c) => !c.body.startsWith(MARKER)).map((c) => c.body)].map(mediaIn);
  return found.some((m) => (need === 'video' ? m.video : m.image || m.video));
}

/** Steps the comment always names. Others show only when they have findings. */
const ALWAYS = ['review', 'test'];

export type Evidence = {
  gates: GateRecord[];
  /** Per step: its rounds, or why they could not be read. */
  steps: { step: string; rounds: Round[] | null; problem?: string }[];
  decisions: PrDecision[];
  /** The no-mistakes run the rounds belong to, and how it ended. Decisions of other runs never apply to its findings. */
  nmRun?: string | null;
  outcome?: string | null;
  /** The merge commit and the gates that passed on its tree. */
  merge?: Merge;
};

const same = (a: Finding, b: Finding) => a.description === b.description && a.file === b.file;
const where = (f: Finding) => (f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`: ` : '');
/** One line of text. An "@" gets a zero-width space after it so a finding that names a package or decorator notifies nobody. */
const one = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/@/g, '@\u200b');
const who = (d: PrDecision) => (d.by === 'person' ? 'the person' : 'the agent');
const noteOf = (d: PrDecision) => (d.note ? `: ${one(String(d.note))}` : '');

type Ask = { step: string; round: number; finding: Finding; decision?: PrDecision; selected: boolean; source?: string };

/**
 * The decision of this run for a finding: the one for the same round and id, or for the same finding in another round.
 * There the person's counts before the agent's, because that is what lets the finding through, and the latest before older ones.
 */
function decisionFor(step: string, round: number, f: Finding, decisions: PrDecision[], nmRun: string | null): PrDecision | undefined {
  if (!nmRun) return undefined;
  const mine = decisions.filter((x) => x.runId === nmRun && x.step === step);
  const alike = mine.filter((x) => x.description === f.description && x.file === f.file).sort((a, b) => Number(a.round) - Number(b.round));
  return mine.find((x) => x.round === round && x.id === f.id) ?? alike.findLast((x) => x.by === 'person') ?? alike.at(-1);
}

/** Whether a decision led to a fix: its finding was selected in its own round, or when a later round last raised it. */
function ledToFix(d: PrDecision, steps: Evidence['steps']): boolean {
  const rounds = steps.find((s) => s.step === d.step)?.rounds ?? [];
  const selected = (r: Round, f: Finding) => (r.selected_finding_ids ?? []).includes(f.id);
  // Ids repeat between rounds, so an id only counts in the decision's own round.
  const own = rounds.filter((r) => r.round === d.round).some((r) => (r.findings ?? []).some((f) => f.id === d.id && selected(r, f)));
  const later = rounds.filter((r) => r.round > Number(d.round)).flatMap((r) => (r.findings ?? []).filter((f) => f.description === d.description && f.file === d.file).map((f) => selected(r, f)));
  return own || later.at(-1) === true;
}

/** Every ask-user finding of a step once, as its latest round raised it. */
function askUserFindings(step: string, rounds: Round[], decisions: PrDecision[], nmRun: string | null): Ask[] {
  const out: Ask[] = [];
  for (const r of rounds) {
    for (const f of (r.findings ?? []).filter((x) => x.action === 'ask-user')) {
      const at = out.findIndex((o) => same(o.finding, f));
      const entry: Ask = { step, round: r.round, finding: f, decision: decisionFor(step, r.round, f, decisions, nmRun), selected: (r.selected_finding_ids ?? []).includes(f.id), source: r.selection_source };
      if (at >= 0) out[at] = entry;
      else out.push(entry);
    }
  }
  return out;
}

const howOf = (a: Ask) =>
  a.decision ? `decided by ${who(a.decision)}${noteOf(a.decision)}` : a.selected ? `selected for a fix${a.source ? ` (${a.source})` : ''}` : 'no decision recorded';

type Merge = { mergeCommit: string; mergeGates: string[] };

const mergeSection = (m: Merge) => ['### After the merge', `- Merge commit: \`${m.mergeCommit}\``, `- Gates that passed on the combined code: ${m.mergeGates.length ? m.mergeGates.join(', ') : 'None'}`];

/** The comment as it stands with the merge added or replaced. Nothing above that changes after the merge. */
export const addMerge = (previous: string, m: Merge): string => [previous.split('\n### After the merge')[0]!.trimEnd(), '', ...mergeSection(m)].join('\n') + '\n';

export function renderEvidence(e: Evidence): string {
  const unread = e.steps.filter((s) => !s.rounds);
  const nmRun = e.nmRun ?? null;
  const lines = [MARKER, '## inflow evidence', '', 'Written by inflow. It is updated, never repeated.', '', '### Gates'];
  const latest = new Map<string, GateRecord>();
  for (const g of e.gates) latest.set(g.gate, g);
  if (!latest.size) lines.push('- None');
  for (const g of latest.values()) lines.push(`- ${g.gate}: ${g.passed ? 'passed' : 'failed'} (tree ${g.tree.slice(0, 12)}, ${g.at})`);

  lines.push('', '### no-mistakes');
  for (const s of e.steps) {
    if (!s.rounds) lines.push(`- ${s.step}: could not be read (${s.problem ?? 'unknown'})`);
    else if (!ALWAYS.includes(s.step) && !s.rounds.some((r) => r.findings?.length)) continue;
    else if (!s.rounds.length) lines.push(`- ${s.step}: no rounds`);
    else {
      const all = s.rounds.flatMap((r) => r.findings ?? []);
      const n = (a: string) => all.filter((f) => f.action === a).length;
      lines.push(`- ${s.step}: ${s.rounds.length} round${s.rounds.length === 1 ? '' : 's'}, ${all.length} finding${all.length === 1 ? '' : 's'} (${n('auto-fix')} auto-fix, ${n('ask-user')} ask-user, ${n('no-op')} no-op)`);
    }
  }

  lines.push('', '### Findings that needed a decision');
  const asks = e.steps.flatMap((s) => (s.rounds ? askUserFindings(s.step, s.rounds, e.decisions, nmRun) : []));
  for (const s of unread) lines.push(`- ${s.step}: its findings could not be read (${s.problem ?? 'unknown'})`);
  // Decisions the rounds do not show, and decisions of earlier no-mistakes runs: listed apart, never matched to a finding.
  const shown = new Set(asks.map((a) => a.decision).filter(Boolean));
  const extra = e.decisions.filter((d) => d.step !== 'override' && !shown.has(d));
  if (!asks.length && !extra.length && !unread.length) lines.push('- None');
  for (const a of asks) lines.push(`- ${a.step} round ${a.round}: ${where(a.finding)}${one(a.finding.description)} (${a.finding.severity}): ${howOf(a)}`);
  for (const d of extra) {
    const earlier = d.runId === nmRun ? '' : ` (earlier no-mistakes run ${one(String(d.runId ?? 'unknown'))})`;
    lines.push(`- ${d.step} round ${d.round}${earlier}: ${d.file ? `\`${d.file}\`: ` : ''}${one(String(d.description ?? ''))}: decided by ${who(d)}${noteOf(d)}`);
  }

  // What was let through: findings left unfixed, and when the run passed with an override, the person's decisions that allowed it.
  lines.push('', '### Approved exceptions');
  const exceptions: string[] = [];
  const listed = new Set<PrDecision>();
  for (const s of e.steps) {
    if (!s.rounds) continue;
    for (const f of unfixedAskUser(s.rounds)) {
      const d = decisionFor(s.step, f.round, f, e.decisions, nmRun);
      if (d) listed.add(d);
      exceptions.push(`- ${s.step} round ${f.round}: ${where(f)}${one(f.description)}: left unfixed, ${d ? `${who(d)} decided${noteOf(d)}` : 'no decision recorded'}`);
    }
  }
  if (e.outcome === 'passed-with-override') {
    const mine = e.decisions.filter((x) => x.runId === nmRun && x.by === 'person');
    const replaced = (d: PrDecision) => mine.some((x) => x.step === d.step && x.description === d.description && x.file === d.file && Number(x.round) > Number(d.round));
    for (const d of mine.filter((x) => !listed.has(x) && !replaced(x) && !ledToFix(x, e.steps))) {
      exceptions.push(`- ${d.step === 'override' ? '' : `${d.step} round ${d.round}: `}${one(String(d.description ?? 'A step that did not pass was approved'))}: approved by ${who(d)}. Reason: ${d.note ? one(String(d.note)) : 'none given'}`);
    }
    if (!exceptions.length) exceptions.push('- no-mistakes passed with an override, but no recorded decision says what was approved');
  }
  for (const s of unread) exceptions.push(`- ${s.step}: could not be read (${s.problem ?? 'unknown'})`);
  if (!exceptions.length) lines.push('- None');
  lines.push(...exceptions);

  if (e.merge) lines.push('', ...mergeSection(e.merge));
  return lines.join('\n') + '\n';
}

export type EvidenceResult =
  | { status: 'ok'; number: number; commentId: number; created: boolean }
  | { status: 'media_missing'; needed: Visual; url: string; message: string };

function mergeOf(repo: string, runId: string, bead: string, mergeCommit: string): Merge {
  const r = gitRaw(repo, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^{tree}`]);
  const tree = r.code === 0 ? r.stdout.trim() : null;
  const passed = readGateRecords(repo, runId, bead).filter((g) => g.passed && g.tree === tree);
  return { mergeCommit, mergeGates: [...new Set(passed.map((g) => g.gate))] };
}

/** What could not be read is in the steps' problem. When the run itself can't be, no step is: its rounds could be another run's. */
export function gatherEvidence(opts: { repo: string; cfg: Config; runId: string; bead: string }): Evidence {
  const { repo, cfg, runId, bead } = opts;
  const worktree = worktreePath(repo, cfg, runId, bead);
  const nm = new NoMistakes(worktree);
  const rec = readPrRecord(repo, runId, bead);
  const known = { gates: readGateRecords(repo, runId, bead), decisions: savedDecisions(repo, runId, bead) ?? rec.decisions };
  const tryTo = <T>(read: () => T): { value: T } | { problem: string } => {
    try {
      return { value: read() };
    } catch (e) {
      return { problem: (e as Error).message };
    }
  };
  const status = tryTo(() => {
    if (!existsSync(worktree)) throw new Error('the worktree is gone');
    const { run } = nm.status();
    if (!run) throw new Error('no-mistakes reports no run for this branch');
    if (rec.runId && run.id !== rec.runId) throw new Error(`no-mistakes reports run ${run.id}, not ${rec.runId}`);
    return run;
  });
  if ('problem' in status) return { ...known, nmRun: rec.runId, outcome: null, steps: ALWAYS.map((step) => ({ step, rounds: null, problem: status.problem })) };
  const run = status.value;
  // Every step that ran, as "pr drive" reads them.
  const ran = run.steps.filter((s) => s.status !== 'pending' && s.status !== 'skipped').map((s) => s.step);
  const steps = [...new Set([...ALWAYS, ...ran])].map((step) => {
    const r = tryTo(() => nm.rounds(step));
    return 'problem' in r ? { step, rounds: null, problem: r.problem } : { step, rounds: r.value };
  });
  return { ...known, nmRun: run.id, outcome: run.outcome, steps };
}

function visualOf(repo: string, runId: string, bead: string): Visual | null {
  const file = join(beadDir(repo, runId, bead), 'bead.json');
  if (!existsSync(file)) return null;
  const v = (JSON.parse(readFileSync(file, 'utf8')) as { meta?: { visual?: string } }).meta?.visual;
  return v === 'screenshot' || v === 'video' ? v : null;
}

/** Create or update the evidence comment. Before the merge (no mergeCommit) a visual bead's picture or video is checked first. */
export function publishEvidence(opts: { repo: string; cfg: Config; runId: string; bead: string; mergeCommit?: string; host?: PullRequestHost }): EvidenceResult {
  const { repo, cfg, runId, bead, mergeCommit } = opts;
  const host = opts.host ?? makePullRequestHost(repo, cfg);
  let number = readPrRecord(repo, runId, bead).number;
  let url = readPrRecord(repo, runId, bead).url ?? '';
  if (number === null) {
    const stateFile = join(runDir(repo, runId), 'state.json');
    if (!existsSync(stateFile)) throw new InflowError('state_missing', `${stateFile} does not exist`);
    const base = (JSON.parse(readFileSync(stateFile, 'utf8')) as RunState).integration.branch;
    const found = host.findPullRequest(branchName(cfg, runId, bead), base);
    if (!found) throw new InflowError('pr_not_found', `${bead} has no pull request on GitHub`);
    number = found.number;
    url = found.url;
  }
  const comments = host.listComments(number);
  const need = mergeCommit ? null : visualOf(repo, runId, bead);
  if (need && !checkMedia(host.readDescription(number), comments, need)) {
    const what = need === 'video' ? 'a video' : 'a screenshot (an image or a video)';
    return {
      status: 'media_missing',
      needed: need,
      url,
      message: `pull request #${number} has no ${need}. Add ${what} to the pull request's description, or as a comment from someone other than inflow, then retry.`,
    };
  }
  const existing = comments.find((c) => c.body.startsWith(MARKER));
  const merge = mergeCommit ? mergeOf(repo, runId, bead, mergeCommit) : undefined;
  let body: string;
  if (existing && merge) {
    body = addMerge(existing.body, merge);
  } else {
    const evidence = gatherEvidence({ repo, cfg, runId, bead });
    // Before the merge the bead escalates rather than say a list is empty when it could not be read.
    const unread = evidence.steps.find((s) => !s.rounds);
    if (!merge && unread) throw new InflowError('no_mistakes_failed', `the ${unread.step} findings could not be read for the evidence comment: ${unread.problem ?? 'unknown'}`);
    body = renderEvidence({ ...evidence, merge });
  }
  const commentId = host.writeComment(number, body, existing?.id ?? null);
  return { status: 'ok', number, commentId, created: !existing };
}
