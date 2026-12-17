/** A position in the source text; both numbers are 1-based and columns count UTF-16 code units. */
export interface SourcePos {
  readonly line: number;
  readonly column: number;
}

export interface Diagnostic {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly message: string;
  /** The list heads from the root to the construct, joined by `/`, such as `pcb/structure/layer`. */
  readonly path?: string;
  readonly pos?: SourcePos;
}

/** Thrown by the functions that cannot return diagnostics. `parseDsn` returns them instead. */
export class DsnParseError extends Error {
  override readonly name = 'DsnParseError';
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[]) {
    const error = diagnostics.find(({ severity }) => severity === 'error');
    const where = error?.pos ? `${error.pos.line}:${error.pos.column}: ` : '';
    super(error ? `${where}${error.message}` : 'invalid DSN');
    this.diagnostics = diagnostics;
  }
}
