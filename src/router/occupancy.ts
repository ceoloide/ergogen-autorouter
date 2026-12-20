import { gap } from '../geom/distance.js';
import { buildGridIndex } from '../geom/grid-index.js';
import type { Point } from '../geom/point.js';
import { type BBox, bbox, capsule } from '../geom/shapes.js';
import { EPS, GUARD, atLeast } from '../geom/units.js';
import type { Board, LayerId, NetId, Wire } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';
import type { Access } from './access.js';
import { type Span, collectSpans, rho } from './lattice.js';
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
  /** The nets too close to a column for a via of the profile, on any of its layers. Throws `RangeError` for a profile or column that does not exist. */
  via(viaProfile: number, column: number): number;
  /** The nets too close to an entry segment, without its own net. Throws `RangeError` for a segment that does not exist. */
  entry(entrySegment: number): number;
  /**
   * The nets other than those of `own` that are too close to a wire off the lattice: those that the maps would count at
   * a node on its centre line, were it a wire of the lattice. Throws `RangeError` without differential pairs, whose
   * escapes are such wires.
   */
  near(wire: Wire, own: readonly NetId[]): number;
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

/** A straight piece of the copper of a net: a segment of a wire, or a via, at a single point. */
interface Piece {
  /** The one layer of a wire, or the layers that a via spans. */
  readonly layers: readonly LayerId[];
  readonly kind: 'wire' | 'via';
  readonly a: Point;
  readonly b: Point;
  readonly radius: number;
}

/**
 * The index over the entry segments has at most about this many cells along each axis, and cells at least as large as
 * the entry segments on average. Long necks are many and long, and would fill many small cells each.
 */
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

  /**
   * A net of the profile stands for all of them, because the rules depend on the class only. The probe of a coupled
   * pair keeps the clearances of both of its nets.
   */
  const probeOf = (kind: 'wire' | 'via', legs: readonly NetId[] | undefined, hasProfile: (net: NetId) => boolean): readonly ClearanceItem[] =>
    legs?.map((net) => ({ kind, net })) ?? [{ kind, net: board.nets.find(({ id }) => hasProfile(id))?.id ?? null }];
  const wireProbes = profiles.wire.map(({ id, width, legs }) => ({
    radius: width / 2,
    rules: probeOf('wire', legs, (net) => profiles.wireOf(net) === id),
    keepsGap: legs === undefined,
  }));
  const viaProbes = profiles.via.map(({ id, diameter, layers, legs }) => ({
    radius: diameter / 2,
    rules: probeOf('via', legs, (net) => profiles.viasOf(net).includes(id)),
    keepsGap: legs === undefined,
    layers,
  }));
  /**
   * The gap between the wires of each net of a differential pair and those of its partner, by net. A coupled probe does
   * not keep it, as its own nets are the only ones it is between.
   */
  const partners = new Map(profiles.pairs.flatMap(({ positive, negative, gap: pairGap }) => [[positive, { net: negative, gap: pairGap }], [negative, { net: positive, gap: pairGap }]] as const));

  const entryCounts = new Uint16Array(access.entries.length);
  const entryShapes = access.entries.map(({ anchor, end, width }) => capsule(anchor, end, width / 2));
  const entryBoxes = entryShapes.map(bbox);
  const meanSide = entryBoxes.reduce((sum, box) => sum + Math.max(box.maxX - box.minX, box.maxY - box.minY), 0) / Math.max(1, entryBoxes.length);
  const entryIndex = buildGridIndex(entryBoxes, Math.max(1, (Math.max(nx, ny) * pitch) / ENTRY_CELLS, meanSide));
  const widestClearance = Math.max(
    0,
    ...profiles.wire.map(({ clearance }) => clearance),
    ...rules.creepageRules.map(({ clearance }) => clearance),
    ...profiles.pairs.map(({ gap: pairGap }) => pairGap),
  );
  const hasCreepage = rules.creepageRules.length > 0;
  const slotLayers = layers.map((layer) => [layer]);
  /**
   * The clearance between a probe on `probeLayers` and a piece of another net, and the gap of a differential pair between
   * its wires if the probe `keepsGap`. A creepage distance on a layer that both share counts as a clearance, as a
   * straight distance, which is never longer than the path over the surface.
   */
  const keepAway = (rule: ClearanceItem, { kind, layers: pieceLayers }: Piece, net: NetId, probeLayers: readonly LayerId[], keepsGap: boolean): number => {
    const piece: ClearanceItem = { kind, net };
    const partner = !keepsGap || rule.net === null ? undefined : partners.get(rule.net);
    const required = partner?.net === net && rule.kind === 'wire' && kind === 'wire' ? Math.max(partner.gap, rules.required(rule, piece)) : rules.required(rule, piece);
    if (!hasCreepage) return required;
    return pieceLayers.reduce((most, layer) => (probeLayers.includes(layer) ? Math.max(most, rules.creepageRequired(rule, piece, layer)) : most), required);
  };

  const piecesOf = (net: RoutedNet): Piece[] => {
    const { wires, vias } = copperOf({ rules, profiles, lattice, access }, net);
    return [
      ...wires.flatMap(({ layer, width, points }) =>
        points.slice(1).map((b, index): Piece => ({ layers: [layer], kind: 'wire', a: points[index] ?? b, b, radius: width / 2 })),
      ),
      ...vias.map(({ at, via }): Piece => {
        const padstack = board.vias[via];
        return { layers: padstack?.layers ?? [], kind: 'via', a: at, b: at, radius: (padstack?.diameter ?? 0) / 2 };
      }),
    ];
  };

  /** Adds `delta` to the nodes where the legality rule forbids the probe, on `probeLayers`, because of any of the pieces. */
  const countNodes = (
    map: Uint16Array,
    probe: { readonly radius: number; readonly rules: readonly ClearanceItem[]; readonly keepsGap: boolean },
    probeLayers: readonly LayerId[],
    net: NetId,
    pieces: readonly Piece[],
    delta: 1 | -1,
  ): void => {
    const covered = new Map<number, Span[]>();
    for (const piece of pieces) {
      const keep = probe.rules.reduce((most, rule) => Math.max(most, keepAway(rule, piece, net, probeLayers, probe.keepsGap)), 0);
      const R = probe.radius + piece.radius + keep + GUARD;
      collectSpans(covered, lattice, piece.a, piece.b, rho(R, pitch) - EPS);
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
    for (const piece of pieces) {
      const { layers: pieceLayers, a, b, radius } = piece;
      const shape = capsule(a, b, radius);
      entryIndex.query(bbox(capsule(a, b, radius + widestClearance + GUARD)), (id) => {
        const entry = access.entries[id];
        const entryShape = entryShapes[id];
        if (entry === undefined || entryShape === undefined || entry.net === net || !pieceLayers.includes(entry.layer)) return;
        if (!atLeast(gap(entryShape, shape), keepAway({ kind: 'wire', net: entry.net }, piece, net, [entry.layer], true) + GUARD)) near.add(id);
      });
    }
    for (const id of near) entryCounts[id] = (entryCounts[id] ?? 0) + delta;
  };

  /**
   * The copper of each routed net, by cell of 16 pitches square, for `near`; only with differential pairs. A piece is in
   * every cell that its box overlaps, and the cells at the rim of the lattice also take what is beyond it.
   */
  const cells = profiles.pairs.length === 0 ? undefined : new Map<number, Map<NetId, Piece[]>>();
  const cellSide = 16 * pitch;
  const [cellsX, cellsY] = [Math.ceil(nx / 16), Math.ceil(ny / 16)];
  const forEachCell = ({ minX, minY, maxX, maxY }: BBox, visit: (cell: number) => void): void => {
    const cellAt = (value: number, origin: number, count: number): number => Math.min(count - 1, Math.max(0, Math.floor((value - origin * pitch) / cellSide)));
    const [x0, x1] = [cellAt(minX, lattice.ix0, cellsX), cellAt(maxX, lattice.ix0, cellsX)];
    for (let y = cellAt(minY, lattice.iy0, cellsY); y <= cellAt(maxY, lattice.iy0, cellsY); y++) for (let x = x0; x <= x1; x++) visit(y * cellsX + x);
  };
  const index = (net: NetId, pieces: readonly Piece[], delta: 1 | -1): void => {
    if (cells === undefined) return;
    for (const piece of pieces) {
      forEachCell(bbox(capsule(piece.a, piece.b, piece.radius)), (key) => {
        // A net is counted at most once, so its pieces in a cell all go with it.
        if (delta < 0) {
          cells.get(key)?.delete(net);
          return;
        }
        const cell = cells.get(key) ?? new Map<NetId, Piece[]>();
        cells.set(key, cell);
        const own = cell.get(net);
        if (own === undefined) cell.set(net, [piece]);
        else own.push(piece);
      });
    }
  };

  const count = (routed: RoutedNet, delta: 1 | -1): void => {
    const { net } = routed;
    const pieces = piecesOf(routed);
    index(net, pieces, delta);
    const onLayer = layers.map((slotLayer) => pieces.filter((piece) => piece.layers.includes(slotLayer)));
    wireProbes.forEach((probe, profile) => {
      onLayer.forEach((own, slot) => countNodes(mapAt(wireMaps[profile]?.[slot]), probe, slotLayers[slot] ?? [], net, own, delta));
    });
    viaProbes.forEach((probe, profile) => {
      // A via is in the way of copper on its layers only, and of every other via if vias may not stack.
      const shares = (piece: Piece): boolean => piece.layers.some((layer) => probe.layers.includes(layer)) || (piece.kind === 'via' && !rules.allowStackedVias);
      countNodes(mapAt(viaMaps[profile]), probe, probe.layers, net, pieces.filter(shares), delta);
    });
    countEntries(net, pieces, delta);
  };

  return {
    stamp: (net) => count(net, 1),
    unstamp: (net) => count(net, -1),
    wire: (wireProfile, layerSlot, column) => countAt(wireMaps[wireProfile]?.[layerSlot], column),
    via: (viaProfile, column) => countAt(viaMaps[viaProfile], column),
    entry: (entrySegment) => countAt(entryCounts, entrySegment),
    near: (wire, own) => {
      if (cells === undefined) throw new RangeError('only a board with differential pairs has wires off the lattice');
      const probe: ClearanceItem = { kind: 'wire', net: wire.net };
      const found = new Set<NetId>();
      wire.points.slice(1).forEach((b, at) => {
        const a = wire.points[at] ?? b;
        const centre = capsule(a, b, 0);
        // The cells of every piece that the maps could count at a node on the centre line, as rho(R) < R + pitch.
        forEachCell(bbox(capsule(a, b, wire.width / 2 + widestClearance + GUARD + pitch)), (key) => {
          for (const [net, pieces] of cells.get(key) ?? []) {
            if (found.has(net) || own.includes(net)) continue;
            const isNear = (piece: Piece): boolean => {
              if (!piece.layers.includes(wire.layer)) return false;
              const R = wire.width / 2 + piece.radius + keepAway(probe, piece, net, [wire.layer], true) + GUARD;
              return gap(centre, capsule(piece.a, piece.b, 0)) < rho(R, pitch) - EPS;
            };
            if (pieces.some(isNear)) found.add(net);
          }
        });
      });
      return found.size;
    },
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
