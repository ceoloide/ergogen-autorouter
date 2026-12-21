import { contains, gap, intersects, pointSkeletonDistance } from '../geom/distance.js';
import { type Point, cross, dot, sqDist } from '../geom/point.js';
import { type Shape, type Skeleton, bbox, capsule, circle } from '../geom/shapes.js';
import { EPS, GUARD, roundHalfEven, umToUnits } from '../geom/units.js';
import { type Board, type LayerId, type NetId, type Pad, type PadCopper, canLandIn } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import { type Lattice, type Span, collectSpans, columnOf, firstNode, lastNode } from './lattice.js';
import { padInPlane, planeContains } from './planes.js';
import type { Profiles } from './profiles.js';
import { type StaticMaps, forEachRunInside, itemsOf, keepOf, wireLegal } from './static-maps.js';

/** A node inside fixed copper of its net where a wire of the net may end. */
export interface OnNetNode {
  readonly net: NetId;
  readonly layerSlot: number;
  readonly column: number;
  /** The copper, as an index into the list of the board. A node inside two items is listed once for each. */
  readonly item: { readonly kind: 'pad' | 'input-wire' | 'input-via' | 'plane'; readonly index: number };
}

/**
 * A straight wire off the lattice, from inside a pad to a node. A pad has them on a layer where it has no on-net node,
 * and more if it has long necks.
 */
export interface EntrySegment {
  /** Index into `Access.entries`. */
  readonly id: number;
  /** Index into `Board.pads`. */
  readonly pad: number;
  readonly net: NetId;
  readonly layer: LayerId;
  readonly anchor: Point;
  /** `inner` for a long neck, which may start anywhere in the pad. */
  readonly anchorKind: 'center' | 'edge' | 'inner';
  /** The column of `end`. */
  readonly column: number;
  readonly end: Point;
  /** At most the width of the class, and not below the minimum neck width unless it is the width of the class. */
  readonly width: number;
  /** Whether a full-width wire may go on from `end`, or `end` is only good for being in other fixed copper of the net. */
  readonly endsIn: 'node' | 'own-copper';
}

/**
 * The best way to connect a pad, on any layer. From the best to the worst:
 * - `in-plane`: the pad touches a plane of its net, on a routable layer or not, so it is connected to it already.
 * - `full-width-center`: a wire of the class width can run straight from the pad centre to an on-net node of the
 *   pad, or to the end of an entry segment.
 * - `on-net-node`: not so, but the pad has an on-net node.
 * - `necked-to-plane`: only entry segments reach the pad, and one of them ends in a plane of the net.
 * - `necked-center`, `necked-edge`: only entry segments from this kind of anchor reach the pad, and none ends in a plane.
 */
export type AccessKind = 'full-width-center' | 'on-net-node' | 'necked-center' | 'necked-edge' | 'in-plane' | 'necked-to-plane' | 'none';

export interface Access {
  /**
   * Those in pads by pad, then layer slot, then column. After them those in input wires, then in input vias, and then
   * in planes, in the same way. A plane can have millions, so only those in pads are stored, and each iteration finds
   * the others anew.
   */
  readonly onNet: Iterable<OnNetNode>;
  /**
   * By pad, then layer slot, then column. A segment from the pad centre that is wider than the pad is followed by one
   * as wide as the pad, which leaves room for the necks of the pads beside it. Long necks come after all others.
   */
  readonly entries: readonly EntrySegment[];
  /** One per pad of an active net (`Profiles`), in the order of the pads. */
  readonly terminals: readonly { readonly pad: number; readonly kind: AccessKind }[];
  /** Whether a node at the column, on the layer of the plane, is in the plane. `plane` is an index into `Board.planes`. */
  inPlane(plane: number, column: number): boolean;
  /**
   * Whether a via of the profile at the column would touch the plane, as `viaPlaneLayers` has it: only if the via spans
   * the layer of the plane, which need not be routable. `viaProfile` is an index into `Profiles.via`.
   */
  viaInPlane(plane: number, column: number, viaProfile: number): boolean;
}

/** How far entry segments reach beyond the keep-away of a wire around the pad, in pitches. */
const REACH_PITCHES = 3;

/**
 * How far long necks reach, as a multiple of the keep-away of a wire around the pad. A multiple of 3 leads past the
 * next row of pads of the same size if no wire fits in front of it, and 4 also if one does but cannot leave from there.
 */
const LONG_REACH = 4;

/** Long necks start at the nodes of a grid of this size over the pad. */
const INNER_ANCHORS = 5;

/** How far an edge anchor is inside the pad. More than the error with which KiCad approximates a curved pad. */
const EDGE_INSET = umToUnits(10);

/**
 * Finds where the wires of each net may end at its pads, input wiring and planes (ARCHITECTURE section 3.4, Pad access).
 * The pads in `longNecks` also get entry segments that reach farther and start anywhere in the pad. They
 * can lead out between other pads where no wire of the full width fits.
 */
export function buildAccess(board: Board, rules: Rules, profiles: Profiles, maps: StaticMaps, longNecks: ReadonlySet<number> = new Set()): Access {
  const { lattice } = maps;
  const items = itemsOf(board, rules).filter(({ kind }) => kind !== 'via-keepout');
  const obstacles = lattice.layers.map((slotLayer) => items.filter(({ layer }) => layer === null || layer === slotLayer));
  const inPads: OnNetNode[] = [];
  const entries: EntrySegment[] = [];

  /**
   * Returns the widest wire from a to b that is legal on the real copper, at most the width of the class. Any result
   * below `least`, by default the minimum neck width, means none. Both points must be within `reach` of `center`, or
   * less than a unit farther.
   */
  const necksAround = (net: NetId, layerSlot: number, center: Point, reach: number, least = minWidthOf(net)): ((a: Point, b: Point) => number) => {
    const classWidth = rules.wireWidth(net);
    // What a wire within reach could come too close to. A creepage distance counts as a clearance here, without slots.
    const foreign = (obstacles[layerSlot] ?? [])
      .filter(({ owner }) => owner !== net + 1)
      .map((item) => ({ shape: item.shape, keepAway: keepOf(item, { kind: 'wire', net }) + GUARD }))
      .filter(({ shape, keepAway }) => pointSkeletonDistance(center, shape.skeleton) - shape.radius < reach + 1 + classWidth / 2 + keepAway);
    return (a, b) => {
      const line = capsule(a, b, 0);
      let width = classWidth;
      for (const { shape, keepAway } of foreign) {
        width = Math.min(width, Math.floor(2 * (gap(line, shape) - keepAway + EPS)));
        if (width < least) break;
      }
      return width;
    };
  };
  // A wire of the class width is not a neck, so a minimum above that width does not rule it out.
  const minWidthOf = (net: NetId): number => Math.min(rules.minNeckWidth(net), rules.wireWidth(net));

  /** Adds the on-net nodes of the pad on one layer, or else its entry segments. */
  const accessOnLayer = (pad: Pad, net: NetId, layerSlot: number, layer: LayerId): AccessKind => {
    const { center } = pad;
    const copper = copperOn(pad, layer);
    if (copper.length === 0) return 'none';
    // A wire may end only where the pad surely has copper, which `landing` tells for a KiCad custom pad.
    const pieces = piecesOn(pad, layer);
    const inPad = (p: Point): boolean => pieces.some((piece) => canLandIn(piece, p));
    const profile = profiles.wireOf(net);
    const isLegal = (column: number): boolean => wireLegal(maps, net, profile, layerSlot, column);

    const [classWidth, minWidth] = [rules.wireWidth(net), minWidthOf(net)];
    const clearance = profiles.wire[profile]?.clearance ?? 0;
    const circumradius = Math.max(...copper.map((shape) => farthest(center, shape)));
    const reach = circumradius + classWidth / 2 + clearance + GUARD + REACH_PITCHES * lattice.pitch;

    const widest = necksAround(net, layerSlot, center, reach);

    const inside = nodesAround(lattice, center, circumradius).filter(({ column, at }) => isLegal(column) && inPad(at));
    if (inside.length > 0) {
      for (const { column } of inside) inPads.push({ net, layerSlot, column, item: { kind: 'pad', index: pad.id } });
      return inPad(center) && inside.some(({ at }) => widest(center, at) === classWidth) ? 'full-width-center' : 'on-net-node';
    }

    // A segment into a plane that the pad touches connects nothing, and could take the place of one that does.
    const isOwn = ({ item, shape }: FixedCopper): boolean =>
      (item.kind === 'pad' && item.index === pad.id) || (item.kind === 'plane' && copper.some((piece) => intersects(piece, shape)));
    const otherCopper = fixedCopper(board, net, layer).filter((piece) => intersects(circle(center, reach), piece.shape) && !isOwn(piece));
    const ends = nodesAround(lattice, center, reach).flatMap(({ column, at }): Pick<EntrySegment, 'column' | 'end' | 'endsIn'>[] => {
      if (isLegal(column)) return [{ column, end: at, endsIn: 'node' }];
      return otherCopper.some((piece) => canLandIn(piece, at)) ? [{ column, end: at, endsIn: 'own-copper' }] : [];
    });
    type Found = Pick<EntrySegment, 'column' | 'end' | 'endsIn' | 'anchor' | 'width'>;
    /** The entry segments from the anchors that `anchorFor` gives for each end. */
    const entriesTo = (anchorFor: (end: Point) => Point | null): Found[] =>
      ends.flatMap(({ column, end, endsIn }) => {
        const anchor = anchorFor(end);
        if (anchor === null || sqDist(anchor, end) === 0) return [];
        const width = widest(anchor, end);
        return width < minWidth ? [] : [{ column, end, endsIn, anchor, width }];
      });
    /**
     * Segments of the class width from the centre to nodes beyond `reach`, up to the reach of long necks. A pad between
     * others whose centre is not on the lattice can often lead a full-width wire out straight only that far. Samples at
     * most four nodes per track along each axis, like long necks.
     */
    const fullWidthFarther = (): Found[] => {
      const farReach = longReachOf(rules, profiles, center, net, copper);
      const fullWidth = necksAround(net, layerSlot, center, farReach, classWidth);
      if (fullWidth(center, center) < classWidth) return [];
      const stride = Math.max(1, lattice.k / 4);
      return nodesAround(lattice, center, farReach).flatMap(({ column, at: end }) => {
        const isSampled = (column % lattice.nx) % stride === 0 && Math.floor(column / lattice.nx) % stride === 0;
        if (!isSampled || sqDist(center, end) <= reach * reach || !isLegal(column) || fullWidth(center, end) < classWidth) return [];
        return [{ column, end, endsIn: 'node', anchor: center, width: classWidth }];
      });
    };
    /**
     * Adds the entry segments that were found, and returns their widest width. If one of the width of the class ends
     * in a node, the narrower ones are left out: KiCad holds every track to a minimum width that the DSN does not
     * carry, and which can be the width of the class, so a neck is only for a pad that needs one.
     */
    const addEntries = (anchorKind: EntrySegment['anchorKind'], found: readonly Found[]): number => {
      const needsNoNeck = found.some(({ width, endsIn }) => width === classWidth && endsIn === 'node');
      for (const { column, end, endsIn, anchor, width } of found) {
        if (width < classWidth && needsNoNeck) continue;
        entries.push({ id: entries.length, pad: pad.id, net, layer, anchor, anchorKind, column, end, width, endsIn });
        const padWidth = anchorKind === 'center' ? Math.max(minWidth, widthAt(copper, center)) : width;
        if (padWidth < width) entries.push({ id: entries.length, pad: pad.id, net, layer, anchor, anchorKind, column, end, width: padWidth, endsIn });
      }
      return found.reduce((widestEntry, { width }) => Math.max(widestEntry, width), 0);
    };
    const firstEntry = entries.length;
    const necked = (kind: AccessKind): AccessKind =>
      entries.slice(firstEntry).some(({ end }) => planeContains(board, net, layer, end)) ? 'necked-to-plane' : kind;
    // With no neck below the class width allowed, a pad that needs a neck has no segments near the centre at all.
    const nearCenter = inPad(center) ? entriesTo(() => center) : [];
    const needsFarther = inPad(center) && !nearCenter.some(({ width, endsIn }) => width === classWidth && endsIn === 'node');
    const fromCenter = addEntries('center', needsFarther ? [...nearCenter, ...fullWidthFarther()] : nearCenter);
    if (fromCenter > 0) return fromCenter === classWidth ? 'full-width-center' : necked('necked-center');
    return addEntries('edge', entriesTo((end) => edgeAnchor(pieces, center, end))) > 0 ? necked('necked-edge') : 'none';
  };

  const terminals = board.pads.flatMap((pad) => {
    const { id, net } = pad;
    if (net === null || profiles.wireOf(net) < 0) return [];
    const kinds = lattice.layers.map((layer, layerSlot) => accessOnLayer(pad, net, layerSlot, layer));
    return [{ pad: id, kind: padInPlane(board, pad) ? 'in-plane' : best(kinds) }];
  });

  /** Samples at most four nodes per track along each axis, keeping the widest segment to each. */
  const addLongNecks = (padItem: Pad, net: NetId, layerSlot: number, layer: LayerId, copper: readonly Shape[]): void => {
    const { id: pad, center } = padItem;
    const profile = profiles.wireOf(net);
    const reach = longReachOf(rules, profiles, center, net, copper);
    const widest = necksAround(net, layerSlot, center, reach);
    const anchors = piecesOn(padItem, layer).flatMap((piece) => innerPoints(piece));
    const stride = Math.max(1, lattice.k / 4);
    for (const { column, at: end } of nodesAround(lattice, center, reach)) {
      if ((column % lattice.nx) % stride !== 0 || Math.floor(column / lattice.nx) % stride !== 0 || !wireLegal(maps, net, profile, layerSlot, column)) continue;
      const best = anchors.map((anchor) => ({ anchor, width: sqDist(anchor, end) === 0 ? 0 : widest(anchor, end) })).reduce((a, b) => (b.width > a.width ? b : a), { anchor: center, width: 0 });
      if (best.width >= minWidthOf(net)) entries.push({ id: entries.length, pad, net, layer, anchorKind: 'inner', column, end, endsIn: 'node', ...best });
    }
  };
  for (const pad of board.pads) {
    const { id, net } = pad;
    if (net === null || !longNecks.has(id)) continue;
    for (const [layerSlot, layer] of lattice.layers.entries()) {
      const copper = copperOn(pad, layer);
      if (copper.length > 0) addLongNecks(pad, net, layerSlot, layer, copper);
    }
  }

  /** The on-net nodes of an input item or plane on one layer, where it has these shapes. */
  function* nodesInside(item: OnNetNode['item'], net: NetId | null, layer: LayerId, shapes: readonly Shape[]): Generator<OnNetNode> {
    const layerSlot = lattice.layers.indexOf(layer);
    const profile = net === null ? -1 : profiles.wireOf(net);
    if (net === null || profile < 0 || layerSlot < 0) return;
    for (const column of columnsInside(lattice, shapes)) {
      if (wireLegal(maps, net, profile, layerSlot, column)) yield { net, layerSlot, column, item };
    }
  }
  function* onNet(): Generator<OnNetNode> {
    yield* inPads;
    for (const [index, { net, layer, points, width }] of board.wiring.wires.entries()) {
      yield* nodesInside({ kind: 'input-wire', index }, net, layer, segmentsOf(points).map(([a, b]) => capsule(a, b, width / 2)));
    }
    for (const [index, { net, at, via }] of board.wiring.vias.entries()) {
      for (const layer of lattice.layers) {
        if (spans(board, via, layer)) yield* nodesInside({ kind: 'input-via', index }, net, layer, [circle(at, viaRadius(board, via))]);
      }
    }
    for (const [index, { net, layer, shape }] of board.planes.entries()) yield* nodesInside({ kind: 'plane', index }, net, layer, [shape]);
  }
  const inPlane = nodesNearPlanes(board, lattice);
  return {
    onNet: { [Symbol.iterator]: onNet },
    entries,
    terminals,
    inPlane: (plane, column) => inPlane(plane, column, 0),
    viaInPlane: (plane, column, viaProfile) => {
      const profile = profiles.via[viaProfile];
      if (profile === undefined) throw new RangeError(`there is no via profile ${viaProfile}`);
      const layer = board.planes[plane]?.layer;
      return layer !== undefined && profile.layers.includes(layer) && inPlane(plane, column, profile.diameter / 2);
    },
  };
}

/**
 * Returns whether a column is within a distance from a plane. The nodes near a plane are found when it is first asked
 * for at that distance, because a search asks for the same plane at every node.
 */
function nodesNearPlanes({ planes }: Board, lattice: Lattice): (plane: number, column: number, distance: number) => boolean {
  const { nx, ix0, iy0 } = lattice;
  const found = new Map<number, Map<number, ReadonlyMap<number, readonly Span[]>>>();
  const rowsNear = (index: number, distance: number): ReadonlyMap<number, readonly Span[]> => {
    const plane = planes[index];
    if (plane === undefined) throw new RangeError(`there is no plane ${index}`);
    const { skeleton, radius } = plane.shape;
    const rows = rowsInside(lattice, [{ skeleton, radius: radius + distance }]);
    const atDistance = found.get(index) ?? new Map<number, ReadonlyMap<number, readonly Span[]>>();
    found.set(index, atDistance.set(distance, rows));
    return rows;
  };
  return (plane, column, distance) => {
    const ix = ix0 + (column % nx);
    const row = (found.get(plane)?.get(distance) ?? rowsNear(plane, distance)).get(iy0 + Math.floor(column / nx));
    return row !== undefined && inSpans(row, ix);
  };
}

/** Whether ix is in one of the spans, which ascend and are apart, by binary search: a plane can have many in a row. */
function inSpans(spans: readonly Span[], ix: number): boolean {
  let [low, high] = [0, spans.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle];
    if (span === undefined) return false;
    if (ix < span.from) high = middle - 1;
    else if (ix > span.to) low = middle + 1;
    else return true;
  }
  return false;
}

/** The nodes inside any of the shapes, as spans by row. The rows are in no order, and their spans ascend and are apart. */
function rowsInside(lattice: Lattice, shapes: readonly Shape[]): ReadonlyMap<number, readonly Span[]> {
  const { pitch, ix0, nx } = lattice;
  const rows = new Map<number, Span[]>();
  for (const { skeleton, radius } of shapes) {
    for (const [a, b] of boundsOf(skeleton)) collectSpans(rows, lattice, a, b, radius + EPS);
    if (skeleton.kind !== 'region') continue;
    forEachRunInside(lattice, skeleton, (iy, left, right) => {
      const span = { from: Math.max(ix0, firstNode(left, pitch)), to: Math.min(ix0 + nx - 1, lastNode(right, pitch)) };
      const row = rows.get(iy);
      if (row === undefined) rows.set(iy, [span]);
      else row.push(span);
    });
  }
  for (const [iy, spans] of rows) {
    const apart: Span[] = [];
    for (const { from, to } of spans.sort((a, b) => a.from - b.from)) {
      const last = apart.at(-1);
      if (last !== undefined && from <= last.to + 1) apart[apart.length - 1] = { from: last.from, to: Math.max(last.to, to) };
      else apart.push({ from, to });
    }
    rows.set(iy, apart);
  }
  return rows;
}

/** The columns of the nodes inside any of the shapes, in ascending order. */
function* columnsInside(lattice: Lattice, shapes: readonly Shape[]): Generator<number> {
  for (const [iy, spans] of [...rowsInside(lattice, shapes)].sort(([a], [b]) => a - b)) {
    for (const { from, to } of spans) for (let ix = from; ix <= to; ix++) yield columnOf(lattice, ix, iy);
  }
}

/** A piece of the fixed copper of a net on one layer. A wire may end in it where `canLandIn` holds. */
interface FixedCopper {
  readonly item: OnNetNode['item'];
  readonly shape: Shape;
  /** That of a piece of pad copper (`PadCopper.landing`). */
  readonly landing?: Shape;
}

/** The pads, input wires, input vias and planes of a net on one layer, piece by piece. */
export function fixedCopper(board: Board, net: NetId, layer: LayerId): FixedCopper[] {
  const { wires, vias } = board.wiring;
  return [
    ...(board.nets[net]?.pads ?? []).flatMap((index) =>
      piecesOn(board.pads[index], layer).map(({ shape, landing }) => ({ item: { kind: 'pad', index } as const, shape, ...(landing === undefined ? {} : { landing }) })),
    ),
    ...wires.flatMap((wire, index) =>
      wire.net !== net || wire.layer !== layer
        ? []
        : segmentsOf(wire.points).map(([a, b]) => ({ item: { kind: 'input-wire', index } as const, shape: capsule(a, b, wire.width / 2) })),
    ),
    ...vias.flatMap(({ net: owner, at, via }, index) =>
      owner === net && spans(board, via, layer) ? [{ item: { kind: 'input-via', index } as const, shape: circle(at, viaRadius(board, via)) }] : [],
    ),
    ...board.planes.flatMap((plane, index) =>
      plane.net === net && plane.layer === layer ? [{ item: { kind: 'plane', index } as const, shape: plane.shape }] : [],
    ),
  ];
}

const segmentsOf = (points: readonly Point[]): (readonly [Point, Point])[] => points.slice(1).map((to, index) => [points[index] ?? to, to]);

const viaRadius = ({ vias }: Board, via: number): number => (vias[via]?.diameter ?? 0) / 2;

/** Whether the via padstack has copper on the layer. */
const spans = ({ vias }: Board, via: number, layer: LayerId): boolean => vias[via]?.layers.includes(layer) ?? false;

/** The kinds that a pad can have on one layer, from the best to the worst. */
const PREFERENCE: readonly AccessKind[] = ['full-width-center', 'on-net-node', 'necked-to-plane', 'necked-center', 'necked-edge'];

const best = (kinds: readonly AccessKind[]): AccessKind => PREFERENCE.find((kind) => kinds.includes(kind)) ?? 'none';

/** How far long necks reach from the centre of a pad of the net with this copper on a layer. */
function longReachOf(rules: Rules, profiles: Profiles, center: Point, net: NetId, copper: readonly Shape[]): number {
  const circumradius = Math.max(...copper.map((shape) => farthest(center, shape)));
  return LONG_REACH * (circumradius + rules.wireWidth(net) / 2 + (profiles.wire[profiles.wireOf(net)]?.clearance ?? 0) + GUARD);
}

/** Only a wire wider than its pad needs extra room to fan out alongside other wide wires. */
export function canNeckTo(rules: Rules, profiles: Profiles, pad: Pad, places: readonly Point[]): boolean {
  const copper = pad.copper.map(({ shape }) => shape);
  if (pad.net === null || copper.length === 0) return false;
  const width = rules.wireWidth(pad.net);
  if (width <= rules.minNeckWidth(pad.net) || width <= widthAt(copper, pad.center)) return false;
  const reach = longReachOf(rules, profiles, pad.center, pad.net, copper);
  return places.some((p) => sqDist(pad.center, p) <= reach * reach);
}

const piecesOn = (pad: Pad | undefined, layer: LayerId): PadCopper[] => pad?.copper.filter((piece) => piece.layer === layer) ?? [];

const copperOn = (pad: Pad | undefined, layer: LayerId): Shape[] => piecesOn(pad, layer).map(({ shape }) => shape);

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

/** The diameter of the largest circle around p inside one of the shapes, rounded down to an integer. Not positive if p is in none. */
function widthAt(copper: readonly Shape[], p: Point): number {
  const radii = copper.map(({ skeleton, radius }) =>
    skeleton.kind === 'region' && contains({ skeleton, radius }, p)
      ? radius + Math.min(...boundsOf(skeleton).map(([a, b]) => pointSkeletonDistance(p, { kind: 'segment', a, b })))
      : radius - pointSkeletonDistance(p, skeleton),
  );
  return Math.floor(2 * Math.max(...radii));
}

/** Points of the unit grid where a wire may end in the copper, spread evenly over where it may. */
function innerPoints(piece: PadCopper): Point[] {
  const { minX, minY, maxX, maxY } = bbox(piece.landing ?? piece.shape);
  const along = (min: number, max: number): number[] =>
    Array.from({ length: INNER_ANCHORS }, (_, index) => roundHalfEven(min + ((index + 0.5) * (max - min)) / INNER_ANCHORS));
  return along(minY, maxY).flatMap((y) => along(minX, maxX).map((x) => ({ x, y }))).filter((p) => canLandIn(piece, p));
}

/** The distance from p to the point of the shape that is farthest from it. */
function farthest(p: Point, { skeleton, radius }: Shape): number {
  return Math.sqrt(boundsOf(skeleton).reduce((max, [a, b]) => Math.max(max, sqDist(p, a), sqDist(p, b)), 0)) + radius;
}

/**
 * The last point of the segment from the pad centre to `end` where a wire may end in the copper, moved back by
 * `EDGE_INSET`. Null if there is none, or if the point is then past the centre or where no wire may end.
 */
function edgeAnchor(copper: readonly PadCopper[], center: Point, end: Point): Point | null {
  const length = Math.sqrt(sqDist(center, end));
  const pointAt = (t: number): Point => ({ x: center.x + t * (end.x - center.x), y: center.y + t * (end.y - center.y) });
  const inCopper = (p: Point): boolean => copper.some((piece) => canLandIn(piece, p));
  // The last point is `end` or on the boundary of a shape or a landing. The other candidates are either outside or not the last.
  const bounds = copper.flatMap(({ shape, landing }) => (landing === undefined ? [shape] : [shape, landing]));
  const last = [1, ...bounds.flatMap((shape) => boundaryCrossings(center, end, shape))]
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
