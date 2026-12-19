import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { type ClearanceItem, type RuleOptions, resolveRules } from '../../src/model/rules.js';
import { buildClean, dsn } from './build/dsn.js';

const board = buildClean(
  dsn({
    vias: '(via Small Large)',
    rule: '(rule (width 250) (clearance 150) (clearance 50 (type smd_smd)))',
    library: `
      (padstack Small (shape (circle F 600)) (shape (circle B 600)))
      (padstack Large (shape (circle F 800.5)) (shape (circle B 800.5)))`,
    network: `(net SIG) (net PWR) (net THIN) (net LOOSE)
      (class Signal SIG (circuit (use_via Small)) (rule (width 200) (clearance 200.1)))
      (class Power PWR (circuit (use_via Large)) (rule (width 500) (clearance 300)))
      (class Thin THIN (circuit (use_via Small)) (rule (width 80) (clearance 100)))`,
  }),
);
// Net ids, in the order of the network. LOOSE is in no class.
const SIG = 0;
const PWR = 1;
const THIN = 2;
const LOOSE = 3;
const withSmdSmd = (smdSmdClearance: number | null): Board => ({ ...board, defaults: { ...board.defaults, smdSmdClearance } });

const wire = (net: number | null): ClearanceItem => ({ kind: 'wire', net });
const via = (net: number | null): ClearanceItem => ({ kind: 'via', net });
const smdPad = (net: number | null): ClearanceItem => ({ kind: 'pad', net, smd: true });
const throughPad = (net: number | null): ClearanceItem => ({ kind: 'pad', net, smd: false });

describe('required', () => {
  it.each<[string, Board, ClearanceItem, ClearanceItem, number]>([
    ['two items of one class', board, wire(SIG), wire(SIG), 2001],
    ['the larger class clearance wins', board, wire(SIG), via(PWR), 3000],
    ['a class below the structure default keeps its own', board, wire(THIN), via(THIN), 1000],
    ['a net of no class takes the structure default', board, wire(LOOSE), wire(THIN), 1500],
    ['a net-less item takes the structure default', board, wire(null), wire(THIN), 1500],
    ['a net-less item beside a wider class', board, via(null), wire(PWR), 3000],
    ['two net-less items', board, via(null), throughPad(null), 1500],
    ['two SMD pads take smd_smd, although it is smaller', board, smdPad(SIG), smdPad(PWR), 500],
    ['two net-less SMD pads take smd_smd', board, smdPad(null), smdPad(null), 500],
    ['smd_smd can be larger', withSmdSmd(4000), smdPad(SIG), smdPad(PWR), 4000],
    ['smd_smd can be zero', withSmdSmd(0), smdPad(SIG), smdPad(PWR), 0],
    ['two SMD pads without smd_smd', withSmdSmd(null), smdPad(SIG), smdPad(PWR), 3000],
    ['an SMD pad and a through pad', board, smdPad(SIG), throughPad(SIG), 2001],
    ['two through pads', board, throughPad(SIG), throughPad(THIN), 2001],
    ['an SMD pad and a wire', board, smdPad(SIG), wire(SIG), 2001],
    ['an SMD pad and a via', board, smdPad(SIG), via(SIG), 2001],
  ])('%s', (_, on, a, b, expected) => {
    const rules = resolveRules(on);
    expect(rules.required(a, b)).toBe(expected);
    expect(rules.required(b, a)).toBe(expected);
  });

  it('ignores the options', () => {
    const rules = resolveRules(board, { edgeClearance: 900, holeClearance: 900, minNeckWidth: 900 });
    expect(rules.required(wire(SIG), wire(null))).toBe(2001);
  });
});

describe('edge and hole clearance', () => {
  it.each<[RuleOptions | undefined, number | null, number, number]>([
    [undefined, SIG, 2001, 2001],
    [undefined, THIN, 1000, 1000],
    [undefined, LOOSE, 1500, 1500],
    [undefined, null, 1500, 1500],
    [{ edgeClearance: 500 }, SIG, 5000, 2001],
    [{ edgeClearance: 500 }, null, 5000, 1500],
    [{ holeClearance: 250.4 }, SIG, 2001, 2504],
    [{ holeClearance: 250.4 }, null, 1500, 2504],
    [{ edgeClearance: 0, holeClearance: 0 }, PWR, 0, 0],
    [{ minNeckWidth: 500 }, PWR, 3000, 3000],
  ])('options %o, net %s: edge %i, hole %i', (options, net, edge, hole) => {
    const rules = resolveRules(board, options);
    expect({ edge: rules.edgeClearance(net), hole: rules.holeClearance(net) }).toEqual({ edge, hole });
  });
});

describe('widths and vias', () => {
  it.each([
    { name: 'SIG', net: SIG, width: 2000, neck: 1000, diameter: 6000 },
    { name: 'PWR', net: PWR, width: 5000, neck: 1000, diameter: 8005 },
    { name: 'THIN', net: THIN, width: 800, neck: 800, diameter: 6000 },
    { name: 'LOOSE', net: LOOSE, width: 2500, neck: 1000, diameter: 6000 },
  ])('$name: wire $width, neck $neck, via $diameter', ({ net, width, neck, diameter }) => {
    const rules = resolveRules(board);
    expect(rules.wireWidth(net)).toBe(width);
    expect(rules.minNeckWidth(net)).toBe(neck);
    expect(rules.viaDiameter(net)).toBe(diameter);
  });

  it('minNeckWidth takes an override in µm, for every class', () => {
    const rules = resolveRules(board, { minNeckWidth: 127.5 });
    expect([SIG, PWR, THIN].map((net) => rules.minNeckWidth(net))).toEqual([1275, 1275, 1275]);
    expect(rules.wireWidth(SIG)).toBe(2000);
  });

  it('minimums.width floors the minimum neck width, given or not', () => {
    const floored = resolveRules(board, { minimums: { width: 150 } });
    expect([SIG, PWR, THIN].map((net) => floored.minNeckWidth(net))).toEqual([1500, 1500, 1500]);
    expect(resolveRules(board, { minNeckWidth: 120, minimums: { width: 110 } }).minNeckWidth(SIG)).toBe(1200);
    expect(resolveRules(board, { minNeckWidth: 100, minimums: { width: 110 } }).minNeckWidth(SIG)).toBe(1100);
    expect(resolveRules(board, { minimums: { clearance: 500 } }).minNeckWidth(THIN)).toBe(800);
  });
});

it('a net that the board does not have is an error, not a default', () => {
  expect(() => resolveRules(board).required(wire(4), wire(SIG))).toThrow(RangeError);
});
