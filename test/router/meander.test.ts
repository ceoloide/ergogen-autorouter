import { describe, expect, it } from 'vitest';
import type { Board, NetId, Wire, Wiring } from '../../src/model/board.js';
import { type AdvancedRuleOptions, type CreepageRule, type LengthRule, type MatchGroupRule, resolveRules } from '../../src/model/rules.js';
import { type MeanderResult, tuneLengths } from '../../src/router/meander.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { lengthMeter } from '../../src/verify/length.js';
import type { VerifyResult } from '../../src/verify/report.js';
import { verifyBoardWithConstraints } from '../../src/verify/verify.js';
import { BOX, BUS0, BUS1, BUS2, BUS3, DIAG, DP_N, DP_P, LV, ROUTED, SINGLE, TREE, fixtureBoard } from '../fixtures/router/meander/board.js';

const board: Board = fixtureBoard();
const T1 = { ref: 'T1', pin: '1' };
const T3 = { ref: 'T3', pin: '1' };

const SINGLE_RULE: LengthRule = { net: 'SINGLE', minUm: 33000 };
const SINGLE_MIN: AdvancedRuleOptions = { lengthRules: [SINGLE_RULE] };
const BUS: MatchGroupRule = { name: 'bus', nets: ['BUS0', 'BUS1', 'BUS2', 'BUS3'], toleranceUm: 50 };
const BUS_GROUP: AdvancedRuleOptions = { matchGroups: [BUS] };
const pair = (maxUncoupledLengthUm?: number): AdvancedRuleOptions => ({
  diffPairs: [{ name: 'USB', positive: 'DP_P', negative: 'DP_N', gapUm: 250, maxSkewUm: 25, ...(maxUncoupledLengthUm === undefined ? {} : { maxUncoupledLengthUm }) }],
});
const LV_MIN: AdvancedRuleOptions = { lengthRules: [{ net: 'LV', minUm: 45000 }] };
const HV_LV: CreepageRule = { netsA: ['HV'], netsB: ['LV'], clearanceUm: 1500 };
const CREEPAGE: AdvancedRuleOptions = { ...LV_MIN, creepageRules: [HV_LV] };
const TREE_RULE: LengthRule = { net: 'TREE', minUm: 25000, fromPin: T1, toPin: T3 };
const TREE_PINS: AdvancedRuleOptions = { lengthRules: [TREE_RULE] };
const DIAG_RULE: LengthRule = { net: 'DIAG', minUm: 31000 };
const DIAG_MIN: AdvancedRuleOptions = { lengthRules: [DIAG_RULE] };
const BOX_MIN: AdvancedRuleOptions = { lengthRules: [{ net: 'BOX', minUm: 40000 }] };

/** Every case that the rules can meet, together. */
const SOLVABLE: AdvancedRuleOptions = {
  ...pair(3000),
  creepageRules: [HV_LV],
  lengthRules: [SINGLE_RULE, TREE_RULE, DIAG_RULE],
  matchGroups: [BUS],
};

const tune = (advanced: AdvancedRuleOptions, routed: Wiring = ROUTED): MeanderResult => tuneLengths(board, resolveRules(board, undefined, advanced), routed);

/** The report of the verifier on the tuned wiring, which must have no violation at all. */
function verified(advanced: AdvancedRuleOptions, { wiring }: MeanderResult): VerifyResult {
  const report = verifyBoardWithConstraints(board, wiring, undefined, advanced);
  expect([report.routerIntroduced, report.preExisting, report.unrouted]).toEqual([[], [], 0]);
  return report;
}

/** The length of the net in µm, as the verifier measures it. */
const lengthUm = (advanced: AdvancedRuleOptions, wiring: Wiring, net: NetId): number => {
  const length = lengthMeter(board, wiring, resolveRules(board, undefined, advanced)).of(net);
  if (length === null) throw new Error(`net ${net} is not connected`);
  return length / 10;
};

const wiresOf = ({ wires }: Wiring, net: NetId): Wire[] => wires.filter((wire) => wire.net === net);
const ysOf = (wiring: Wiring, net: NetId): number[] => wiresOf(wiring, net).flatMap(({ points }) => points.map(({ y }) => y / 10));
const codes = ({ diagnostics }: MeanderResult): string[] => diagnostics.map(({ code }) => code);

/** Whether every wire of the result but those of `nets` is the very wire of `ROUTED`. */
const othersUntouched = ({ wiring }: MeanderResult, ...nets: NetId[]): boolean =>
  wiring.wires.every((wire, index) => nets.includes(wire.net ?? -1) || wire === ROUTED.wires[index]);

describe('tuneLengths', () => {
  it('returns the wiring as it is without length, match or skew rules', () => {
    for (const advanced of [{}, { diffPairs: [{ positive: 'DP_P', negative: 'DP_N', gapUm: 250 }] }]) {
      const result = tune(advanced);
      expect(result.wiring).toBe(ROUTED);
      expect(result.diagnostics).toEqual([]);
      expect(result.sourceWireIndex).toEqual(ROUTED.wires.map((_, index) => index));
    }
  });

  it('lengthens a single net to its minimum, and nothing else', () => {
    const result = tune(SINGLE_MIN);
    expect(verified(SINGLE_MIN, result).constraints).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    const length = lengthUm(SINGLE_MIN, result.wiring, SINGLE);
    expect(length).toBeGreaterThanOrEqual(33000);
    expect(length).toBeLessThan(33001);
    expect(othersUntouched(result, SINGLE)).toBe(true);
  });

  it('lengthens a net on a 45° diagonal with lobes on the unit grid', () => {
    const result = tune(DIAG_MIN);
    expect(verified(DIAG_MIN, result).constraints).toEqual([]);
    const length = lengthUm(DIAG_MIN, result.wiring, DIAG);
    expect(length).toBeGreaterThanOrEqual(31000);
    expect(length).toBeLessThan(31001);
    expect(wiresOf(result.wiring, DIAG)[0]?.points.length).toBeGreaterThan(2);
  });

  it('puts every vertex of every case on the unit grid', () => {
    for (const advanced of [SOLVABLE, CREEPAGE, LV_MIN, BOX_MIN]) {
      const points = tune(advanced).wiring.wires.flatMap((wire) => wire.points);
      expect(points.filter(({ x, y }) => !(Number.isInteger(x) && Number.isInteger(y)))).toEqual([]);
    }
  });

  it('maps each wire to its source, which keeps its net, layer, width, origin and ends', () => {
    const result = tune(SOLVABLE);
    expect(result.sourceWireIndex).toEqual(ROUTED.wires.map((_, index) => index));
    result.wiring.wires.forEach((wire, index) => {
      const source = ROUTED.wires[result.sourceWireIndex[index] ?? -1];
      const shape = ({ net, layer, width, origin, points }: Wire) => ({ net, layer, width, origin, ends: [points[0], points.at(-1)] });
      expect(source && shape(source)).toEqual(shape(wire));
    });
    expect(result.wiring.vias).toBe(ROUTED.vias);
  });

  it('is deterministic', () => {
    expect(tune(SOLVABLE)).toEqual(tune(SOLVABLE));
  });
});

describe('match groups', () => {
  it('equalize a bus of four nets to its longest within ±50 µm, each net keeping clear of the lobes of those before it', () => {
    const result = tune(BUS_GROUP);
    expect(verified(BUS_GROUP, result).constraints).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    for (const net of [BUS0, BUS1, BUS2, BUS3]) expect(Math.abs(lengthUm(BUS_GROUP, result.wiring, net) - 29000)).toBeLessThanOrEqual(50);
    // BUS0 has little room above it, so its lobes go down, where BUS1 would put its own if it did not see them: BUS1
    // turns its lobes down instead.
    expect(Math.min(...ysOf(result.wiring, BUS0))).toBeLessThan(-15500);
    expect(Math.max(...ysOf(result.wiring, BUS1))).toBe(-16500);
    expect(Math.min(...ysOf(result.wiring, BUS1))).toBeLessThan(-17000);
    expect(othersUntouched(result, BUS0, BUS1, BUS2)).toBe(true);
  });

  it('would collide if the nets were tuned each on its own', () => {
    const alone = (net: string, minUm: number): Wire[] => {
      const advanced = { lengthRules: [{ net, minUm }] };
      return tune(advanced).wiring.wires.filter((wire) => wire.net === board.nets.findIndex(({ name }) => name === net));
    };
    const merged: Wiring = {
      wires: ROUTED.wires.map((wire) => (wire.net === BUS0 ? alone('BUS0', 29000) : wire.net === BUS1 ? alone('BUS1', 29000) : [wire])).flat(),
      vias: [],
    };
    const { routerIntroduced } = verifyBoardWithConstraints(board, merged, undefined, BUS_GROUP);
    const between = routerIntroduced.filter(({ kind, a, b }) => (kind === 'clearance' || kind === 'short') && [a.net, b?.net].sort().join() === `${BUS0},${BUS1}`);
    expect(between.length).toBeGreaterThan(0);
  });
});

describe('differential pairs', () => {
  it('reduce the skew below 25 µm with bumps on the shorter net, away from its partner and at its gap', () => {
    const advanced = pair(3000);
    const result = tune(advanced);
    expect(verified(advanced, result).constraints).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(Math.abs(lengthUm(advanced, result.wiring, DP_P) - lengthUm(advanced, result.wiring, DP_N))).toBeLessThan(25);
    expect(Math.min(...ysOf(result.wiring, DP_P))).toBe(-30000);
    expect(Math.max(...ysOf(result.wiring, DP_P))).toBeGreaterThan(-30000);
    expect(othersUntouched(result, DP_P)).toBe(true);
  });

  it('give up the skew rather than exceed the uncoupled length', () => {
    const advanced = pair(1000);
    const result = tune(advanced);
    expect(codes(result)).toEqual(['skew-unmet']);
    expect(verified(advanced, result).constraints.map(({ kind }) => kind)).toEqual(['diff-pair-skew']);
  });

  it('are lengthened together by a length rule on one of them, which keeps the skew', () => {
    const advanced: AdvancedRuleOptions = { ...pair(), lengthRules: [{ net: 'DP_N', minUm: 43000 }] };
    const result = tune(advanced);
    expect(verified(advanced, result).constraints).toEqual([]);
    expect(lengthUm(advanced, result.wiring, DP_N)).toBeGreaterThanOrEqual(43000);
    expect(Math.abs(lengthUm(advanced, result.wiring, DP_P) - lengthUm(advanced, result.wiring, DP_N))).toBeLessThan(25);
  });
});

describe('creepage', () => {
  it('stops the lobes of LV short of the HV wire, so that the length falls short', () => {
    const result = tune(CREEPAGE);
    const report = verified(CREEPAGE, result);
    expect(codes(result)).toEqual(['length-unmet']);
    expect(report.constraints.map(({ kind, nets }) => [kind, nets])).toEqual([['length-min', [LV]]]);
    // The HV wire is 200 µm wide along y -3000: lobe copper stays 1500 µm below its edge.
    expect(Math.max(...ysOf(result.wiring, LV))).toBeLessThanOrEqual(-3000 - 100 - 1500 - 100);
    expect(lengthUm(CREEPAGE, result.wiring, LV)).toBeGreaterThan(40000);
  });

  it('lets them rise up to the clearance without the rule', () => {
    const result = tune(LV_MIN);
    expect(verified(LV_MIN, result).constraints).toEqual([]);
    expect(Math.max(...ysOf(result.wiring, LV))).toBeGreaterThan(-3000 - 100 - 1500 - 100);
  });
});

describe('nets of more than two pins', () => {
  it('are skipped without a length rule that names two pins', () => {
    for (const advanced of [{ lengthRules: [{ net: 'TREE', minUm: 25000 }] }, { lengthRules: [{ net: 'TREE', minUm: 25000, fromPin: T1 }] }]) {
      const result = tune(advanced);
      expect(result.diagnostics).toEqual([
        { severity: 'warning', code: 'length-branched-net-skipped', message: 'net "TREE" has 3 pins and no length rule that names two of them: its length is not tuned' },
      ]);
      expect(othersUntouched(result)).toBe(true);
    }
  });

  it('count towards the aim of a match group as the verifier measures them, though they are not tuned', () => {
    // TREE is 30000 from T1 to T2, more than the 29000 of BUS3.
    const advanced: AdvancedRuleOptions = { matchGroups: [{ name: 'mixed', nets: ['BUS3', 'TREE'], toleranceUm: 50 }] };
    const result = tune(advanced);
    expect(codes(result)).toEqual(['length-branched-net-skipped']);
    expect(verified(advanced, result).constraints).toEqual([]);
    expect(Math.abs(lengthUm(advanced, result.wiring, BUS3) - 30000)).toBeLessThanOrEqual(50);
    expect(othersUntouched(result, BUS3)).toBe(true);
  });

  it('are tuned between the pins of their length rule, only on the path between them', () => {
    const result = tune(TREE_PINS);
    expect(verified(TREE_PINS, result).constraints).toEqual([]);
    const length = lengthUm(TREE_PINS, result.wiring, TREE);
    expect(length).toBeGreaterThanOrEqual(25000);
    expect(length).toBeLessThan(25001);
    // The trunk beyond the branch, towards T2, keeps its straight line.
    const trunk = wiresOf(result.wiring, TREE)[0]?.points ?? [];
    expect(trunk.filter(({ x, y }) => x > 700000 && y !== -200000)).toEqual([]);
  });
});

describe('a boxed-in channel', () => {
  it('leaves the net as it is and warns that its length is unmet', () => {
    const result = tune(BOX_MIN);
    expect(result.diagnostics).toEqual([
      { severity: 'warning', code: 'length-unmet', message: 'net "BOX" is 30000 µm long, less than the 40000 µm of its length rule' },
    ]);
    expect(othersUntouched(result)).toBe(true);
    expect(verified(BOX_MIN, result).constraints).toEqual([{ kind: 'length-min', nets: [BOX], actualUm: 30000, targetUm: 40000 }]);
  });
});

describe('from DSN to SES', () => {
  it('gives tuned wiring that the verifier finds clean after a round trip through an SES', () => {
    for (const advanced of [SOLVABLE, CREEPAGE, BOX_MIN]) {
      const result = tune(advanced);
      const { content, diagnostics } = parseSes(writeSes(board, result.wiring), board);
      expect(diagnostics).toEqual([]);
      if (content === undefined) throw new Error('the SES did not parse');
      const report = verifyBoardWithConstraints(board, content.routed, undefined, advanced);
      expect([report.routerIntroduced, report.preExisting, report.unrouted]).toEqual([[], [], 0]);
      expect(report.constraints).toEqual(verified(advanced, result).constraints);
      if (advanced === SOLVABLE) expect(report.constraints).toEqual([]);
    }
  });
});
