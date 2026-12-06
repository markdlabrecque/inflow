import { exec } from '../exec.ts';
import { InflowError } from '../errors.ts';

export type ApiOptions = {
  method?: string;
  /** Sent as repeated -f key=value string fields. */
  fields?: [string, string][];
  /** Return null instead of throwing when the API answers 404. */
  allow404?: boolean;
};

const NOT_FOUND = /\b404\b|not found/i;

/** Call `glab api` or `gh api` and parse the JSON answer. */
export function cliApi(bin: 'glab' | 'gh', host: string, path: string, opts: ApiOptions = {}): any {
  const args = ['api', '--hostname', host];
  if (opts.method) args.push('-X', opts.method);
  args.push(path);
  for (const [k, v] of opts.fields ?? []) args.push('-f', `${k}=${v}`);
  const r = exec(bin, args);
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim();
    if (opts.allow404 && NOT_FOUND.test(why)) return null;
    throw new InflowError('tracker_failed', `${bin} api ${path} failed: ${why}`);
  }
  const out = r.stdout.trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    throw new InflowError('tracker_failed', `${bin} api ${path} returned something other than JSON`);
  }
}

/** Fetch every page of a list endpoint that takes per_page and page. */
export function cliApiAll(bin: 'glab' | 'gh', host: string, path: string): any[] {
  const sep = path.includes('?') ? '&' : '?';
  const all: any[] = [];
  for (let page = 1; page < 100; page++) {
    const batch = cliApi(bin, host, `${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}
