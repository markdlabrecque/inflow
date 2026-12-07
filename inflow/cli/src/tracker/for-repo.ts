// The tracker for a repository, with or without .claude/inflow.yaml: plan can run before init.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, loadConfig } from '../config.ts';
import { makeTracker } from './index.ts';
import type { Tracker } from './types.ts';

export function trackerFor(repo: string): Tracker {
  if (existsSync(join(repo, CONFIG_PATH))) {
    const v = loadConfig(repo);
    if (v.config) return makeTracker(repo, v.config);
  }
  return makeTracker(repo, { tracker: { provider: 'auto', labels: { inProgress: '', done: '' } } });
}
