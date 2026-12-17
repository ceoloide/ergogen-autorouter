import type { Diagnostic } from '../dsn/diagnostics.js';
import { type Point, dot, orient, sqDist } from '../geom/point.js';
import { type Board, EMPTY_WIRING, type NetConnectivity, type NetId, type Wire, type Wiring } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import { buildAccess } from './access.js';
import { cleanupWiring } from './cleanup.js';
import { type Clock, startClock } from './clock.js';
import type { RouterContext } from './context.js';
import { type Lattice, buildLattice, pitchFor } from './lattice.js';
import { conflictsOf, negotiatedCost, pressureOf, recordConflict } from './negotiate.js';
import { netOrder } from './net-order.js';
import { createOccupancy } from './occupancy.js';
import { buildProfiles } from './profiles.js';
import { type RoutedConnection, type RoutedNet, copperOf, toWiring } from './routed.js';
import { type CostModel, searchPath } from './search.js';
import { buildStaticMaps } from './static-maps.js';
import { type TreeSearch, fixedEndpoints, growTree } from './tree.js';

export interface RouteProgress {
  /** Building the maps of the board, routing, or checking the result. */
  readonly phase: 'prepare' | 'route' | 'finalize';
  /** The passes over the nets that have been started. */
  readonly pass: number;
  /** The nets that need routing. */
  readonly netsTotal: number;
  /** Those of them that are fully connected. */
  readonly netsRouted: number;
  /** The connections that were too close to another net at the end of the last pass. 0 in the phase `finalize`. */
  readonly conflicts: number;
  /** The nodes that all searches together have expanded. */
  readonly expansions: number;
}

export interface RouteLimits {
  /** Only decides the order of nets that are alike. */
  readonly seed: number;
  readonly maxPasses: number;
  /** How many nodes all searches together may expand. */
  readonly effortLimit: number;
  /** Checked between two searches, and every few milliseconds in one. Null for no limit. */
  readonly timeLimitMs: number | null;
  readonly maxLatticeNodes: number;
}

export interface RouteHooks {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: RouteProgress) => void;
}

type StoppedBy = 'converged' | 'passes' | 'effort' | 'time';

export interface RouteSession {
  /**
   * Routes the nets in passes. A net may come too close to others at a price, and then is in conflict with them. Every
   * pass after the first rips and reroutes the nets in conflict, at a higher price. If that does not help, all nets are
   * routed anew on a lattice of half the pitch, once, and the better result stays. It has converged when there is no
   * conflict and no other pass would add a connection, also if some are missing, or when many passes have not helped.
   * If there still are conflicts when it stops, it rips connections until there are none.
   * Rejects with a `DOMException` named `AbortError` if the signal is aborted.
   */
  run(hooks: RouteHooks): Promise<{ stoppedBy: StoppedBy; passes: number; expansions: number }>;
  /** The router copper after `cleanupWiring`, in an order that depends on the connections only. */
  wiring(): Wiring;
  /**
   * Rips every connection that owns one of the items, and returns how many it ripped. The items are indices into the
   * result of the last call of `wiring`. A connection owns a wire if their centre lines overlap over some length, and
   * a via if it has one at the same point. For an item without an owner, every connection of its net is ripped.
   * Throws `RangeError` for an item that does not exist.
   */
  drop(items: readonly { readonly kind: 'wire' | 'via'; readonly index: number }[]): number;
  /** Of the lattice, in units. `run` can change it. */
  readonly pitch: number;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Prepares to route the parts of each net that `connectivity` lists. The maps of the board are built when they are
 * first needed. Throws `RangeError` if `maxLatticeNodes` is too small for the board.
 */
export function createRouteSession(
  board: Board,
  rules: Rules,
  connectivity: readonly NetConnectivity[],
  { seed, maxPasses, effortLimit, timeLimitMs, maxLatticeNodes }: RouteLimits,
): RouteSession {
  const profiles = buildProfiles(board, rules);
  let lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes });
  let prepared: RouterContext | undefined;
  const prepare = (): RouterContext => {
    if (prepared !== undefined) return prepared;
    const maps = buildStaticMaps(board, rules, profiles, lattice);
    const access = buildAccess(board, rules, profiles, maps);
    prepared = { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access) };
    return prepared;
  };

  /** What `occupancy` counts. */
  const routed = new Map<NetId, RoutedNet>();
  const setRouted = ({ occupancy }: RouterContext, net: NetId, connections: readonly RoutedConnection[]): void => {
    const before = routed.get(net);
    if (before !== undefined) occupancy.unstamp(before);
    routed.delete(net);
    if (connections.length === 0) return;
    const after = { net, connections };
    occupancy.stamp(after);
    routed.set(net, after);
  };
  const rip = (context: RouterContext, ripped: ReadonlySet<RoutedConnection>): void => {
    for (const net of new Set([...ripped].map((connection) => connection.net))) {
      setRouted(context, net, (routed.get(net)?.connections ?? []).filter((connection) => !ripped.has(connection)));
    }
  };
  /** The lattice of half the pitch. Null if it is the one in use, or if `maxLatticeNodes` does not allow it. */
  const finerLattice = (): Lattice | null => {
    if (lattice.k === 8) return null;
    const finer = buildLattice(board, profiles, { k: 8, maxLatticeNodes });
    return finer.pitch === pitchFor(profiles.finest, 8) ? finer : null;
  };
  /** Goes on with another lattice and these nets, which must be routed on it. */
  const moveTo = (other: Lattice, nets: readonly RoutedNet[]): void => {
    lattice = other;
    prepared = undefined;
    routed.clear();
    for (const { net, connections } of nets) setRouted(prepare(), net, connections);
  };
  const inConflict = (context: RouterContext, nets: Iterable<NetId>): RoutedConnection[] =>
    [...nets].flatMap((net) => routed.get(net)?.connections ?? []).filter((connection) => conflictsOf(context, connection) > 0);
  /** Rips the connection with the most conflicts until none has any. */
  const ripConflicts = (): void => {
    while (routed.size > 0) {
      const context = prepare();
      const [first, ...rest] = inConflict(context, routed.keys()).map((connection) => ({ connection, conflicts: conflictsOf(context, connection) }));
      if (first === undefined) return;
      const worst = rest.reduce((most, next) => (next.conflicts > most.conflicts ? next : most), first);
      rip(context, new Set([worst.connection]));
    }
  };
  const countConnections = (nets: Iterable<RoutedNet>): number => [...nets].reduce((sum, { connections }) => sum + connections.length, 0);
  let lastWiring = EMPTY_WIRING;

  const run = async ({ signal, onProgress }: RouteHooks): ReturnType<RouteSession['run']> => {
    const clock = startClock(signal);
    const unrouted = new Map(connectivity.filter((net) => net.unrouted > 0).map((net) => [net.net, net]));
    let [passes, expansions, conflicts] = [0, 0, 0];
    const countRouted = (): number => [...unrouted.values()].filter(({ net, unrouted: needed }) => routed.get(net)?.connections.length === needed).length;
    const report = async (phase: RouteProgress['phase']): Promise<void> => {
      await clock.checkpoint();
      onProgress?.({ phase, pass: passes, netsTotal: unrouted.size, netsRouted: countRouted(), conflicts, expansions });
    };

    /** Adds what the searches find to `connections`. Returns the limit that stopped it, if one did. */
    const connect = async (
      context: RouterContext,
      searches: Generator<TreeSearch, void, RoutedConnection | null>,
      cost: CostModel,
      connections: RoutedConnection[],
    ): Promise<'effort' | 'time' | null> => {
      for (let next = searches.next(); !next.done; ) {
        const search = searchPath(context, { ...next.value, maxExpansions: effortLimit - expansions }, cost);
        let found: ReturnType<typeof search.next>;
        do {
          await clock.checkpoint();
          if (isOver(clock, timeLimitMs)) return 'time';
          found = search.next();
        } while (!found.done);
        const { connection } = found.value;
        expansions += found.value.expansions;
        if (connection !== null) connections.push(connection);
        else if (expansions >= effortLimit) return 'effort';
        next = searches.next(connection);
      }
      return null;
    };
    /** Makes passes on the lattice in use. Returns why it stopped, or null if other passes there seem to be no use. */
    const negotiate = async (order: readonly NetId[], isLastLattice: boolean): Promise<StoppedBy | null> => {
      const context = prepare();
      const endpoints = fixedEndpoints(context);
      let [fewest, fewestAt] = [Infinity, 0];
      for (let pass = 1; ; pass++) {
        if (passes >= maxPasses) return 'passes';
        passes += 1;
        await report('route');
        const cost = negotiatedCost(pressureOf(pass));
        for (const id of order) {
          const net = unrouted.get(id);
          if (net === undefined || (pass > 1 && inConflict(context, [id]).length === 0)) continue;
          setRouted(context, id, []);
          const connections: RoutedConnection[] = [];
          // A net that is still in conflict may need a detour out of the windows that it was routed in before.
          const stoppedBy = await connect(context, growTree(context, endpoints, net, pass - 1), cost, connections);
          setRouted(context, id, connections);
          if (stoppedBy !== null) return stoppedBy;
          await report('route');
        }
        const found = inConflict(context, order);
        conflicts = found.length;
        if (conflicts < fewest) [fewest, fewestAt] = [conflicts, pass];
        // A connection is only missing if fixed copper is in its way, so it would be missing after any other pass.
        if (!isLastLattice && countRouted() < unrouted.size) return null;
        if (conflicts === 0) return 'converged';
        if (pass - fewestAt >= (isLastLattice ? LAST_PATIENCE : PATIENCE)) return null;
        for (const connection of found) recordConflict(context, connection);
      }
    };
    const route = async (): Promise<StoppedBy> => {
      if (unrouted.size === 0) return 'converged';
      if (maxPasses < 1) return 'passes';
      const order = netOrder(board, [...unrouted.keys()], seed);
      const finer = finerLattice();
      const hasAccess = finer === null || prepare().access.terminals.every(({ kind }) => kind !== 'none');
      if (finer !== null && hasAccess) {
        const stoppedBy = await negotiate(order, false);
        if (stoppedBy !== null) return stoppedBy;
        if (passes >= maxPasses) return 'passes'; // Saves the maps of the finer lattice.
      }
      ripConflicts();
      const coarse = { lattice, nets: [...routed.values()] };
      if (finer !== null) moveTo(finer, []);
      const stoppedBy = (await negotiate(order, true)) ?? 'converged';
      ripConflicts();
      if (countConnections(routed.values()) < countConnections(coarse.nets)) moveTo(coarse.lattice, coarse.nets);
      return stoppedBy;
    };

    await report('prepare');
    await clock.checkpoint();
    const stoppedBy = await route();
    ripConflicts();
    conflicts = 0;
    await report('finalize');
    await clock.checkpoint();
    return { stoppedBy, passes, expansions };
  };

  return {
    run,
    wiring: () => {
      lastWiring = routed.size === 0 ? EMPTY_WIRING : cleanupWiring(board, toWiring(prepare(), [...routed.values()]));
      return lastWiring;
    },
    drop: (items) => {
      if (items.length === 0) return 0;
      const context = prepare();
      // The owners of all items are found before any of them is ripped.
      const ripped = new Set(items.flatMap((item) => ownersOf(context, routed, lastWiring, item)));
      rip(context, ripped);
      return ripped.size;
    },
    get pitch() {
      return lattice.pitch;
    },
    diagnostics: [],
  };
}

/** For how many passes the number of conflicts may stay at its lowest before the router tries the finer lattice. */
const PATIENCE = 8;
/** The same before it gives up, if there is no finer lattice. */
const LAST_PATIENCE = 30;

const isOver = (clock: Clock, timeLimitMs: number | null): boolean => timeLimitMs !== null && clock.elapsedMs() >= timeLimitMs;

/** The connections to rip for an item of `wiring`. */
function ownersOf(
  context: RouterContext,
  routed: ReadonlyMap<NetId, RoutedNet>,
  wiring: Wiring,
  { kind, index }: { readonly kind: 'wire' | 'via'; readonly index: number },
): readonly RoutedConnection[] {
  const wire = kind === 'wire' ? wiring.wires[index] : undefined;
  const via = kind === 'via' ? wiring.vias[index] : undefined;
  const net = (wire ?? via)?.net ?? null;
  if (net === null) throw new RangeError(`the last wiring has no ${kind} ${index}`);
  const connections = routed.get(net)?.connections ?? [];
  const owners = connections.filter((connection) => {
    const own = copperOf(context, { net, connections: [connection] });
    return (
      (wire !== undefined && own.wires.some((other) => overlaps(wire, other))) ||
      (via !== undefined && own.vias.some(({ at }) => sqDist(at, via.at) === 0))
    );
  });
  return owners.length > 0 ? owners : connections;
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
