const VAR = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The variable names a template uses, in order of first use. */
export function templateVars(template: string): string[] {
  return [...new Set([...template.matchAll(VAR)].map((m) => m[1]!))];
}

/** Replace {{name}} with vars[name]. Unknown names are left as written. */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(VAR, (whole, name: string) => (name in vars ? vars[name]! : whole));
}
