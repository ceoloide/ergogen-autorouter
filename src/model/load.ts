import { type Diagnostic, DsnParseError } from '../dsn/diagnostics.js';
import { parseDsn } from '../dsn/parse.js';
import type { Board } from './board.js';
import { UnsupportedBoardError, buildBoard } from './build-board.js';
import { applyRuleOverrides } from './overrides.js';
import type { RuleOptions } from './rules.js';

/**
 * Parses a DSN, builds its board and applies the class overrides of the options. The diagnostics are the warnings of
 * all three steps. Throws `DsnParseError`, `UnsupportedBoardError`, or `RangeError` for options that cannot apply.
 */
export function loadBoard(dsnText: string, options?: RuleOptions): { board: Board; diagnostics: Diagnostic[] } {
  const parsed = parseDsn(dsnText);
  if (parsed.document === undefined) throw new DsnParseError(parsed.diagnostics);
  const built = buildBoard(parsed.document);
  const diagnostics = [...parsed.diagnostics, ...built.diagnostics];
  if (built.board === undefined) throw new UnsupportedBoardError(diagnostics);
  const overridden = applyRuleOverrides(built.board, options);
  return { board: overridden.board, diagnostics: [...diagnostics, ...overridden.diagnostics] };
}
