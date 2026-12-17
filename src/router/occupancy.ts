import { gap, pointSkeletonDistance } from '../geom/distance.js';
import { buildGridIndex } from '../geom/grid-index.js';
import type { Point } from '../geom/point.js';
import { bbox, capsule } from '../geom/shapes.js';
import { EPS, GUARD, atLeast } from '../geom/units.js';
import type { Board, LayerId, NetId } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';
import type { Access } from './access.js';
import { type Lattice, firstNode, lastNode, rho } from './lattice.js';
import type { Profiles } from './profiles.js';
import { type RoutedNet, copperOf } from './routed.js';
import type { StaticMaps } from './static-maps.js';

/**
 * How many routed nets keep others away from each place. A net must be unstamped while it is routed, so that
 * every count is of foreign nets.
 */
export interface Occupancy {
  /** Counts the copper of a net, which must not be counted yet. */
  stamp(net: RoutedNet): void;
  /** Takes back `stamp` with the same connections. */
  unstamp(net: RoutedNet): void;
  /** The nets too close to a node for a wire. Throws `RangeError` for a profile, layer slot or column that does not exist. */
  wire(wireProfile: number, layerSlot: number, column: number): number;
  /** The nets too close to a column for a via, on any layer. Throws `RangeError` for a profile or column that does not exist. */
  via(viaProfile: number, column: number): number;
  /** The nets too close to an entry segment, without its own net. Throws `RangeError` for a segment that does not exist. */
  entry(entrySegment: number): number;
  /** What conflicts have added to the price of each place so far. All of it is 0 at first. */
  readonly history: History;
}

/** Takes the same arguments as the counters, and throws for the same ones. */
export interface History {
  wire(wireProfile: number, layerSlot: number, column: number): number;
  via(viaProfile: number, column: number): number;
  entry(entrySegment: number): number;
  addWire(wireProfile: number, layerSlot: number, column: number, amount: number): void;
  addVia(viaProfile: number, column: number, amount: number): void;
  addEntry(entrySegment: number, amount: number): void;
}

/** A straight piece of the copper of a net. */
interface Piece {
  /** Null for a via, which is on every layer. */
  readonly layer: LayerId | null;
  readonly kind: 'wire' | 'via';
  readonly a: Point;
  readonly b: Point;
  readonly radius: number;
}

/** The index over the entry segments has at most about this many cells along each axis. */
const ENTRY_CELLS = 256;

export function createOccupancy(board: Board, rules: Rules, profiles: Profiles, maps: StaticMaps, access: Access): Occupancy {
  const { lattice } = maps;
  const { layers, nx, ny, pitch } = lattice;
  // 16 bits each for the count and the history, next to the 16 of the owner, are the 6 bytes per node of
  // ARCHITECTURE section 3.4.
  const emptyMap = (): Uint16Array => new Uint16Array(nx * ny);
  const wireMaps = profiles.wire.map(() => layers.map(emptyMap));
  const viaMaps = profiles.via.map(emptyMap);
  // Many boards are routed without a conflict, so this part is not there before the first one.
  let historyMaps: { readonly wire: readonly (readonly Uint16Array[])[]; readonly via: readonly Uint16Array[]; readonly entry: Uint16Array } | undefined;
  const writableHistory = (): NonNullable<typeof historyMaps> =>
    (historyMaps ??= {
      wire: profiles.wire.map(() => layers.map(emptyMap)),
      via: profiles.via.map(emptyMap),
      entry: new Uint16Array(access.entries.length),
    });

  /** A net of the profile stands for all of them, because the rules depend on the class only. */
  const probeOf = (kind: 'wire' | 'via', profileOf: (net: NetId) => number, profile: number): ClearanceItem => ({
    kind,
    net: board.nets.find(({ id }) => profileOf(id) === profile)?.id ?? null,
  });
  const wireProbes = profiles.wire.map(({ id, width }) => ({ radius: width / 2, rule: probeOf('wire', profiles.wireOf, id) }));
  const viaProbes = profiles.via.map(({ id, diameter }) => ({ radius: diameter / 2, rule: probeOf('via', profiles.viaOf, id) }));

  const entryCounts = new Uint16Array(access.entries.length);
  const entryShapes = access.entries.map(({ anchor, end, width }) => capsule(anchor, end, width / 2));
  const entryIndex = buildGridIndex(entryShapes.map(bbox), Math.max(1, (Math.max(nx, ny) * pitch) / ENTRY_CELLS));
  const widestClearance = Math.max(0, ...profiles.wire.map(({ clearance }) => clearance));

  const piecesOf = (net: RoutedNet): Piece[] => {
    const { wires, vias } = copperOf({ rules, profiles, lattice, access }, net);
    return [
      ...wires.flatMap(({ layer, width, points }) =>
        points.slice(1).map((b, index): Piece => ({ layer, kind: 'wire', a: points[index] ?? b, b, radius: width / 2 })),
      ),
      ...vias.map(({ at }): Piece => ({ layer: null, kind: 'via', a: at, b: at, radius: rules.viaDiameter(net.net) / 2 })),
    ];
  };

  /** Adds `delta` to the nodes where the legality rule forbids the probe because of any of the pieces. */
  const countNodes = (map: Uint16Array, probe: (typeof wireProbes)[number], net: NetId, pieces: readonly Piece[], delta: 1 | -1): void => {
    const covered = new Map<number, Span[]>();
    for (const { kind, a, b, radius } of pieces) {
      const R = probe.radius + radius + rules.required(probe.rule, { kind, net }) + GUARD;
      collectSpans(covered, lattice, a, b, rho(R, pitch) - EPS);
    }
    for (const [iy, spans] of covered) {
      const row = (iy - lattice.iy0) * nx - lattice.ix0;
      let next = -Infinity;
      // The net counts once at a node, however many of its pieces are near.
      for (const { from, to } of spans.sort((s, t) => s.from - t.from)) {
        for (let ix = Math.max(from, next); ix <= to; ix++) map[row + ix] = (map[row + ix] ?? 0) + delta;
        next = Math.max(next, to + 1);
      }
    }
  };

  /** Adds `delta` to the entry segments of other nets that leave less than the clearance and the guard to the copper. */
  const countEntries = (net: NetId, pieces: readonly Piece[], delta: 1 | -1): void => {
    const near = new Set<number>();
    for (const { layer, kind, a, b, radius } of pieces) {
      const shape = capsule(a, b, radius);
      entryIndex.query(bbox(capsule(a, b, radius + widestClearance + GUARD)), (id) => {
        const entry = access.entries[id];
        const entryShape = entryShapes[id];
        if (entry === undefined || entryShape === undefined || entry.net === net || (layer !== null && layer !== entry.layer)) return;
        const keepAway = rules.required({ kind: 'wire', net: entry.net }, { kind, net }) + GUARD;
        if (!atLeast(gap(entryShape, shape), keepAway)) near.add(id);
      });
    }
    for (const id of near) entryCounts[id] = (entryCounts[id] ?? 0) + delta;
  };

  const count = (routed: RoutedNet, delta: 1 | -1): void => {
    const { net } = routed;
    const pieces = piecesOf(routed);
    const onLayer = layers.map((slotLayer) => pieces.filter(({ layer }) => layer === null || layer === slotLayer));
    wireProbes.forEach((probe, profile) => {
      onLayer.forEach((own, slot) => countNodes(mapAt(wireMaps[profile]?.[slot]), probe, net, own, delta));
    });
    viaProbes.forEach((probe, profile) => countNodes(mapAt(viaMaps[profile]), probe, net, pieces, delta));
    countEntries(net, pieces, delta);
  };

  return {
    stamp: (net) => count(net, 1),
    unstamp: (net) => count(net, -1),
    wire: (wireProfile, layerSlot, column) => countAt(wireMaps[wireProfile]?.[layerSlot], column),
    via: (viaProfile, column) => countAt(viaMaps[viaProfile], column),
    entry: (entrySegment) => countAt(entryCounts, entrySegment),
    history: {
      wire: (wireProfile, layerSlot, column) => (historyMaps === undefined ? 0 : countAt(historyMaps.wire[wireProfile]?.[layerSlot], column)),
      via: (viaProfile, column) => (historyMaps === undefined ? 0 : countAt(historyMaps.via[viaProfile], column)),
      entry: (entrySegment) => (historyMaps === undefined ? 0 : countAt(historyMaps.entry, entrySegment)),
      addWire: (wireProfile, layerSlot, column, amount) => raise(writableHistory().wire[wireProfile]?.[layerSlot], column, amount),
      addVia: (viaProfile, column, amount) => raise(writableHistory().via[viaProfile], column, amount),
      addEntry: (entrySegment, amount) => raise(writableHistory().entry, entrySegment, amount),
    },
  };
}

/** The greatest value of a map. */
const MOST = 2 ** 16 - 1;

/** Adds to a value of the map, up to `MOST`. */
function raise(map: Uint16Array | undefined, index: number, amount: number): void {
  mapAt(map)[index] = Math.min(MOST, countAt(map, index) + amount);
}

function mapAt(map: Uint16Array | undefined): Uint16Array {
  if (map === undefined) throw new RangeError('there is no such map');
  return map;
}

function countAt(counts: Uint16Array | undefined, index: number): number {
  const count = mapAt(counts)[index];
  if (count === undefined) throw new RangeError(`the map has no index ${index}`);
  return count;
}

/** The nodes `from` to `to` of a row, both included. */
interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * Adds the nodes nearer than `reach` to the segment ab, by row. The points of a row that are near a convex shape
 * are one interval, so only its ends need a look.
 */
function collectSpans(rows: Map<number, Span[]>, { pitch, ix0, iy0, nx, ny }: Lattice, a: Point, b: Point, reach: number): void {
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
