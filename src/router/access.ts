import { contains, gap, intersects, pointSkeletonDistance } from '../geom/distance.js';
import { type Point, cross, dot, sqDist } from '../geom/point.js';
import { type Shape, type Skeleton, capsule, circle } from '../geom/shapes.js';
import { EPS, GUARD, roundHalfEven, umToUnits } from '../geom/units.js';
import type { Board, LayerId, NetId, Pad, Wire } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import { type Lattice, type Span, collectSpans, columnOf, firstNode, lastNode } from './lattice.js';
import type { Profiles } from './profiles.js';
import { type StaticMaps, itemsOf, wireLegal } from './static-maps.js';

/** A node inside fixed copper of its net where a wire of the net may end. */
export interface OnNetNode {
  readonly net: NetId;
  readonly layerSlot: number;
  readonly column: number;
  /** The copper, as an index into the list of the board. A node inside two items is listed once for each. */
  readonly item: { readonly kind: 'pad' | 'input-wire' | 'input-via' | 'plane'; readonly index: number };
}

/** A straight wire off the lattice, from inside a pad without an on-net node on the layer to a node. */
export interface EntrySegment {
  /** Index into `Access.entries`. */
  readonly id: number;
  /** Index into `Board.pads`. */
  readonly pad: number;
  readonly net: NetId;
  readonly layer: LayerId;
  readonly anchor: Point;
  readonly anchorKind: 'center' | 'edge';
  /** The column of `end`. */
  readonly column: number;
  readonly end: Point;
  /** At most the width of the class, and not below the minimum neck width unless it is the width of the class. */
  readonly width: number;
  /** Whether a full-width wire may go on from `end`, or `end` is only good for being in other fixed copper of the net. */
  readonly endsIn: 'node' | 'own-copper';
}

/**
 * The best way to end a wire at a pad, on any layer. From the best to the worst:
 * - `full-width-center`: a wire of the class width can run straight from the pad centre to an on-net node of the
 *   pad, or to the end of an entry segment.
 * - `on-net-node`: not so, but the pad has an on-net node.
 * - `necked-center`, `necked-edge`: only an entry segment reaches the pad, from this kind of anchor.
 * - `in-plane`, `necked-to-plane`: not produced yet.
 */
export type AccessKind = 'full-width-center' | 'on-net-node' | 'necked-center' | 'necked-edge' | 'in-plane' | 'necked-to-plane' | 'none';

export interface Access {
  /** Those in pads by pad, then layer slot, then column. After them those in input wires, and then in input vias, in the same way. */
  readonly onNet: readonly OnNetNode[];
  /** By pad, then layer slot, then column. */
  readonly entries: readonly EntrySegment[];
  /** One per pad of a net with at least two pads, in the order of the pads. */
  readonly terminals: readonly { readonly pad: number; readonly kind: AccessKind }[];
}

/** How far entry segments reach beyond the keep-away of a wire around the pad, in pitches. */
const REACH_PITCHES = 3;

/** How far an edge anchor is inside the pad. More than the error with which KiCad approximates a curved pad. */
const EDGE_INSET = umToUnits(10);

/** Finds where the wires of each net may end at its pads and input wiring (ARCHITECTURE section 3.4, Pad access). */
export function buildAccess(board: Board, rules: Rules, profiles: Profiles, maps: StaticMaps): Access {
  const { lattice } = maps;
  const items = itemsOf(board, rules).filter(({ kind }) => kind !== 'via-keepout');
  const obstacles = lattice.layers.map((slotLayer) => items.filter(({ layer }) => layer === null || layer === slotLayer));
  const onNet: OnNetNode[] = [];
  const entries: EntrySegment[] = [];

  /** Adds the on-net nodes of the pad on one layer, or else its entry segments. */
  const accessOnLayer = (pad: Pad, net: NetId, layerSlot: number, layer: LayerId): AccessKind => {
    const { center } = pad;
    const copper = copperOn(pad, layer);
    if (copper.length === 0) return 'none';
    const inPad = (p: Point): boolean => copper.some((shape) => contains(shape, p));
    const profile = profiles.wireOf(net);
    const isLegal = (column: number): boolean => wireLegal(maps, net, profile, layerSlot, column);

    const classWidth = rules.wireWidth(net);
    // A wire of the class width is not a neck, so a minimum above that width does not rule it out.
    const minWidth = Math.min(rules.minNeckWidth(net), classWidth);
    const clearance = profiles.wire[profile]?.clearance ?? 0;
    const circumradius = Math.max(...copper.map((shape) => farthest(center, shape)));
    const reach = circumradius + classWidth / 2 + clearance + GUARD + REACH_PITCHES * lattice.pitch;

    // What a wire within reach could come too close to. Rounding may move an edge anchor out by less than a unit.
    const foreign = (obstacles[layerSlot] ?? [])
      .filter(({ owner }) => owner !== net + 1)
      .map(({ shape, required }) => ({ shape, keepAway: required({ kind: 'wire', net }) + GUARD }))
      .filter(({ shape, keepAway }) => pointSkeletonDistance(center, shape.skeleton) - shape.radius < reach + 1 + classWidth / 2 + keepAway);
    /** The widest wire from a to b that is legal on the real copper, at most `classWidth`. Any result below `minWidth` means none. */
    const widest = (a: Point, b: Point): number => {
      const line = capsule(a, b, 0);
      let width = classWidth;
      for (const { shape, keepAway } of foreign) {
        width = Math.min(width, Math.floor(2 * (gap(line, shape) - keepAway + EPS)));
        if (width < minWidth) break;
      }
      return width;
    };

    const inside = nodesAround(lattice, center, circumradius).filter(({ column, at }) => isLegal(column) && inPad(at));
    if (inside.length > 0) {
      for (const { column } of inside) onNet.push({ net, layerSlot, column, item: { kind: 'pad', index: pad.id } });
      return inPad(center) && inside.some(({ at }) => widest(center, at) === classWidth) ? 'full-width-center' : 'on-net-node';
    }

    const otherCopper = fixedCopper(board, net, layer)
      .filter(({ item, shape }) => !(item.kind === 'pad' && item.index === pad.id) && intersects(circle(center, reach), shape));
    const ends = nodesAround(lattice, center, reach).flatMap(({ column, at }): Pick<EntrySegment, 'column' | 'end' | 'endsIn'>[] => {
      if (isLegal(column)) return [{ column, end: at, endsIn: 'node' }];
      return otherCopper.some(({ shape }) => contains(shape, at)) ? [{ column, end: at, endsIn: 'own-copper' }] : [];
    });
    /** Adds the entry segments from the anchors that `anchorFor` gives for each end, and returns their widest width. */
    const addEntries = (anchorKind: EntrySegment['anchorKind'], anchorFor: (end: Point) => Point | null): number => {
      let widestEntry = 0;
      for (const { column, end, endsIn } of ends) {
        const anchor = anchorFor(end);
        if (anchor === null || sqDist(anchor, end) === 0) continue;
        const width = widest(anchor, end);
        if (width < minWidth) continue;
        entries.push({ id: entries.length, pad: pad.id, net, layer, anchor, anchorKind, column, end, width, endsIn });
        widestEntry = Math.max(widestEntry, width);
      }
      return widestEntry;
    };
    const fromCenter = inPad(center) ? addEntries('center', () => center) : 0;
    if (fromCenter > 0) return fromCenter === classWidth ? 'full-width-center' : 'necked-center';
    return addEntries('edge', (end) => edgeAnchor(copper, center, end)) > 0 ? 'necked-edge' : 'none';
  };

  const terminals = board.pads.flatMap((pad) => {
    const { id, net } = pad;
    if (net === null || profiles.wireOf(net) < 0) return [];
    return [{ pad: id, kind: best(lattice.layers.map((layer, layerSlot) => accessOnLayer(pad, net, layerSlot, layer))) }];
  });

  /** Adds the on-net nodes of an input item on one layer, where its copper is within `radius` of the line through the points. */
  const accessOnWiring = (item: OnNetNode['item'], net: NetId | null, layer: LayerId, points: readonly Point[], radius: number): void => {
    const layerSlot = lattice.layers.indexOf(layer);
    const profile = net === null ? -1 : profiles.wireOf(net);
    if (net === null || profile < 0 || layerSlot < 0) return;
    const rows = new Map<number, Span[]>();
    for (const [a, b] of segmentsOf(points)) collectSpans(rows, lattice, a, b, radius + EPS);
    const columns = new Set<number>();
    for (const [iy, spans] of rows) {
      for (const { from, to } of spans) for (let ix = from; ix <= to; ix++) columns.add(columnOf(lattice, ix, iy));
    }
    for (const column of [...columns].sort((a, b) => a - b)) {
      if (wireLegal(maps, net, profile, layerSlot, column)) onNet.push({ net, layerSlot, column, item });
    }
  };
  const { wires, vias } = board.wiring;
  wires.forEach(({ net, layer, points, width }, index) => accessOnWiring({ kind: 'input-wire', index }, net, layer, points, width / 2));
  vias.forEach(({ net, at, via }, index) => {
    for (const layer of lattice.layers) accessOnWiring({ kind: 'input-via', index }, net, layer, [at, at], viaRadius(board, via));
  });
  return { onNet, entries, terminals };
}

/** The pads, input wires and input vias of a net on one layer, piece by piece. */
export function fixedCopper(board: Board, net: NetId, layer: LayerId): { readonly item: OnNetNode['item']; readonly shape: Shape }[] {
  const { wires, vias } = board.wiring;
  return [
    ...(board.nets[net]?.pads ?? []).flatMap((index) => copperOn(board.pads[index], layer).map((shape) => ({ item: { kind: 'pad', index } as const, shape }))),
    ...wires.flatMap((wire, index) =>
      wire.net !== net || wire.layer !== layer
        ? []
        : segmentsOf(wire.points).map(([a, b]) => ({ item: { kind: 'input-wire', index } as const, shape: capsule(a, b, wire.width / 2) })),
    ),
    ...vias.flatMap(({ net: owner, at, via }, index) =>
      owner === net ? [{ item: { kind: 'input-via', index } as const, shape: circle(at, viaRadius(board, via)) }] : [],
    ),
  ];
}

const segmentsOf = (points: Wire['points']): (readonly [Point, Point])[] => points.slice(1).map((to, index) => [points[index] ?? to, to]);

const viaRadius = ({ vias }: Board, via: number): number => (vias[via]?.diameter ?? 0) / 2;

/** The kinds that a pad can have on one layer, from the best to the worst. */
const PREFERENCE: readonly AccessKind[] = ['full-width-center', 'on-net-node', 'necked-center', 'necked-edge'];

const best = (kinds: readonly AccessKind[]): AccessKind => PREFERENCE.find((kind) => kinds.includes(kind)) ?? 'none';

const copperOn = (pad: Pad | undefined, layer: LayerId): Shape[] => pad?.copper.flatMap((piece) => (piece.layer === layer ? [piece.shape] : [])) ?? [];

/** The nodes within `radius` of a point, in the order of their columns. */
function nodesAround(lattice: Lattice, { x, y }: Point, radius: number): { column: number; at: Point }[] {
  const { pitch, ix0, iy0, nx, ny } = lattice;
  const lastX = Math.min(ix0 + nx - 1, lastNode(x + radius, pitch));
  const lastY = Math.min(iy0 + ny - 1, lastNode(y + radius, pitch));
  const nodes: { column: number; at: Point }[] = [];
  for (let iy = Math.max(iy0, firstNode(y - radius, pitch)); iy <= lastY; iy++) {
    for (let ix = Math.max(ix0, firstNode(x - radius, pitch)); ix <= lastX; ix++) {
      const at = { x: ix * pitch, y: iy * pitch };
      if (sqDist({ x, y }, at) <= radius * radius) nodes.push({ column: (iy - iy0) * nx + (ix - ix0), at });
    }
  }
  return nodes;
}

/** The segments whose inflation by the radius of the shape bounds it. A point is a segment of length 0. */
function boundsOf(skeleton: Skeleton): (readonly [Point, Point])[] {
  switch (skeleton.kind) {
    case 'point':
      return [[skeleton.at, skeleton.at]];
    case 'segment':
      return [[skeleton.a, skeleton.b]];
    case 'region':
      return skeleton.rings.flatMap(({ points }) => points.map((to, index) => [points.at(index - 1) ?? to, to] as const));
  }
}

/** The distance from p to the point of the shape that is farthest from it. */
function farthest(p: Point, { skeleton, radius }: Shape): number {
  return Math.sqrt(boundsOf(skeleton).reduce((max, [a, b]) => Math.max(max, sqDist(p, a), sqDist(p, b)), 0)) + radius;
}

/**
 * The last point of the segment from the pad centre to `end` that is in the copper, moved back by `EDGE_INSET`.
 * Null if the segment misses the copper, or if the point is then past the centre or outside the copper.
 */
function edgeAnchor(copper: readonly Shape[], center: Point, end: Point): Point | null {
  const length = Math.sqrt(sqDist(center, end));
  const pointAt = (t: number): Point => ({ x: center.x + t * (end.x - center.x), y: center.y + t * (end.y - center.y) });
  const inCopper = (p: Point): boolean => copper.some((shape) => contains(shape, p));
  // The last point is `end` or on the boundary. The other candidates are either outside or not the last.
  const last = [1, ...copper.flatMap((shape) => boundaryCrossings(center, end, shape))]
    .filter((t) => t > 0 && t <= 1 && inCopper(pointAt(t)))
    .reduce((max, t) => Math.max(max, t), 0);
  const t = last - EDGE_INSET / length;
  if (!(t > 0)) return null;
  const { x, y } = pointAt(t);
  const anchor = { x: roundHalfEven(x), y: roundHalfEven(y) };
  return inCopper(anchor) ? anchor : null;
}

/** Fractions of the way from `from` to `to`, among them every one where the segment leaves the shape. */
function boundaryCrossings(from: Point, to: Point, { skeleton, radius }: Shape): number[] {
  const sqLength = sqDist(from, to);
  return boundsOf(skeleton).flatMap(([a, b]) => {
    // Out of the circle around an end, and across the lines at the radius from ab on both sides.
    const circles = [a, b].flatMap((c) => {
      const aside = cross(from, to, c) / sqLength;
      const sqHalf = (radius * radius) / sqLength - aside * aside;
      return sqHalf < 0 ? [] : [dot(from, to, c) / sqLength + Math.sqrt(sqHalf)];
    });
    const [start, change] = [cross(a, b, from), cross(a, b, to) - cross(a, b, from)];
    const offset = radius * Math.sqrt(sqDist(a, b));
    return change === 0 ? circles : [...circles, (offset - start) / change, (-offset - start) / change];
  });
}
