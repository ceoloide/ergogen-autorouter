import type { Point } from '../../src/geom/point.js';
import type { Board, Wiring } from '../../src/model/board.js';
import { EMPTY_WIRING } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { readFixture } from '../helpers/fixtures.js';

export function wiredBoard(): Board {
  return loadBoard(readFixture('ses/wired.dsn')).board;
}

/** A board whose nets have the given names and whose only content is that and a via padstack `V`. */
export function boardWithNets(names: readonly string[], wiring: Wiring = EMPTY_WIRING): Board {
  const { board } = loadBoard(`(pcb nets (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal)) (via V) (rule (width 200) (clearance 200)))
    (library (padstack V (shape (circle F 600)) (shape (circle B 600)) (attach off)))
    (network ${names.map((name) => `(net "${name}")`).join(' ')}))`);
  return { ...board, wiring };
}

export function points(...coordinates: readonly (readonly [number, number])[]): Point[] {
  return coordinates.map(([x, y]) => ({ x, y }));
}

/** Copper to add to `wiredBoard`, with the nets out of board order. */
export const ROUTED: Wiring = {
  wires: [
    { net: 1, layer: 2, width: 2000, points: points([30002, -20000], [-5, 0]), origin: 'router' },
    { net: 0, layer: 0, width: 2000, points: points([60000, -50000], [70000, -50000], [70000, -60000]), origin: 'router' },
    { net: 0, layer: 2, width: 2000, points: points([1, 2], [3, 4]), origin: 'router' },
  ],
  vias: [{ net: 0, at: { x: 70000, y: -60000 }, via: 0, origin: 'router' }],
};
