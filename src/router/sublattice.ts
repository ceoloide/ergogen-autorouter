import { type Point, dot, orient, sqDist } from '../geom/point.js';
import { type BBox, bbox, capsule, circle } from '../geom/shapes.js';
import { type Board, EMPTY_WIRING, type NetConnectivity, type NetId, type Via, type Wire, type Wiring } from '../model/board.js';
import { cleanupWiring } from './cleanup.js';
import { type Fineness, type Lattice, buildLattice } from './lattice.js';
import type { Profiles } from './profiles.js';

// Refinement in parts of the board. A board whose finer lattice has more nodes than `maxLatticeNodes` is routed on a
// coarser one. Connections that are missing after that are routed again on finer lattices over the regions around
// them only, one region at a time, with all other copper fixed. The global lattice is let go first, so that no two
// lattices are held at once. Copper is kept in board units, which every lattice shares.

/** The copper of one routed connection, in board units: it outlives the lattice that it was routed on. */
export interface ConnectionCopper {
  readonly net: NetId;
  readonly wiring: Wiring;
}

/** The connections that one lattice routed: those of the whole board, or of one region. */
export type Batch = readonly ConnectionCopper[];

/** The finenesses that a region may be refined to, the finest first. */
export const REGION_FINENESS: readonly Fineness[] = [16, 8];

/** The room around the copper of a net that is missing a connection, in tracks of the finest wire profile. */
const MARGIN_TRACKS = 24;

/** Nets to route again together, and the region of the board that holds them. */
export interface Cluster {
  /** In ascending order. */
  readonly nets: readonly NetId[];
  readonly box: BBox;
}

/**
 * The lattice of fineness `k` over the part of the routing area in `regionBox`, at the pitch of `k`. Null if that has
 * more than `maxLatticeNodes` nodes.
 */
export function buildSubLattice(derivedBoard: Board, profiles: Profiles, regionBox: BBox, k: Fineness, maxLatticeNodes: number): Lattice | null {
  const lattice = buildLattice(derivedBoard, profiles, { k, maxLatticeNodes: Infinity, area: regionBox });
  return lattice.nx * lattice.ny * lattice.layers.length <= maxLatticeNodes ? lattice : null;
}

/** The board with `frozen` added to its wiring as input, so that new copper keeps clear of it and may end in it. */
export function withFrozen(board: Board, frozen: Wiring): Board {
  if (frozen.wires.length === 0 && frozen.vias.length === 0) return board;
  return {
    ...board,
    wiring: {
      wires: [...board.wiring.wires, ...frozen.wires.map((wire): Wire => ({ ...wire, origin: 'input' }))],
      vias: [...board.wiring.vias, ...frozen.vias.map((via): Via => ({ ...via, origin: 'input' }))],
    },
  };
}

/**
 * The nets that miss a connection, in clusters whose regions `fits` accepts. The region of a net is the box around all
 * its pads and wiring, with a margin, or if `fits` refuses that, the box around the two parts of it that are nearest to
 * each other; a net whose region `fits` refuses even then is left out. Overlapping regions are merged as long as
 * `fits` accepts the merged one. Planes do not count: a net can reach one near its pads. Clusters are in the order of
 * their first net.
 */
export function unroutedClusters(board: Board, profiles: Profiles, connectivity: readonly NetConnectivity[], fits: (box: BBox) => boolean): Cluster[] {
  const margin = MARGIN_TRACKS * profiles.finest;
  const regionOf = (parts: readonly (readonly BBox[])[]): BBox | null => {
    const box = union(parts.flat());
    return box === null ? null : grown(box, margin);
  };
  let clusters: Cluster[] = connectivity
    .filter(({ unrouted }) => unrouted > 0)
    .flatMap(({ net, components }) => {
      const parts = components.map(({ pads, inputWires, inputVias }) => [
        ...pads.flatMap((pad) => board.pads[pad]?.copper.map(({ shape }) => bbox(shape)) ?? []),
        ...inputWires.flatMap((index) => wireBoxes(board.wiring.wires[index])),
        ...inputVias.flatMap((index) => viaBoxes(board, board.wiring.vias[index])),
      ]);
      const whole = regionOf(parts);
      const box = whole !== null && fits(whole) ? whole : regionOf(nearestPair(parts.filter((part) => part.length > 0)));
      return box !== null && fits(box) ? [{ nets: [net], box }] : [];
    });
  for (let merged = true; merged; ) {
    merged = false;
    const next: Cluster[] = [];
    for (const cluster of clusters) {
      const other = next.findIndex(({ box }) => overlap(box, cluster.box) && fits(union([box, cluster.box]) ?? box));
      const into = next[other];
      if (into === undefined) {
        next.push(cluster);
        continue;
      }
      next[other] = { nets: [...into.nets, ...cluster.nets].sort((a, b) => a - b), box: union([into.box, cluster.box]) ?? into.box };
      merged = true;
    }
    clusters = next;
  }
  return clusters.sort((a, b) => (a.nets[0] ?? 0) - (b.nets[0] ?? 0));
}

/** The nets of `coppers` that are not in the cluster and whose copper all lies in its region. In ascending order. */
export function netsInside(board: Board, cluster: Cluster, coppers: readonly ConnectionCopper[]): NetId[] {
  return [...boxesByNet(board, coppers)]
    .filter(([net, boxes]) => !cluster.nets.includes(net) && boxes.length > 0 && boxes.every((box) => inside(box, cluster.box)))
    .map(([net]) => net)
    .sort((a, b) => a - b);
}

/**
 * The nets of `coppers` whose copper comes within `distance` of that of `batch`, by the boxes of their segments and
 * vias. In ascending order.
 */
export function netsNear(board: Board, coppers: readonly ConnectionCopper[], batch: Batch, distance: number): NetId[] {
  const near = batch.flatMap(({ wiring }) => copperBoxes(board, wiring)).map((box) => grown(box, distance));
  return [...boxesByNet(board, coppers)]
    .filter(([, boxes]) => boxes.some((box) => near.some((other) => overlap(box, other))))
    .map(([net]) => net)
    .sort((a, b) => a - b);
}

function boxesByNet(board: Board, coppers: readonly ConnectionCopper[]): Map<NetId, BBox[]> {
  const boxes = new Map<NetId, BBox[]>();
  for (const { net, wiring } of coppers) boxes.set(net, [...(boxes.get(net) ?? []), ...copperBoxes(board, wiring)]);
  return boxes;
}

const copperBoxes = (board: Board, { wires, vias }: Wiring): BBox[] => [...wires.flatMap(wireBoxes), ...vias.flatMap((via) => viaBoxes(board, via))];

/** The two parts whose boxes are nearest to each other, by the distance between their centres; the first if alone. */
function nearestPair(parts: readonly (readonly BBox[])[]): (readonly BBox[])[] {
  let best: { distance: number; pair: (readonly BBox[])[] } = { distance: Infinity, pair: parts.slice(0, 1) };
  const centres = parts.map((part) => part.map(({ minX, minY, maxX, maxY }) => ({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 })));
  for (const [i, a] of centres.entries()) {
    for (const [j, b] of centres.entries()) {
      if (j <= i) continue;
      for (const p of a) {
        for (const q of b) {
          const distance = sqDist(p, q);
          if (distance < best.distance) best = { distance, pair: [parts[i] ?? [], parts[j] ?? []] };
        }
      }
    }
  }
  return best.pair;
}

/**
 * The copper of the batches, each cleaned with `cleanupWiring` on the board with the copper of the batches before it
 * as input, so that copper may end in copper of an earlier batch. The vias of a net at the same point and of the same
 * padstack are one via.
 */
export function batchWiring(board: Board, batches: readonly Batch[]): Wiring {
  return batches.reduce((frozen: Wiring, batch) => appendBatch(board, frozen, batch), EMPTY_WIRING);
}

/** `frozen`, the result of `batchWiring` for some batches, and then the cleaned copper of one more batch. */
export function appendBatch(board: Board, frozen: Wiring, batch: Batch): Wiring {
  const cleaned = cleanupWiring(withFrozen(board, frozen), joinedCopper(batch.map(({ wiring }) => wiring)));
  return { wires: [...frozen.wires, ...cleaned.wires], vias: [...frozen.vias, ...cleaned.vias] };
}

/** The wirings one after the other, without a second via of a net at the same point. */
export function joinedCopper(wirings: readonly Wiring[]): Wiring {
  const seen = new Set<string>();
  const vias = wirings.flatMap((wiring) => wiring.vias).filter(({ net, at, via }) => {
    const key = `${net} ${via} ${at.x} ${at.y}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { wires: wirings.flatMap((wiring) => wiring.wires), vias };
}

/**
 * The indices of the coppers that own a wire or a via of the same net: whose centre lines overlap the wire over some
 * length, or that have a via of the same padstack at the same point. Another via there spans other layers.
 */
export function ownersOf(coppers: readonly Wiring[], item: { readonly wire: Wire } | { readonly via: Via }): number[] {
  return coppers.flatMap((copper, index) => {
    const owns =
      'wire' in item
        ? copper.wires.some((other) => overlaps(item.wire, other))
        : copper.vias.some(({ at, via }) => sqDist(at, item.via.at) === 0 && via === item.via.via);
    return owns ? [index] : [];
  });
}

const segmentsOf = ({ points }: Wire): (readonly [Point, Point])[] => points.slice(1).map((to, index) => [points[index] ?? to, to]);

/** Whether the centre lines have more than single points in common. */
const overlaps = (a: Wire, b: Wire): boolean =>
  a.layer === b.layer && segmentsOf(a).some(([from, to]) => segmentsOf(b).some(([start, end]) => segmentsOverlap(from, to, start, end)));

function segmentsOverlap(a: Point, b: Point, c: Point, d: Point): boolean {
  if (orient(a, b, c) !== 0 || orient(a, b, d) !== 0) return false;
  // Along ab, in units of its length squared.
  const [toC, toD] = [dot(a, b, c), dot(a, b, d)];
  return Math.min(Math.max(toC, toD), sqDist(a, b)) > Math.max(Math.min(toC, toD), 0);
}

const wireBoxes = (wire: Wire | undefined): BBox[] =>
  wire === undefined ? [] : wire.points.map((point, index) => bbox(capsule(wire.points[index - 1] ?? point, point, wire.width / 2)));

const viaBoxes = (board: Board, via: Via | undefined): BBox[] => (via === undefined ? [] : [bbox(circle(via.at, (board.vias[via.via]?.diameter ?? 0) / 2))]);

function union(boxes: readonly BBox[]): BBox | null {
  const [first, ...rest] = boxes;
  if (first === undefined) return null;
  return rest.reduce(
    (a, b) => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }),
    first,
  );
}

const grown = ({ minX, minY, maxX, maxY }: BBox, by: number): BBox => ({ minX: minX - by, minY: minY - by, maxX: maxX + by, maxY: maxY + by });

const overlap = (a: BBox, b: BBox): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

const inside = (a: BBox, b: BBox): boolean => a.minX >= b.minX && a.maxX <= b.maxX && a.minY >= b.minY && a.maxY <= b.maxY;
