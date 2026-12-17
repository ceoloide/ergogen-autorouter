import type { Diagnostic } from '../dsn/diagnostics.js';
import { type Point, dot, orient, sqDist } from '../geom/point.js';
import { type Board, EMPTY_WIRING, type NetConnectivity, type NetId, type Wire, type Wiring } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import { buildAccess } from './access.js';
import { type Clock, startClock } from './clock.js';
import type { RouterContext } from './context.js';
import { buildLattice } from './lattice.js';
import { netOrder } from './net-order.js';
import { createOccupancy } from './occupancy.js';
import { buildProfiles } from './profiles.js';
import { type RoutedConnection, type RoutedNet, copperOf, toWiring } from './routed.js';
import { HARD_BLOCK, findPath } from './search.js';
import { buildStaticMaps } from './static-maps.js';
import { type PadEndpoints, growTree, padEndpoints } from './tree.js';

export interface RouteProgress {
  /** Building the maps of the board, routing, or checking the result. */
  readonly phase: 'prepare' | 'route' | 'finalize';
  /** The passes over the nets that have been started. */
  readonly pass: number;
  /** The nets that need routing. */
  readonly netsTotal: number;
  /** Those of them that are fully connected. */
  readonly netsRouted: number;
  /** The connections that are too close to another net. Always 0, because such connections are not made yet. */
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
  /** Checked between two searches. Null for no limit. */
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
   * Routes the nets one after the other, each around the copper of those before. It has converged when no other pass
   * would add a connection, also if some are missing.
   * Rejects with a `DOMException` named `AbortError` if the signal is aborted.
   */
  run(hooks: RouteHooks): Promise<{ stoppedBy: StoppedBy; passes: number; expansions: number }>;
  /** The router copper, in an order that depends on the connections only. */
  wiring(): Wiring;
  /**
   * Rips every connection that owns one of the items, and returns how many it ripped. The items are indices into the
   * result of the last call of `wiring`. A connection owns a wire if their centre lines overlap over some length, and
   * a via if it has one at the same point. For an item without an owner, every connection of its net is ripped.
   * Throws `RangeError` for an item that does not exist.
   */
  drop(items: readonly { readonly kind: 'wire' | 'via'; readonly index: number }[]): number;
  /** Of the lattice, in units. */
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
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes });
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
  let lastWiring = EMPTY_WIRING;

  const run = async ({ signal, onProgress }: RouteHooks): ReturnType<RouteSession['run']> => {
    const clock = startClock(signal);
    const unrouted = new Map(connectivity.filter((net) => net.unrouted > 0).map((net) => [net.net, net]));
    let [passes, expansions, netsRouted] = [0, 0, 0];
    const report = (phase: RouteProgress['phase']): void =>
      onProgress?.({ phase, pass: passes, netsTotal: unrouted.size, netsRouted, conflicts: 0, expansions });

    /** Adds the connections of a net to `connections`. Returns the limit that stopped it, if one did. */
    const connect = async (
      context: RouterContext,
      endpoints: PadEndpoints,
      net: NetConnectivity,
      connections: RoutedConnection[],
    ): Promise<'effort' | 'time' | null> => {
      const growth = growTree(context, endpoints, net);
      for (let next = growth.next(); !next.done; ) {
        await clock.checkpoint();
        if (isOver(clock, timeLimitMs)) return 'time';
        const found = findPath(context, { ...next.value, maxExpansions: effortLimit - expansions }, HARD_BLOCK);
        expansions += found.expansions;
        if (found.connection !== null) connections.push(found.connection);
        else if (expansions >= effortLimit) return 'effort';
        next = growth.next(found.connection);
      }
      return null;
    };
    const route = async (): Promise<StoppedBy> => {
      if (unrouted.size === 0) return 'converged';
      if (maxPasses < 1) return 'passes';
      const context = prepare();
      const endpoints = padEndpoints(context);
      // One pass is all: the copper in the way of a connection that was not found stays where it is.
      passes = 1;
      report('route');
      for (const id of netOrder(board, [...unrouted.keys()], seed)) {
        const net = unrouted.get(id);
        if (net === undefined) continue;
        setRouted(context, id, []);
        const connections: RoutedConnection[] = [];
        const stoppedBy = await connect(context, endpoints, net, connections);
        setRouted(context, id, connections);
        if (connections.length === net.unrouted) netsRouted += 1;
        if (stoppedBy !== null) return stoppedBy;
        report('route');
      }
      return 'converged';
    };

    await clock.checkpoint();
    report('prepare');
    await clock.checkpoint();
    const stoppedBy = await route();
    report('finalize');
    await clock.checkpoint();
    return { stoppedBy, passes, expansions };
  };

  return {
    run,
    wiring: () => {
      lastWiring = toWiring(prepare(), [...routed.values()]);
      return lastWiring;
    },
    drop: (items) => {
      const context = prepare();
      // The owners of all items are found before any of them is ripped.
      const ripped = new Set(items.flatMap((item) => ownersOf(context, routed, lastWiring, item)));
      for (const net of new Set([...ripped].map((connection) => connection.net))) {
        setRouted(context, net, (routed.get(net)?.connections ?? []).filter((connection) => !ripped.has(connection)));
      }
      return ripped.size;
    },
    pitch: lattice.pitch,
    diagnostics: [],
  };
}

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
