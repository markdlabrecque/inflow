// pr.json in the bead's run folder: the bead's pull request and the commits no-mistakes has seen.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beadDir, runDir } from '../paths.ts';

/** A decision on a gate's findings. Only by: 'person', for the same no-mistakes run, lets passed-with-override through. */
export type PrDecision = { by: 'person' | 'agent'; runId: string; step?: string; at?: string; [key: string]: unknown };

export type PrRecord = {
  number: number | null;
  url: string | null;
  /** The no-mistakes run. */
  runId: string | null;
  /** HEAD when inflow last asked for a run. Written before the run starts, so it alone doesn't mean no-mistakes saw it. */
  submittedHead: string | null;
  pushedHead: string | null;
  readyHead: string | null;
  /** Each commit submitted, pushed, or made by inflow when it merges the integration branch in. */
  knownHeads: string[];
  mergeHead: string | null;
  /** Each time no-mistakes handed back a stopped run's rewritten, perhaps unpushed, commits: HEAD before and after. */
  recoveries: { from: string; to: string }[];
  decisions: PrDecision[];
  /** The head ci_timeout counts for and when it was first seen (ms since the epoch). Cleared when a run starts. */
  ciHead: string | null;
  ciSince: number | null;
  /** The last head CI passed on. */
  ciPassedHead: string | null;
};

const EMPTY: PrRecord = {
  number: null,
  url: null,
  runId: null,
  submittedHead: null,
  pushedHead: null,
  readyHead: null,
  knownHeads: [],
  mergeHead: null,
  recoveries: [],
  decisions: [],
  ciHead: null,
  ciSince: null,
  ciPassedHead: null,
};

const prFile = (repo: string, runId: string, bead: string) => join(beadDir(repo, runId, bead), 'pr.json');

export function readPrRecord(repo: string, runId: string, bead: string): PrRecord {
  const file = prFile(repo, runId, bead);
  return { ...structuredClone(EMPTY), ...(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<PrRecord>) : {}) };
}

/** The decisions in the run's state.json, which the mod owns. Null when it has none for this bead. */
export function savedDecisions(repo: string, runId: string, bead: string): PrDecision[] | null {
  const file = join(runDir(repo, runId), 'state.json');
  if (!existsSync(file)) return null;
  const state = JSON.parse(readFileSync(file, 'utf8')) as { tickets?: Record<string, { pr?: { decisions?: PrDecision[] } | null }> };
  const decisions = state.tickets?.[bead]?.pr?.decisions;
  return decisions?.length ? decisions : null;
}

/** Change some fields. Heads in `known` are added to knownHeads. The file is replaced in one step. */
export function updatePrRecord(repo: string, runId: string, bead: string, change: Partial<Omit<PrRecord, 'knownHeads'>>, known: (string | null | undefined)[] = []): PrRecord {
  const before = readPrRecord(repo, runId, bead);
  // Only full commit ids: an abbreviated one can't be compared safely later.
  const heads = known.filter((h): h is string => !!h && /^[0-9a-f]{40,64}$/.test(h));
  const after: PrRecord = { ...before, ...change, knownHeads: [...new Set([...before.knownHeads, ...heads])] };
  if (JSON.stringify(after) === JSON.stringify(before)) return before;
  const file = prFile(repo, runId, bead);
  mkdirSync(beadDir(repo, runId, bead), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(after, null, 2) + '\n');
  renameSync(`${file}.tmp`, file);
  return after;
}
