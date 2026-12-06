/** An expected failure. The CLI prints it as { ok: false, error: { kind, message, details } }. */
export class InflowError extends Error {
  kind: string;
  details: unknown;

  constructor(kind: string, message: string, details?: unknown) {
    super(message);
    this.kind = kind;
    this.details = details;
  }
}
