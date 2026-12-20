import { describe, expect, it } from 'vitest';
import { verifySes } from '../../src/index.js';
import type { Via, Wire, Wiring } from '../../src/model/board.js';
import { writeSes } from '../../src/ses/write.js';
import { netConnectivity } from '../../src/verify/connectivity.js';
import { verifyBoard } from '../../src/verify/verify.js';
import {
  A,
  B,
  BLIND_BOTTOM,
  BLIND_TOP,
  BURIED,
  C,
  DSN,
  F,
  IN1,
  IN2,
  KEEPOUT,
  MIDDLE,
  P1,
  P2,
  STACKED,
  THROUGH,
  type XY,
  fixtureBoard,
  via,
  wire,
} from '../fixtures/blind-buried/board.js';

const board = fixtureBoard();

/** The router-introduced violations of the routed items as text, of the given kinds only if there are any. */
function check(wires: readonly Wire[], vias: readonly Via[], kinds?: readonly string[]): string[] {
  const { routerIntroduced, preExisting } = verifyBoard(board, { wires, vias });
  expect(preExisting).toEqual([]);
  return routerIntroduced
    .filter(({ kind }) => kinds === undefined || kinds.includes(kind))
    .map(({ kind, layer, a, b }) => `${kind} ${layer ?? '-'} ${a.kind}${a.index}${b === undefined ? '' : ` ${b.kind}${b.index}`}`);
}

const COPPER = ['clearance', 'short'];
const unroutedOf = (routed: Wiring): number[] => netConnectivity(board, routed).map(({ unrouted }) => unrouted);

describe('a blind or buried via', () => {
  it('connects the layers of its padstack: blind vias and a buried via join F to B, without a violation', () => {
    // The input via of net A is apart from its pads, so it is one more connection to make.
    expect(unroutedOf({ wires: [], vias: [] })).toEqual([2, 1]);
    expect(unroutedOf(STACKED)).toEqual([1, 1]);
    expect(check(STACKED.wires, STACKED.vias)).toEqual([]);
  });

  it('connects no other layer', () => {
    // A blind via from the top cannot reach the pad on B, and a buried via cannot reach either pad.
    expect(unroutedOf({ ...STACKED, vias: [via(BLIND_TOP, P1), via(BURIED, MIDDLE), via(BLIND_TOP, P2)] })).toEqual([2, 1]);
    expect(unroutedOf({ ...STACKED, vias: [via(BURIED, P1), via(BURIED, MIDDLE), via(BLIND_BOTTOM, P2)] })).toEqual([2, 1]);
  });

  it('keeps clear only of the copper on its layers: a wire of another net may pass under it', () => {
    const under = (layer: number): Wire => wire(layer, [[P1[0] - 30000, P1[1]], [P1[0] + 30000, P1[1] - 1]], C);
    expect(check([under(IN2)], [via(BLIND_TOP, P1)], COPPER)).toEqual([]);
    expect(check([under(B)], [via(BLIND_TOP, P1)], COPPER)).toEqual([]);
    expect(check([under(IN1)], [via(BLIND_TOP, P1)], COPPER)).toEqual(['short 1 wire0 via0']);
    expect(check([under(B)], [via(THROUGH, P1)], COPPER)).toEqual(['short 3 wire0 via0']);
  });

  it('may share its position with a via of another net whose layers are not its own', () => {
    const at: XY = [100000, -150000];
    expect(check([], [via(BLIND_TOP, at), via(BLIND_BOTTOM, at, C)], COPPER)).toEqual([]);
    expect(check([], [via(BLIND_TOP, at), via(BURIED, at, C)], COPPER)).toEqual(['short 1 via0 via1']);
    expect(check([], [via(BLIND_TOP, at), via(THROUGH, at, C)], COPPER)).toEqual(['short 0 via0 via1', 'short 1 via0 via1']);
  });

  it('is anchored only by copper on its layers', () => {
    const end = wire(IN2, [P1, MIDDLE]);
    expect(check([end], [via(BLIND_TOP, P1)], ['dangling'])).toEqual(['dangling 2 wire0', 'dangling 2 wire0']);
    expect(check([end], [via(THROUGH, P1)], ['dangling'])).toEqual(['dangling 2 wire0']);
    // On P2 the blind via from the top has no copper of its net on its layers.
    expect(check([], [via(BLIND_TOP, P2)], ['dangling'])).toEqual(['dangling - via0']);
    expect(check([], [via(BLIND_BOTTOM, P2)], ['dangling'])).toEqual([]);
  });

  it('must be one of the vias of the class of its net', () => {
    const vias = [BLIND_TOP, BLIND_BOTTOM, BURIED, THROUGH].map((padstack, index) => via(padstack, [50000 + 20000 * index, -100000]));
    expect(check([], vias, ['via-padstack'])).toEqual([]);
    expect(check([], vias.map((item) => ({ ...item, net: C })), ['via-padstack'])).toEqual(['via-padstack - via0', 'via-padstack - via1', 'via-padstack - via2']);
  });

  it('is only obstructed by a rule area on its layers', () => {
    expect(check([], [via(BLIND_TOP, KEEPOUT)], ['rule-area'])).toEqual([]);
    expect(check([], [via(BLIND_BOTTOM, KEEPOUT)], ['rule-area'])).toEqual(['rule-area 2 via0 rule-area0']);
    expect(check([], [via(THROUGH, KEEPOUT)], ['rule-area'])).toEqual(['rule-area 2 via0 rule-area0']);
  });
});

describe('from DSN to SES with blind and buried vias', () => {
  it('verifies the routing that the SES holds', () => {
    // The last wire joins the input via of net A to P1.
    const complete: Wiring = {
      wires: [...STACKED.wires, wire(F, [[20000, -150000], [280000, -150000]], C), wire(F, [[100000, -100000], P1])],
      vias: [...STACKED.vias, via(THROUGH, [280000, -150000], C)],
    };
    expect(verifySes(DSN, writeSes(board, complete))).toMatchObject({ unrouted: 0, routerIntroduced: [], preExisting: [] });
    const misplaced: Wiring = { ...complete, vias: complete.vias.map((item) => (item.via === BLIND_BOTTOM ? { ...item, via: BLIND_TOP } : item)) };
    const report = verifySes(DSN, writeSes(board, misplaced));
    expect(report.nets.map(({ unrouted }) => unrouted)).toEqual([1, 0]);
    expect(report.routerIntroduced.map(({ kind, a }) => `${kind} ${a.kind}${a.index}`)).toEqual(['dangling wire1', 'dangling via2']);
  });
});
