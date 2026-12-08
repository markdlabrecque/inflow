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
import { NoMistakes, type Finding, type Round } from './no-mistakes.ts';
import { readPrRecord, savedDecisions, type PrDecision } from './record.ts';

export const MARKER = '<!-- inflow-evidence:v1 -->';

export type Visual = 'screenshot' | 'video';

/** Text with code blocks and inline code taken out: what is in them is shown, not part of the page. */
function withoutCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (m) {
      fence = m[1]!;
      continue;
    }
    kept.push(line.replace(/`[^`]*`/g, ''));
  }
  return kept.join('\n');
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
  const found = [description, ...comments.filter((c) => !c.body.includes(MARKER)).map((c) => c.body)].map(mediaIn);
  return found.some((m) => (need === 'video' ? m.video : m.image || m.video));
}

export type Evidence = {
  gates: GateRecord[];
  /** Per step: its rounds, or why they could not be read. */
  steps: { step: string; rounds: Round[] | null; problem?: string }[];
  decisions: PrDecision[];
  mergeCommit?: string;
  /** The gates that passed on the merge commit's tree. */
  mergeGates?: string[];
};

const same = (a: Finding, b: Finding) => a.description === b.description && a.file === b.file;
const where = (f: Finding) => (f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`: ` : '');
const one = (s: string) => s.replace(/\s+/g, ' ').trim();

type AskUser = { step: string; round: number; finding: Finding; how: string };

/** Every ask-user finding of a step once, as its latest round raised it, with who decided it and how. */
function askUserFindings(step: string, rounds: Round[], decisions: PrDecision[]): AskUser[] {
  const out: AskUser[] = [];
  for (const r of rounds) {
    for (const f of (r.findings ?? []).filter((x) => x.action === 'ask-user')) {
      const at = out.findIndex((o) => same(o.finding, f));
      const d =
        decisions.find((x) => x.step === step && x.round === r.round && x.id === f.id) ??
        decisions.find((x) => x.step === step && x.description === f.description && x.file === f.file);
      const how = d
        ? `decided by ${d.by === 'person' ? 'the person' : 'the agent'}${d.note ? `: ${one(String(d.note))}` : ''}`
        : (r.selected_finding_ids ?? []).includes(f.id)
          ? `selected for a fix${r.selection_source ? ` (${r.selection_source})` : ''}`
          : 'no decision recorded';
      const entry = { step, round: r.round, finding: f, how };
      if (at >= 0) out[at] = entry;
      else out.push(entry);
    }
  }
  return out;
}

export function renderEvidence(e: Evidence): string {
  const lines = [MARKER, '## inflow evidence', '', 'Written by inflow. It is updated, never repeated.', '', '### Gates'];
  const latest = new Map<string, GateRecord>();
  for (const g of e.gates) latest.set(g.gate, g);
  if (!latest.size) lines.push('- None');
  for (const g of latest.values()) lines.push(`- ${g.gate}: ${g.passed ? 'passed' : 'failed'} (tree ${g.tree.slice(0, 12)}, ${g.at})`);

  lines.push('', '### no-mistakes');
  for (const s of e.steps) {
    if (!s.rounds) lines.push(`- ${s.step}: could not be read (${s.problem ?? 'unknown'})`);
    else if (!s.rounds.length) lines.push(`- ${s.step}: no rounds`);
    else {
      const all = s.rounds.flatMap((r) => r.findings ?? []);
      const n = (a: string) => all.filter((f) => f.action === a).length;
      lines.push(`- ${s.step}: ${s.rounds.length} round${s.rounds.length === 1 ? '' : 's'}, ${all.length} finding${all.length === 1 ? '' : 's'} (${n('auto-fix')} auto-fix, ${n('ask-user')} ask-user, ${n('no-op')} no-op)`);
    }
  }

  lines.push('', '### Findings that needed a decision');
  const asks = e.steps.flatMap((s) => (s.rounds ? askUserFindings(s.step, s.rounds, e.decisions) : []));
  // A decision whose finding the rounds no longer show.
  const known = (d: PrDecision) => asks.some((a) => a.step === d.step && same(a.finding, { id: d.id as string, action: 'ask-user', severity: '', description: String(d.description ?? ''), file: d.file as string | undefined }));
  const extra = e.decisions.filter((d) => d.step !== 'override' && !known(d));
  if (!asks.length && !extra.length) lines.push('- None');
  for (const a of asks) lines.push(`- ${a.step} round ${a.round}: ${where(a.finding)}${one(a.finding.description)} (${a.finding.severity}): ${a.how}`);
  for (const d of extra) lines.push(`- ${d.step} round ${d.round}: ${d.file ? `\`${d.file}\`: ` : ''}${one(String(d.description ?? ''))}: decided by ${d.by === 'person' ? 'the person' : 'the agent'}${d.note ? `: ${one(String(d.note))}` : ''}`);

  lines.push('', '### Approved exceptions');
  const exceptions = e.decisions.filter((d) => d.step === 'override');
  if (!exceptions.length) lines.push('- None');
  for (const d of exceptions) lines.push(`- ${one(String(d.description ?? 'A step that did not pass was approved'))}: approved by ${d.by === 'person' ? 'the person' : 'the agent'}. Reason: ${d.note ? one(String(d.note)) : 'none given'}`);

  if (e.mergeCommit) {
    lines.push('', '### After the merge', `- Merge commit: \`${e.mergeCommit}\``);
    lines.push(`- Gates that passed on the combined code: ${e.mergeGates?.length ? e.mergeGates.join(', ') : 'None'}`);
  }
  return lines.join('\n') + '\n';
}

export type EvidenceResult =
  | { status: 'ok'; number: number; commentId: number; created: boolean }
  | { status: 'media_missing'; needed: Visual; url: string; message: string };

export function gatherEvidence(opts: { repo: string; cfg: Config; runId: string; bead: string; mergeCommit?: string }): Evidence {
  const { repo, cfg, runId, bead, mergeCommit } = opts;
  const gates = readGateRecords(repo, runId, bead);
  const worktree = worktreePath(repo, cfg, runId, bead);
  const nm = new NoMistakes(worktree);
  const steps = ['review', 'test'].map((step) => {
    if (!existsSync(worktree)) return { step, rounds: null, problem: 'the worktree is gone' };
    try {
      return { step, rounds: nm.rounds(step) };
    } catch (e) {
      return { step, rounds: null, problem: (e as Error).message };
    }
  });
  const decisions = savedDecisions(repo, runId, bead) ?? readPrRecord(repo, runId, bead).decisions;
  const evidence: Evidence = { gates, steps, decisions };
  if (mergeCommit) {
    const tree = gitRaw(repo, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^{tree}`]);
    const t = tree.code === 0 ? tree.stdout.trim() : null;
    evidence.mergeCommit = mergeCommit;
    evidence.mergeGates = [...new Set(gates.filter((g) => g.passed && g.tree === t).map((g) => g.gate))];
  }
  return evidence;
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
      message: `pull request #${number} has no ${need}. Add ${what} to the pull request's description, or as a comment from someone other than inflow, then retry. ${url}`.trim(),
    };
  }
  const body = renderEvidence(gatherEvidence({ repo, cfg, runId, bead, mergeCommit }));
  const existing = comments.find((c) => c.body.includes(MARKER));
  const commentId = host.writeComment(number, body, existing?.id ?? null);
  return { status: 'ok', number, commentId, created: !existing };
}
