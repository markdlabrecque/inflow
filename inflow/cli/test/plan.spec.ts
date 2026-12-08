// Plan checks that run before beads are touched: the plan's shape, and the ticket step the owner
// asked for (no beads unless every ticket with gaps was updated with permission). Integration tier:
// real git and files, the fake tracker; no bd, because a refused plan must never reach it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { planHash, renderPlan, toBead, type Plan } from '../src/plan/model.ts';
import { bdPath } from '../src/bd/install.ts';
import { BD_VERSION } from '../src/bd/pins.ts';
import { createTicket, droppedLines, readTickets, updateTicket } from '../src/plan/tickets.ts';
import { checkShape, checkTickets, dryRunPlan, lockedEdgeProblems, metaFor, planClash, writePlan, type PlanFile } from '../src/plan/write.ts';
import { FakeTracker } from '../src/tracker/fake.ts';
import { fakeTracker, makeRepo, tmp } from './helpers.ts';

const issues = {
  'group/app#1': { title: 'Register block types', description: 'Register the new blocks.' },
  'group/app#2': { title: 'Import data', description: 'Import rows.\nBlocked by: #1, #9' },
  'group/app#9': { title: 'Done already', description: 'x', state: 'closed' as const },
};

const bead = (key: string, extra: Partial<PlanFile['beads'][number]> = {}) => ({
  key,
  title: `Bead ${key}`,
  scope: 'scope',
  acceptance: 'acceptance',
  plan: 'plan',
  model: 'sonnet',
  model_reason: 'normal work',
  ...extra,
});

function setup() {
  const repo = makeRepo();
  const tracker = new FakeTracker(fakeTracker({ issues }));
  readTickets(repo, tracker, ['1', '2']);
  return { repo, tracker };
}

test('shape: required fields, models, unknown and self edges, reasons and cycles are all reported', () => {
  const problems = checkShape({
    title: '',
    beads: [
      bead('a', { model: 'gpt', deps: [{ key: 'b', reason: 'b first' }] }),
      bead('b', { scope: '', deps: [{ key: 'a', reason: '' }, { key: 'nope', reason: 'x' }, { key: 'b', reason: 'x' }] }),
    ],
  });
  const text = problems.join('\n');
  assert.match(text, /title is required/);
  assert.match(text, /model must be haiku, sonnet, opus, not "gpt"/);
  assert.match(text, /\(b\): scope is required/);
  assert.match(text, /b -> a: say why this edge exists/);
  assert.match(text, /no bead with key nope/);
  assert.match(text, /can't depend on itself/);
  assert.match(text, /dependency cycle: /);
  assert.deepEqual(checkShape({ title: 't', beads: [bead('a'), bead('b', { deps: [{ key: 'a', type: 'related', reason: 'same file' }] })] }), []);
});

test('tracker read resolves blocked-by links with their state', () => {
  const { repo, tracker } = setup();
  const r = readTickets(repo, tracker, ['2']);
  assert.deepEqual(
    r.tickets[0]!.blockedBy.map((d) => `${d.ref}:${d.state}`),
    ['#1:open', '#9:closed'],
  );
});

test('a refused ticket update stops the whole plan before any beads exist', () => {
  const { repo, tracker } = setup();
  const plan: PlanFile = {
    title: 'Blocks',
    tickets: [{ ref: '#1', update: 'refused', gaps: ['no acceptance criteria'] }, { ref: '#2', update: 'none', gaps: [] }],
    beads: [bead('reg', { ticket: '#1' }), bead('data', { ticket: '#2', deps: [{ key: 'reg', reason: 'rows need the types' }] })],
  };
  assert.throws(() => writePlan(repo, plan, { tracker }), (e: any) => e.kind === 'plan_refused' && /#1: permission refused/.test(e.message) && /run \/inflow:plan again/.test(e.message));
  assert.equal(existsSync(join(repo, '.beads')), false);
});

test('a ticket with gaps and update none is refused, and nothing is written', () => {
  const { repo, tracker } = setup();
  const plan: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'none', gaps: ['no acceptance criteria', 'scope unclear'] }], beads: [bead('a', { ticket: '#1' })] };
  assert.throws(() => writePlan(repo, plan, { tracker }), (e: any) => e.kind === 'plan_refused' && /#1 has gaps/.test(e.message) && /no acceptance criteria; scope unclear/.test(e.message) && /run \/inflow:plan again/.test(e.message));
  assert.equal(existsSync(join(repo, '.beads')), false);
});

test('updated with gaps passes the ticket check', () => {
  const { repo } = setup();
  const tracker = new FakeTracker(fakeTracker({ issues }));
  readTickets(repo, tracker, ['1']);
  updateTicket(repo, tracker, '1', 'Register the new blocks.\n\n## Acceptance\n- hero block');
  const plan: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'updated', gaps: ['no acceptance criteria'] }], beads: [bead('a', { ticket: '#1' })] };
  assert.deepEqual(checkTickets(repo, tracker, plan).problems, []);
});

test('created with gaps passes the ticket check', () => {
  const { repo, tracker } = setup();
  const made = createTicket(repo, tracker, 'New work', 'Describe it.');
  const plan: PlanFile = { title: 't', tickets: [{ ref: made.ref, update: 'created', gaps: ['no ticket existed'] }], beads: [bead('a', { ticket: made.ref })] };
  assert.deepEqual(checkTickets(repo, tracker, plan).problems, []);
});

test('a missing or malformed gaps list is refused', () => {
  const { repo, tracker } = setup();
  for (const gaps of [undefined, 'none', [''], [3]]) {
    const plan = { title: 't', tickets: [{ ref: '#1', update: 'none', gaps }], beads: [bead('a', { ticket: '#1' })] } as unknown as PlanFile;
    assert.throws(() => writePlan(repo, plan, { tracker }), /#1: gaps is required/);
  }
  assert.equal(existsSync(join(repo, '.beads')), false);
});

test('a failed update, or one claimed but never made through inflow, refuses too', () => {
  const { repo, tracker } = setup();
  const failed: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'failed', gaps: ['no acceptance criteria'] }], beads: [bead('a', { ticket: '#1' })] };
  assert.throws(() => writePlan(repo, failed, { tracker }), /#1: update failed/);
  const claimed: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'updated', gaps: ['no acceptance criteria'] }], beads: [bead('a', { ticket: '#1' })] };
  assert.throws(() => writePlan(repo, claimed, { tracker }), /no record of updating it/);
  assert.equal(existsSync(join(repo, '.beads')), false);
});

test('a ticket edited after it was read refuses the plan', () => {
  const { repo } = setup();
  const file = fakeTracker({ issues: { ...issues, 'group/app#1': { title: 'Register block types', description: 'Someone rewrote it.' } } });
  const plan: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'none', gaps: [] }], beads: [bead('a', { ticket: '#1' })] };
  assert.throws(() => writePlan(repo, plan, { tracker: new FakeTracker(file) }), /changed since it was read/);
});

test('a closed ticket, or a bead naming a ticket the plan does not list, is refused', () => {
  const { repo, tracker } = setup();
  readTickets(repo, tracker, ['9']);
  const plan: PlanFile = { title: 't', tickets: [{ ref: '#9', update: 'none', gaps: [] }], beads: [bead('a', { ticket: '#9' }), bead('b', { ticket: '#2' })] };
  assert.throws(() => writePlan(repo, plan, { tracker }), (e: any) => /group\/app#9 is closed/.test(e.message) && /names group\/app#2, which is not in the plan's tickets/.test(e.message));
});

test('tracker update keeps the author text, refuses concurrent edits, and reports a failed write', () => {
  const { repo } = setup();
  const file = fakeTracker({ issues });
  const tracker = new FakeTracker(file);
  readTickets(repo, tracker, ['1']);
  assert.throws(() => updateTicket(repo, tracker, '1', 'Something else entirely.'), (e: any) => e.kind === 'ticket_text_dropped');
  const r = updateTicket(repo, tracker, '1', 'Register the new blocks.\n\n## Acceptance\n- hero block');
  assert.equal(r.updated, true);

  const fails = new FakeTracker(fakeTracker({ issues, failWrites: 1 }));
  readTickets(repo, fails, ['2']);
  assert.throws(() => updateTicket(repo, fails, '2', 'Import rows.\nBlocked by: #1, #9\nMore.'), (e: any) => e.kind === 'ticket_update_failed');

  const moved = new FakeTracker(fakeTracker({ issues: { ...issues, 'group/app#2': { title: 'Import data', description: 'Edited by someone.' } } }));
  assert.throws(() => updateTicket(repo, moved, '2', 'Edited by someone.\nMore.'), (e: any) => e.kind === 'ticket_changed');
  writeFileSync(join(repo, 'unused'), '');
});

test('droppedLines ignores whitespace and blank lines', () => {
  assert.deepEqual(droppedLines('a\n\n  b  c\n', 'a\nb c\nnew'), []);
  assert.deepEqual(droppedLines('a\nb', 'a'), ['b']);
});

// Dry run: the same checks, nothing written, a plan to show.

const gitState = (repo: string) => {
  const exclude = join(repo, '.git', 'info', 'exclude');
  return { beads: existsSync(join(repo, '.beads')), exclude: existsSync(exclude) ? readFileSync(exclude, 'utf8') : null };
};

test('dry run of a new plan needs no database, shows the plan with keys for ids, and writes nothing', () => {
  const { repo, tracker } = setup();
  const before = gitState(repo);
  const plan: PlanFile = {
    title: 'Blocks',
    tickets: [{ ref: '#1', update: 'none', gaps: [] }],
    beads: [bead('reg', { ticket: '#1' }), bead('data', { deps: [{ key: 'reg', reason: 'rows need the types' }] })],
  };
  const r = dryRunPlan(repo, plan, { tracker });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.pendingUpdates, []);
  assert.match(r.text, /^Plan new: Blocks \(not approved\)/);
  assert.match(r.text, /1\. reg Bead reg \[open\]\n {3}model: sonnet, normal work\n {3}ticket: .*\n2\. data Bead data \[open\]/);
  assert.match(r.text, /after reg Bead reg: rows need the types/);
  assert.deepEqual(r.changes.added, ['reg', 'data']);
  assert.deepEqual(gitState(repo), before);
  assert.equal(before.beads, false);
});

test('dry run lists a ticket with gaps and no update as pending, where a write refuses it', () => {
  const { repo, tracker } = setup();
  const none: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'none', gaps: ['no acceptance criteria'] }], beads: [bead('a', { ticket: '#1' })] };
  const r = dryRunPlan(repo, none, { tracker });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.pendingUpdates, [{ ref: '#1', update: 'none', gaps: ['no acceptance criteria'] }]);
  assert.match(r.text, /Bead a/);
  const claimed: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'updated', gaps: ['no acceptance criteria'] }], beads: [bead('a', { ticket: '#1' })] };
  const c = dryRunPlan(repo, claimed, { tracker });
  assert.equal(c.ok, true);
  assert.deepEqual(c.pendingUpdates.map((x) => x.ref), ['#1']);
  assert.throws(() => writePlan(repo, none, { tracker }), /#1 has gaps/);
  assert.throws(() => writePlan(repo, claimed, { tracker }), /no record of updating it/);
  assert.equal(gitState(repo).beads, false);
});

test('dry run still reports refused, failed, changed and closed tickets, shape errors and cycles as problems', () => {
  const { repo, tracker } = setup();
  readTickets(repo, tracker, ['9']);
  const dry = (p: PlanFile, t = tracker) => dryRunPlan(repo, p, { tracker: t });
  for (const update of ['refused', 'failed'] as const) {
    const r = dry({ title: 't', tickets: [{ ref: '#1', update, gaps: ['x'] }], beads: [bead('a', { ticket: '#1' })] });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), update === 'refused' ? /permission refused/ : /update failed/);
    assert.equal(r.text, '');
  }
  const closed = dry({ title: 't', tickets: [{ ref: '#9', update: 'none', gaps: [] }], beads: [bead('a', { ticket: '#9' })] });
  assert.match(closed.problems.join('\n'), /group\/app#9 is closed/);
  const changed = dry(
    { title: 't', tickets: [{ ref: '#1', update: 'none', gaps: [] }], beads: [bead('a', { ticket: '#1' })] },
    new FakeTracker(fakeTracker({ issues: { ...issues, 'group/app#1': { title: 'x', description: 'Someone rewrote it.' } } })),
  );
  assert.match(changed.problems.join('\n'), /changed since it was read/);
  const shape = dry({ title: '', beads: [bead('a', { deps: [{ key: 'b', reason: 'x' }] }), bead('b', { deps: [{ key: 'a', reason: 'x' }] })] });
  assert.match(shape.problems.join('\n'), /title is required/);
  assert.match(shape.problems.join('\n'), /dependency cycle/);
  assert.equal(gitState(repo).beads, false);
});

test('dry run of a re-plan with no database is a problem, not a new database', () => {
  const { repo, tracker } = setup();
  const r = dryRunPlan(repo, { epic: 'x-1', title: 't', beads: [bead('a')] }, { tracker });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /no beads database yet/);
  assert.equal(gitState(repo).beads, false);
});

test('dry run reports a ticket rewritten since it was read, also when its update is only claimed', () => {
  const { repo } = setup();
  const rewritten = new FakeTracker(fakeTracker({ issues: { ...issues, 'group/app#1': { title: 'x', description: 'Someone rewrote it.' } } }));
  const claimed: PlanFile = { title: 't', tickets: [{ ref: '#1', update: 'updated', gaps: ['x'] }], beads: [bead('a', { ticket: '#1' })] };
  const r = dryRunPlan(repo, claimed, { tracker: rewritten });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /changed since it was read/);
});

test('plan files with no beads, or a null bead, give shape problems and not a crash', () => {
  const { repo, tracker } = setup();
  for (const p of [{ title: 't' }, { title: 't', beads: [null] }, { title: 't', beads: {} }, { title: 't', beads: [bead('a', { deps: [null] as any })] }, { title: 't', beads: [bead('a', { deps: {} as any })] }, { title: 't', tickets: [null], beads: [bead('a')] }, { title: 't', tickets: [{}], beads: [bead('a')] }, { title: 't', beads: [bead('a', { ticket: 12 as any })] }, { title: 't', tickets: [{ ref: '#1', update: 'none', gaps: [] }] }] as unknown as PlanFile[]) {
    const r = dryRunPlan(repo, p, { tracker });
    assert.equal(r.ok, false);
    assert.ok(r.problems.length > 0);
    assert.throws(() => writePlan(repo, p, { tracker }), (e: any) => e.kind === 'plan_refused');
  }
  assert.deepEqual(checkTickets(repo, tracker, { title: 't' } as unknown as PlanFile).problems, []);
});

test('dry run refuses a foreign database and a beads folder with no database, and touches neither', () => {
  const { repo, tracker } = setup();
  mkdirSync(join(repo, '.beads'));
  const plan: PlanFile = { title: 't', beads: [bead('a')] };
  const partial = dryRunPlan(repo, plan, { tracker });
  assert.equal(partial.ok, false);
  assert.match(partial.problems.join('\n'), /holds no beads database/);
  writeFileSync(join(repo, '.beads', 'metadata.json'), '{"dolt_mode":"server"}');
  assert.throws(() => dryRunPlan(repo, plan, { tracker }), (e: any) => e.kind === 'beads_foreign');
  assert.deepEqual(readdirSync(join(repo, '.beads')), ['metadata.json']);
});

test('a ticket already in another open plan is refused by planClash, and a plan may share its own', () => {
  const { tracker } = setup();
  const epic = (id: string, status: string) => ({ id, title: `Plan ${id}`, status, description: '', labels: ['inflow:plan'], metadata: {} });
  const child = { id: 'o-2', title: 'x', status: 'open', labels: ['inflow:bead'], metadata: { inflow: { key: 'a', ticket: 'group/app#1' } } };
  const bd: any = {
    json: (args: string[]) => (args[0] === 'list' && args.includes('--type') ? [epic('o-1', 'open'), epic('o-9', 'closed')] : args[0] === 'list' ? [child] : [{ ...epic(args[1]!, 'open'), issue_type: 'epic' }]),
  };
  const plan: PlanFile = { title: 't', beads: [bead('b', { ticket: '#1' })] };
  assert.match(planClash(bd, plan, null, tracker) ?? '', /group\/app#1 is already in plan o-1 \(Plan o-1\)/);
  assert.equal(planClash(bd, plan, { epic: { id: 'o-1' } } as any, tracker), null);
});

/** The bead titles of a rendered plan, in order. */
const titles = (text: string) => [...text.matchAll(/^\d+\. \S+ (.+) \[/gm)].map((x) => x[1]);

test('renderPlan lists blockers by plan position, whatever order beads returns them in', () => {
  const plan = (blockers: string[], order: Record<string, number>): Plan => ({
    epic: { id: 'e', title: 't', summary: '', status: 'open', approved: false, approvedHash: null, meta: {} },
    beads: ['ui', 'a', 'b'].map((key) =>
      toBead({ id: key, title: key, status: 'open', metadata: { inflow: { key, order: order[key] } }, dependencies: key === 'ui' ? blockers.map((id) => ({ depends_on_id: id, type: 'blocks' })) : [] }),
    ),
  });
  const show = (blockers: string[], order: Record<string, number>) => titles(renderPlan(plan(blockers, order)));
  for (const blockers of [['a', 'b'], ['b', 'a']]) {
    assert.deepEqual(show(blockers, { ui: 0, a: 1, b: 2 }), ['a', 'b', 'ui']);
    // Some beads kept from an older plan, so only part of the plan has positions.
    assert.deepEqual(show(blockers, { a: 1 }), ['b', 'a', 'ui']);
    assert.deepEqual(show(blockers, { ui: 0 }), ['a', 'b', 'ui']);
    assert.deepEqual(show(blockers, {}), [...blockers, 'ui'], 'an older plan renders as it did');
  }
});

test('dry run of a re-plan shows kept beads from an older plan in the order beads lists them', () => {
  const { repo, tracker } = setup();
  mkdirSync(join(repo, '.beads', 'embeddeddolt'), { recursive: true });
  writeFileSync(join(repo, '.beads', 'metadata.json'), '{"dolt_mode":"embedded"}');
  writeFileSync(join(repo, '.beads', '.local_version'), BD_VERSION);
  // A stand-in for bd that answers the three reads a dry run makes, and fails on anything else.
  const dataDir = tmp();
  const bin = bdPath(dataDir);
  mkdirSync(dirname(bin), { recursive: true });
  const epic = { id: 'p-0', title: 'Old', status: 'open', issue_type: 'epic', labels: ['inflow:plan'], metadata: {} };
  const kept = (key: string) => ({ id: `p-${key}`, title: key, status: 'closed', labels: ['inflow'], metadata: { inflow: { key } } });
  writeFileSync(join(dataDir, 'epics.json'), JSON.stringify([epic]));
  writeFileSync(join(dataDir, 'beads.json'), JSON.stringify([kept('two'), kept('left-out'), kept('one')]));
  writeFileSync(bin, `#!/bin/sh\ncase "$1 $2" in\n"show p-0"|"list --type") cat '${dataDir}/epics.json';;\n"list --parent") cat '${dataDir}/beads.json';;\n*) exit 1;;\nesac\n`, { mode: 0o755 });
  const r = dryRunPlan(repo, { epic: 'p-0', title: 't', beads: [bead('new'), bead('one'), bead('two')] }, { tracker, dataDir });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(titles(r.text), ['two', 'left-out', 'one', 'Bead new']);
});

test('a started or finished bead may not depend on a bead new in this write', () => {
  const ex = (key: string, status: string, deps: unknown[] = []) => ({ id: `id-${key}`, status, meta: { key, deps } }) as any;
  const existing = { epic: {}, beads: [ex('a', 'in_progress'), ex('b', 'closed'), ex('c', 'open')] } as any;
  const dep = (key: string, type = 'blocks') => ({ key, type, reason: 'r' });
  const file = (...beads: ReturnType<typeof bead>[]) => ({ title: 't', beads }) as PlanFile;
  const p = lockedEdgeProblems(file(bead('a', { deps: [dep('n')] }), bead('b', { deps: [dep('n', 'related')] }), bead('c'), bead('n')), existing);
  assert.equal(p.length, 2);
  assert.match(p[0]!, /a -> n: .*already started or finished.*kept as it is.*Remove the dependency or put the work in a new bead/);
  assert.match(p[1]!, /b -> n/);
  assert.deepEqual(lockedEdgeProblems(file(bead('a', { deps: [dep('b')] }), bead('b'), bead('c', { deps: [dep('n')] }), bead('n', { deps: [dep('a')] })), existing), []);
  assert.deepEqual(lockedEdgeProblems({ title: 't', beads: [null, { key: 'a' }] } as any, existing), []);
});

test('visual: screenshot and video are accepted, anything else is a problem', () => {
  const ok = checkShape({ title: 't', beads: [bead('a', { visual: 'screenshot' }), bead('b', { visual: 'video' }), bead('c')] });
  assert.deepEqual(ok, []);
  const bad = checkShape({ title: 't', beads: [bead('a', { visual: 'gif' })] }).join('\n');
  assert.match(bad, /\(a\): visual must be screenshot or video, not "gif"/);
  assert.match(checkShape({ title: 't', beads: [bead('a', { visual: null as any })] }).join('\n'), /visual must be/);
});

test('visual: a dry run reports an invalid value', () => {
  const { repo, tracker } = setup();
  const r = dryRunPlan(repo, { title: 't', beads: [bead('a', { visual: 'photo' })] }, { tracker });
  assert.match(r.problems.join('\n'), /visual must be screenshot or video, not "photo"/);
});

test('visual: a dry run shows it on the right beads', () => {
  const { repo, tracker } = setup();
  const r = dryRunPlan(repo, { title: 't', beads: [bead('a', { visual: 'screenshot' }), bead('b', { visual: 'video' }), bead('c')] }, { tracker });
  assert.deepEqual(r.problems, []);
  const sections = r.text.split(/(?=Bead [abc]\b)/).filter((x) => /^Bead [abc]\b/.test(x));
  assert.equal(sections.length, 3);
  assert.match(sections[0]!, /visual: needs a screenshot/);
  assert.match(sections[1]!, /visual: needs a video/);
  assert.doesNotMatch(sections[2]!, /visual/);
  assert.equal((r.text.match(/visual:/g) ?? []).length, 2);
});

test('visual: metadata written for a bead reads back through toBead', () => {
  const meta = (b: ReturnType<typeof bead>) => JSON.parse(JSON.stringify(metaFor(b as any, null, 0)));
  const read = (m: unknown) => toBead({ id: 'x', title: 't', status: 'open', labels: ['inflow'], metadata: m } as any).meta;
  assert.equal(read(meta(bead('a', { visual: 'video' }))).visual, 'video');
  assert.equal('visual' in meta(bead('a')).inflow, false);
  assert.equal('visual' in read(meta(bead('a'))), false);
});

const visualPlan = (visual?: string): Plan => ({
  epic: { id: 'e', title: 'P', summary: '', status: 'open', approved: false, approvedHash: null, meta: {} },
  beads: [
    toBead({
      id: 'x-1', title: 'T', status: 'open', description: 's', acceptance_criteria: 'a', design: 'p', external_ref: '', labels: [],
      metadata: { inflow: { key: 'a', model: 'sonnet', model_reason: 'r', files: ['f.ts'], deps: [], ticket: null, order: 0, ...(visual ? { visual } : {}) } },
    }),
  ],
});

test('visual: read from metadata only when valid, shown in the plan text', () => {
  assert.equal(visualPlan('video').beads[0]!.meta.visual, 'video');
  assert.equal('visual' in visualPlan('gif').beads[0]!.meta, false);
  assert.equal('visual' in visualPlan().beads[0]!.meta, false);
  assert.match(renderPlan(visualPlan('screenshot')), /^ {3}visual: needs a screenshot$/m);
  assert.match(renderPlan(visualPlan('video')), /^ {3}visual: needs a video$/m);
  assert.doesNotMatch(renderPlan(visualPlan()), /visual/);
});

test('visual: changes the plan hash, and a plan without it keeps the hash it had before', () => {
  assert.equal(planHash(visualPlan()), '6e004edf271f85539980a6285f042835f055890f9e813a09d224d7aed59da561');
  assert.notEqual(planHash(visualPlan('screenshot')), planHash(visualPlan()));
  assert.notEqual(planHash(visualPlan('screenshot')), planHash(visualPlan('video')));
});
