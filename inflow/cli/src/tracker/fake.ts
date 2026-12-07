import { readFileSync, writeFileSync } from 'node:fs';
import { InflowError } from '../errors.ts';
import { parseRef } from './refs.ts';
import { refKey, type Issue, type IssueRef, type Tracker } from './types.ts';

/**
 * A tracker backed by one JSON file, for tests. Selected by setting INFLOW_FAKE_TRACKER to the file's path.
 *
 * { "host", "project", "labels": [..], "issues": { "group/repo#1": { title, description, state, labels, comments } },
 *   "blockedBy": { "group/repo#3": ["group/repo#1"] }, "authFails": false, "failLabelWrites": 0, "labelLog": [] }
 */
export type FakeData = {
  host: string;
  project: string;
  labels: string[];
  issues: Record<string, Partial<Issue>>;
  blockedBy?: Record<string, string[]>;
  authFails?: boolean;
  failLabelWrites?: number;
  labelLog?: { key: string; add: string[]; remove: string[] }[];
  /** Fail this many description updates or creates, then succeed. */
  failWrites?: number;
  writeLog?: { kind: 'update' | 'create'; key: string; description: string }[];
};

export class FakeTracker implements Tracker {
  readonly provider = 'fake' as const;
  readonly host: string;
  readonly project: string;
  private file: string;

  constructor(file: string) {
    this.file = file;
    const data = this.load();
    this.host = data.host;
    this.project = data.project;
  }

  private load(): FakeData {
    return JSON.parse(readFileSync(this.file, 'utf8')) as FakeData;
  }

  private save(data: FakeData) {
    writeFileSync(this.file, JSON.stringify(data, null, 2));
  }

  checkAuth(): void {
    if (this.load().authFails) throw new InflowError('tracker_auth', `not signed in to ${this.host}`);
  }

  getIssue(ref: IssueRef, opts: { comments?: boolean } = {}): Issue {
    const i = this.load().issues[refKey(ref)];
    if (!i) throw new InflowError('issue_not_found', `${refKey(ref)} was not found`);
    return {
      project: ref.project,
      iid: ref.iid,
      title: i.title ?? '',
      description: i.description ?? '',
      state: i.state ?? 'open',
      labels: i.labels ?? [],
      url: i.url ?? `https://${this.host}/${ref.project}/-/issues/${ref.iid}`,
      comments: opts.comments ? (i.comments ?? []) : [],
    };
  }

  blockedBy(ref: IssueRef): IssueRef[] {
    return (this.load().blockedBy?.[refKey(ref)] ?? [])
      .map((k) => parseRef(k, ref.project))
      .filter((r): r is IssueRef => r !== null);
  }

  missingLabels(names: string[]): string[] {
    const labels = this.load().labels;
    return names.filter((n) => !labels.includes(n));
  }

  private failWrite(data: FakeData) {
    if (data.failWrites && data.failWrites > 0) {
      data.failWrites -= 1;
      this.save(data);
      throw new InflowError('tracker_failed', 'simulated tracker write failure');
    }
  }

  updateDescription(ref: IssueRef, description: string): void {
    const data = this.load();
    this.failWrite(data);
    const issue = data.issues[refKey(ref)];
    if (!issue) throw new InflowError('issue_not_found', `${refKey(ref)} was not found`);
    issue.description = description;
    (data.writeLog ??= []).push({ kind: 'update', key: refKey(ref), description });
    this.save(data);
  }

  createIssue(title: string, description: string): Issue {
    const data = this.load();
    this.failWrite(data);
    const used = Object.keys(data.issues)
      .filter((k) => k.startsWith(`${this.project}#`))
      .map((k) => Number(k.split('#').pop()));
    const iid = Math.max(0, ...used) + 1;
    const key = `${this.project}#${iid}`;
    data.issues[key] = { title, description, state: 'open', labels: [], comments: [] };
    (data.writeLog ??= []).push({ kind: 'create', key, description });
    this.save(data);
    return this.getIssue({ project: this.project, iid });
  }

  setLabels(ref: IssueRef, add: string[], remove: string[]): void {
    const data = this.load();
    if (data.failLabelWrites && data.failLabelWrites > 0) {
      data.failLabelWrites -= 1;
      this.save(data);
      throw new InflowError('tracker_failed', 'simulated label write failure');
    }
    const issue = data.issues[refKey(ref)];
    if (!issue) throw new InflowError('issue_not_found', `${refKey(ref)} was not found`);
    issue.labels = [...(issue.labels ?? []).filter((l) => !remove.includes(l)), ...add.filter((l) => !(issue.labels ?? []).includes(l))];
    (data.labelLog ??= []).push({ key: refKey(ref), add, remove });
    this.save(data);
  }
}
