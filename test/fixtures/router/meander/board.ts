import type { Board, LayerId, NetId, Wire, Wiring } from '../../../../src/model/board.js';
import { loadBoard } from '../../../../src/model/load.js';
import { readFixture } from '../../../helpers/fixtures.js';

/**
 * A board of 100 × 80 mm with one part per case, all lengths in µm. Every class rule is 200 µm wide with a clearance
 * of 200 µm, so a lobe needs a spacing of 400.2 µm with the guard band. The pads are 400 µm, those of the pair 250 µm.
 * - SINGLE: S1 (5000, -5000) to S2 (35000, -5000), with room on both sides;
 * - the bus BUS0 to BUS3: 1500 apart from y -15000 down to -19500, all from x 5000, to x 25000, 28000, 31000 and 34000,
 *   between a GND wire 700 above it, too close for most of a lobe, and one 1500 below it;
 * - the differential pair DP_P from P1 (5000, -30000) to P2 (45000, -30000), and DP_N 450 below it from N1 to N2 at
 *   x 45800, so that DP_N is 800 longer;
 * - HV along y -3000 in the input wiring, LV 2000 below it from L1 (55000, -5000) to L2 (85000, -5000), and a GND wire
 *   500 below LV, which leaves LV room only towards HV;
 * - TREE with the pads T1 (55000, -20000), T2 (85000, -20000) and T3 (70000, -26000);
 * - BOX from K1 (55000, -35000) to K2 (85000, -35000), between GND wires 500 above and below it;
 * - DIAG on a 45° diagonal from D1 (5000, -40000) to D2 (25000, -60000).
 */
export const DSN = readFixture('router/meander/board.dsn');

export const SINGLE: NetId = 0;
export const BUS0: NetId = 1;
export const BUS1: NetId = 2;
export const BUS2: NetId = 3;
export const BUS3: NetId = 4;
export const DP_P: NetId = 5;
export const DP_N: NetId = 6;
export const HV: NetId = 7;
export const LV: NetId = 8;
export const TREE: NetId = 10;
export const BOX: NetId = 11;
export const DIAG: NetId = 12;
export const F: LayerId = 0;

export function fixtureBoard(): Board {
  const { board, diagnostics } = loadBoard(DSN);
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
}

type XY = readonly [x: number, y: number];

/** A router wire of 200 µm on F; points in µm. */
const wire = (net: NetId, points: readonly XY[]): Wire => ({
  net,
  layer: F,
  width: 2000,
  points: points.map(([x, y]) => ({ x: x * 10, y: y * 10 })),
  origin: 'router',
});

/** A straight wire from pad to pad for every net, the trunk of TREE from T1 to T2 with a branch to T3 from its middle. */
export const ROUTED: Wiring = {
  wires: [
    wire(SINGLE, [[5000, -5000], [35000, -5000]]),
    wire(BUS0, [[5000, -15000], [25000, -15000]]),
    wire(BUS1, [[5000, -16500], [28000, -16500]]),
    wire(BUS2, [[5000, -18000], [31000, -18000]]),
    wire(BUS3, [[5000, -19500], [34000, -19500]]),
    wire(DP_P, [[5000, -30000], [45000, -30000]]),
    wire(DP_N, [[5000, -30450], [45800, -30450]]),
    wire(LV, [[55000, -5000], [85000, -5000]]),
    wire(TREE, [[55000, -20000], [85000, -20000]]),
    wire(TREE, [[70000, -20000], [70000, -26000]]),
    wire(BOX, [[55000, -35000], [85000, -35000]]),
    wire(DIAG, [[5000, -40000], [25000, -60000]]),
  ],
  vias: [],
};
