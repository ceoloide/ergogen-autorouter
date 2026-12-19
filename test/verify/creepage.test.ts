import { describe, expect, it } from 'vitest';
import { region } from '../../src/geom/shapes.js';
import { type Board, EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import type { Violation } from '../../src/verify/report.js';
import { verifyBoard, verifyBoardWithConstraints } from '../../src/verify/verify.js';
import { LV_WIRE, fixtureBoard, withoutSlot } from '../fixtures/advanced-rules/board.js';

const board = fixtureBoard();
const ROUTED: Wiring = { wires: [LV_WIRE], vias: [] };

const creepage = (clearanceUm: number, outerLayersOnly?: boolean) => ({
  creepageRules: [{ netsA: ['HV'], netsB: ['LV'], clearanceUm, ...(outerLayersOnly === undefined ? {} : { outerLayersOnly }) }],
});

/** The creepage violations as text, with the gap in µm. */
const describeAll = (violations: readonly Violation[]): string[] =>
  violations
    .filter(({ kind }) => kind === 'creepage')
    .map(({ a, b, layer, gap = NaN, required }) => `${a.kind}${a.index} ${b?.kind}${b?.index} layer ${layer}: ${Number((gap / 10).toFixed(6))} < ${required}`);

function check(on: Board, clearanceUm: number, routed: Wiring = ROUTED): { router: string[]; input: string[] } {
  const report = verifyBoardWithConstraints(on, routed, undefined, creepage(clearanceUm));
  expect(report.constraints).toEqual([]);
  return { router: describeAll(report.routerIntroduced), input: describeAll(report.preExisting) };
}

describe('creepage', () => {
  it('is the straight gap without a slot: at the rule passes, a unit above it fails', () => {
    // HV1 to the LV wire: 6200 - 500 - 100; HV1 to LV1: 6200 - 1000.
    expect(check(withoutSlot(board), 5200)).toEqual({ router: [], input: [] });
    expect(check(withoutSlot(board), 5200.1)).toEqual({ router: [], input: ['pad0 pad1 layer 0: 5200 < 52001'] });
    expect(check(withoutSlot(board), 5600)).toEqual({ router: [], input: ['pad0 pad1 layer 0: 5200 < 56000'] });
    expect(check(withoutSlot(board), 5600.1)).toEqual({ router: ['pad0 wire0 layer 0: 5600 < 56001'], input: ['pad0 pad1 layer 0: 5200 < 56001'] });
  });

  it('goes around the slot: at the surface distance passes, a unit above it fails', () => {
    // HV1 to the LV wire: 5000 + 200 + 3000 - 600; HV1 to LV1: 5000 + 200 + 5000 - 1000.
    expect(check(board, 7600)).toEqual({ router: [], input: [] });
    expect(check(board, 7600.1)).toEqual({ router: ['pad0 wire0 layer 0: 7600 < 76001'], input: [] });
    expect(check(board, 9200)).toEqual({ router: ['pad0 wire0 layer 0: 7600 < 92000'], input: [] });
    expect(check(board, 9200.1)).toEqual({ router: ['pad0 wire0 layer 0: 7600 < 92001'], input: ['pad0 pad1 layer 0: 9200 < 92001'] });
  });

  it('goes around the outline only when it is enforced', () => {
    // An outline around HV1 alone, from (0, 0) to (10000, -16000) µm: it separates HV1 from LV1 and the LV wire.
    const ring = { points: [{ x: 0, y: 0 }, { x: 100000, y: 0 }, { x: 100000, y: -160000 }, { x: 0, y: -160000 }] };
    const around = (enforced: boolean): Board => ({ ...withoutSlot(board), outline: { shape: region([ring], true), enforced } });
    expect(check(around(true), 5600.1)).toEqual({ router: [], input: [] });
    expect(check(around(false), 5600.1)).toEqual({ router: ['pad0 wire0 layer 0: 5600 < 56001'], input: ['pad0 pad1 layer 0: 5200 < 56001'] });
  });

  it('is measured on the shared layer only, also when every layer is under the rule', () => {
    const onBack: Wiring = { wires: [{ ...LV_WIRE, layer: 1 }], vias: [] };
    expect(check(board, 7600.1, onBack).router).toEqual([]);
    const report = verifyBoardWithConstraints(board, onBack, undefined, creepage(7600.1, false));
    expect(describeAll(report.routerIntroduced)).toEqual([]);
  });

  it('is not checked without a rule, nor by verifyBoard', () => {
    expect(describeAll(verifyBoardWithConstraints(withoutSlot(board), ROUTED).routerIntroduced)).toEqual([]);
    expect(describeAll(verifyBoard(withoutSlot(board), ROUTED).routerIntroduced)).toEqual([]);
  });

  it('leaves the frozen report shape of verifyBoard unchanged', () => {
    const { constraints, ...rest } = verifyBoardWithConstraints(board, ROUTED);
    expect(constraints).toEqual([]);
    expect(verifyBoard(board, ROUTED)).toStrictEqual(rest);
    expect(Object.keys(verifyBoard(board, EMPTY_WIRING)).sort()).toEqual(['nets', 'preExisting', 'routerIntroduced', 'unrouted']);
  });
});
