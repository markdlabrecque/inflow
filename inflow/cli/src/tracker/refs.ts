import { InflowError } from '../errors.ts';
import type { IssueRef } from './types.ts';

export type Remote = { host: string; project: string };

/**
 * Parse a git remote URL into host and project path. Handles scp-style SSH
 * (git@host:group/repo.git), ssh:// with a port, and HTTPS, with or without .git and subgroups.
 */
export function parseRemote(url: string): Remote {
  const u = url.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new InflowError('bad_remote', `can't parse the remote URL "${u}"`);
    }
    host = parsed.hostname;
    path = decodeURIComponent(parsed.pathname);
  } else {
    const m = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(u);
    if (!m) throw new InflowError('bad_remote', `can't parse the remote URL "${u}"`);
    host = m[1]!;
    path = m[2]!;
  }
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  if (!host || !path.includes('/')) throw new InflowError('bad_remote', `can't find a group/repo path in the remote URL "${u}"`);
  return { host: host.toLowerCase(), project: path };
}

/**
 * Parse one ticket reference: 12, #12, group/repo#12, or an issue URL from GitLab or GitHub.
 * Returns null when the token isn't a reference.
 */
export function parseRef(token: string, originProject: string): IssueRef | null {
  const t = token.trim().replace(/[.,;:]+$/, '');
  let m = /^#?(\d+)$/.exec(t);
  if (m) return { project: originProject, iid: Number(m[1]) };
  m = /^([\w.-]+(?:\/[\w.-]+)+)#(\d+)$/.exec(t);
  if (m) return { project: m[1]!, iid: Number(m[2]) };
  if (/^https?:\/\//i.test(t)) {
    try {
      const url = new URL(t);
      m = /^\/(.+?)\/(?:-\/)?(?:issues|work_items)\/(\d+)\/?$/.exec(url.pathname);
      if (m) return { project: decodeURIComponent(m[1]!), iid: Number(m[2]) };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Read dependency lines from an issue description. A line counts only when it starts with
 * "Blocked by:" (any case). References are separated by commas or spaces.
 */
export function parseBlockedBy(description: string, originProject: string): { refs: IssueRef[]; invalid: string[] } {
  const refs: IssueRef[] = [];
  const invalid: string[] = [];
  for (const line of description.split(/\r?\n/)) {
    const m = /^\s*blocked by:\s*(.*)$/i.exec(line);
    if (!m) continue;
    for (const token of m[1]!.split(/[\s,]+/).filter(Boolean)) {
      const ref = parseRef(token, originProject);
      if (ref) refs.push(ref);
      else invalid.push(token);
    }
  }
  return { refs, invalid };
}
