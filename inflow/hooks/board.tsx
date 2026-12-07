// The board pane: the run (or the previewed run) with its actions. Every button calls the same
// actions as the /inflow commands and the main-conversation tools, with source "pane".
import { atom, read, update } from 'claude-code';
import type { EngineInterface as Engine } from 'claude-code';
import type { BoardView } from '../types';
import { cancelPreview, decide, resume, startRun, stopTicket, syncLabels } from './actions.ts';
import { bump } from './board-state.ts';

// The same values board-state.ts names; the scan reads atoms defined in the file that uses them.
const rev = atom({ plugin: 'inflow', key: 'rev' } as const, 0);
const view = atom({ plugin: 'inflow', key: 'view' } as const, { expanded: [], panel: null } as BoardView, { shape: 'view-1' });
import * as m from './core/machine.ts';
import { handoffDir, worktree } from './core/prompt.ts';
import type { RunState, Ticket, TicketStatus } from './core/state.ts';
import { boardGroups, needsDecision, progressLine, shorten, type Group } from './core/groups.ts';
import { rt } from './runtime.ts';

const STATUS_COLOR: Partial<Record<TicketStatus, string>> = { escalated: 'red', blocked: 'yellow', merged: 'green', active: 'cyan' };
const HEADINGS: Record<Group, string> = { progress: 'In progress', queued: 'Queued', completed: 'Completed' };

/** Run an action from a button: show its answer as a toast and redraw. */
async function act($: Engine, fn: () => Promise<string>, close = true): Promise<void> {
  const message = await fn();
  if (close) await update($, view, (v) => ({ ...(v ?? { expanded: [] }), panel: null }) as BoardView);
  await $.ui.toast(`inflow: ${message.split('\n')[0]}`);
  await bump($);
}

async function setPanel($: Engine, panel: BoardView['panel']): Promise<void> {
  await update($, view, (v) => ({ expanded: v?.expanded ?? [], panel }));
  $.ui.invalidate('ui.render'); // The write should redraw the pane; this makes sure it does now.
}

async function toggle($: Engine, iid: string): Promise<void> {
  await update($, view, (v) => {
    const expanded = v?.expanded ?? [];
    return { panel: v?.panel ?? null, expanded: expanded.includes(iid) ? expanded.filter((x) => x !== iid) : [...expanded, iid] };
  });
  $.ui.invalidate('ui.render');
}

/** Line 2 of a bead's row: what it is doing, waiting for, or how it ended. */
/** Why a bead is blocked: the detail of its last 'blocked' history entry, if any. */
function blockReason(t: Ticket): string | undefined {
  for (let i = t.history.length - 1; i >= 0; i--) if (t.history[i]!.event === 'blocked') return t.history[i]!.detail;
  return undefined;
}

function detail(s: RunState, t: Ticket): string {
  if (t.status === 'waiting') return m.waitingFor(s, t);
  if (t.status === 'merged') return `merged as ${t.mergeCommit?.slice(0, 10) ?? ''}`;
  if (t.status === 'dropped') return `dropped: ${t.dropped?.reason ?? ''}; branch kept`;
  if (t.status === 'blocked') return 'needs a decision · blocked';
  if (needsDecision(t)) return `needs a decision · ${progressLine(s, t)}`;
  return progressLine(s, t);
}

/** The three headings' text, with counts. Dropped beads are counted apart from merged ones. */
function heading(group: Group, list: Ticket[]): string {
  if (group !== 'completed') return `${HEADINGS[group]} (${list.length})`;
  const dropped = list.filter((t) => t.status === 'dropped').length;
  return `Completed (${list.length - dropped}${dropped ? `, ${dropped} dropped` : ''})`;
}

const time = (at: number) => new Date(at).toISOString().slice(11, 19);

/** The open action panel, drawn under the header so it is always on screen. */
function actionPanel($: Engine, s: RunState, v: BoardView, ui: any) {
  const { Box, Text, Button, Input, Select } = ui;
  if (!v.panel) return null;
  const t = s.tickets[v.panel.iid];
  if (!t) return null;
  const panel = v.panel.kind;
  const deps = m.dependentsOf(s, t.iid);
  const stages = [...Object.keys(s.config.stages), 'merge'];
  const title = panel === 'guidance' ? `Retry ${t.ref} with guidance` : panel === 'goto' ? `Send ${t.ref} to a stage` : `Drop ${t.ref}`;
  return (
    <Box key="panel" flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
      <Box flexDirection="row" gap={2}>
        <Text bold>{title}</Text>
        <Button key="panel-close" plain onPress={() => setPanel($, null)}>
          Close
        </Button>
      </Box>
        {panel === 'guidance' && (
        <Input
          key={`guidance-${t.iid}`}
          label="Guidance for the next attempt"
          placeholder="What should the agent do differently?"
          submitLabel="Retry"
          autoFocus
          onSubmit={(text: string) => act($, () => decide($, t.iid, { kind: 'retry', guidance: text.trim() || undefined }, 'pane'))}
        />
      )}
      {panel === 'goto' && (
        <Select
          key={`stage-${t.iid}`}
          label="Enter stage"
          options={stages.map((st) => ({ value: st, label: st }))}
          autoFocus
          onSelect={(stage: string) => act($, () => decide($, t.iid, { kind: 'goto', stage }, 'pane'))}
        />
      )}
      {panel === 'drop' && (
        <Box flexDirection="column">
          <Text>
            Drop {t.ref}? Its worktree is removed and its branch kept.
            {deps.length ? ` ${deps.join(', ')} depend${deps.length === 1 ? 's' : ''} on it.` : ''}
          </Text>
          <Box flexDirection="row" gap={2}>
            {deps.length === 0 && (
              <Button key={`dropok-${t.iid}`} variant="primary" onPress={() => act($, () => decide($, t.iid, { kind: 'drop', reason: 'dropped from the board' }, 'pane'))}>
                Drop
              </Button>
            )}
            {deps.length > 0 && (
              <Button
                key={`dropall-${t.iid}`}
                onPress={() => act($, () => decide($, t.iid, { kind: 'drop', dependents: 'drop', reason: 'dropped from the board' }, 'pane'))}
              >
                Drop them too
              </Button>
            )}
            {deps.length > 0 && (
              <Button
                key={`dropdetach-${t.iid}`}
                onPress={() => act($, () => decide($, t.iid, { kind: 'drop', dependents: 'detach', reason: 'dropped from the board' }, 'pane'))}
              >
                Detach them
              </Button>
            )}
            <Button key={`keep-${t.iid}`} onPress={() => setPanel($, null)}>
              Keep
            </Button>
          </Box>
        </Box>
      )}

    </Box>
  );
}

export async function renderBoard($: Engine, e: any) {
  const { Box, Text, Button, Input, Select, Link } = $.ui.resolve(e);
  await read($, rev); // Subscribes the pane to run changes.
  const v = (await read($, view)) ?? { expanded: [], panel: null };
  const s = rt.state;
  const p = rt.pending;

  if (!s || (s.status === 'complete' && p)) {
    if (!p) return <Text dimColor>No workflow run. Run /inflow:make to preview one.</Text>;
    const g = p.preflight;
    const width = e.props?.bodyColumns ?? 80;
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>
          Preview: plan {g.epic.id}, {g.beads.length} bead(s) into {g.integration.branch}
        </Text>
        <Text>
          Checkout: {p.root} (branch {g.integration.branch})
        </Text>
        <Text bold>In progress (0)</Text>
        <Text bold>Queued ({g.beads.length})</Text>
        <Box flexDirection="column">
          {g.beads.map((b: any) => (
            <Box key={b.id} flexDirection="column">
              <Text>{shorten(`${b.id} ${b.title}`, width)}</Text>
              <Box paddingLeft={2}>
                <Text dimColor>
                  {shorten(`${g.ready.includes(b.id) ? 'starts now' : b.dependsOn.length ? `waiting on ${b.dependsOn.join(', ')}` : 'waiting for a free slot'} · ${b.model}`, width - 2)}
                </Text>
              </Box>
            </Box>
          ))}
        </Box>
        <Text bold>Completed (0)</Text>
        {p.preflight.warnings.map((w: string) => (
          <Text color="yellow">Warning: {w}</Text>
        ))}
        <Box flexDirection="row" gap={2}>
          <Button key="start" variant="primary" onPress={() => act($, () => startRun($))}>
            Start
          </Button>
          <Button key="cancel" onPress={() => act($, () => cancelPreview($))}>
            Cancel
          </Button>
        </Box>
      </Box>
    );
  }

  const width = e.props?.bodyColumns ?? 80;
  const tickets = s.order.map((iid) => s.tickets[iid]!);
  const groups = boardGroups(s);
  const labelFailed = tickets.some((t) => (t.labelFailures ?? []).length > 0);

  const row = async (t: Ticket) => {
    const open = v.expanded.includes(t.iid);
    const panel = v.panel?.iid === t.iid ? v.panel.kind : null;
    const stuck = t.status === 'escalated' || t.status === 'blocked';
    const canDrop = !['merging', 'merged', 'dropped'].includes(t.status);
    const showActions = (open || stuck) && t.status !== 'merging';

    let notes: string[] = [];
    if (open) {
      try {
        notes = (await $.fs.list(handoffDir(s, t.iid))).map((f: { name: string }) => f.name).sort();
      } catch {
        // No notes yet.
      }
    }

    const failed = (t.labelFailures ?? []).length > 0;
    const suffix = failed ? ' · label write failed' : '';
    const second = `${shorten(detail(s, t), Math.max(width - 2 - suffix.length, 1))}${suffix}`;
    const first = open ? `▾ ${t.ref} ${t.title}` : shorten(`▸ ${t.ref} ${t.title}`, width);

    return (
      <Box key={`t-${t.iid}`} flexDirection="column">
        <Button key={`x-${t.iid}`} plain onPress={() => toggle($, t.iid)}>
          {first}
        </Button>
        <Box paddingLeft={2}>
          <Text color={failed ? 'yellow' : stuck ? STATUS_COLOR[t.status] : undefined} dimColor={!failed && !stuck}>
            {second}
          </Text>
        </Box>
        {stuck && (
          <Box paddingLeft={2}>
            <Text color={STATUS_COLOR[t.status]}>{t.status === 'blocked'
                ? `blocked${blockReason(t) ? `: ${blockReason(t)}` : ''}`
                : `${t.status} at ${t.escalation?.stage ?? t.stage ?? 'start'}: ${t.escalation?.reason ?? ''}`}</Text>
          </Box>
        )}
        {open && t.model && (
          <Box paddingLeft={2}>
            <Text dimColor>
              {`implement model: ${t.model.current}${t.model.stepUps.length ? ` (stepped up ${t.model.stepUps.map((u) => `${u.from} to ${u.to}`).join(', ')})` : ''}`}
            </Text>
          </Box>
        )}
        {open && failed && (
          <Box paddingLeft={2}>
            <Text color="yellow">{`label write failed: ${(t.labelFailures ?? []).join(', ')}`}</Text>
          </Box>
        )}

        {showActions && (
          <Box flexDirection="row" gap={2} flexWrap="wrap" paddingLeft={2}>
            {stuck && (
              <Button key={`retry-${t.iid}`} onPress={() => act($, () => decide($, t.iid, { kind: 'retry' }, 'pane'))}>
                Retry
              </Button>
            )}
            {stuck && (
              <Button key={`guide-${t.iid}`} onPress={() => setPanel($, panel === 'guidance' ? null : { iid: t.iid, kind: 'guidance' })}>
                Retry with guidance
              </Button>
            )}
            {stuck && (
              <Button key={`goto-${t.iid}`} onPress={() => setPanel($, panel === 'goto' ? null : { iid: t.iid, kind: 'goto' })}>
                Go to stage
              </Button>
            )}
            {t.status === 'escalated' && (
              <Button key={`block-${t.iid}`} onPress={() => act($, () => decide($, t.iid, { kind: 'block', reason: 'blocked from the board' }, 'pane'))}>
                Block
              </Button>
            )}
            {t.status === 'active' && (
              <Button key={`stop-${t.iid}`} onPress={() => act($, () => stopTicket($, t.iid, 'pane'))}>
                Escalate
              </Button>
            )}
            {canDrop && (
              <Button key={`drop-${t.iid}`} onPress={() => setPanel($, panel === 'drop' ? null : { iid: t.iid, kind: 'drop' })}>
                Drop
              </Button>
            )}
            {['active', 'escalated', 'blocked'].includes(t.status) && (
              <Link key={`wt-${t.iid}`} href={`file://${worktree(s, t.iid)}`}>
                Open worktree
              </Link>
            )}
          </Box>
        )}

        {open && (
          <Box flexDirection="column" paddingLeft={2}>
            {t.lastFailure && (
              <Text>
                last failure: <Link href={`file://${t.lastFailure}`}>Open log</Link>
              </Text>
            )}
            {notes.length > 0 && (
              <Text>
                handoff notes:{' '}
                {notes.map((n) => (
                  <Link key={`n-${t.iid}-${n}`} href={`file://${handoffDir(s, t.iid)}/${n}`}>
                    {n}{' '}
                  </Link>
                ))}
              </Text>
            )}
            {t.history.slice(-15).map((h, i) => (
              <Text key={`h-${t.iid}-${i}`} dimColor>
                {time(h.at)} {h.source}: {h.event}
                {h.stage ? ` (${h.stage})` : ''}
                {h.detail ? ` ${h.detail.slice(0, 160)}` : ''}
              </Text>
            ))}
          </Box>
        )}
      </Box>
    );
  };

  const sections = [];
  for (const group of ['progress', 'queued', 'completed'] as Group[]) {
    const list = groups[group];
    const rows = [];
    for (const t of list) rows.push(await row(t));
    sections.push(
      <Box key={`g-${group}`} flexDirection="column">
        <Text bold>{heading(group, list)}</Text>
        {rows}
      </Box>,
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold>
          Run {s.runId} into {s.integration.branch}: {s.status}
        </Text>
      </Box>
      {(s.status === 'paused' || labelFailed) && (
        <Box flexDirection="row" gap={2}>
          {s.status === 'paused' && (
            <Button key="resume" variant="primary" onPress={() => act($, () => resume($))}>
              Resume
            </Button>
          )}
          {labelFailed && (
            <Button key="sync" onPress={() => act($, () => syncLabels($))}>
              Sync labels
            </Button>
          )}
        </Box>
      )}
      {actionPanel($, s, v, { Box, Text, Button, Input, Select })}
      {sections}
      {s.mergeQueue.length > 0 && <Text dimColor>Merge queue: {s.mergeQueue.join(' → ')}</Text>}
    </Box>
  );
}
