import type { Board, Wiring } from '../model/board.js';
import { type AdvancedRuleOptions, type RuleOptions, type Rules, resolveRules } from '../model/rules.js';
import { clearanceViolations, copperItems, creepageViolations, indexCopper, obstacleViolations } from './clearance.js';
import { netConnectivity } from './connectivity.js';
import { diffPairConstraints, diffPairGapViolations } from './diff-pair.js';
import { lengthConstraints, lengthMeter } from './length.js';
import type { VerifyReport, VerifyResult, Violation } from './report.js';
import { structureViolations } from './structure.js';

/**
 * Checks the board with its own wiring and `routed` together. All of `routed` counts as router output.
 * Throws `RangeError` if `routed` refers to a net or via padstack that the board does not have.
 */
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport {
  return check(board, routed, resolveRules(board, options));
}

/**
 * `verifyBoard` with the advanced rules: their geometric violations among the others, and the lengths and skews that
 * miss their targets as constraints, which are not violations. Throws `RangeError` also for advanced rules that cannot
 * apply to the board.
 */
export function verifyBoardWithConstraints(board: Board, routed: Wiring, options?: RuleOptions, advanced?: AdvancedRuleOptions): VerifyResult {
  const rules = resolveRules(board, options, advanced);
  const meter = lengthMeter(board, routed, rules);
  return { ...check(board, routed, rules), constraints: [...diffPairConstraints(board, routed, rules, meter), ...lengthConstraints(rules, meter)] };
}

function check(board: Board, routed: Wiring, rules: Rules): VerifyReport {
  const nets = netConnectivity(board, routed);
  const items = copperItems(board, routed);
  const copper = indexCopper(items);
  const violations = [
    ...clearanceViolations(board, items, copper, rules),
    ...creepageViolations(board, items, copper, rules),
    ...diffPairGapViolations(items, copper, rules),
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
