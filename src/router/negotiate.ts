import type { NetId } from '../model/board.js';
import { canNeckTo } from './access.js';
import type { RouterContext } from './context.js';
import { type Lattice, pointOf } from './lattice.js';
import { type Escape, type PathStep, type RoutedConnection, type RoutedVia, viasOf } from './routed.js';
import { type CostModel, VIA_COST } from './search.js';

// Negotiated congestion after McMurchie and Ebeling (PathFinder, 1995): a net may use the place of another at a
// price, and the price rises from pass to pass until every place is left to the net that needs it most.

/** The fixed point of the pressure. */
const ONE = 256;

/**
 * The price (base + history) * (1 + pressure * occupancy). The pressure is rounded to 1/256, and the price down to an
 * integer. `pressure` must not be negative.
 */
export function negotiatedCost(pressure: number): CostModel {
  const perNet = Math.round(pressure * ONE);
  return { via: VIA_COST, step: (base, occupancy, history) => Math.floor(((base + history) * (ONE + perNet * occupancy)) / ONE) };
}

/** From the start, it costs more to cross a wire than to go under it with two vias. */
const FIRST_PRESSURE = 16;
const PRESSURE_GROWTH = 1.1;
/** Keeps the cost of a path far below the greatest that a search can handle. */
const MAX_PRESSURE = 64;

/** The pressure of a pass. The first pass is 1. */
export function pressureOf(pass: number): number {
  let pressure = FIRST_PRESSURE;
  for (let grown = 1; grown < pass && pressure < MAX_PRESSURE; grown++) pressure *= PRESSURE_GROWTH;
  return Math.min(pressure, MAX_PRESSURE);
}

/** What one conflict adds to the history of a node: as much as a step along an axis costs. */
const HISTORY_PER_CONFLICT = 10;

/** The places of a connection that other nets keep it away from. */
interface Crowded {
  /** Indices into `Access.entries`. */
  readonly entries: readonly number[];
  readonly nodes: readonly PathStep[];
  readonly vias: readonly RoutedVia[];
  /** Of a coupled pair, whose nets leave their pads off the lattice. */
  readonly escapes: readonly Escape[];
}

/**
 * Both nets of a coupled pair are near every step and via of its centre line, so the probes of the pair count them
 * there, and only more than those two is a conflict.
 */
const OWN_LEGS = 2;

/**
 * The net of the connection must be counted by the occupancy, and so must its partner if it is coupled. Both nets of a
 * coupled pair have the places of both.
 */
function crowdedPlaces({ profiles, occupancy }: RouterContext, connection: RoutedConnection): Crowded {
  const { net, steps, startEntry, endEntry, coupled } = connection;
  if (coupled !== undefined) {
    const { pair: id, steps: centre, vias, escapes } = coupled.route;
    const pair = profiles.pairs[id];
    const legs = pair === undefined ? [net] : [pair.positive, pair.negative];
    return {
      entries: [],
      nodes: centre.filter(({ layerSlot, column }) => occupancy.wire(pair?.wire ?? -1, layerSlot, column) > OWN_LEGS),
      vias: vias.filter(({ column, viaProfile }) => occupancy.via(viaProfile, column) > OWN_LEGS),
      escapes: escapes.filter(({ wire }) => occupancy.near(wire, legs) > 0),
    };
  }
  const wireProfile = profiles.wireOf(net);
  const entries = [startEntry, endEntry].filter((entry) => entry !== null).filter((entry) => occupancy.entry(entry) > 0);
  // The net itself is one of those that are counted at its own nodes and vias. A wire passes a node only if there is
  // another one next to it on the layer. Otherwise only the end of an entry segment or a via is there, and both have
  // counts of their own.
  const hasWire = ({ layerSlot }: PathStep, index: number): boolean => [steps[index - 1], steps[index + 1]].some((next) => next?.layerSlot === layerSlot);
  const nodes = steps.filter((step, index) => hasWire(step, index) && occupancy.wire(wireProfile, step.layerSlot, step.column) > 1);
  const vias = viasOf(profiles, connection).filter(({ column, viaProfile }) => occupancy.via(viaProfile, column) > 1);
  return { entries, nodes, vias, escapes: [] };
}

/**
 * At how many of its places a connection is too close to other nets. It is in conflict if that is not 0. Its net must
 * be counted by the occupancy.
 */
export function conflictsOf(context: RouterContext, connection: RoutedConnection): number {
  const { entries, nodes, vias, escapes } = crowdedPlaces(context, connection);
  return entries.length + nodes.length + vias.length + escapes.length;
}

/**
 * Pads where a long neck could relieve a conflict on this connection. The net must still be stamped.
 */
export function crowdedPadsOf(context: RouterContext, connection: RoutedConnection): number[] {
  const { board, rules, profiles, lattice, access } = context;
  const { entries, nodes, vias } = crowdedPlaces(context, connection);
  const places = [
    ...entries.flatMap((entry) => access.entries[entry]?.end ?? []),
    ...nodes.map(({ column }) => pointOf(lattice, column)),
    ...vias.map(({ column }) => pointOf(lattice, column)),
  ];
  return (board.nets[connection.net]?.pads ?? []).filter((index) => {
    const pad = board.pads[index];
    return pad !== undefined && canNeckTo(rules, profiles, pad, places);
  });
}

/**
 * Makes the places where a connection is too close to other nets more expensive for good, and the nodes around them
 * as well. Otherwise the nets would move their conflict by a single node in every pass. With `beside`, the history of a
 * single wire also covers the tracks beside its own.
 */
export function recordConflict(context: RouterContext, connection: RoutedConnection, beside: boolean): void {
  const { profiles, lattice, occupancy } = context;
  const { history } = occupancy;
  const { entries, nodes, vias, escapes } = crowdedPlaces(context, connection);
  // A coupled pair raises the price for the pair and for each of its nets, which may be routed apart, along its centre
  // line and its escapes.
  const pair = connection.coupled === undefined ? undefined : profiles.pairs[connection.coupled.route.pair];
  const legs = pair === undefined ? [connection.net] : [pair.positive, pair.negative];
  const wireProfiles = new Set([...(pair === undefined ? [] : [pair.wire]), ...legs.map(profiles.wireOf)]);
  // A track of the finest class is k nodes wide. The history covers the track that a single wire takes, half a track on
  // either side, and with `beside` the tracks beside it up to their centre lines. The probe of a coupled pair covers
  // both of its wires, so a whole track on either side of its centre line.
  const reach = pair === undefined && !beside ? lattice.k / 2 : lattice.k;
  const places = [...nodes, ...escapes.flatMap(({ steps }) => steps)];
  for (const entry of entries) history.addEntry(entry, HISTORY_PER_CONFLICT);
  for (const layerSlot of lattice.layers.keys()) {
    const columns = places.filter((node) => node.layerSlot === layerSlot).map(({ column }) => column);
    for (const column of columnsAround(lattice, columns, reach)) {
      for (const wireProfile of wireProfiles) history.addWire(wireProfile, layerSlot, column, HISTORY_PER_CONFLICT);
    }
  }
  // The vias of each net of a pair that are of the padstack of the pair of vias.
  const legVia = (net: NetId, viaProfile: number): number =>
    profiles.viasOf(net).find((own) => profiles.via[own]?.via === profiles.via[viaProfile]?.via) ?? profiles.viaOf(net);
  const viaProfiles = vias.flatMap(({ column, viaProfile }) => [
    { column, viaProfile },
    ...(pair === undefined ? [] : legs.map((net) => ({ column, viaProfile: legVia(net, viaProfile) }))),
  ]);
  for (const viaProfile of new Set(viaProfiles.map(({ viaProfile }) => viaProfile))) {
    const columns = viaProfiles.filter((via) => via.viaProfile === viaProfile).map(({ column }) => column);
    for (const column of columnsAround(lattice, columns, reach)) history.addVia(viaProfile, column, HISTORY_PER_CONFLICT);
  }
}

/** The columns at most `reach` nodes away from one of `columns`, along both axes. */
function columnsAround({ nx, ny }: Lattice, columns: readonly number[], reach: number): ReadonlySet<number> {
  const around = new Set<number>();
  for (const column of columns) {
    const [x, y] = [column % nx, Math.floor(column / nx)];
    for (let toY = Math.max(0, y - reach); toY <= Math.min(ny - 1, y + reach); toY++) {
      for (let toX = Math.max(0, x - reach); toX <= Math.min(nx - 1, x + reach); toX++) around.add(toY * nx + toX);
    }
  }
  return around;
}
