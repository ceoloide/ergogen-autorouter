import { describe, expect, it } from 'vitest';
import type { Wiring } from '../../src/model/board.js';
import type { DiffPairRule } from '../../src/model/rules.js';
import type { VerifyResult } from '../../src/verify/report.js';
import { verifyBoardWithConstraints } from '../../src/verify/verify.js';
import { DP_N, DP_P, F, PAIR, fixtureBoard, wire } from '../fixtures/advanced-rules/board.js';

const board = fixtureBoard();
const STRAIGHT: Wiring = {
  wires: [PAIR.wires[0] ?? wire(DP_P, F, []), wire(DP_N, F, [[22000, -19000], [52000, -19000]], 250)],
  vias: [],
};

function verify(rule: Partial<DiffPairRule>, routed: Wiring = PAIR): VerifyResult {
  return verifyBoardWithConstraints(board, routed, undefined, { diffPairs: [{ positive: 'DP_P', negative: 'DP_N', gapUm: 750, widthUm: 250, ...rule }] });
}

describe('diff-pair-gap', () => {
  it('is a router-introduced violation below the gap: at the gap passes, a unit above it fails', () => {
    expect(verify({}).routerIntroduced).toEqual([]);
    const { routerIntroduced, preExisting, constraints } = verify({ gapUm: 750.1 });
    expect(routerIntroduced.map(({ kind, a, b, layer, gap = NaN, required }) => `${kind} ${a.kind}${a.index} ${b?.kind}${b?.index} ${layer}: ${gap} < ${required}`)).toEqual([
      'diff-pair-gap wire0 wire1 0: 7500 < 7501',
    ]);
    expect([preExisting, constraints]).toEqual([[], []]);
  });

  it('is only between the two nets of a pair', () => {
    const { routerIntroduced } = verifyBoardWithConstraints(board, PAIR, undefined, { diffPairs: [{ positive: 'DP_P', negative: 'LEN', gapUm: 20000, widthUm: 250 }] });
    expect(routerIntroduced.filter(({ kind }) => kind === 'diff-pair-gap')).toEqual([]);
  });
});

describe('diff-pair-skew', () => {
  it('is a constraint, not a violation: at the bound passes, a unit below it fails', () => {
    expect(verify({ maxSkewUm: 4000 }).constraints).toEqual([]);
    const { routerIntroduced, constraints } = verify({ maxSkewUm: 3999.9, name: 'USB' });
    expect(routerIntroduced).toEqual([]);
    expect(constraints).toEqual([{ kind: 'diff-pair-skew', nets: [DP_P, DP_N], actualUm: 4000, targetUm: 3999.9, group: 'USB' }]);
  });

  it('is not measured while a net of the pair is not connected', () => {
    expect(verify({ maxSkewUm: 0, maxUncoupledLengthUm: 0 }, { wires: PAIR.wires.slice(0, 1), vias: [] }).constraints).toEqual([]);
  });
});

describe('diff-pair-uncoupled', () => {
  it('is the wire of the net that runs farther from its partner: at the bound passes, a unit below it fails', () => {
    expect(verify({ maxUncoupledLengthUm: 13999.6 }).constraints).toEqual([]);
    const { routerIntroduced, constraints } = verify({ maxUncoupledLengthUm: 13999.5 });
    expect(routerIntroduced).toEqual([]);
    expect(constraints).toEqual([{ kind: 'diff-pair-uncoupled', nets: [DP_P, DP_N], actualUm: expect.closeTo(13999.6, 6), targetUm: 13999.5 }]);
  });

  it('is zero for a pair that runs coupled from end to end', () => {
    expect(verify({ maxUncoupledLengthUm: 0, maxSkewUm: 0 }, STRAIGHT).constraints).toEqual([]);
  });

  it('counts wire beyond the gap and the guard band as uncoupled', () => {
    // 0.1 µm farther apart than the gap and the guard band of 0.2 µm: all of DP_N, and all of DP_P, is uncoupled.
    const apart = verify({ gapUm: 749.7, maxUncoupledLengthUm: 0 }, STRAIGHT).constraints;
    expect(apart).toEqual([{ kind: 'diff-pair-uncoupled', nets: [DP_P, DP_N], actualUm: expect.closeTo(30000, 6), targetUm: 0 }]);
    expect(verify({ gapUm: 749.8, maxUncoupledLengthUm: 0 }, STRAIGHT).constraints).toEqual([]);
  });
});
