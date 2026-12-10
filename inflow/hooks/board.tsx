// The board pane: a read-only list of the beads and their states, under the integration branch.
// It draws no controls; a person acts through the /inflow commands or by telling the main conversation.
import { atom, read } from 'claude-code';
import type { EngineInterface as Engine } from 'claude-code';

// The same value board-state.ts names; the scan reads atoms defined in the file that uses them.
const rev = atom({ plugin: 'inflow', key: 'rev' } as const, 0);
import { boardRow, groupOf, shorten, type Group } from './core/groups.ts';
import { isOver } from './core/state.ts';
import { rt } from './runtime.ts';

export async function renderBoard($: Engine, e: any) {
  const { Box, Text } = $.ui.resolve(e);
  await read($, rev); // Subscribes the pane to run changes.
  const s = rt.state;
  const p = rt.pending;

  const pl = rt.planned;
  const unfinished = !!s && !isOver(s);
  // An unfinished run, a preview, a shown plan, then the empty text. A finished run is not drawn.
  const mode = unfinished ? 'run' : p ? 'preview' : pl ? 'plan' : 'none';
  if (mode === 'none') return <Text dimColor>No workflow run. Run /inflow:make to preview one.</Text>;

  const width = e.props?.bodyColumns ?? 80;
  let branch: string;
  let rows: { id: string; group: Group; ref: string; title: string }[];
  if (mode === 'plan') {
    branch = pl!.branch ?? 'none (detached HEAD)';
    rows = pl!.beads.map((b) => ({ id: b.id, group: b.group, ref: b.id, title: b.title }));
  } else if (mode === 'preview') {
    branch = p!.preflight.integration.branch;
    rows = p!.preflight.beads.map((b: any) => ({ id: b.id, group: 'queued' as Group, ref: b.id, title: b.title }));
  } else {
    branch = s!.integration.branch;
    rows = s!.order.map((iid) => {
      const t = s!.tickets[iid]!;
      return { id: iid, group: groupOf(t.status), ref: t.ref, title: t.title };
    });
  }

  return (
    <Box flexDirection="column">
      <Text bold>{shorten(`Integration branch: ${branch}`, width)}</Text>
      <Text> </Text>
      {rows.map((r) => (
        <Text key={r.id}>{boardRow(r.group, r.ref, r.title, width)}</Text>
      ))}
    </Box>
  );
}
