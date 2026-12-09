// A bead with a worktree, a bare origin, and scripted stand-ins for gh and no-mistakes.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireConfig } from '../src/config.ts';
import { readPrRecord } from '../src/pr/record.ts';
import { startTicket } from '../src/worktree.ts';
import { commitFile, makeRepoWithOrigin, sh, tmp } from './helpers.ts';

export const RUN = 'r1';
export const BEAD = 'app-1';
export const BRANCH = `inflow/${RUN}/${BEAD}`;
export const PR_URL = 'https://github.com/owner/app/pull/7';

export type Scene = {
  /** What "axi status" prints. */
  status: string;
  /** What "gh pr list" prints. */
  prs: object[];
};

export type RunFields = { id?: string; status?: string; head?: string; pr?: string; awaiting?: string; outcome?: string; steps?: Record<string, string>; extra?: string };

const STEPS = ['intent', 'rebase', 'review', 'test', 'document', 'lint', 'push', 'pr', 'ci'];

/** How a run's status reads once it ended with an outcome. */
const ENDED_AS: Record<string, string> = { 'handed-off': 'handed_off', 'checks-passed': 'checks_passed', failed: 'failed', cancelled: 'cancelled' };

/** Like the real "axi status", only an ended run has an outcome, unless a test asks for something else. */
export function statusText(f: RunFields | null, other = ''): string {
  if (!f) return `${other}help[1]:\n  Run no-mistakes axi run\n`;
  const steps = STEPS.map((s) => `    ${s},${f.steps?.[s] ?? 'completed'},0,10`);
  return [
    'run:',
    `  id: "${f.id ?? 'nm-1'}"`,
    `  branch: ${BRANCH}`,
    `  status: ${f.status ?? (f.outcome ? (ENDED_AS[f.outcome] ?? 'completed') : 'running')}`,
    `  head_sha: ${f.head ?? 'null'}`,
    ...(f.pr === '' ? [] : [`  pr: "${f.pr ?? PR_URL}"`]),
    ...(f.awaiting ? [`  awaiting_agent: ${f.awaiting}`] : []),
    '  steps[9]{step,status,findings,duration_ms}:',
    ...steps,
    ...(f.outcome ? [`outcome: ${f.outcome}`] : []),
    ...(f.extra ? [f.extra] : []),
    '',
  ].join('\n') + other;
}

export const pr = (headRefOid: string, more: object = {}) => ({
  number: 7,
  url: PR_URL,
  state: 'OPEN',
  headRefOid,
  mergeable: 'MERGEABLE',
  isCrossRepository: false,
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  ...more,
});

export async function setup() {
  const { repo, bare } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  const cfg = requireConfig(repo);
  const started = await startTicket({ repo, cfg, runId: RUN, ticket: BEAD, integrationBranch: 'main' });
  const worktree = started.worktree;
  const dir = join(repo, '.claude', 'inflow-runs', RUN, BEAD);
  const bead = { id: BEAD, title: 'Add a page', scope: 'In: a page. Fixes #12.', acceptance: '- It shows.', ticketUrl: 'https://github.com/owner/app/issues/12', meta: { visual: 'screenshot' } };
  writeFileSync(join(dir, 'bead.json'), JSON.stringify(bead));
  const head = commitFile(worktree, 'page.txt', 'one\n');
  const bin = tmp('inflow-pr-bin-');

  writeFileSync(
    join(bin, 'no-mistakes'),
    `#!/bin/sh
echo "$*" >> "${bin}/nm.log"
case "$2" in
  status)
    if [ -f "${bin}/handed" ]; then cat "${bin}/after-handoff"
    elif [ -f "${bin}/live" ]; then
      n=$(cat "${bin}/n"); [ -f "${bin}/after-$((n + 1))" ] && n=$((n + 1)); echo $n > "${bin}/n"
      cat "${bin}/after-$n"
    else cat "${bin}/before"; fi ;;
  run) if [ -f "${bin}/refuse" ]; then cat "${bin}/refuse" >&2; exit 1; fi; git push -q --force origin HEAD:refs/heads/${BRANCH}; [ -f "${bin}/handed" ] && [ -d "${bin}/next" ] && rm -f "${bin}"/after-* "${bin}"/rounds* && cp "${bin}"/next/* "${bin}" && echo 0 > "${bin}/n"
    rm -f "${bin}/handed"; touch "${bin}/live" ;;
  handoff)
    if [ -s "${bin}/refuse-handoff" ]; then sed -i.bak 1d "${bin}/refuse-handoff"; echo "CI checks are not green" >&2; exit 1; fi
    [ -f "${bin}/after-handoff" ] || { echo "requires an open PR with checks-passed" >&2; exit 1; }; touch "${bin}/handed" ;;
  abort) touch "${bin}/live" ;;
  rounds) if [ -f "${bin}/rounds-$4" ]; then cat "${bin}/rounds-$4"; elif [ -f "${bin}/rounds" ]; then cat "${bin}/rounds"; else echo '{"rounds":null}'; fi ;;
  sync) [ -f "${bin}/sync" ] || { echo blocked_diverged >&2; exit 1; }; . "${bin}/sync" ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
echo "$*" >> "${bin}/gh.log"
if [ "$1 $4 $5" = "api -X DELETE" ]; then exec git -C "${bare}" update-ref -d "refs/\${6#repos/owner/app/git/refs/}"; fi
if [ "$1" = api ]; then exec node "${bin}/api.cjs" "$@"; fi
if [ "$1 $2" = "pr close" ] && [ ! -f "${bin}/refuse-close" ]; then exit 0; fi
[ "$1 $2" = "pr list" ] || { echo "gh stand-in refuses $*" >&2; exit 1; }
if [ -f "${bin}/handed" ]; then cat "${bin}/prs-handoff"; elif [ -f "${bin}/live" ]; then cat "${bin}/prs-$(cat "${bin}/n")"; else cat "${bin}/prs-before"; fi
`,
    { mode: 0o755 },
  );
  // "gh api" for the pull request's description and comments, kept in files: description.txt, comments.json, api.log.
  writeFileSync(
    join(bin, 'api.cjs'),
    `const fs = require('fs');
const [, , , , , ...rest] = process.argv;
const d = ${JSON.stringify(bin)};
let method = 'GET';
if (rest[0] === '-X') { method = rest[1]; rest.splice(0, 2); }
const path = rest.shift();
const fields = {};
for (let i = 0; i < rest.length; i += 2) { const [k, ...v] = rest[i + 1].split('='); fields[k] = v.join('='); }
fs.appendFileSync(d + '/api.log', method + ' ' + path + '\\n');
if (fs.existsSync(d + '/api-fails')) { console.error('HTTP 500'); process.exit(1); }
const file = d + '/comments.json';
const comments = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const save = () => fs.writeFileSync(file, JSON.stringify(comments));
let m;
if (method === 'GET' && /pulls\\/7$/.test(path)) console.log(JSON.stringify({ body: fs.existsSync(d + '/description.txt') ? fs.readFileSync(d + '/description.txt', 'utf8') : '' }));
else if (method === 'GET' && /issues\\/7\\/comments/.test(path)) console.log(/page=1$/.test(path) ? JSON.stringify(comments) : '[]');
else if (method === 'POST' && /issues\\/7\\/comments$/.test(path)) { const c = { id: comments.length + 100, body: fields.body }; comments.push(c); save(); console.log(JSON.stringify(c)); }
else if (method === 'PATCH' && (m = /issues\\/comments\\/(\\d+)$/.exec(path))) { const c = comments.find((x) => x.id === Number(m[1])); c.body = fields.body; save(); console.log(JSON.stringify(c)); }
else { console.error('gh api stand-in refuses ' + method + ' ' + path); process.exit(1); }
`,
  );
  process.env.PATH = `${bin}:${process.env.PATH}`;

  /**
   * before is what both programs show until "axi run" (or "axi abort") is called. Each later "axi status" moves to the
   * next scene of after, staying on the last one, until "axi handoff" moves both to handoff. That refuses refuseHandoffs
   * times, and always without a handoff scene. next holds the scenes after an "axi run" on a handed-off run. onSync is shell run by "axi sync", which otherwise refuses.
   */
  const script = (opts: { before?: Scene; after?: Scene[]; rounds?: object; onSync?: string; refuse?: string; handoff?: Scene; refuseHandoffs?: number; next?: { after: Scene[]; handoff: Scene } }) => {
    const before = opts.before ?? { status: statusText(null), prs: [] };
    writeFileSync(join(bin, 'before'), before.status);
    writeFileSync(join(bin, 'prs-before'), JSON.stringify(before.prs));
    writeFileSync(join(bin, 'n'), '0');
    const write = (dir: string, name: string | number, s: Scene) => {
      writeFileSync(join(dir, `after-${name}`), s.status);
      writeFileSync(join(dir, `prs-${name}`), JSON.stringify(s.prs));
    };
    const all = (dir: string, o: { after?: Scene[]; handoff?: Scene }) => {
      (o.after ?? []).forEach((s, i) => write(dir, i + 1, s));
      if (o.handoff) write(dir, 'handoff', o.handoff);
    };
    all(bin, opts);
    if (opts.next) {
      mkdirSync(join(bin, 'next'), { recursive: true });
      all(join(bin, 'next'), opts.next);
    }
    if (opts.refuseHandoffs) writeFileSync(join(bin, 'refuse-handoff'), 'x\n'.repeat(opts.refuseHandoffs));
    if (opts.rounds) writeFileSync(join(bin, 'rounds'), JSON.stringify(opts.rounds));
    if (opts.onSync) writeFileSync(join(bin, 'sync'), opts.onSync);
    if (opts.refuse) writeFileSync(join(bin, 'refuse'), opts.refuse);
  };
  script({});

  let mainMoves = 0;
  /** Push a commit to the bead branch from another clone, the way no-mistakes does. rebase: on a moved main. */
  const push = (opts: { rebase?: boolean; file?: string } = {}) => {
    const { clone, sha } = rewrite(opts);
    sh(clone, 'push', '-q', '--force', 'origin', `work:refs/heads/${BRANCH}`);
    return sha;
  };

  /** The same commit on the clone's work branch, not pushed. */
  const rewrite = (opts: { rebase?: boolean; file?: string } = {}) => {
    const clone = tmp('inflow-clone-');
    sh(clone, 'clone', '-q', bare, '.');
    sh(clone, 'fetch', '-q', worktree, 'HEAD');
    sh(clone, 'checkout', '-q', '-b', 'work', 'FETCH_HEAD');
    if (opts.rebase) {
      sh(clone, 'checkout', '-q', 'main');
      commitFile(clone, `main-${++mainMoves}.txt`, 'moved\n'); // A new name each time, so the rebase is never a no-op.
      sh(clone, 'checkout', '-q', 'work');
      sh(clone, 'rebase', '-q', 'main');
    }
    const sha = commitFile(clone, opts.file ?? 'fix.txt', 'fixed\n');
    return { clone, sha };
  };

  /**
   * The pull request is on an older commit than the worktree, and run nm-2 rebased the worktree's commits without
   * pushing them. Stopping it offers recovery, and "axi sync --recover" moves the worktree to the rebased commits.
   */
  const unpushedRun = (opts: { unseen?: boolean; from?: string } = {}) => {
    if (!opts.from) sh(worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
    const submitted = commitFile(worktree, opts.from ? 'third.txt' : 'second.txt', 'agent work\n');
    const { clone, sha: rebased } = rewrite({ rebase: true, file: opts.from ? 'fix2.txt' : 'fix.txt' });
    const latest = opts.unseen ? commitFile(worktree, 'unseen.txt', 'x') : submitted;
    writeRecord({ ...record(), runId: 'nm-2', submittedHead: submitted, pushedHead: opts.from ?? head, knownHeads: [...record().knownHeads, head, submitted, rebased] });
    rmSync(join(bin, 'live'), { force: true });
    const prs = [pr(opts.from ?? head)];
    const ended = { status: statusText({ id: 'nm-2', status: 'cancelled', head: rebased, outcome: 'cancelled', extra: 'next: recover_custody' }), prs };
    script({
      before: { status: statusText({ id: 'nm-2', head: rebased, awaiting: 'parked 1s' }), prs },
      after: [ended],
      onSync: `[ "$3" = --recover ] || { echo blocked_diverged >&2; exit 1; }\ngit fetch -q ${clone} work && git reset -q --hard FETCH_HEAD`,
    });
    return { submitted, rebased, latest };
  };

  const calls = (name: 'nm' | 'gh' = 'nm') => (existsSync(join(bin, `${name}.log`)) ? readFileSync(join(bin, `${name}.log`), 'utf8').trim().split('\n') : []);
  const record = () => readPrRecord(repo, RUN, BEAD);
  const writeRecord = (r: object) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pr.json'), JSON.stringify(r));
  };
  return { bin, repo, bare, cfg, worktree, dir, head, script, push, unpushedRun, calls, record, writeRecord, args: { repo, cfg, runId: RUN, bead: BEAD } };
}
