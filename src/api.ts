import { EMPTY_WIRING } from './model/board.js';
import { loadBoard } from './model/load.js';
import type { RuleOptions } from './model/rules.js';
import type { VerifyReport } from './verify/report.js';
import { verifyBoard } from './verify/verify.js';

/**
 * Verifies a DSN as it is, with the wires and vias of its `(wiring …)`.
 * Throws `DsnParseError` or `UnsupportedBoardError`.
 */
export function verifyDsn(dsn: string, options?: RuleOptions): VerifyReport {
  return verifyBoard(loadBoard(dsn).board, EMPTY_WIRING, options);
}
