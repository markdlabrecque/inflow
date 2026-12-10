// The validated, normalized workflow config. No runtime imports, so the mod can import these types.

export type Defaults = {
  model: string;
  effort: string;
  maxParallel: number;
  stageTimeoutMs: number;
  maxVisits: number;
};

export type Gate = { name: string; run: string; timeoutMs: number };

export type AgentStage = {
  kind: 'agent';
  name: string;
  mission: string;
  model: string;
  /** Whether the file sets this stage's model (any value, inherit included). Otherwise `model` is defaults.model. */
  modelSet: boolean;
  effort: string;
  /** null means the agent gets the session's tools. */
  tools: string[] | null;
  timeoutMs: number;
  maxVisits: number;
  onExhausted: string;
  /** Exactly one of next and outcomes is set. */
  next: string | null;
  outcomes: Record<string, string> | null;
};

export type GateStage = {
  kind: 'gate';
  name: string;
  gates: string[];
  outcomes: { pass: string; fail: string };
  timeoutMs: number;
  maxVisits: number;
  onExhausted: string;
};

export type Stage = AgentStage | GateStage;

export type Config = {
  version: 1;
  defaults: Defaults;
  tracker: { provider: 'auto' | 'gitlab' | 'github'; labels: { inProgress: string; done: string } };
  /** root: the absolute folder worktrees go in, from worktree.root (~ expanded) or <repo>-worktrees next to the repository. */
  worktree: { root: string; setup: string | null; teardown: string | null };
  branchPrefix: string;
  gates: Record<string, Gate>;
  start: string;
  stages: Record<string, Stage>;
  merge: { requiredGates: string[]; onGateFail: string | null; message: string };
  pullRequests: { enabled: boolean; replaces: string | null; ciTimeoutMs: number };
  resolveConflicts: { model: string; effort: string; mission: string; timeoutMs: number; maxVisits: number };
};
