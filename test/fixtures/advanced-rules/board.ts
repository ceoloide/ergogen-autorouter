import type { Board, LayerId, NetId, Via, Wire, Wiring } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { readFixture } from '../../helpers/fixtures.js';

/**
 * A board of 60 × 40 mm with three parts, all lengths in µm:
 * - creepage: the 1000 µm pads HV1 at (6900, -8000) and LV1 at (13100, -8000), with a 200 µm slot from y -1000 down to
 *   -12000 between them. Around its lower end, the pads are 5000 + 200 + 5000 - 1000 = 9200 apart over the surface;
 * - the differential pair DP_P from P1 (22000, -18000) to P2 (52000, -18000), and DP_N from N1 (22000, -19000) to
 *   N2 (52000, -19000), all 600 µm pads;
 * - LEN from the through pads Q1 (5000, -30000) to Q2 (25000, -30000), and TREE with the pads T1 (35000, -30000),
 *   T2 (55000, -30000) and T3 (45000, -36000).
 * Every class rule is 200 µm wide with a clearance of 200 µm.
 */
export const DSN = readFixture('advanced-rules/board.dsn');

export const HV: NetId = 0;
export const LV: NetId = 1;
export const DP_P: NetId = 2;
export const DP_N: NetId = 3;
export const LEN: NetId = 4;
export const TREE: NetId = 5;
export const F: LayerId = 0;
export const B: LayerId = 1;

export function fixtureBoard(): Board {
  const { board, diagnostics } = loadBoard(DSN);
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
}

/** The board without its slot. */
export const withoutSlot = (board: Board): Board => ({ ...board, cutouts: [] });

type XY = readonly [x: number, y: number];

/** A router wire; points and width in µm. */
export const wire = (net: NetId, layer: LayerId, points: readonly XY[], widthUm = 200): Wire => ({
  net,
  layer,
  width: widthUm * 10,
  points: points.map(([x, y]) => ({ x: x * 10, y: y * 10 })),
  origin: 'router',
});

export const via = (net: NetId, [x, y]: XY): Via => ({ net, at: { x: x * 10, y: y * 10 }, via: 0, origin: 'router' });

/** An LV wire of 200 µm from LV1 down to (13100, -20000): 8200 - 500 - 100 = 7600 from HV1 around the slot. */
export const LV_WIRE: Wire = wire(LV, F, [[13100, -8000], [13100, -20000]]);

/**
 * The pair with wires of 250 µm, 750 µm apart where coupled. DP_P is straight: 30000 long. DP_N leaves its partner
 * for 2000 down, 10000 along and 2000 back up: 34000 long. Coupled is up to the gap plus the 0.2 µm guard band, so
 * DP_N is coupled for 0.2 µm of each 2000 µm jog and uncoupled for 1999.8 + 10000 + 1999.8 = 13999.6 µm.
 */
export const PAIR: Wiring = {
  wires: [
    wire(DP_P, F, [[22000, -18000], [52000, -18000]], 250),
    wire(DP_N, F, [[22000, -19000], [30000, -19000], [30000, -21000], [40000, -21000], [40000, -19000], [52000, -19000]], 250),
  ],
  vias: [],
};

/**
 * LEN on F from Q1 7000 along and down a 3-4-5 diagonal of 5000, through a via, then on B 10000 along and 4000 up to
 * Q2: 26000.
 */
export const LEN_ROUTE: Wiring = {
  wires: [wire(LEN, F, [[5000, -30000], [12000, -30000], [15000, -34000]]), wire(LEN, B, [[15000, -34000], [25000, -34000], [25000, -30000]])],
  vias: [via(LEN, [15000, -34000])],
};

/** A dead-end stub of LEN in the input wiring, 3000 long, from the middle of the first B segment of `LEN_ROUTE`. */
export const LEN_STUB: Wire = { ...wire(LEN, B, [[20000, -34000], [20000, -37000]]), origin: 'input' };

/** TREE: T1 to T2 in one straight wire of 20000, and a branch of 6000 to T3 from its middle. T1 and T2 are 16000 from T3. */
export const TREE_ROUTE: Wiring = {
  wires: [wire(TREE, F, [[35000, -30000], [55000, -30000]]), wire(TREE, F, [[45000, -30000], [45000, -36000]])],
  vias: [],
};

export const merge = (...wirings: readonly Wiring[]): Wiring => ({
  wires: wirings.flatMap(({ wires }) => wires),
  vias: wirings.flatMap(({ vias }) => vias),
});
