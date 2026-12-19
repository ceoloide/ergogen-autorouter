import { DsnParseError } from './dsn/diagnostics.js';
import { EMPTY_WIRING } from './model/board.js';
import { loadBoard } from './model/load.js';
import type { RuleOptions } from './model/rules.js';
import { parseSes } from './ses/parse.js';
import type { VerifyReport } from './verify/report.js';
import { inputViolation } from './verify/structure.js';
import { verifyBoard } from './verify/verify.js';

/**
 * Verifies a DSN as it is, with the wires and vias of its `(wiring …)`.
 * Throws `DsnParseError`, `UnsupportedBoardError`, or `RangeError` for options that cannot apply.
 */
export function verifyDsn(dsn: string, options?: RuleOptions): VerifyReport {
  return verifyBoard(loadBoard(dsn, options).board, EMPTY_WIRING, options);
}

/**
 * Verifies the routing in an SES together with the DSN that it was made from. Items with `(type protect)` are
 * the wiring of the DSN; if they differ from it, that is one `input-changed` violation in `routerIntroduced`,
 * and the other checks use the wiring of the DSN.
 * Throws `DsnParseError`, also for an SES that cannot be read, `UnsupportedBoardError`, or `RangeError` for options
 * that cannot apply. A via of the options is known to the SES by the padstack name that the options give it.
 */
export function verifySes(dsn: string, ses: string, options?: RuleOptions): VerifyReport {
  const { board } = loadBoard(dsn, options);
  const { content, diagnostics } = parseSes(ses, board);
  if (content === undefined) throw new DsnParseError(diagnostics);
  const report = verifyBoard(board, content.routed, options);
  const changed = inputViolation(board, content.echoed);
  return changed === undefined ? report : { ...report, routerIntroduced: [...report.routerIntroduced, changed] };
}
