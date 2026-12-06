import { InflowError } from './errors.ts';
import { parseBlockedBy, parseRef } from './tracker/refs.ts';
import { refKey, type Issue, type IssueRef, type Tracker } from './tracker/types.ts';

export type EdgeSource = 'native' | 'description' | 'after';

export type GraphTicket = {
  key: string;
  ref: string;
  iid: number;
  title: string;
  url: string;
  dependsOn: { key: string; ref: string; sources: EdgeSource[] }[];
};

export type GraphProblem =
  | { kind: 'not_origin_project'; ticket: string }
  | { kind: 'ticket_not_found'; ticket: string }
  | { kind: 'ticket_closed'; ticket: string }
  | { kind: 'bad_reference'; value: string }
  | { kind: 'after_outside_batch'; edge: string }
  | { kind: 'external_open'; ticket: string; dependency: string }
  | { kind: 'dependency_not_found'; ticket: string; dependency: string }
  | { kind: 'cycle'; cycle: string[] };

export type GraphResult = {
  ok: boolean;
  tickets: GraphTicket[];
  /** Tickets with no dependency inside the batch, in command-line order. */
  ready: string[];
  /** Dependencies outside the batch that are already closed. */
  satisfied: { ticket: string; dependency: string }[];
  problems: GraphProblem[];
  warnings: string[];
};

export type GraphInput = {
  tickets: string[];
  /** "A:B" means A waits for B. */
  after?: string[];
  /** "A:B" removes the edge A -> B for this run. */
  ignoreEdges?: string[];
};

/** Build and check the dependency graph for a batch. Never throws for bad input; reports problems. */
export function buildGraph(tracker: Tracker, input: GraphInput): GraphResult {
  const origin = tracker.project;
  const display = (r: IssueRef) => (r.project === origin ? `#${r.iid}` : refKey(r));
  const problems: GraphProblem[] = [];
  const warnings: string[] = [];
  const issues = new Map<string, Issue | null>();
  const fetch = (r: IssueRef): Issue | null => {
    const key = refKey(r);
    if (!issues.has(key)) {
      try {
        issues.set(key, tracker.getIssue(r));
      } catch (e) {
        if (e instanceof InflowError && e.kind === 'issue_not_found') issues.set(key, null);
        else throw e;
      }
    }
    return issues.get(key)!;
  };

  // The batch, in command-line order, without duplicates.
  const batch: IssueRef[] = [];
  for (const token of input.tickets) {
    const ref = parseRef(token, origin);
    if (!ref) {
      problems.push({ kind: 'bad_reference', value: token });
      continue;
    }
    if (ref.project !== origin) {
      problems.push({ kind: 'not_origin_project', ticket: refKey(ref) });
      continue;
    }
    if (!batch.some((b) => refKey(b) === refKey(ref))) batch.push(ref);
  }
  const inBatch = new Set(batch.map(refKey));

  const edges = new Map<string, Map<string, Set<EdgeSource>>>();
  const addEdge = (from: string, to: string, source: EdgeSource) => {
    if (from === to) {
      warnings.push(`${from} lists itself as a dependency; ignored`);
      return;
    }
    const m = edges.get(from) ?? new Map<string, Set<EdgeSource>>();
    edges.set(from, m);
    const s = m.get(to) ?? new Set<EdgeSource>();
    m.set(to, s);
    s.add(source);
  };

  for (const ref of batch) {
    const key = refKey(ref);
    const issue = fetch(ref);
    if (!issue) {
      problems.push({ kind: 'ticket_not_found', ticket: key });
      continue;
    }
    if (issue.state === 'closed') problems.push({ kind: 'ticket_closed', ticket: key });
    edges.set(key, edges.get(key) ?? new Map());
    for (const dep of tracker.blockedBy(ref)) addEdge(key, refKey(dep), 'native');
    const parsed = parseBlockedBy(issue.description, origin);
    for (const dep of parsed.refs) addEdge(key, refKey(dep), 'description');
    for (const token of parsed.invalid) warnings.push(`${key}: "${token}" on its Blocked by line is not a ticket reference; ignored`);
  }

  const pair = (edge: string): [string, string] | null => {
    const [a, b, ...rest] = edge.split(':');
    if (!a || !b || rest.length) return null;
    const ra = parseRef(a, origin);
    const rb = parseRef(b, origin);
    return ra && rb ? [refKey(ra), refKey(rb)] : null;
  };
  for (const edge of input.after ?? []) {
    const p = pair(edge);
    if (!p) problems.push({ kind: 'bad_reference', value: edge });
    else if (!inBatch.has(p[0]) || !inBatch.has(p[1])) problems.push({ kind: 'after_outside_batch', edge });
    else addEdge(p[0], p[1], 'after');
  }
  for (const edge of input.ignoreEdges ?? []) {
    const p = pair(edge);
    if (!p) problems.push({ kind: 'bad_reference', value: edge });
    else if (!edges.get(p[0])?.delete(p[1])) warnings.push(`--ignore-edge ${edge} matched no dependency`);
  }

  // Dependencies outside the batch must already be closed.
  const satisfied: GraphResult['satisfied'] = [];
  for (const [from, deps] of edges) {
    for (const to of [...deps.keys()]) {
      if (inBatch.has(to)) continue;
      const depRef = parseRef(to, origin)!;
      const dep = fetch(depRef);
      if (!dep) problems.push({ kind: 'dependency_not_found', ticket: from, dependency: to });
      else if (dep.state === 'closed') satisfied.push({ ticket: from, dependency: to });
      else problems.push({ kind: 'external_open', ticket: from, dependency: to });
      deps.delete(to);
    }
  }

  const cycle = findCycle(batch.map(refKey), edges);
  if (cycle) problems.push({ kind: 'cycle', cycle });

  const tickets: GraphTicket[] = batch.map((ref) => {
    const key = refKey(ref);
    const issue = issues.get(key);
    return {
      key,
      ref: display(ref),
      iid: ref.iid,
      title: issue?.title ?? '',
      url: issue?.url ?? '',
      dependsOn: [...(edges.get(key) ?? new Map<string, Set<EdgeSource>>())].map(([to, sources]) => ({
        key: to,
        ref: display(parseRef(to, origin)!),
        sources: [...sources].sort(),
      })),
    };
  });
  const ready = tickets.filter((t) => t.dependsOn.length === 0).map((t) => t.key);
  return { ok: problems.length === 0, tickets, ready, satisfied, problems, warnings };
}

/** Return one cycle as [a, b, ..., a], or null. Only edges between batch tickets remain at this point. */
function findCycle(nodes: string[], edges: Map<string, Map<string, unknown>>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, 'visiting');
    stack.push(n);
    for (const next of edges.get(n)?.keys() ?? []) {
      const s = state.get(next);
      if (s === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (!s) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(n, 'done');
    return null;
  };
  for (const n of nodes) {
    if (!state.has(n)) {
      const found = visit(n);
      if (found) return found;
    }
  }
  return null;
}
