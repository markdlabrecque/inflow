import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseDuration } from './duration.ts';
import { InflowError } from './errors.ts';
import { templateVars } from './template.ts';

export type { AgentStage, Config, Defaults, Gate, GateStage, Stage } from './config-types.ts';
import type { Config, Defaults, Gate, Stage } from './config-types.ts';

export type Problem = { path: string; message: string };
export type ValidationResult = { config: Config | null; errors: Problem[]; warnings: Problem[] };

export const CONFIG_PATH = join('.claude', 'inflow.yaml');

export const RESERVED_STAGES = ['merge', 'resolve_conflicts', 'escalate', 'blocked', 'dropped', 'merged'];
/** Targets a stage may route to besides its own stages. */
export const BUILTIN_TARGETS = ['merge', 'escalate', 'blocked'];
export const MODELS = ['haiku', 'sonnet', 'opus', 'inherit'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MISSION_VARS = [
  'bead.id',
  'bead.title',
  'bead.url',
  'bead_file',
  'handoff_dir',
  'branch',
  'worktree',
  'integration_branch',
  'visit',
  'last_failure',
];
export const MESSAGE_VARS = ['bead.id', 'bead.title', 'bead.url', 'branch', 'integration_branch'];

export const DEFAULT_MERGE_MESSAGE = 'Merge {{bead.id}}: {{bead.title}}';
export const DEFAULT_LABELS = { inProgress: 'inflow::in-progress', done: 'inflow::done' };
/** The stage whose model a bead may choose. */
export const IMPLEMENT_STAGE = 'implement';
/** A stage name held back for the pull request step while pull_requests is enabled. */
export const PULL_REQUEST_STAGE = 'pull_request';
export const DEFAULT_RESOLVE_MISSION = [
  'The branch {{branch}} has merge conflicts with {{integration_branch}}.',
  'Resolve every conflict in {{worktree}} so that both sides keep their intent, then commit the merge.',
  'Do not start a new merge or rebase, and do not switch branches.',
].join('\n');

const NAME = /^[a-z][a-z0-9_-]*$/;
const OUTCOME = /^[a-z][a-z0-9_]*$/;

const TOP_KEYS = [
  'version',
  'defaults',
  'tracker',
  'worktree',
  'branch_prefix',
  'gates',
  'start',
  'stages',
  'merge',
  'resolve_conflicts',
  'pull_requests',
];
const AGENT_KEYS = ['mission', 'model', 'effort', 'tools', 'timeout', 'max_visits', 'on_exhausted', 'next', 'outcomes'];
const GATE_STAGE_KEYS = ['gates', 'outcomes', 'max_visits', 'on_exhausted', 'timeout'];

type Obj = Record<string, unknown>;

class Collector {
  errors: Problem[] = [];
  warnings: Problem[] = [];
  err(path: string, message: string) {
    this.errors.push({ path, message });
  }
  warn(path: string, message: string) {
    this.warnings.push({ path, message });
  }
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const join2 = (a: string, b: string) => (a ? `${a}.${b}` : b);

function obj(c: Collector, path: string, v: unknown, required = false): Obj {
  if (v === undefined || v === null) {
    if (required) c.err(path, 'is required');
    return {};
  }
  if (!isObj(v)) {
    c.err(path, 'must be a mapping');
    return {};
  }
  return v;
}

function keys(c: Collector, path: string, o: Obj, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) c.err(join2(path, k), 'unknown key');
}

function str(c: Collector, path: string, v: unknown, required = false): string | undefined {
  if (v === undefined || v === null) {
    if (required) c.err(path, 'is required');
    return undefined;
  }
  if (typeof v !== 'string' || v.trim() === '') {
    c.err(path, 'must be a non-empty string');
    return undefined;
  }
  return v;
}

function posInt(c: Collector, path: string, v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    c.err(path, 'must be a whole number of at least 1');
    return undefined;
  }
  return v;
}

function model(c: Collector, path: string, v: unknown): string | undefined {
  const s = str(c, path, v);
  if (s === undefined) return undefined;
  if (!MODELS.includes(s) && !/^claude-[a-z0-9.-]+$/.test(s)) {
    c.err(path, `must be one of ${MODELS.join(', ')} or a full model ID such as claude-sonnet-5-5`);
    return undefined;
  }
  return s;
}

function effort(c: Collector, path: string, v: unknown): string | undefined {
  const s = str(c, path, v);
  if (s === undefined) return undefined;
  if (!EFFORTS.includes(s)) {
    c.err(path, `must be one of ${EFFORTS.join(', ')}`);
    return undefined;
  }
  return s;
}

function duration(c: Collector, path: string, v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const ms = parseDuration(v);
  if (ms === null) {
    c.err(path, 'must be a duration such as 90s, 30m or 2h');
    return undefined;
  }
  return ms;
}

function strList(c: Collector, path: string, v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim() === '')) {
    c.err(path, 'must be a list of non-empty strings');
    return undefined;
  }
  return v as string[];
}

function checkTemplate(c: Collector, path: string, template: string, allowed: string[]) {
  for (const name of templateVars(template)) {
    if (!allowed.includes(name)) c.err(path, `unknown template variable {{${name}}}`);
  }
}

/** Where a workflow file is read: the repository relative paths in it start from, and the home folder ~ stands for. */
export type ConfigBase = { repo: string; home: string };

/** The folder worktrees go in when worktree.root is not set: <name>-worktrees next to the repository. */
export const defaultWorktreeRoot = (repo: string) => join(dirname(resolve(repo)), `${basename(resolve(repo))}-worktrees`);

/**
 * worktree.root as an absolute path, or null when it names another user's home (~name).
 * ~ and ~/... start from the home folder, a relative path from the repository, and an absolute path is kept.
 */
export function resolveWorktreeRoot(setting: string | undefined, base: ConfigBase): string | null {
  if (setting === undefined) return defaultWorktreeRoot(base.repo);
  if (setting === '~' || setting.startsWith('~/')) return resolve(base.home, `.${setting.slice(1)}`);
  if (setting.startsWith('~')) return null;
  return isAbsolute(setting) ? resolve(setting) : resolve(base.repo, setting);
}

/** Validate a parsed workflow file and fill in every default. `base` resolves worktree.root to an absolute path. */
export function validateConfig(raw: unknown, base: ConfigBase): ValidationResult {
  const c = new Collector();
  if (!isObj(raw)) {
    c.err('(root)', 'the file must be a YAML mapping');
    return { config: null, errors: c.errors, warnings: c.warnings };
  }
  keys(c, '', raw, TOP_KEYS);
  if (raw.version !== 1) c.err('version', 'must be 1');

  // defaults
  const d = obj(c, 'defaults', raw.defaults);
  keys(c, 'defaults', d, ['model', 'effort', 'max_parallel', 'stage_timeout', 'max_visits']);
  const defaults: Defaults = {
    model: model(c, 'defaults.model', d.model) ?? 'sonnet',
    effort: effort(c, 'defaults.effort', d.effort) ?? 'medium',
    maxParallel: posInt(c, 'defaults.max_parallel', d.max_parallel) ?? 3,
    stageTimeoutMs: duration(c, 'defaults.stage_timeout', d.stage_timeout) ?? 30 * 60_000,
    maxVisits: posInt(c, 'defaults.max_visits', d.max_visits) ?? 5,
  };

  // tracker
  // Optional: a plan with no tickets never touches a tracker.
  const t = obj(c, 'tracker', raw.tracker);
  keys(c, 'tracker', t, ['provider', 'labels']);
  const provider = t.provider ?? 'auto';
  if (provider !== 'auto' && provider !== 'gitlab' && provider !== 'github') {
    c.err('tracker.provider', 'must be auto, gitlab or github');
  }
  const l = obj(c, 'tracker.labels', t.labels);
  keys(c, 'tracker.labels', l, ['in_progress', 'done']);
  const inProgress = str(c, 'tracker.labels.in_progress', l.in_progress) ?? DEFAULT_LABELS.inProgress;
  const done = str(c, 'tracker.labels.done', l.done) ?? DEFAULT_LABELS.done;
  if (inProgress && inProgress === done) c.err('tracker.labels', 'in_progress and done must be different labels');

  // worktree
  const w = obj(c, 'worktree', raw.worktree);
  keys(c, 'worktree', w, ['root', 'setup', 'teardown']);
  let root = resolveWorktreeRoot(str(c, 'worktree.root', w.root), base);
  if (root === null) {
    c.err('worktree.root', 'only ~ and ~/ stand for a home folder; write the full path for another user\'s');
    root = defaultWorktreeRoot(base.repo);
  } else if (root === resolve(base.repo)) {
    c.err('worktree.root', 'must not be the repository itself');
  }
  const worktree = {
    root,
    setup: str(c, 'worktree.setup', w.setup) ?? null,
    teardown: str(c, 'worktree.teardown', w.teardown) ?? null,
  };

  // branch prefix
  let branchPrefix = str(c, 'branch_prefix', raw.branch_prefix) ?? 'inflow';
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(branchPrefix) || branchPrefix.includes('..')) {
    c.err('branch_prefix', 'must be a valid branch name segment such as inflow or team/inflow');
    branchPrefix = 'inflow';
  }

  // gates
  const gates: Record<string, Gate> = {};
  const g = obj(c, 'gates', raw.gates);
  for (const [name, def] of Object.entries(g)) {
    const path = `gates.${name}`;
    if (!NAME.test(name)) c.err(path, 'gate names must be lowercase letters, digits, "-" or "_"');
    if (typeof def === 'string') {
      if (def.trim() === '') c.err(path, 'must be a non-empty command');
      gates[name] = { name, run: def, timeoutMs: defaults.stageTimeoutMs };
    } else if (isObj(def)) {
      keys(c, path, def, ['run', 'timeout']);
      gates[name] = {
        name,
        run: str(c, `${path}.run`, def.run, true) ?? '',
        timeoutMs: duration(c, `${path}.timeout`, def.timeout) ?? defaults.stageTimeoutMs,
      };
    } else {
      c.err(path, 'must be a command string or { run, timeout }');
    }
  }
  const gateNames = Object.keys(gates);

  // stages
  const stages: Record<string, Stage> = {};
  const s = obj(c, 'stages', raw.stages, true);
  if (isObj(raw.stages) && Object.keys(s).length === 0) c.err('stages', 'must define at least one stage');
  for (const [name, def] of Object.entries(s)) {
    const path = `stages.${name}`;
    if (RESERVED_STAGES.includes(name)) {
      c.err(path, `"${name}" is reserved; built-in names are ${RESERVED_STAGES.join(', ')}`);
      continue;
    }
    if (!NAME.test(name)) c.err(path, 'stage names must start with a lowercase letter and use a-z, 0-9, "-" or "_"');
    if (!isObj(def)) {
      c.err(path, 'must be a mapping');
      continue;
    }
    const common = {
      name,
      timeoutMs: duration(c, `${path}.timeout`, def.timeout) ?? defaults.stageTimeoutMs,
      maxVisits: posInt(c, `${path}.max_visits`, def.max_visits) ?? defaults.maxVisits,
      onExhausted: str(c, `${path}.on_exhausted`, def.on_exhausted) ?? 'escalate',
    };
    if ('gates' in def) {
      keys(c, path, def, GATE_STAGE_KEYS);
      const list = strList(c, `${path}.gates`, def.gates) ?? [];
      if (Array.isArray(def.gates) && list.length === 0) c.err(`${path}.gates`, 'must list at least one gate');
      for (const gate of list) if (!gates[gate]) c.err(`${path}.gates`, `unknown gate "${gate}"`);
      const o = obj(c, `${path}.outcomes`, def.outcomes, true);
      const outcomeKeys = Object.keys(o).sort();
      if (isObj(def.outcomes) && outcomeKeys.join(',') !== 'fail,pass') {
        c.err(`${path}.outcomes`, 'a gate stage must have exactly the outcomes pass and fail');
      }
      stages[name] = {
        kind: 'gate',
        ...common,
        gates: list,
        outcomes: {
          pass: str(c, `${path}.outcomes.pass`, o.pass, isObj(def.outcomes)) ?? '',
          fail: str(c, `${path}.outcomes.fail`, o.fail, isObj(def.outcomes)) ?? '',
        },
      };
    } else {
      keys(c, path, def, AGENT_KEYS);
      const mission = str(c, `${path}.mission`, def.mission, true) ?? '';
      if (mission) checkTemplate(c, `${path}.mission`, mission, MISSION_VARS);
      const hasNext = def.next !== undefined && def.next !== null;
      const hasOutcomes = def.outcomes !== undefined && def.outcomes !== null;
      if (hasNext === hasOutcomes) c.err(path, 'needs exactly one of next or outcomes');
      let outcomes: Record<string, string> | null = null;
      if (hasOutcomes) {
        const o = obj(c, `${path}.outcomes`, def.outcomes);
        if (isObj(def.outcomes) && Object.keys(o).length === 0) c.err(`${path}.outcomes`, 'must define at least one outcome');
        outcomes = {};
        for (const [outcome, target] of Object.entries(o)) {
          const opath = `${path}.outcomes.${outcome}`;
          if (outcome === 'escalate') c.err(opath, 'escalate is built in for every agent stage and cannot be declared');
          else if (!OUTCOME.test(outcome)) c.err(opath, 'outcome names must use a-z, 0-9 or "_" and start with a letter');
          const tgt = str(c, opath, target, true);
          if (tgt) outcomes[outcome] = tgt;
        }
      }
      stages[name] = {
        kind: 'agent',
        ...common,
        mission,
        model: model(c, `${path}.model`, def.model) ?? defaults.model,
        modelSet: def.model !== undefined && def.model !== null,
        effort: effort(c, `${path}.effort`, def.effort) ?? defaults.effort,
        tools: strList(c, `${path}.tools`, def.tools) ?? null,
        next: hasNext ? (str(c, `${path}.next`, def.next) ?? null) : null,
        outcomes,
      };
    }
  }
  const stageNames = Object.keys(stages);
  if (stageNames.length && stages[IMPLEMENT_STAGE]?.kind !== 'agent') {
    c.warn('stages', `there is no agent stage named "${IMPLEMENT_STAGE}", so the model each bead names won't be used`);
  }

  // start
  const start = str(c, 'start', raw.start, true) ?? '';
  if (start && !stages[start] && !RESERVED_STAGES.includes(start)) c.err('start', `unknown stage "${start}"`);
  else if (start && RESERVED_STAGES.includes(start)) c.err('start', 'must be one of your own stages');

  // merge
  const m = obj(c, 'merge', raw.merge);
  keys(c, 'merge', m, ['required_gates', 'on_gate_fail', 'message']);
  const requiredGates = strList(c, 'merge.required_gates', m.required_gates) ?? gateNames;
  for (const gate of requiredGates) if (!gates[gate]) c.err('merge.required_gates', `unknown gate "${gate}"`);
  const onGateFail = str(c, 'merge.on_gate_fail', m.on_gate_fail) ?? null;
  if (onGateFail && !stages[onGateFail]) c.err('merge.on_gate_fail', `must name one of your stages, not "${onGateFail}"`);
  if (!onGateFail && requiredGates.length > 0) {
    c.err('merge.on_gate_fail', 'is required when any gate must pass before merging');
  }
  const message = str(c, 'merge.message', m.message) ?? DEFAULT_MERGE_MESSAGE;
  checkTemplate(c, 'merge.message', message, MESSAGE_VARS);

  // resolve_conflicts
  const r = obj(c, 'resolve_conflicts', raw.resolve_conflicts);
  keys(c, 'resolve_conflicts', r, ['model', 'effort', 'mission', 'timeout', 'max_visits']);
  const resolveMission = str(c, 'resolve_conflicts.mission', r.mission) ?? DEFAULT_RESOLVE_MISSION;
  checkTemplate(c, 'resolve_conflicts.mission', resolveMission, MISSION_VARS);
  const resolveConflicts = {
    model: model(c, 'resolve_conflicts.model', r.model) ?? 'sonnet',
    effort: effort(c, 'resolve_conflicts.effort', r.effort) ?? 'high',
    mission: resolveMission,
    timeoutMs: duration(c, 'resolve_conflicts.timeout', r.timeout) ?? defaults.stageTimeoutMs,
    maxVisits: posInt(c, 'resolve_conflicts.max_visits', r.max_visits) ?? defaults.maxVisits,
  };

  // pull_requests
  const pr = obj(c, 'pull_requests', raw.pull_requests);
  keys(c, 'pull_requests', pr, ['enabled', 'replaces', 'ci_timeout']);
  let prEnabled = false;
  if (pr.enabled !== undefined && pr.enabled !== null) {
    if (typeof pr.enabled !== 'boolean') c.err('pull_requests.enabled', 'must be true or false');
    else prEnabled = pr.enabled;
  }
  let prReplaces = str(c, 'pull_requests.replaces', pr.replaces) ?? null;
  if (prReplaces !== null) {
    if (stages[prReplaces]?.kind !== 'agent') {
      c.err('pull_requests.replaces', `must name one of your agent stages, not "${prReplaces}"`);
    } else if (prReplaces === start || prReplaces === IMPLEMENT_STAGE) {
      c.err('pull_requests.replaces', `cannot be the start stage or "${IMPLEMENT_STAGE}"`);
    }
  } else if (pr.replaces === undefined && stages.review?.kind === 'agent' && start !== 'review') {
    prReplaces = 'review';
  }
  if (prEnabled && stages[PULL_REQUEST_STAGE]) {
    c.err(`stages.${PULL_REQUEST_STAGE}`, `"${PULL_REQUEST_STAGE}" is reserved while pull_requests is enabled`);
  }
  const pullRequests = {
    enabled: prEnabled,
    replaces: prReplaces,
    ciTimeoutMs: duration(c, 'pull_requests.ci_timeout', pr.ci_timeout) ?? 30 * 60_000,
  };

  // routing targets
  const validTarget = (target: string) => stageNames.includes(target) || BUILTIN_TARGETS.includes(target);
  const targetsOf = (stage: Stage): string[] => {
    const out = [stage.onExhausted];
    if (stage.kind === 'gate') out.push(stage.outcomes.pass, stage.outcomes.fail);
    else {
      if (stage.next) out.push(stage.next);
      if (stage.outcomes) out.push(...Object.values(stage.outcomes));
    }
    return out.filter((x) => x !== '');
  };
  for (const stage of Object.values(stages)) {
    const path = `stages.${stage.name}`;
    if (!validTarget(stage.onExhausted)) c.err(`${path}.on_exhausted`, `unknown target "${stage.onExhausted}"`);
    if (stage.kind === 'gate') {
      for (const k of ['pass', 'fail'] as const) {
        const tgt = stage.outcomes[k];
        if (tgt && !validTarget(tgt)) c.err(`${path}.outcomes.${k}`, `unknown target "${tgt}"`);
      }
    } else {
      if (stage.next && !validTarget(stage.next)) c.err(`${path}.next`, `unknown target "${stage.next}"`);
      for (const [outcome, tgt] of Object.entries(stage.outcomes ?? {})) {
        if (!validTarget(tgt)) c.err(`${path}.outcomes.${outcome}`, `unknown target "${tgt}"`);
      }
    }
  }

  // every stage must be able to reach merge
  const canMerge = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const stage of Object.values(stages)) {
      if (canMerge.has(stage.name)) continue;
      if (targetsOf(stage).some((tgt) => tgt === 'merge' || canMerge.has(tgt))) {
        canMerge.add(stage.name);
        grew = true;
      }
    }
  }
  for (const name of stageNames) {
    if (!canMerge.has(name)) c.err(`stages.${name}`, 'no route from this stage leads to merge');
  }

  // stages nothing routes to
  const seen = new Set<string>();
  const queue = [start, onGateFail].filter((x): x is string => !!x && !!stages[x]);
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const tgt of targetsOf(stages[name]!)) if (stages[tgt]) queue.push(tgt);
  }
  for (const name of stageNames) {
    if (!seen.has(name)) c.warn(`stages.${name}`, 'no route reaches this stage');
  }

  const config: Config = {
    version: 1,
    defaults,
    tracker: { provider: provider as Config['tracker']['provider'], labels: { inProgress, done } },
    worktree,
    branchPrefix,
    gates,
    start,
    stages,
    merge: { requiredGates, onGateFail, message },
    pullRequests,
    resolveConflicts,
  };
  return { config: c.errors.length ? null : config, errors: c.errors, warnings: c.warnings };
}

/** Read and validate <repo>/.claude/inflow.yaml. Throws only when the file is missing or isn't YAML. */
export function loadConfig(repo: string): ValidationResult {
  const file = join(repo, CONFIG_PATH);
  if (!existsSync(file)) throw new InflowError('config_missing', `no workflow file at ${file}`);
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new InflowError('config_parse', `${CONFIG_PATH} is not valid YAML: ${(e as Error).message}`);
  }
  return validateConfig(raw, { repo, home: homedir() });
}

/** Like loadConfig, but throws when the file has any validation error. */
export function requireConfig(repo: string): Config {
  const result = loadConfig(repo);
  if (!result.config) {
    throw new InflowError('config_invalid', `${CONFIG_PATH} has ${result.errors.length} problem(s); run inflow check`, result.errors);
  }
  return result.config;
}
