import type { Diagnostic } from '../dsn/diagnostics.js';

/** Thrown by the KiCad functions that cannot return diagnostics. `parseKicadPcb` returns them instead. */
export class KicadPcbError extends Error {
  override readonly name = 'KicadPcbError';
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[]) {
    const error = diagnostics.find(({ severity }) => severity === 'error');
    const where = error?.pos ? `${error.pos.line}:${error.pos.column}: ` : '';
    super(error ? `${where}${error.message}` : 'invalid KiCad board');
    this.diagnostics = diagnostics;
  }
}
