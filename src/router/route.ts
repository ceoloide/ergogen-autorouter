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
import { type StaticMaps, buildStaticMaps } from './static-maps.js';
import { type Remainder, fixedEndpoints, growTree } from './tree.js';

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

/** `missing` is an estimate if connections were ripped or a limit stopped the search. */
type RoutedTree = RoutedNet & Remainder;

/** A result with no conflicts, and what it needs. */
interface Attempt {
  readonly lattice: Lattice;
  readonly longNecks: ReadonlySet<number>;
  readonly nets: readonly RoutedTree[];
  readonly missing: number;
}

type StoppedBy = 'converged' | 'passes' | 'effort' | 'time';

export interface RouteSession {
  /**
   * Routes the nets in passes. A net may come too close to others at a price, and then is in conflict with them. Every
   * pass after the first rips and reroutes the nets in conflict, at a higher price. If that does not help, or if a
   * connection has no way past the fixed copper, all nets are routed anew on a lattice of half the pitch, as long as
   * there is one. Connections that still have no way then get long necks at the pads that are cut off. The best result
   * stays. It has converged when there is no conflict and no other pass would add a connection, also if some are
   * missing, or when many passes on the finest lattice have not helped.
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
  /** The pads that have long necks. */
  let longNecks: ReadonlySet<number> = new Set();
  let maps: StaticMaps | undefined;
  let prepared: RouterContext | undefined;
  const prepare = (): RouterContext => {
    if (prepared !== undefined) return prepared;
    if (maps?.lattice !== lattice) maps = buildStaticMaps(board, rules, profiles, lattice);
    const access = buildAccess(board, rules, profiles, maps, longNecks);
    prepared = { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access) };
    return prepared;
  };

  /** What `occupancy` counts. */
  const routed = new Map<NetId, RoutedTree>();
  const setRouted = ({ occupancy }: RouterContext, tree: RoutedTree): void => {
    const before = routed.get(tree.net);
    if (before !== undefined) occupancy.unstamp(before);
    occupancy.stamp(tree);
    routed.delete(tree.net); // The last one that was routed comes last.
    routed.set(tree.net, tree);
  };
  const rip = (context: RouterContext, ripped: ReadonlySet<RoutedConnection>): void => {
    for (const id of new Set([...ripped].map(({ net }) => net))) {
      const { connections = [], missing = 0, cutOff = [] } = routed.get(id) ?? {};
      const kept = connections.filter((connection) => !ripped.has(connection));
      setRouted(context, { net: id, connections: kept, missing: missing + connections.length - kept.length, cutOff });
    }
  };
  /** The lattice of half the pitch. Null if there is none, or if `maxLatticeNodes` does not allow it. */
  const finerLattice = (): Lattice | null => {
    if (lattice.k === 16) return null;
    const k = lattice.k === 4 ? 8 : 16;
    const finer = buildLattice(board, profiles, { k, maxLatticeNodes });
    return finer.pitch === pitchFor(profiles.finest, k) ? finer : null;
  };
  /** Goes on with another lattice and other long necks, and with these nets, which must be routed with them. */
  const moveTo = (other: Pick<Attempt, 'lattice' | 'longNecks'>, nets: readonly RoutedTree[]): void => {
    ({ lattice, longNecks } = other);
    prepared = undefined;
    routed.clear();
    for (const tree of nets) setRouted(prepare(), tree);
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
  const toRoute = new Map(connectivity.filter((net) => net.unrouted > 0).map((net) => [net.net, net]));
  /** A via can connect several planes at once, so the number of connections that were made does not tell. */
  const countMissing = (): number => [...toRoute.values()].reduce((sum, { net, unrouted }) => sum + (routed.get(net)?.missing ?? unrouted), 0);
  let lastWiring = EMPTY_WIRING;

  const run = async ({ signal, onProgress }: RouteHooks): ReturnType<RouteSession['run']> => {
    const clock = startClock(signal);
    let [passes, expansions, conflicts] = [0, 0, 0];
    const countRouted = (): number => [...routed.values()].filter(({ missing }) => missing === 0).length;
    const report = async (phase: RouteProgress['phase']): Promise<void> => {
      await clock.checkpoint();
      onProgress?.({ phase, pass: passes, netsTotal: toRoute.size, netsRouted: countRouted(), conflicts, expansions });
    };

    /** Adds what the searches find to `connections`. Returns what is missing, or the limit that stopped it. */
    const connect = async (
      context: RouterContext,
      searches: ReturnType<typeof growTree>,
      cost: CostModel,
      connections: RoutedConnection[],
    ): Promise<Remainder | 'effort' | 'time'> => {
      let next = searches.next();
      while (!next.done) {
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
      return next.value;
    };
    /**
     * Makes passes on the lattice in use. Returns why it stopped: `stuck` if other passes there seem to be no use, and
     * `missing` if a connection has no way past the fixed copper, which other passes cannot change. The last attempt
     * routes the others nevertheless.
     */
    const negotiate = async (order: readonly NetId[], isFirst: boolean, isLast: boolean): Promise<StoppedBy | 'stuck' | 'missing'> => {
      const context = prepare();
      const endpoints = fixedEndpoints(context);
      let [fewest, fewestAt] = [Infinity, 0];
      for (let pass = 1; ; pass++) {
        if (passes >= maxPasses) return 'passes';
        passes += 1;
        await report('route');
        const cost = negotiatedCost(pressureOf(pass));
        for (const id of order) {
          const net = toRoute.get(id);
          if (net === undefined || (pass > 1 && inConflict(context, [id]).length === 0)) continue;
          setRouted(context, { net: id, connections: [], missing: net.unrouted, cutOff: [] });
          const connections: RoutedConnection[] = [];
          // A net that is still in conflict may need a detour out of the windows that it was routed in before.
          const outcome = await connect(context, growTree(context, endpoints, net, pass - 1), cost, connections);
          if (typeof outcome === 'string') {
            setRouted(context, { net: id, connections, missing: Math.max(1, net.unrouted - connections.length), cutOff: [] });
            return outcome;
          }
          setRouted(context, { net: id, connections, ...outcome });
          await report('route');
        }
        const found = inConflict(context, order);
        conflicts = found.length;
        if (conflicts < fewest) [fewest, fewestAt] = [conflicts, pass];
        const isMissing = countRouted() < toRoute.size;
        if (isMissing && !isLast) return 'missing';
        if (conflicts === 0) return 'converged';
        if (pass - fewestAt >= (isFirst || isMissing ? PATIENCE : LAST_PATIENCE)) return 'stuck';
        for (const connection of found) recordConflict(context, connection);
      }
    };
    const route = async (): Promise<StoppedBy> => {
      if (toRoute.size === 0) return 'converged';
      if (maxPasses < 1) return 'passes';
      const order = netOrder(board, [...toRoute.keys()], seed);
      let best: Attempt | null = null;
      /** Of the lattices that nets were routed on, the coarsest with the fewest connections that have no way past the fixed copper. */
      let open = { lattice, blocked: Infinity };
      let isLast = false;
      for (;;) {
        const finer = finerLattice();
        const isFirst = lattice.k === 4 && finer !== null && !isLast;
        const hasAccess = !isFirst || prepare().access.terminals.every(({ kind }) => kind !== 'none');
        const outcome = hasAccess ? await negotiate(order, isFirst, isLast) : 'missing';
        const blocked = countMissing();
        if (hasAccess && blocked < open.blocked) open = { lattice, blocked };
        ripConflicts();
        if (best === null || countMissing() <= best.missing) best = { lattice, longNecks, nets: [...routed.values()], missing: countMissing() };
        // A channel that just fits a wire can be too narrow for one lattice and open on the next.
        const goesOn = outcome === 'missing' || (outcome === 'stuck' && finer !== null && !isLast);
        // Without another pass to make, this saves the maps.
        if (goesOn && passes < maxPasses) {
          isLast = finer === null;
          const cutOff = new Set([...routed.values()].flatMap((tree) => tree.cutOff));
          moveTo(finer === null ? { lattice: open.lattice, longNecks: cutOff } : { lattice: finer, longNecks }, []);
          continue;
        }
        if (countMissing() > best.missing) moveTo(best, best.nets);
        if (goesOn) return 'passes';
        return outcome === 'stuck' ? 'converged' : outcome;
      }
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

/**
 * For how many passes the number of conflicts may stay at its lowest before the router leaves the first lattice for a
 * finer one, or gives up on a board that cannot be completed.
 */
const PATIENCE = 8;
/** The same on every other lattice, for a board that may be completed. */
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
