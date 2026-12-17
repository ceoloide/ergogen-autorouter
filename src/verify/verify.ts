import type { Board, Wiring } from '../model/board.js';
import { type RuleOptions, resolveRules } from '../model/rules.js';
import { clearanceViolations, copperItems, indexCopper, obstacleViolations } from './clearance.js';
import { netConnectivity } from './connectivity.js';
import type { VerifyReport, Violation } from './report.js';
import { structureViolations } from './structure.js';

/**
 * Checks the board with its own wiring and `routed` together. All of `routed` counts as router output.
 * Throws `RangeError` if `routed` refers to a net or via padstack that the board does not have.
 */
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport {
  const nets = netConnectivity(board, routed);
  const rules = resolveRules(board, options);
  const items = copperItems(board, routed);
  const copper = indexCopper(items);
  const violations = [
    ...clearanceViolations(board, items, copper, rules),
    ...obstacleViolations(board, items, rules),
    ...structureViolations(board, routed, items, copper, rules),
  ];
  return {
    unrouted: nets.reduce((sum, { unrouted }) => sum + unrouted, 0),
    nets,
    routerIntroduced: violations.filter(isRouterIntroduced),
    preExisting: violations.filter((violation) => !isRouterIntroduced(violation)),
  };
}

const isRouterIntroduced = ({ a, b }: Violation): boolean => a.origin === 'router' || b?.origin === 'router';
