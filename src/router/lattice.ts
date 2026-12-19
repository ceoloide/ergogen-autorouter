import { pointSkeletonDistance } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type BBox, bbox, capsule, circle, region } from '../geom/shapes.js';
import { GUARD, MAX_COORD } from '../geom/units.js';
import type { Board, LayerId } from '../model/board.js';
import type { Profiles } from './profiles.js';

export type Fineness = 2 | 4 | 8 | 16;

/**
 * The nodes of the search. Node (ix, iy) sits at (ix * pitch, iy * pitch) on every routable layer, so the
 * lattice is anchored at the origin of the DSN. The nodes of one layer are numbered by column: see `columnOf`.
 */
export interface Lattice {
  readonly pitch: number;
  /** Two wires of the finest class may run this many nodes apart. */
  readonly k: Fineness;
  readonly ix0: number;
  readonly iy0: number;
  readonly nx: number;
  readonly ny: number;
  /** The routable layers. The position of a layer in this array is its layer slot. */
  readonly layers: readonly LayerId[];
}

/** On a board without an enforced outline, the room around its content, in tracks of the widest wire profile. */
const MARGIN_TRACKS = 10;

/** The smallest integer P with k * P >= rho(finest + GUARD, P). */
export function pitchFor(finest: number, k: Fineness): number {
  return Math.ceil((finest + GUARD) / Math.sqrt(k * k - 0.5));
}

/**
 * The distance that two neighbouring nodes must have from a point so that the lattice edge between them, of
 * length pitch * √2 at most, stays at least `R` away from it.
 */
export function rho(R: number, pitch: number): number {
  return Math.sqrt(R * R + (pitch * pitch) / 2);
}

/**
 * Builds the lattice over the area where copper may go, or over its part in `area`. The pitch grows above `pitchFor`
 * until the number of nodes over all routable layers is at most `maxLatticeNodes`.
 * Throws `RangeError` if `maxLatticeNodes` does not allow one node per routable layer.
 */
export function buildLattice(board: Board, profiles: Profiles, options: { k: Fineness; maxLatticeNodes: number; area?: BBox | undefined }): Lattice {
  const { k, maxLatticeNodes } = options;
  const layers = board.layers.filter(({ routable }) => routable).map(({ id }) => id);
  if (!(maxLatticeNodes >= layers.length)) {
    throw new RangeError(`maxLatticeNodes is ${maxLatticeNodes}, but the board has ${layers.length} routable layers`);
  }
  const whole = routingArea(board, profiles);
  const area = options.area === undefined ? whole : {
    minX: Math.max(whole.minX, options.area.minX),
    minY: Math.max(whole.minY, options.area.minY),
    maxX: Math.min(whole.maxX, options.area.maxX),
    maxY: Math.min(whole.maxY, options.area.maxY),
  };
  let pitch = pitchFor(profiles.finest, k);
  for (;;) {
    const ix0 = firstNode(area.minX, pitch);
    const iy0 = firstNode(area.minY, pitch);
    const nx = lastNode(area.maxX, pitch) - ix0 + 1;
    const ny = lastNode(area.maxY, pitch) - iy0 + 1;
    const nodes = nx * ny * layers.length;
    if (nodes <= maxLatticeNodes) return { pitch, k, ix0, iy0, nx, ny, layers };
    pitch = Math.max(pitch + 1, Math.ceil(pitch * Math.sqrt(nodes / maxLatticeNodes)));
  }
}

/** The index of the first node at or after a coordinate. Adding 0 turns -0 into 0. */
export const firstNode = (coordinate: number, pitch: number): number => Math.ceil(coordinate / pitch) + 0;

/** The index of the last node at or before a coordinate. */
export const lastNode = (coordinate: number, pitch: number): number => Math.floor(coordinate / pitch);

/**
 * The box of the enforced outline. Without one, the box of the pads, the input wiring and the outline, with a
 * margin for wires that go around them.
 */
function routingArea(board: Board, profiles: Profiles): BBox {
  const { outline, pads, vias, wiring } = board;
  // The shape of the outline is the outside of its rings, whose own box is infinite.
  const outlineBoxes = outline?.shape.skeleton.kind === 'region' ? [bbox(region(outline.shape.skeleton.rings))] : [];
  if (outline?.enforced && outlineBoxes[0] !== undefined) return outlineBoxes[0];
  const boxes = [
    ...outlineBoxes,
    ...pads.flatMap(({ copper }) => copper.map(({ shape }) => bbox(shape))),
    ...wiring.wires.flatMap(({ points, width }) => points.map((point, index) => bbox(capsule(points[index - 1] ?? point, point, width / 2)))),
    ...wiring.vias.map(({ at, via }) => bbox(circle(at, (vias[via]?.diameter ?? 0) / 2))),
  ];
  const [first = { minX: 0, minY: 0, maxX: 0, maxY: 0 }] = boxes;
  const content = boxes.reduce(
    (a, b) => ({
      minX: Math.min(a.minX, b.minX),
      minY: Math.min(a.minY, b.minY),
      maxX: Math.max(a.maxX, b.maxX),
      maxY: Math.max(a.maxY, b.maxY),
    }),
    first,
  );
  const margin = MARGIN_TRACKS * profiles.wire.reduce((widest, { width, clearance }) => Math.max(widest, width + clearance), profiles.finest);
  // Every node must be a valid stored coordinate.
  const limit = MAX_COORD - 1;
  return {
    minX: Math.max(content.minX - margin, -limit),
    minY: Math.max(content.minY - margin, -limit),
    maxX: Math.min(content.maxX + margin, limit),
    maxY: Math.min(content.maxY + margin, limit),
  };
}

/** The column of node (ix, iy), which must be in the lattice. Columns count up along x, then along y. */
export function columnOf({ ix0, iy0, nx }: Lattice, ix: number, iy: number): number {
  return (iy - iy0) * nx + (ix - ix0);
}

/** Where the nodes of a column are. */
export function pointOf({ pitch, ix0, iy0, nx }: Lattice, column: number): Point {
  return { x: (ix0 + (column % nx)) * pitch, y: (iy0 + Math.floor(column / nx)) * pitch };
}

/** The nodes `from` to `to` of a row, both included. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * Adds the nodes nearer than `reach` to the segment ab, by row. The points of a row that are near a convex shape
 * are one interval, so only its ends need a look.
 */
export function collectSpans(rows: Map<number, Span[]>, { pitch, ix0, iy0, nx, ny }: Lattice, a: Point, b: Point, reach: number): void {
  const { skeleton } = capsule(a, b, 0);
  const [low, high] = a.y <= b.y ? [a, b] : [b, a];
  const isLevel = low.y === high.y;
  const xAt = (y: number): number => low.x + ((y - low.y) * (high.x - low.x)) / (high.y - low.y);
  const lastRow = Math.min(iy0 + ny - 1, lastNode(high.y + reach, pitch));
  for (let iy = Math.max(iy0, firstNode(low.y - reach, pitch)); iy <= lastRow; iy++) {
    const y = iy * pitch;
    const isNear = (ix: number): boolean => pointSkeletonDistance({ x: ix * pitch, y }, skeleton) < reach;
    // The point of the segment that is nearest to a near node is within `reach` of it along either axis.
    // `xAt` has no value for a level segment, which rounding can put just out of reach of the first or the last row.
    const start = isLevel || y - reach <= low.y ? low.x : xAt(y - reach);
    const end = isLevel || y + reach >= high.y ? high.x : xAt(y + reach);
    let from = Math.max(ix0, firstNode(Math.min(start, end) - reach, pitch));
    let to = Math.min(ix0 + nx - 1, lastNode(Math.max(start, end) + reach, pitch));
    while (from <= to && !isNear(from)) from += 1;
    while (from < to && !isNear(to)) to -= 1;
    if (from > to) continue;
    const row = rows.get(iy);
    if (row === undefined) rows.set(iy, [{ from, to }]);
    else row.push({ from, to });
  }
}
