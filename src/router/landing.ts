import { gap } from '../geom/distance.js';
import { type BBox, bbox } from '../geom/shapes.js';
import { atLeast } from '../geom/units.js';
import type { Board, Pad, PadCopper } from '../model/board.js';
import type { Rules } from '../model/rules.js';

/**
 * The board with each crowded landing left out, so that a wire may end anywhere in the shape of that piece of pad
 * copper. A landing is crowded where a pad of another net that the piece already conflicts with, as the board gives
 * them, comes closer to it than the clearance of a wire to that pad and half the narrowest wire of the net. Pads of
 * different nets do not overlap, so the shapes are larger than the copper there, and the landing is no surer than the
 * shape. The verifier leaves the same landings out.
 */
export function withoutCrowdedLandings(board: Board, rules: Rules): Board {
  const crowded = ({ net, smd }: Pad, { layer, shape, landing }: PadCopper): boolean => {
    if (landing === undefined || net === null) return false;
    const box = bbox(shape);
    const narrowest = Math.min(rules.minNeckWidth(net), rules.wireWidth(net));
    return board.pads.some(
      (other) =>
        other.net !== net &&
        other.copper.some((piece) => {
          if (piece.layer !== layer) return false;
          const conflicts = rules.required({ kind: 'pad', net, smd }, { kind: 'pad', net: other.net, smd: other.smd });
          const wireEnd = rules.required({ kind: 'wire', net }, { kind: 'pad', net: other.net, smd: other.smd }) + narrowest / 2;
          return (
            isNear(box, bbox(piece.shape), conflicts) && !atLeast(gap(shape, piece.shape), conflicts) && !atLeast(gap(landing, piece.shape), wireEnd)
          );
        }),
    );
  };
  const pads = board.pads.map((pad) => {
    const copper = pad.copper.map((piece) => (crowded(pad, piece) ? { layer: piece.layer, shape: piece.shape } : piece));
    return copper.every((piece, index) => piece === pad.copper[index]) ? pad : { ...pad, copper };
  });
  return pads.every((pad, index) => pad === board.pads[index]) ? board : { ...board, pads };
}

const isNear = (a: BBox, b: BBox, distance: number): boolean =>
  a.minX - distance <= b.maxX && b.minX - distance <= a.maxX && a.minY - distance <= b.maxY && b.minY - distance <= a.maxY;
