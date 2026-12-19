import type { Board, LayerId, NetId, Via, Wire, Wiring } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { readFixture } from '../../helpers/fixtures.js';

export const DSN = readFixture('blind-buried/board.dsn');

/** The ids of `board.dsn`. Net A is in the class that may use every via; net C may only use THROUGH. */
export const A: NetId = 0;
export const C: NetId = 1;
export const F: LayerId = 0;
export const IN1: LayerId = 1;
export const IN2: LayerId = 2;
export const B: LayerId = 3;
export const THROUGH = 0;
export const BLIND_TOP = 1;
export const BLIND_BOTTOM = 2;
export const BURIED = 3;

export type XY = readonly [x: number, y: number];
/** The pads of net A: P1 on F, P2 on B. Those of net C are 100000 units below them. */
export const P1: XY = [20000, -50000];
export const P2: XY = [280000, -50000];
/** Where net A changes from In1 to In2. */
export const MIDDLE: XY = [150000, -50000];
/** Inside the via keepout on In2. */
export const KEEPOUT: XY = [150000, -170000];

export function fixtureBoard(): Board {
  const { board, diagnostics } = loadBoard(DSN);
  if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
  return board;
}

export const wire = (layer: LayerId, points: readonly XY[], net: NetId = A): Wire => ({
  net,
  layer,
  width: 2000,
  points: points.map(([x, y]) => ({ x, y })),
  origin: 'router',
});

export const via = (padstack: number, [x, y]: XY, net: NetId = A): Via => ({ net, at: { x, y }, via: padstack, origin: 'router' });

/** Net A from P1 on F to P2 on B through blind vias at both pads and a buried via in the middle. */
export const STACKED: Wiring = {
  wires: [wire(IN1, [P1, MIDDLE]), wire(IN2, [MIDDLE, P2])],
  vias: [via(BLIND_TOP, P1), via(BURIED, MIDDLE), via(BLIND_BOTTOM, P2)],
};
