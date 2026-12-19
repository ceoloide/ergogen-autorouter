import { describe, expect, it } from 'vitest';
import { umToUnits } from '../../src/geom/units.js';
import { type AdvancedRuleOptions, type ClearanceItem, resolveRules } from '../../src/model/rules.js';
import { structureViolations } from '../../src/verify/structure.js';
import { copperItems, indexCopper } from '../../src/verify/clearance.js';
import { DP_N, DP_P, HV, LEN, LV, PAIR, TREE, fixtureBoard } from '../fixtures/advanced-rules/board.js';
import { A, C, fixtureBoard as fourLayerBoard } from '../fixtures/blind-buried/board.js';

const board = fixtureBoard();
const wire = (net: number | null): ClearanceItem => ({ kind: 'wire', net });
const pad = (net: number | null): ClearanceItem => ({ kind: 'pad', net, smd: true });
const PAIR_RULE = { positive: 'DP_P', negative: 'DP_N', gapUm: 750 } as const;

describe('resolveRules without advanced rules', () => {
  it('has no creepage, no tables, the class widths, and allows stacked vias', () => {
    const rules = resolveRules(board);
    expect(rules.creepageRequired(wire(HV), wire(LV), 0)).toBe(0);
    expect([rules.creepageRules, rules.diffPairs, rules.lengthRules, rules.matchGroups]).toEqual([[], [], [], []]);
    expect(rules.wireWidth(DP_P)).toBe(2000);
    expect(rules.allowStackedVias).toBe(true);
    expect(resolveRules(board, {}, { allowStackedVias: false }).allowStackedVias).toBe(false);
  });
});

describe('creepageRequired', () => {
  const rules = resolveRules(board, {}, {
    creepageRules: [
      { netsA: ['HV'], netsB: ['LV', 'LEN'], clearanceUm: 4000 },
      { netsA: ['LEN'], netsB: ['HV'], clearanceUm: 6000.04 },
    ],
  });

  it.each<[string, ClearanceItem, ClearanceItem, number]>([
    ['between the sides of a rule', pad(HV), wire(LV), 40000],
    ['in either order', wire(LV), pad(HV), 40000],
    ['the largest of the rules that apply', wire(HV), wire(LEN), 60000],
    ['0 between nets of one side', wire(LV), wire(LEN), 0],
    ['0 for a net of no rule', wire(HV), wire(TREE), 0],
    ['0 within a net', wire(HV), wire(HV), 0],
    ['0 for copper without a net', wire(HV), wire(null), 0],
  ])('is %s', (_, a, b, expected) => {
    expect(rules.creepageRequired(a, b, 0)).toBe(expected);
    expect(rules.creepageRequired(a, b, 1)).toBe(expected);
  });

  it('applies to the outer layers only, unless told otherwise', () => {
    const inner = fourLayerBoard();
    const outer = resolveRules(inner, {}, { creepageRules: [{ netsA: ['A'], netsB: ['C'], clearanceUm: 1000 }] });
    expect([0, 1, 2, 3].map((layer) => outer.creepageRequired(wire(A), wire(C), layer))).toEqual([10000, 0, 0, 10000]);
    const every = resolveRules(inner, {}, { creepageRules: [{ netsA: ['A'], netsB: ['C'], clearanceUm: 1000, outerLayersOnly: false }] });
    expect([0, 1, 2, 3].map((layer) => every.creepageRequired(wire(A), wire(C), layer))).toEqual([10000, 10000, 10000, 10000]);
  });

  it('leaves `required` unchanged', () => {
    expect(rules.required(pad(HV), wire(LV))).toBe(resolveRules(board).required(pad(HV), wire(LV)));
  });
});

describe('the tables of the advanced rules', () => {
  it('are in units and by net id and pad index', () => {
    const rules = resolveRules(board, {}, {
      diffPairs: [{ ...PAIR_RULE, name: 'USB', widthUm: 250, maxSkewUm: 100, maxUncoupledLengthUm: 3000 }],
      lengthRules: [{ net: 'TREE', minUm: 1000, fromPin: { ref: 'T1', pin: '1' }, toPin: { ref: 'T3', pin: '1' } }, { net: 'LEN', maxUm: 26000 }],
      matchGroups: [{ name: 'bus', nets: ['LEN', 'TREE'], toleranceUm: 50, targetUm: 25000 }],
    });
    const padOf = (ref: string): number => board.pads.findIndex((candidate) => candidate.ref === ref);
    expect(rules.diffPairs).toEqual([{ name: 'USB', positive: DP_P, negative: DP_N, gap: 7500, width: 2500, maxUncoupledLength: 30000, maxSkew: 1000 }]);
    expect(rules.lengthRules).toEqual([
      { net: TREE, min: 10000, max: null, fromPad: padOf('T1'), toPad: padOf('T3') },
      { net: LEN, min: null, max: 260000, fromPad: null, toPad: null },
    ]);
    expect(rules.matchGroups).toEqual([{ name: 'bus', nets: [LEN, TREE], tolerance: 500, target: 250000 }]);
    expect(resolveRules(board, {}, { diffPairs: [PAIR_RULE] }).diffPairs[0]).toMatchObject({ name: null, width: null, maxSkew: null, maxUncoupledLength: null });
  });

  it.each<[string, AdvancedRuleOptions, string]>([
    ['an unknown net', { creepageRules: [{ netsA: ['HV'], netsB: ['GND'], clearanceUm: 1 }] }, 'creepageRules[0]: the board has no net "GND"'],
    ['an unknown pin', { lengthRules: [{ net: 'TREE', fromPin: { ref: 'T9', pin: '1' } }] }, 'lengthRules[0].fromPin: the net has no pin T9-1'],
    ['a pin of another net', { lengthRules: [{ net: 'TREE', toPin: { ref: 'Q1', pin: '1' } }] }, 'lengthRules[0].toPin: the net has no pin Q1-1'],
    ['a negative length', { matchGroups: [{ name: 'bus', nets: ['LEN'], toleranceUm: -1 }] }, 'matchGroups[0].toleranceUm must be a length in µm that is not negative, not -1'],
    ['a length that is not finite', { lengthRules: [{ net: 'LEN', maxUm: Number.NaN }] }, 'lengthRules[0].maxUm must be a length in µm that is not negative, not NaN'],
    ['a width of zero', { diffPairs: [{ ...PAIR_RULE, widthUm: 0 }] }, 'diffPairs[0].widthUm must be a positive length in µm, not 0'],
    ['a net in two pairs', { diffPairs: [PAIR_RULE, { positive: 'LEN', negative: 'DP_N', gapUm: 1 }] }, 'diffPairs[1]: net "DP_N" is already in a differential pair'],
    ['a pair of one net', { diffPairs: [{ positive: 'LEN', negative: 'LEN', gapUm: 1 }] }, 'diffPairs[0]: net "LEN" is already in a differential pair'],
  ])('throw RangeError for %s', (_, advanced, message) => {
    expect(() => resolveRules(board, {}, advanced)).toThrow(new RangeError(message));
  });
});

describe('the width of a differential pair (I8)', () => {
  it('is the wire width of both nets, and only theirs', () => {
    const rules = resolveRules(board, {}, { diffPairs: [{ ...PAIR_RULE, widthUm: 250 }] });
    expect([rules.wireWidth(DP_P), rules.wireWidth(DP_N), rules.wireWidth(LEN)]).toEqual([umToUnits(250), umToUnits(250), 2000]);
    expect(resolveRules(board, {}, { diffPairs: [PAIR_RULE] }).wireWidth(DP_P)).toBe(2000);
  });

  it('is accepted by the structure check, which rejects it under the class width alone', () => {
    const items = copperItems(board, PAIR);
    const copper = indexCopper(items);
    const kinds = (advanced?: AdvancedRuleOptions): string[] =>
      structureViolations(board, PAIR, items, copper, resolveRules(board, {}, advanced)).map(({ kind, a }) => `${kind} ${a.kind}${a.index}`);
    expect(kinds({ diffPairs: [{ ...PAIR_RULE, widthUm: 250 }] })).toEqual([]);
    expect(kinds()).toEqual(['width wire0', 'width wire1']);
  });
});
