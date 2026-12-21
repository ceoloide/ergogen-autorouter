import type { Diagnostic } from '../dsn/diagnostics.js';
import type { BBox } from '../geom/shapes.js';
import { type Board, EMPTY_WIRING, type LayerId, type NetConnectivity, type NetId, type Wiring } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import { buildAccess } from './access.js';
import { cleanupWiring } from './cleanup.js';
import { type Clock, startClock } from './clock.js';
import { type Axis, type RouterContext, type SearchScratch, createSearchScratch } from './context.js';
import { type CoupledResult, type CoupledRouter, type CoupledTask, coupledTask, createCoupledRouter } from './diff-pair.js';
import { withoutCrowdedLandings } from './landing.js';
import { type Lattice, buildLattice, pitchFor } from './lattice.js';
import { type MeanderResult, tuneLengths } from './meander.js';
import { conflictsOf, crowdedPadsOf, negotiatedCost, pressureOf, recordConflict } from './negotiate.js';
import { netOrder } from './net-order.js';
import { createOccupancy } from './occupancy.js';
import { buildProfiles } from './profiles.js';
import { type CoupledRoute, type RoutedConnection, type RoutedNet, copperOf, toWiring } from './routed.js';
import { type CostModel, searchPath } from './search.js';
import { type StaticMaps, buildStaticMaps } from './static-maps.js';
import { type ConnectionCopper, REGION_FINENESS, buildSubLattice, joinedCopper, netsInside, netsNear, ownersOf, unroutedClusters, withFrozen } from './sublattice.js';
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

/** The copper of one routed connection, and the coupled pair that it is of, if any: ripping either net rips both. */
export interface SessionCopper extends ConnectionCopper {
  readonly coupled?: CoupledRoute;
}

/** The connections that one lattice routed: those of the whole board, or of one region. */
type Batch = readonly SessionCopper[];

/**
 * Wall-clock milliseconds that a session has spent, by phase. Purely observational: nothing in the router reads it.
 * `negotiate` is the time of `run` that is neither `lattice` nor `padAccess`; regions that `run` refines count in all three.
 */
export interface SessionTimings {
  /** Building the profiles, the lattices and the static maps. */
  readonly lattice: number;
  /** Building the access of the pads. */
  readonly padAccess: number;
  /** Routing, negotiating and refining in `run`, but for `lattice` and `padAccess`. */
  readonly negotiate: number;
  /** `cleanupWiring` and `tuneLengths` in `wiring`. */
  readonly cleanup: number;
}

export interface RouteSession {
  /**
   * Reroutes nets in conflict at an increasing price. If the first reroute on a multilayer board stalls and
   * costs too much, tries a coarser lattice once. Otherwise, stagnation leads to a finer lattice. After the
   * initial attempt the router first gives other nets a chance to move, then tries long necks at crowded pads once.
   * If fixed copper blocks a connection even on the finest lattice, retries with long necks at the cut-off
   * pads, starting at the coarsest pitch that left the fewest blocked connections.
   * Keeps the attempt with the fewest missing connections after ripping any remaining conflicts.
   * If the session may refine regions (see `SessionOptions.connectivityOf`) and connections are still missing then, they
   * are routed again on the finest lattice that fits around them, cluster by cluster, with the copper of everything
   * else fixed. Then, once for each cluster that still misses connections, they are routed with the copper of the other
   * nets in its region lifted, and the nets that this crosses are routed again with them; that is kept if fewer
   * connections are missing then. The lattice of the whole board is let go first. This may expand as many nodes again as
   * `effortLimit`.
   * Rejects with a `DOMException` named `AbortError` if the signal is aborted.
   */
  run(hooks: RouteHooks): Promise<{ stoppedBy: StoppedBy; passes: number; expansions: number }>;
  /**
   * The router copper after `cleanupWiring`, in an order that depends on the connections only, with its wires lengthened
   * by `tuneLengths` where the rules ask for it.
   */
  wiring(): Wiring;
  /**
   * Rips every connection that owns one of the items, and the other net of a coupled differential pair with either of
   * its nets, and returns how many it ripped. The items are indices into the result of the last call of `wiring`. A
   * connection owns a wire if their centre lines overlap over some length, and a via if it has one of the same padstack
   * at the same point; a wire that `tuneLengths` lengthened is owned as it was before. For an item without an owner,
   * every connection of its net is ripped. Throws `RangeError` for an item that does not exist.
   */
  drop(items: readonly { readonly kind: 'wire' | 'via'; readonly index: number }[]): number;
  /** The copper of each routed connection before `cleanupWiring`, by net id and then in the order of the connections. */
  copper(): readonly SessionCopper[];
  /** Of the lattice, in units, or of the finest lattice of a region that `run` refined. `run` can change it. */
  readonly pitch: number;
  /** The warnings of `tuneLengths` in the last call of `wiring`. */
  readonly diagnostics: readonly Diagnostic[];
  /** What the session has spent so far, in the calls of `run` and `wiring` that have ended. */
  readonly timings: SessionTimings;
}

/** A part of the board to route on its own, and the lattice to start with there. */
export interface Region {
  readonly lattice: Lattice;
  /** No lattice of the session reaches past it. */
  readonly area: BBox;
}

export interface SessionOptions {
  /** The preferred axis of some routable layers. */
  readonly directions?: ReadonlyMap<LayerId, Axis>;
  /**
   * The connected components of every net on a board, with its wiring as input. With it, connections that are missing
   * on a lattice coarser than the finest one are routed again in regions, as `run` describes.
   */
  readonly connectivityOf?: (board: Board) => readonly NetConnectivity[];
  /** Routes in this region only. */
  readonly region?: Region;
}

/**
 * Prepares to route the parts of each net that `connectivity` lists, over the whole board or in a region. The maps of
 * the board are built when they are first needed. A wire may end anywhere in a piece of pad copper whose landing is
 * crowded (`withoutCrowdedLandings`). Throws `RangeError` if `maxLatticeNodes` is too small for the board.
 */
export function createRouteSession(
  input: Board,
  rules: Rules,
  connectivity: readonly NetConnectivity[],
  { seed, maxPasses, effortLimit, timeLimitMs, maxLatticeNodes }: RouteLimits,
  { directions = new Map(), connectivityOf, region }: SessionOptions = {},
): RouteSession {
  const timer = startClock(undefined);
  const spent = { lattice: 0, padAccess: 0, negotiate: 0, cleanup: 0 };
  /** Does the work, and adds the time that it took to the phase. */
  const timed = <T>(phase: keyof typeof spent, work: () => T): T => {
    const begin = timer.elapsedMs();
    try {
      return work();
    } finally {
      spent[phase] += timer.elapsedMs() - begin;
    }
  };
  const board = withoutCrowdedLandings(input, rules);
  const profiles = timed('lattice', () => buildProfiles(board, rules));
  const area = region?.area;
  let lattice = region?.lattice ?? timed('lattice', () => buildLattice(board, profiles, { k: 4, maxLatticeNodes }));
  /** The pads that have long necks. */
  let longNecks: ReadonlySet<number> = new Set();
  /** Built for the lattice, and kept as long as it is used. */
  let lasting: { maps: StaticMaps; scratch: SearchScratch } | undefined;
  let prepared: RouterContext | undefined;
  const prepare = (): RouterContext => {
    if (prepared !== undefined) return prepared;
    if (lasting?.maps.lattice !== lattice) {
      lasting = undefined; // The memory of another lattice can go before this one is built.
      lasting = { maps: timed('lattice', () => buildStaticMaps(board, rules, profiles, lattice)), scratch: createSearchScratch(lattice) };
    }
    const { maps, scratch } = lasting;
    const access = timed('padAccess', () => buildAccess(board, rules, profiles, maps, longNecks));
    prepared = { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access), scratch, directions };
    return prepared;
  };
  /** Made for the context, and let go with it. */
  let coupled: { readonly context: RouterContext; readonly router: CoupledRouter } | undefined;
  const coupledRouterOf = (context: RouterContext): CoupledRouter => {
    if (coupled?.context !== context) coupled = { context, router: createCoupledRouter(context) };
    return coupled.router;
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
  /** Rips the connections, and the other net of each coupled pair among them. Returns how many it ripped. */
  const rip = (context: RouterContext, ripped: ReadonlySet<RoutedConnection>): number => {
    const connections = [...routed.values()].flatMap((tree) => tree.connections);
    const all = withPartners(connections, ripped, ({ coupled }) => coupled?.route);
    for (const id of new Set([...all].map(({ net }) => net))) {
      const { connections = [], missing = 0, cutOff = [] } = routed.get(id) ?? {};
      const kept = connections.filter((connection) => !all.has(connection));
      setRouted(context, { net: id, connections: kept, missing: missing + connections.length - kept.length, cutOff });
    }
    return all.size;
  };
  /** The lattice of half the pitch. Null if there is none, or if `maxLatticeNodes` does not allow it. */
  const finerLattice = (): Lattice | null => {
    if (lattice.k === 16) return null;
    const k = lattice.k === 2 ? 4 : lattice.k === 4 ? 8 : 16;
    const finer = timed('lattice', () => buildLattice(board, profiles, { k, maxLatticeNodes, area }));
    return finer.pitch === pitchFor(profiles.finest, k) ? finer : null;
  };
  /** Goes on with another lattice and other long necks, and with these nets, which must be routed with them. */
  const moveTo = (other: Pick<Attempt, 'lattice' | 'longNecks'>, nets: readonly RoutedTree[]): void => {
    ({ lattice, longNecks } = other);
    [prepared, coupled] = [undefined, undefined];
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
  /** The pairs to route as one, by both of their nets. */
  const coupledTasks = new Map<NetId, CoupledTask>();
  for (const pair of profiles.pairs) {
    const task = coupledTask(pair, board, toRoute.get(pair.positive), toRoute.get(pair.negative));
    if (task !== null) for (const net of [pair.positive, pair.negative]) coupledTasks.set(net, task);
  }
  /** The width of the wires of a net in `cleanupWiring`, which honours that of its differential pair. */
  const widthOf = (net: NetId): number => rules.wireWidth(net);
  /** As `appendBatch` of `sublattice.ts`, with `widthOf`. */
  const appendBatch = (frozen: Wiring, batch: Batch): Wiring => {
    const cleaned = cleanupWiring(withFrozen(board, frozen), joinedCopper(batch.map(({ wiring }) => wiring)), widthOf);
    return { wires: [...frozen.wires, ...cleaned.wires], vias: [...frozen.vias, ...cleaned.vias] };
  };
  /** As `batchWiring` of `sublattice.ts`, with `widthOf`. */
  const batchWiring = (all: readonly Batch[]): Wiring => all.reduce(appendBatch, EMPTY_WIRING);
  /** A via can connect several planes at once, so the number of connections that were made does not tell. */
  const countMissing = (): number => [...toRoute.values()].reduce((sum, { net, unrouted }) => sum + (routed.get(net)?.missing ?? unrouted), 0);
  /** The router copper of the last call of `wiring` before `tuneLengths`, and the result of `tuneLengths` on it. */
  let lastCleaned = EMPTY_WIRING;
  let lastTuned: MeanderResult = { wiring: EMPTY_WIRING, diagnostics: [], sourceWireIndex: [] };
  /** The copper of the whole board, then of each region, once the session has refined regions. Nothing is then routed. */
  let batches: Batch[] | null = null;
  /** Of the nets of `toRoute`, those that are fully connected after the regions were refined. */
  let refinedRouted = 0;
  let refinedPitch = Infinity;
  const connectionCopper = (): SessionCopper[] => {
    if (batches !== null) return batches.flat();
    if (routed.size === 0) return [];
    const context = prepare();
    return [...routed.values()]
      .sort((a, b) => a.net - b.net)
      .flatMap(({ net, connections }) =>
        connections.map((connection) => ({
          net,
          wiring: copperOf(context, { net, connections: [connection] }),
          ...(connection.coupled === undefined ? {} : { coupled: connection.coupled.route }),
        })),
      );
  };
  /**
   * Whether regions may be refined: when the session routes the whole board, can tell connectivity, and the finest
   * lattice of the whole board has too many nodes.
   */
  const canRefine = (): boolean =>
    connectivityOf !== undefined &&
    region === undefined &&
    timed('lattice', () => buildLattice(board, profiles, { k: 16, maxLatticeNodes })).pitch !== pitchFor(profiles.finest, 16);

  const runPasses = async ({ signal, onProgress }: RouteHooks): ReturnType<RouteSession['run']> => {
    const clock = startClock(signal);
    let [passes, expansions, conflicts] = [0, 0, 0];
    const countRouted = (): number => (batches !== null ? refinedRouted : [...routed.values()].filter(({ missing }) => missing === 0).length);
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
        try {
          do {
            await clock.checkpoint();
            if (isOver(clock, timeLimitMs)) return 'time';
            found = search.next();
          } while (!found.done);
        } finally {
          // A search that was stopped, or whose run was aborted, gives the scratch back. One that ended is not changed.
          search.return({ connection: null, expansions: 0 });
        }
        const { connection } = found.value;
        expansions += found.value.expansions;
        if (connection !== null) connections.push(connection);
        else if (expansions >= effortLimit) return 'effort';
        next = searches.next(connection);
      }
      return next.value;
    };
    /** Routes a pair as one. Returns the connections of its two nets, null if there is no route, or the limit that stopped it. */
    const connectPair = async (
      context: RouterContext,
      task: CoupledTask,
      cost: CostModel,
      skippedWindows: number,
    ): Promise<readonly [RoutedConnection, RoutedConnection] | null | 'effort' | 'time'> => {
      const search = coupledRouterOf(context).route(task, cost, effortLimit - expansions, skippedWindows);
      let found: IteratorResult<void, CoupledResult>;
      try {
        do {
          await clock.checkpoint();
          if (isOver(clock, timeLimitMs)) return 'time';
          found = search.next();
        } while (!found.done);
      } finally {
        search.return({ legs: null, expansions: 0 });
      }
      expansions += found.value.expansions;
      if (found.value.legs === null && expansions >= effortLimit) return 'effort';
      return found.value.legs;
    };
    /**
     * Pads within reach of a conflict in some pass since the conflicts were last at their fewest, when negotiation on a
     * lattice other than the first last stopped for stagnation.
     */
    let crowdedWhenStuck: ReadonlySet<number> = new Set();
    /**
     * Stops early for a cheaper search (`coarsen`), stagnation (`stuck`) or a connection blocked by fixed
     * copper (`missing`). On the last attempt, keeps routing the other nets even if a connection is blocked.
     */
    const negotiate = async (order: readonly NetId[], isFirst: boolean, isLast: boolean): Promise<StoppedBy | 'stuck' | 'missing' | 'coarsen'> => {
      const context = prepare();
      const endpoints = fixedEndpoints(context);
      let [fewest, fewestAt] = [Infinity, 0];
      /** Pads within reach of a conflict in some pass since `fewestAt`. */
      let crowded = new Set<number>();
      /** The connections whose conflicts the last pass recorded, by net. */
      let recordedBefore = new Map<NetId, readonly RoutedConnection[]>();
      /** Whether this pass reroutes every net, and whether one has done so after the conflicts stopped going down. */
      let [isFull, hasRetried] = [true, false];
      for (let pass = 1; ; pass++) {
        if (passes >= maxPasses) return 'passes';
        passes += 1;
        await report('route');
        // A crossing on the coarser lattice incurs about half as many occupied steps. Keep its price
        // relative to a pair of vias, whose cost is independent of pitch.
        const cost = negotiatedCost(pressureOf(pass) * (lattice.k === 2 ? 2 : 1));
        /** Routes the net anew. Returns the limit that stopped it, if one did. */
        const routeNet = async (id: NetId): Promise<'effort' | 'time' | undefined> => {
          const net = toRoute.get(id);
          if (net === undefined) return undefined;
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
          return undefined;
        };
        /** The nets of the pairs that this pass has routed. */
        const pairsDone = new Set<NetId>();
        for (const id of order) {
          if (!toRoute.has(id) || pairsDone.has(id)) continue;
          const task = coupledTasks.get(id);
          if (task === undefined) {
            if (!isFull && inConflict(context, [id]).length === 0) continue;
            const stopped = await routeNet(id);
            if (stopped !== undefined) return stopped;
            continue;
          }
          // Both nets of a pair are routed anew if either is in conflict: as one, or else each on its own.
          const legs = [task.pair.positive, task.pair.negative];
          for (const leg of legs) pairsDone.add(leg);
          if (!isFull && inConflict(context, legs).length === 0) continue;
          for (const leg of legs) setRouted(context, { net: leg, connections: [], missing: toRoute.get(leg)?.unrouted ?? 1, cutOff: [] });
          const outcome = await connectPair(context, task, cost, pass - 1);
          if (typeof outcome === 'string') return outcome;
          if (outcome !== null) {
            for (const connection of outcome) setRouted(context, { net: connection.net, connections: [connection], missing: 0, cutOff: [] });
            await report('route');
            continue;
          }
          for (const leg of legs) {
            const stopped = await routeNet(leg);
            if (stopped !== undefined) return stopped;
          }
        }
        const found = inConflict(context, order);
        conflicts = found.length;
        if (conflicts < fewest) [fewest, fewestAt, crowded] = [conflicts, pass, new Set()];
        // Which connections are in conflict changes from pass to pass, and so do the pads that a long neck could relieve.
        const crowdedNow = isFirst ? [] : found.flatMap((connection) => crowdedPadsOf(context, connection));
        for (const pad of crowdedNow) crowded.add(pad);
        const isMissing = countRouted() < toRoute.size;
        if (isMissing && !isLast) return 'missing';
        if (conflicts === 0) return 'converged';
        // The first selective pass still searches in windows. If it made no progress and even this average
        // cost would exhaust the budget before a full round of negotiation, try a cheaper lattice once.
        // The next pass would otherwise widen every remaining search to the whole board on every layer.
        if (isFirst && passes === 2 && fewestAt < pass && lattice.layers.length > 1 && expansions * LAST_PATIENCE > effortLimit * passes) {
          return 'coarsen';
        }
        isFull = false;
        if (pass - fewestAt >= (isFirst || isMissing ? PATIENCE : LAST_PATIENCE)) {
          if (isFirst || hasRetried) {
            crowdedWhenStuck = crowded;
            return 'stuck';
          }
          // Nets that are not in conflict may hold the places that the others need. Once, all nets are routed anew at
          // the price that history has put on those places, and the patience starts over.
          [isFull, hasRetried, fewest, fewestAt, crowded] = [true, true, conflicts, pass, new Set(crowdedNow)];
        }
        // On the coarse lattices (k = 4, where routing starts, and k = 2) the history of a conflict covers the tracks
        // beside the wire too, so that a crossing moves by a whole track from pass to pass. A finer lattice is used where
        // those stagnate or cannot pass, in channels that just hold their nets. The tracks beside a wire are the places
        // that the nets must spread over there, so the history covers the track of the wire only. Where that did not move
        // a conflict at all, because its net takes the same route as when the pass before recorded it, the history covers
        // the tracks beside as well.
        const isCoarse = lattice.k <= 4;
        const recordedNow = new Map<NetId, RoutedConnection[]>();
        // Once for both nets of a coupled pair.
        const recorded = new Set<CoupledRoute>();
        for (const connection of found) {
          const route = connection.coupled?.route;
          if (route !== undefined && recorded.has(route)) continue;
          if (route !== undefined) recorded.add(route);
          const isUnmoved = (recordedBefore.get(connection.net) ?? []).some((before) => isSameRoute(before, connection));
          recordConflict(context, connection, isCoarse || isUnmoved);
          recordedNow.set(connection.net, [...(recordedNow.get(connection.net) ?? []), connection]);
        }
        recordedBefore = recordedNow;
      }
    };
    const route = async (): Promise<StoppedBy> => {
      if (toRoute.size === 0) return 'converged';
      if (maxPasses < 1) return 'passes';
      const order = netOrder(board, [...toRoute.keys()], seed, profiles.pairs.map(({ positive, negative }) => [positive, negative] as const));
      let best: Attempt | null = null;
      /** Of the lattices that nets were routed on, the coarsest with the fewest connections that have no way past the fixed copper. */
      let open = { lattice, blocked: Infinity };
      /** Pads blocked by fixed copper keep their long necks throughout the final series of attempts. */
      let cutOff: ReadonlySet<number> | undefined;
      let triedCrowded = false;
      for (;;) {
        const isLast = cutOff !== undefined;
        const finer = finerLattice();
        const isFirst = lattice.k === 4 && finer !== null && !isLast;
        const hasAccess = !isFirst || prepare().access.terminals.every(({ kind }) => kind !== 'none');
        const outcome = hasAccess ? await negotiate(order, isFirst, isLast) : 'missing';
        const blocked = countMissing();
        if (hasAccess && blocked < open.blocked) open = { lattice, blocked };
        const crowded = outcome === 'stuck' && !isFirst && !triedCrowded ? [...crowdedWhenStuck].filter((pad) => !longNecks.has(pad)) : [];
        ripConflicts();
        if (best === null || countMissing() <= best.missing) best = { lattice, longNecks, nets: [...routed.values()], missing: countMissing() };
        if (outcome === 'coarsen') {
          if (passes >= maxPasses) return 'passes';
          moveTo({ lattice: timed('lattice', () => buildLattice(board, profiles, { k: 2, maxLatticeNodes, area })), longNecks }, []);
          continue;
        }
        // Wide wires that leave the pads of a row side by side can be too close on every lattice, where narrower ones
        // would fit. Once, the pads near places in conflict get long necks, and all nets are routed anew on this lattice.
        if (crowded.length > 0 && passes < maxPasses) {
          triedCrowded = true;
          moveTo({ lattice, longNecks: new Set([...longNecks, ...crowded]) }, []);
          continue;
        }
        // A channel that just fits a wire can open on a finer lattice. Discard unsuccessful necks at crowded pads.
        const goesOn = outcome === 'missing' || (outcome === 'stuck' && finer !== null);
        // Without another pass to make, this saves the maps.
        if (goesOn && passes < maxPasses) {
          if (finer === null) cutOff = new Set([...routed.values()].flatMap((tree) => tree.cutOff));
          moveTo({ lattice: finer ?? open.lattice, longNecks: cutOff ?? new Set() }, []);
          continue;
        }
        if (countMissing() > best.missing) moveTo(best, best.nets);
        if (goesOn) return 'passes';
        return outcome === 'stuck' ? 'converged' : outcome;
      }
    };

    /** The nets of `toRoute` that miss connections on the board with this wiring. */
    const unroutedOn = (derived: Board): NetConnectivity[] =>
      (connectivityOf?.(derived) ?? []).filter(({ net, unrouted }) => unrouted > 0 && toRoute.has(net));
    /**
     * Routes the missing connections again on finer lattices, region by region, with all other copper fixed. The
     * lattice of the whole board is let go first: then there is never more than one lattice at a time.
     */
    const refine = async (stoppedBy: StoppedBy): Promise<StoppedBy> => {
      const coarsest = lattice.pitch;
      const effortLeft = Math.floor(effortLimit * REGION_EFFORT_SHARE) + expansions;
      /** The same array as `batches`. */
      const kept: Batch[] = [connectionCopper()];
      batches = kept;
      [prepared, lasting, coupled] = [undefined, undefined, undefined];
      routed.clear();
      let frozen = batchWiring(kept);
      let derived = withFrozen(board, frozen);
      let outcome = stoppedBy;
      // The finest lattice over a region that has fewer nodes than allowed, if it is finer than that of the whole board.
      const finer = REGION_FINENESS.filter((k) => pitchFor(profiles.finest, k) < coarsest);
      const latticeOver = (box: BBox): Lattice | undefined =>
        timed('lattice', () => finer.map((k) => buildSubLattice(board, profiles, box, k, maxLatticeNodes)).find((other): other is Lattice => other !== null));
      const canGoOn = (): boolean => passes < maxPasses && expansions < effortLeft;
      const missingOn = (nets: ReadonlySet<NetId>): NetConnectivity[] => unroutedOn(derived).filter(({ net }) => nets.has(net));
      const countUnrouted = (): number => unroutedOn(derived).reduce((sum, { unrouted }) => sum + unrouted, 0);
      /** Keeps these batches. */
      const keep = (others: readonly Batch[], wiring = batchWiring(others)): void => {
        kept.splice(0, kept.length, ...others);
        frozen = wiring;
        derived = withFrozen(board, frozen);
      };
      const commit = (batch: Batch | null): void => {
        if (batch === null) return;
        kept.push(batch);
        frozen = appendBatch(frozen, batch);
        derived = withFrozen(board, frozen);
      };
      /**
       * Routes the missing connections of the nets again in the region, with all other copper fixed. Returns their copper,
       * or null if there was nothing to route.
       */
      const reroute = async (box: BBox, nets: ReadonlySet<NetId>): Promise<Batch | null> => {
        const local = latticeOver(box);
        const missing = missingOn(nets);
        if (local === undefined || missing.length === 0) return null;
        const [passesBefore, expansionsBefore, routedBefore] = [passes, expansions, toRoute.size - unroutedOn(derived).length];
        const session = createRouteSession(
          derived,
          rules,
          missing,
          { seed, maxPasses: maxPasses - passes, effortLimit: effortLeft - expansions, timeLimitMs: timeLimitMs === null ? null : Math.max(0, timeLimitMs - clock.elapsedMs()), maxLatticeNodes },
          { directions, region: { lattice: local, area: box } },
        );
        const result = await session.run({
          ...(signal === undefined ? {} : { signal }),
          onProgress: (progress) =>
            onProgress?.({ ...progress, phase: 'route', pass: passesBefore + progress.pass, netsTotal: toRoute.size, netsRouted: routedBefore + progress.netsRouted, expansions: expansionsBefore + progress.expansions }),
        });
        [passes, expansions] = [passesBefore + result.passes, expansionsBefore + result.expansions];
        spent.lattice += session.timings.lattice;
        spent.padAccess += session.timings.padAccess;
        refinedPitch = Math.min(refinedPitch, session.pitch);
        if (result.stoppedBy !== 'converged') outcome = result.stoppedBy;
        return session.copper();
      };
      const clusters = unroutedClusters(derived, profiles, unroutedOn(derived), (box) => latticeOver(box) !== undefined);
      for (const cluster of clusters) {
        if (!canGoOn()) break;
        commit(await reroute(cluster.box, new Set(cluster.nets)));
      }
      // The copper of other nets can cut off what is still missing. Once for each cluster, the missing connections are
      // routed with the copper of the other nets in the region lifted, and the nets that this crosses are then routed
      // again with them. That is kept only if fewer connections are missing.
      for (const cluster of clusters) {
        if (!canGoOn()) break;
        const nets = new Set(cluster.nets);
        if (missingOn(nets).length === 0) continue;
        const all = kept.flat();
        /** The nets, and the other net of each coupled pair that the copper of one of them is of. */
        const withLegs = (of: ReadonlySet<NetId>): ReadonlySet<NetId> =>
          new Set([...withPartners(all, new Set(all.filter(({ net }) => of.has(net))), ({ coupled }) => coupled)].map(({ net }) => net));
        // A coupled pair is lifted whole or not at all: a net stays if the other net of its pair is not inside.
        const found = new Set(netsInside(derived, cluster, all));
        const held = withLegs(new Set(all.map(({ net }) => net).filter((net) => !found.has(net))));
        const inside = new Set([...found].filter((net) => !held.has(net)));
        if (inside.size === 0) continue;
        const before = { batches: [...kept], frozen, unrouted: countUnrouted() };
        const without = (ripped: ReadonlySet<NetId>): Batch[] => before.batches.map((batch) => batch.filter(({ net }) => !ripped.has(net)));
        keep(without(inside));
        const probe = await reroute(cluster.box, nets);
        const crossed = withLegs(new Set(netsNear(board, all.filter(({ net }) => inside.has(net)), probe ?? [], profiles.finest)));
        if (crossed.size > 0) {
          keep(without(crossed));
          commit(await reroute(cluster.box, new Set([...nets, ...crossed])));
        }
        if (crossed.size === 0 || countUnrouted() >= before.unrouted) keep(before.batches, before.frozen);
      }
      refinedRouted = toRoute.size - unroutedOn(derived).length;
      return outcome;
    };

    await report('prepare');
    await clock.checkpoint();
    const routedBy = await route();
    ripConflicts();
    const refines = routedBy !== 'time' && countMissing() > 0 && passes < maxPasses && canRefine();
    const stoppedBy = refines ? await refine(routedBy) : routedBy;
    conflicts = 0;
    await report('finalize');
    await clock.checkpoint();
    return { stoppedBy, passes, expansions };
  };
  const run = async (hooks: RouteHooks): ReturnType<RouteSession['run']> => {
    const [begin, latticeBefore, accessBefore] = [timer.elapsedMs(), spent.lattice, spent.padAccess];
    try {
      return await runPasses(hooks);
    } finally {
      spent.negotiate += Math.max(0, timer.elapsedMs() - begin - (spent.lattice - latticeBefore) - (spent.padAccess - accessBefore));
    }
  };

  return {
    run,
    wiring: () => {
      // Built before the clock of `cleanup` runs, which must not count the maps.
      const context = batches === null && routed.size > 0 ? prepare() : undefined;
      return timed('cleanup', () => {
        if (batches !== null) lastCleaned = batchWiring(batches);
        else lastCleaned = context === undefined ? EMPTY_WIRING : cleanupWiring(board, toWiring(context, [...routed.values()]), widthOf);
        lastTuned = tuneLengths(board, rules, lastCleaned);
        return lastTuned.wiring;
      });
    },
    drop: (items) => {
      if (items.length === 0) return 0;
      // Ownership is decided on the copper before `tuneLengths`, whose lobes no connection has.
      const cleanedItems = items.map((item) => sourceItem(lastTuned, item));
      if (batches !== null) {
        const all = batches.flat();
        const owners = new Set(cleanedItems.flatMap((item) => ownedBy(all, lastCleaned, item, (copper) => copper.wiring)));
        const ripped = withPartners(all, owners, ({ coupled }) => coupled);
        batches = batches.map((batch) => batch.filter((copper) => !ripped.has(copper)));
        return ripped.size;
      }
      const context = prepare();
      // The owners of all items are found before any of them is ripped.
      const connections = [...routed.values()].flatMap(({ net, connections }) => connections.map((connection) => ({ net, connection })));
      const ripped = new Set(cleanedItems.flatMap((item) => ownedBy(connections, lastCleaned, item, ({ net, connection }) => copperOf(context, { net, connections: [connection] }))));
      return rip(context, new Set([...ripped].map(({ connection }) => connection)));
    },
    copper: connectionCopper,
    get pitch() {
      return batches === null ? lattice.pitch : Math.min(lattice.pitch, refinedPitch);
    },
    get diagnostics() {
      return lastTuned.diagnostics;
    },
    get timings() {
      return { ...spent };
    },
  };
}

/**
 * For how many passes the number of conflicts may stay at its lowest before the router leaves the first lattice for a
 * finer one, or gives up on a board that cannot be completed.
 */
const PATIENCE = 8;
/** The same on every other lattice, for a board that may be completed. */
const LAST_PATIENCE = 30;

/**
 * What refining regions may expand, as a share of what the attempts on the whole board may. It comes on top, so that a
 * board that those attempts complete is routed the same as without regions.
 */
const REGION_EFFORT_SHARE = 1;

/** Whether two connections, of the same coupled route or of none, take the same steps between the same entry segments. */
function isSameRoute(a: RoutedConnection, b: RoutedConnection): boolean {
  if (a.coupled?.route !== b.coupled?.route || a.startEntry !== b.startEntry || a.endEntry !== b.endEntry || a.steps.length !== b.steps.length) return false;
  return a.steps.every((step, index) => step.layerSlot === b.steps[index]?.layerSlot && step.column === b.steps[index]?.column);
}

const isOver = (clock: Clock, timeLimitMs: number | null): boolean => timeLimitMs !== null && clock.elapsedMs() >= timeLimitMs;

/** The items, and those of `all` that are of the same coupled pair as one of them. */
function withPartners<T>(all: readonly T[], items: ReadonlySet<T>, routeOf: (item: T) => CoupledRoute | undefined): ReadonlySet<T> {
  const routes = new Set([...items].flatMap((item) => routeOf(item) ?? []));
  if (routes.size === 0) return items;
  const isPartner = (item: T): boolean => {
    const route = routeOf(item);
    return route !== undefined && routes.has(route);
  };
  return new Set([...items, ...all.filter(isPartner)]);
}

/**
 * The item of the wiring that `tuneLengths` was given for an item of its result. Throws `RangeError` for an item that
 * the result does not have.
 */
function sourceItem(
  { wiring, sourceWireIndex }: MeanderResult,
  item: { readonly kind: 'wire' | 'via'; readonly index: number },
): { readonly kind: 'wire' | 'via'; readonly index: number } {
  const index = item.kind === 'wire' ? sourceWireIndex[item.index] : wiring.vias[item.index] === undefined ? undefined : item.index;
  if (index === undefined) throw new RangeError(`the last wiring has no ${item.kind} ${item.index}`);
  return { kind: item.kind, index };
}

/**
 * The connections to rip for an item of `wiring`: those of its net that own it by `ownersOf`, or all of its net if none
 * does. The owners of all items are found before any of them is ripped. Throws `RangeError` for an item that `wiring`
 * does not have.
 */
function ownedBy<T extends { readonly net: NetId }>(
  connections: readonly T[],
  wiring: Wiring,
  { kind, index }: { readonly kind: 'wire' | 'via'; readonly index: number },
  copperOf: (connection: T) => Wiring,
): T[] {
  const wire = kind === 'wire' ? wiring.wires[index] : undefined;
  const via = kind === 'via' ? wiring.vias[index] : undefined;
  const net = (wire ?? via)?.net ?? null;
  const item = wire !== undefined ? { wire } : via !== undefined ? { via } : null;
  if (item === null || net === null) throw new RangeError(`the last wiring has no ${kind} ${index}`);
  const ofNet = connections.filter((connection) => connection.net === net);
  const owners = ownersOf(ofNet.map(copperOf), item).flatMap((owner) => ofNet[owner] ?? []);
  return owners.length > 0 ? owners : ofNet;
}
