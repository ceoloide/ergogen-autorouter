import { describe, expect, it } from 'vitest';
import type { Board, Wiring } from '../../src/model/board.js';
import type { AdvancedRuleOptions, LengthRule, MatchGroupRule } from '../../src/model/rules.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import type { ConstraintIssue, VerifyResult } from '../../src/verify/report.js';
import { verifyBoardWithConstraints } from '../../src/verify/verify.js';
import { DP_N, DP_P, LEN, LEN_ROUTE, LEN_STUB, LV_WIRE, PAIR, TREE, TREE_ROUTE, fixtureBoard, merge } from '../fixtures/advanced-rules/board.js';

// The stub of LEN is input wiring, so that it is measured but its open end is not a router violation.
const board: Board = { ...fixtureBoard(), wiring: { wires: [LEN_STUB], vias: [] } };
const ROUTED = merge(LEN_ROUTE, TREE_ROUTE);
const T1 = { ref: 'T1', pin: '1' };
const T2 = { ref: 'T2', pin: '1' };
const T3 = { ref: 'T3', pin: '1' };

function verify(advanced: AdvancedRuleOptions, routed: Wiring = ROUTED): VerifyResult {
  const report = verifyBoardWithConstraints(board, routed, undefined, advanced);
  // Constraints are never violations.
  expect([report.routerIntroduced, report.preExisting]).toEqual([[], []]);
  return report;
}
const lengths = (...rules: LengthRule[]): readonly ConstraintIssue[] => verify({ lengthRules: rules }).constraints;
const groups = (...rules: MatchGroupRule[]): readonly ConstraintIssue[] => verify({ matchGroups: rules }).constraints;

describe('length-min and length-max', () => {
  it('measure a 2-pin net from pad to pad, through a via and without its stub: at the bound passes, a unit past it fails', () => {
    expect(lengths({ net: 'LEN', minUm: 26000, maxUm: 26000 })).toEqual([]);
    expect(lengths({ net: 'LEN', minUm: 26000.1 })).toEqual([{ kind: 'length-min', nets: [LEN], actualUm: 26000, targetUm: 26000.1 }]);
    expect(lengths({ net: 'LEN', maxUm: 25999.9 })).toEqual([{ kind: 'length-max', nets: [LEN], actualUm: 26000, targetUm: 25999.9 }]);
  });

  it('measure a net of more than two pads along its longest pad-to-pad path, through a junction in the middle of a wire', () => {
    expect(lengths({ net: 'TREE', minUm: 20000, maxUm: 20000 })).toEqual([]);
    expect(lengths({ net: 'TREE', minUm: 20000.1 })).toEqual([{ kind: 'length-min', nets: [TREE], actualUm: 20000, targetUm: 20000.1 }]);
  });

  it('measure between the given pins, or from one pin to the farthest pad', () => {
    expect(lengths({ net: 'TREE', maxUm: 16000, fromPin: T1, toPin: T3 })).toEqual([]);
    expect(lengths({ net: 'TREE', maxUm: 15999.9, fromPin: T3, toPin: T1 })).toEqual([{ kind: 'length-max', nets: [TREE], actualUm: 16000, targetUm: 15999.9 }]);
    expect(lengths({ net: 'TREE', maxUm: 19999.9, fromPin: T2 })).toEqual([{ kind: 'length-max', nets: [TREE], actualUm: 20000, targetUm: 19999.9 }]);
    expect(lengths({ net: 'TREE', maxUm: 16000, toPin: T3 })).toEqual([]);
  });

  it('do not measure a net that is not connected yet', () => {
    const partial = merge(LEN_ROUTE, { wires: TREE_ROUTE.wires.slice(0, 1), vias: [] });
    expect(verify({ lengthRules: [{ net: 'TREE', minUm: 1e6 }] }, partial).constraints).toEqual([]);
    // T1 to T2 is connected without the branch.
    expect(verify({ lengthRules: [{ net: 'TREE', minUm: 1e6, fromPin: T1, toPin: T2 }] }, partial).constraints).toEqual([
      { kind: 'length-min', nets: [TREE], actualUm: 20000, targetUm: 1e6 },
    ]);
  });
});

describe('length-match', () => {
  it('aims at the longest net of the group: within the tolerance passes, a unit less fails', () => {
    expect(groups({ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 6000 })).toEqual([]);
    expect(groups({ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 5999.9 })).toEqual([
      { kind: 'length-match', nets: [TREE], actualUm: 20000, targetUm: 26000, toleranceUm: 5999.9, group: 'bus' },
    ]);
  });

  it('aims at its target where it gives one', () => {
    expect(groups({ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 3000, targetUm: 23000 })).toEqual([]);
    expect(groups({ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 2999.9, targetUm: 23000 })).toEqual([
      { kind: 'length-match', nets: [LEN], actualUm: 26000, targetUm: 23000, toleranceUm: 2999.9, group: 'bus' },
      { kind: 'length-match', nets: [TREE], actualUm: 20000, targetUm: 23000, toleranceUm: 2999.9, group: 'bus' },
    ]);
  });

  it('measures a net between the pins of its length rule', () => {
    const constraints = verify({
      lengthRules: [{ net: 'TREE', fromPin: T1, toPin: T3 }],
      matchGroups: [{ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 9999.9 }],
    }).constraints;
    expect(constraints).toEqual([{ kind: 'length-match', nets: [TREE], actualUm: 16000, targetUm: 26000, toleranceUm: 9999.9, group: 'bus' }]);
  });

  it('leaves out the nets that are not connected yet', () => {
    expect(verify({ matchGroups: [{ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 0 }] }, LEN_ROUTE).constraints).toEqual([]);
  });
});

describe('the advanced rules from DSN to SES', () => {
  it('give the same report on the routing as written to and read from an SES', () => {
    const advanced: AdvancedRuleOptions = {
      creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm: 7600.1 }],
      diffPairs: [{ name: 'USB', positive: 'DP_P', negative: 'DP_N', gapUm: 750, widthUm: 250, maxSkewUm: 3999.9, maxUncoupledLengthUm: 14000 }],
      lengthRules: [{ net: 'LEN', maxUm: 25000 }],
      matchGroups: [{ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 6000 }],
    };
    const routed = merge(ROUTED, PAIR, { wires: [LV_WIRE], vias: [] });
    const { content, diagnostics } = parseSes(writeSes(board, routed), board);
    expect(diagnostics).toEqual([]);
    if (content === undefined) throw new Error('the SES did not parse');
    const report = verifyBoardWithConstraints(board, content.routed, undefined, advanced);
    expect(report.routerIntroduced.map(({ kind }) => kind).sort()).toEqual(['creepage', 'dangling']);
    expect(report.constraints).toEqual([
      { kind: 'diff-pair-skew', nets: [DP_P, DP_N], actualUm: 4000, targetUm: 3999.9, group: 'USB' },
      { kind: 'length-max', nets: [LEN], actualUm: 26000, targetUm: 25000 },
    ]);
    expect(report.constraints).toEqual(verifyBoardWithConstraints(board, routed, undefined, advanced).constraints);
  });
});
