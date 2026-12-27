import { type Board, EMPTY_WIRING, type Wiring } from '../model/board.js';
import { withoutAdoption } from '../model/normalise.js';
import { type RuleOptions, resolveRules } from '../model/rules.js';
import { clearanceViolations, copperItems, creepageViolations, indexCopper, obstacleViolations } from './clearance.js';
import { netConnectivity } from './connectivity.js';
import { diffPairConstraints, diffPairGapViolations } from './diff-pair.js';
import { lengthConstraints, lengthMeter } from './length.js';
import type { VerifyReport, Violation } from './report.js';
import { structureViolations } from './structure.js';

/**
 * Checks the board with its own wiring only. Throws `RangeError` for rule options that cannot apply to the board.
 */
export function verifyInput(board: Board, options?: RuleOptions): VerifyReport {
  return check(board, EMPTY_WIRING, options);
}

/**
 * Checks the board with its own wiring and `routed` together. All of `routed` counts as router output. An adopted pad
 * connects nothing here and is foreign to `routed`, but not to the wiring of the board (`withoutAdoption`). The lengths
 * and skews that miss the targets of the rule options are constraints, which are not violations.
 * Throws `RangeError` if `routed` refers to a net or via padstack that the board does not have, or for rule options that
 * cannot apply to the board.
 */
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport {
  const foreign = withoutAdoption(board);
  const report = check(foreign, routed, options);
  return foreign === board ? report : { ...report, preExisting: verifyInput(board, options).preExisting };
}

function check(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport {
  const rules = resolveRules(board, options);
  const nets = netConnectivity(board, routed);
  const items = copperItems(board, routed);
  const copper = indexCopper(items);
  const meter = lengthMeter(board, routed, rules);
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
    constraints: [...diffPairConstraints(board, routed, rules, meter), ...lengthConstraints(rules, meter)],
  };
}

const isRouterIntroduced = ({ a, b }: Violation): boolean => a.origin === 'router' || b?.origin === 'router';
