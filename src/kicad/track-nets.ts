import { intersects } from '../geom/distance.js';
import { type BBox, type Shape, bbox, capsule, circle } from '../geom/shapes.js';
import { EPS } from '../geom/units.js';
import type { Board, LayerId } from '../model/board.js';

/** The nets of the wiring after `trackNets`, by index into the board's wires and vias. */
export interface TrackNets {
  readonly wires: readonly (string | undefined)[];
  readonly vias: readonly (string | undefined)[];
  /** How many items have another net than their tag. */
  readonly changed: number;
}

interface Piece {
  /** Index into the items: wires first, then vias. */
  readonly item: number;
  readonly layer: LayerId;
  readonly shape: Shape;
  readonly box: BBox;
}

const overlaps = (a: BBox, b: BBox): boolean =>
  a.minX <= b.maxX + EPS && b.minX <= a.maxX + EPS && a.minY <= b.maxY + EPS && b.minY <= a.maxY + EPS;

/**
 * The net that KiCad gives each track and via on load (B19). Tracks and vias whose copper touches on a layer form a
 * group. If the pads that a group touches have exactly one net between them, every item of the group takes it;
 * otherwise each keeps its tag, and one without a tag has no net. `padNet` is the net of a pad of the board as the
 * KiCad file gives it, before any normalisation.
 */
export function trackNets(board: Board, padNet: (pad: number) => string | undefined): TrackNets {
  const { wires, vias } = board.wiring;
  const tags = [...wires, ...vias].map(({ net }) => (net === null ? undefined : board.nets[net]?.name));
  const piece = (item: number, layer: LayerId, shape: Shape): Piece => ({ item, layer, shape, box: bbox(shape) });
  const pieces = [
    ...wires.flatMap(({ layer, width, points }, item) =>
      points.slice(1).map((to, index) => piece(item, layer, capsule(points[index] ?? to, to, width / 2))),
    ),
    ...vias.flatMap(({ at, via }, index) => {
      const shape = circle(at, (board.vias[via]?.diameter ?? 0) / 2);
      return board.layers.map(({ id }) => piece(wires.length + index, id, shape));
    }),
  ];

  const parent = tags.map((_, item) => item);
  const root = (item: number): number => {
    let at = item;
    while (parent[at] !== at) at = parent[at] ?? at;
    return at;
  };
  // From left to right, so that a piece is compared only with those that start before it ends.
  const sorted = [...pieces].sort((a, b) => a.box.minX - b.box.minX);
  sorted.forEach((a, index) => {
    for (let next = index + 1; next < sorted.length; next++) {
      const b = sorted[next];
      if (b === undefined || b.box.minX > a.box.maxX + EPS) break;
      if (a.layer !== b.layer || !overlaps(a.box, b.box)) continue;
      const rootA = root(a.item);
      const rootB = root(b.item);
      if (rootA !== rootB && intersects(a.shape, b.shape)) parent[rootB] = rootA;
    }
  });

  const padNets = new Map<number, Set<string>>();
  for (const { id, copper } of board.pads) {
    const net = padNet(id);
    if (net === undefined) continue;
    for (const { layer, shape } of copper) {
      const box = bbox(shape);
      for (const other of pieces) {
        if (other.layer !== layer || !overlaps(box, other.box) || !intersects(shape, other.shape)) continue;
        const group = root(other.item);
        padNets.set(group, (padNets.get(group) ?? new Set()).add(net));
      }
    }
  }

  const nets = tags.map((tag, item) => {
    const [only, ...more] = padNets.get(root(item)) ?? [];
    return only !== undefined && more.length === 0 ? only : tag;
  });
  return {
    wires: nets.slice(0, wires.length),
    vias: nets.slice(wires.length),
    changed: nets.filter((net, item) => net !== tags[item]).length,
  };
}
