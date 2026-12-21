import { bbox } from '../geom/shapes.js';
import type { Board } from './board.js';
import { UNITS_PER_UM } from './unsupported.js';

/** A summary of a board, for reports. Observational only: nothing in the router reads it. */
export interface BoardMetrics {
  readonly nets: number;
  /** The nets with at least two pads. */
  readonly routableNets: number;
  readonly layers: number;
  /** The layers that wires may use: those that are not power layers with a plane. */
  readonly routableLayers: number;
  /** Of the outline, or of the copper of the pads if it has none, in µm to 2 decimals. */
  readonly widthUm: number;
  readonly heightUm: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** The extent of the outline, or else of the pad copper, in units. Null if neither has a finite point. */
function extent(board: Board): { readonly width: number; readonly height: number } | null {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  const include = (box: ReturnType<typeof bbox>): void => {
    [minX, minY, maxX, maxY] = [Math.min(minX, box.minX), Math.min(minY, box.minY), Math.max(maxX, box.maxX), Math.max(maxY, box.maxY)];
  };
  // The outline is an inverted region, whose box is infinite: its rings are the board.
  const skeleton = board.outline?.shape.skeleton;
  if (skeleton?.kind === 'region') {
    for (const { points } of skeleton.rings) for (const { x, y } of points) include({ minX: x, minY: y, maxX: x, maxY: y });
  } else if (board.outline !== null) {
    include(bbox(board.outline.shape));
  }
  if (!Number.isFinite(minX + minY + maxX + maxY)) {
    [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const pad of board.pads) for (const { shape } of pad.copper) include(bbox(shape));
  }
  return Number.isFinite(minX + minY + maxX + maxY) ? { width: maxX - minX, height: maxY - minY } : null;
}

export function boardMetrics(board: Board): BoardMetrics {
  const size = extent(board);
  return {
    nets: board.nets.length,
    routableNets: board.nets.filter(({ pads }) => pads.length >= 2).length,
    layers: board.layers.length,
    routableLayers: board.layers.filter(({ routable }) => routable).length,
    widthUm: size === null ? 0 : round2(size.width / UNITS_PER_UM),
    heightUm: size === null ? 0 : round2(size.height / UNITS_PER_UM),
  };
}
