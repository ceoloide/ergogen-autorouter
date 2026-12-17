import { type Diagnostic, DsnParseError } from '../dsn/diagnostics.js';
import { parseDsn } from '../dsn/parse.js';
import type { Board } from './board.js';
import { UnsupportedBoardError, buildBoard } from './build-board.js';

/**
 * Parses a DSN and builds its board. The diagnostics are the warnings of both steps.
 * Throws `DsnParseError` or `UnsupportedBoardError`.
 */
export function loadBoard(dsnText: string): { board: Board; diagnostics: Diagnostic[] } {
  const parsed = parseDsn(dsnText);
  if (parsed.document === undefined) throw new DsnParseError(parsed.diagnostics);
  const built = buildBoard(parsed.document);
  const diagnostics = [...parsed.diagnostics, ...built.diagnostics];
  if (built.board === undefined) throw new UnsupportedBoardError(diagnostics);
  return { board: built.board, diagnostics };
}
