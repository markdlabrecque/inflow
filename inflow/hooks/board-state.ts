// Values the board pane draws from. The run itself lives in runtime's `rt`; `rev` tells the pane it changed.
import { atom, update } from 'claude-code';
import type { EngineInterface as Engine } from 'claude-code';

export const PANE = 'inflow-board';
export const rev = atom({ plugin: 'inflow', key: 'rev' } as const, 0);

/** Tell the pane the run or preview changed. */
export async function bump($: Engine): Promise<void> {
  await update($, rev, (n) => (n ?? 0) + 1);
  $.ui.invalidate('ui.render');
}

/** Whether this session already told the person the board is open but not shown. */
let noted = false;

/** Start a new session's count of the "not shown" note. */
export function resetBoardNote(): void {
  noted = false;
}

/**
 * Open (or bring back) the board pane. Returns a line for the reply when the surface doesn't draw
 * it now: a pane nobody asked for directly waits for a wide enough terminal (144 columns). The line
 * is given once per session, across replies. A silent open (no reply to show it in) keeps that once.
 */
export async function openBoard($: Engine, opts: { silent?: boolean } = {}): Promise<string> {
  try {
    const r = await $.ui.open({ id: PANE, title: 'Inflow' });
    if (r.isPlaced) return '';
    if (opts.silent || noted) return '';
    noted = true;
    return `The Inflow board is open but not shown yet (${(r as { reason?: string }).reason ?? 'no room'}). Run /inflow-status to show it.`;
  } catch {
    // No surface to draw a pane (headless, or a host without panes): the commands still work.
    return '';
  }
}

/** Close the board pane. Errors are ignored: there may be no surface, or the pane may not be open. */
export async function closeBoard($: Engine): Promise<void> {
  try {
    await $.ui.close({ id: PANE });
  } catch {
    // No surface, or not open.
  }
}
