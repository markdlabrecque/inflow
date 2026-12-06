import type { Config } from './config.ts';
import { sleepSync } from './exec.ts';
import type { IssueRef, Tracker } from './tracker/types.ts';

export type LabelEvent = 'start' | 'merged' | 'dropped';
export const LABEL_EVENTS: LabelEvent[] = ['start', 'merged', 'dropped'];

export function labelPlan(cfg: Config, event: LabelEvent): { add: string[]; remove: string[] } {
  const { inProgress, done } = cfg.tracker.labels;
  switch (event) {
    case 'start':
      return { add: [inProgress], remove: [] };
    case 'merged':
      return { add: [done], remove: [inProgress] };
    case 'dropped':
      return { add: [], remove: [inProgress] };
  }
}

export type LabelResult = { ok: boolean; attempts: number; add: string[]; remove: string[]; error?: string };

/** Apply the labels for an event, trying three times with 1s and 2s waits between attempts. */
export function applyLabelEvent(tracker: Tracker, cfg: Config, ref: IssueRef, event: LabelEvent): LabelResult {
  const plan = labelPlan(cfg, event);
  const baseDelay = Number(process.env.INFLOW_RETRY_DELAY_MS ?? 1000);
  let error = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      tracker.setLabels(ref, plan.add, plan.remove);
      return { ok: true, attempts: attempt, ...plan };
    } catch (e) {
      error = (e as Error).message;
      if (attempt < 3) sleepSync(baseDelay * attempt);
    }
  }
  return { ok: false, attempts: 3, ...plan, error };
}
