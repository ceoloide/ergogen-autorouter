import { type Point, dot, orient } from '../geom/point.js';
import type { NetId, Via, Wire, Wiring } from '../model/board.js';
import type { EntrySegment } from './access.js';
import type { RouterContext } from './context.js';
import { pointOf } from './lattice.js';
import type { Profiles } from './profiles.js';

/** A node of the lattice. */
export interface PathStep {
  readonly layerSlot: number;
  readonly column: number;
}

export interface RoutedConnection {
  readonly net: NetId;
  /** Two neighbours are one of the 8 in-plane moves apart, or on the same column of two layers, joined by a via. */
  readonly steps: readonly PathStep[];
  /** The entry segment that leads from a pad to the first step, as an index into `Access.entries`. */
  readonly startEntry: number | null;
  /** The entry segment that leads from the last step to a pad, as an index into `Access.entries`. */
  readonly endEntry: number | null;
  /** Whether a via at the last step ends the connection in a plane of the net, on any layer. `endEntry` is then null. */
  readonly planeDrop: boolean;
  /**
   * The profile of each via, in the order of `viasOf`, as indices into `Profiles.via`. Without it, every via is the
   * primary via of the net.
   */
  readonly viaProfiles?: readonly number[];
  /** Of one net of a differential pair routed as one: its copper, which is off the lattice. `steps` are then empty. */
  readonly coupled?: CoupledLeg;
}

/** The copper of one net of a coupled differential pair, and the route that both nets share. */
export interface CoupledLeg {
  /** The same object for both nets: ripping one rips the other. */
  readonly route: CoupledRoute;
  readonly copper: Wiring;
}

/** The centre line of a coupled differential pair on the lattice, and the escapes of its nets off the lattice. */
export interface CoupledRoute {
  /** Index into `Profiles.pairs`. */
  readonly pair: number;
  /** Two neighbours are one of the 8 in-plane moves apart, or on the same column of two layers, joined by a pair of vias. */
  readonly steps: readonly PathStep[];
  /** The pairs of vias, one at each change of layer, with the probe of the pair as `viaProfile`. */
  readonly vias: readonly RoutedVia[];
  /** Of both nets, at both ends. */
  readonly escapes: readonly Escape[];
}

/** The straight wire of a net of a coupled pair from its pad to where it runs coupled, which is part of its copper. */
export interface Escape {
  /** Of two points. */
  readonly wire: Wire;
  /** The nodes nearest to points of its centre line, at most a pitch apart: where its conflicts are recorded. */
  readonly steps: readonly PathStep[];
}

/** A via of a connection. */
export interface RoutedVia {
  readonly column: number;
  /** Index into `Profiles.via`. */
  readonly viaProfile: number;
}

export interface RoutedNet {
  readonly net: NetId;
  readonly connections: readonly RoutedConnection[];
}

/**
 * The vias of a connection, in the order of its steps: one for each change of layer, at the step that it leads to, and
 * the one into a plane at the last step.
 */
export function viasOf({ viaOf }: Pick<Profiles, 'viaOf'>, connection: RoutedConnection): RoutedVia[] {
  const { net, steps, planeDrop, viaProfiles } = connection;
  const ends = planeDrop ? steps.slice(-1) : [];
  const columns = [...steps.filter(({ layerSlot }, index) => index > 0 && steps[index - 1]?.layerSlot !== layerSlot), ...ends].map(({ column }) => column);
  return columns.map((column, index) => ({ column, viaProfile: viaProfiles?.[index] ?? viaOf(net) }));
}

/**
 * The copper of the routed nets, by net id and then in the order of the connections: one wire per entry segment
 * and per run of steps on one layer, with points only where it bends, and one via per column and padstack.
 */
export function toWiring(context: RouterContext, nets: readonly RoutedNet[]): Wiring {
  const copper = [...nets].sort((a, b) => a.net - b.net).map((net) => copperOf(context, net));
  return { wires: copper.flatMap(({ wires }) => wires), vias: copper.flatMap(({ vias }) => vias) };
}

/** The copper of one net, as `toWiring` gives it. */
export function copperOf(
  { rules, profiles, lattice, access }: Pick<RouterContext, 'rules' | 'profiles' | 'lattice' | 'access'>,
  { net, connections }: RoutedNet,
): Wiring {
  const width = rules.wireWidth(net);
  if (profiles.viaOf(net) < 0) throw new RangeError(`net ${net} has no via profile`);

  const entryWires = (id: number | null): Wire[] => {
    if (id === null) return [];
    const { layer, width: neck, anchor, end } = entryAt(access.entries, id);
    return [{ net, layer, width: neck, points: [anchor, end], origin: 'router' }];
  };
  const pathWires = (steps: readonly PathStep[]): Wire[] => {
    const runs: { readonly layerSlot: number; readonly points: Point[] }[] = [];
    for (const { layerSlot, column } of steps) {
      const at = pointOf(lattice, column);
      const run = runs.at(-1);
      if (run?.layerSlot === layerSlot) {
        const [from, middle] = run.points.slice(-2);
        const isStraightOn = from !== undefined && middle !== undefined && orient(from, middle, at) === 0 && dot(middle, from, at) < 0;
        if (isStraightOn) run.points.pop();
        run.points.push(at);
      } else {
        runs.push({ layerSlot, points: [at] });
      }
    }
    return runs.flatMap(({ layerSlot, points }): Wire[] => {
      const layer = lattice.layers[layerSlot];
      if (layer === undefined) throw new RangeError(`the lattice has no layer slot ${layerSlot}`);
      return points.length < 2 ? [] : [{ net, layer, width, points, origin: 'router' }];
    });
  };

  const wires = connections.flatMap(({ steps, startEntry, endEntry, coupled }) => [
    ...entryWires(startEntry),
    ...pathWires(steps),
    ...entryWires(endEntry),
    ...(coupled?.copper.wires ?? []),
  ]);
  // Vias of different padstacks at one column can be stacked, if their spans do not overlap.
  const vias = new Map<string, Via>();
  for (const { column, viaProfile } of connections.flatMap((connection) => viasOf(profiles, connection))) {
    const padstack = profiles.via[viaProfile]?.via;
    if (padstack === undefined) throw new RangeError(`there is no via profile ${viaProfile}`);
    const key = `${column} ${padstack}`;
    if (!vias.has(key)) vias.set(key, { net, at: pointOf(lattice, column), via: padstack, origin: 'router' });
  }
  return { wires, vias: [...vias.values(), ...connections.flatMap(({ coupled }) => coupled?.copper.vias ?? [])] };
}

export function entryAt(entries: readonly EntrySegment[], id: number): EntrySegment {
  const entry = entries[id];
  if (entry === undefined) throw new RangeError(`there is no entry segment ${id}`);
  return entry;
}
