/** Whether two commit ids, either of them perhaps abbreviated, are the same commit. Used by the CLI and the mod. */
export const sameCommit = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
