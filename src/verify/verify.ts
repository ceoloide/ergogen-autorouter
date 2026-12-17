import type { Board, Wiring } from '../model/board.js';
import type { RuleOptions } from '../model/rules.js';
import { netConnectivity } from './connectivity.js';
import type { VerifyReport } from './report.js';

/** Checks the board with its own wiring and `routed` together. Only connectivity is checked so far, which needs no `options`. */
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport {
  const nets = netConnectivity(board, routed);
  return {
    unrouted: nets.reduce((sum, { unrouted }) => sum + unrouted, 0),
    nets,
    routerIntroduced: [],
    preExisting: [],
  };
}
