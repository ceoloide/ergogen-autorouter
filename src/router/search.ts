import { sqDist } from '../geom/point.js';
import { type BBox, bbox } from '../geom/shapes.js';
import type { LayerId, NetId } from '../model/board.js';
import type { EntrySegment } from './access.js';
import type { Axis, RouterContext } from './context.js';
import type { Lattice } from './lattice.js';
import { type PathStep, type RoutedConnection, entryAt } from './routed.js';
import { viaLegal, wireLegal } from './static-maps.js';

/**
 * Where a path may start or end: at a node in copper of the net, or at the pad of an entry segment, by way of the
 * segment. A source and a target at the same node are joined there without a wire, so that node need not be legal.
 */
export type Endpoint =
  | { readonly kind: 'node'; readonly layerSlot: number; readonly column: number }
  /** `entry` is an index into `Access.entries`. */
  | { readonly kind: 'entry'; readonly entry: number };

/**
 * Where a path may end. In a plane of the net, an index into `Board.planes`, it may end at every node on its layer,
 * and on any other layer with a via that touches it. No wire needs to be legal where that via meets the plane. A plane
 * cannot be a source, because a search from all of its nodes would flood the board.
 */
export type Target = Endpoint | { readonly kind: 'plane'; readonly plane: number };

/** The price of a path. Every cost is an integer. */
export interface CostModel {
  /** The base cost of a via. */
  readonly via: number;
  /**
   * The cost of a step with this base cost to a place that `occupancy` foreign nets keep others away from. It must
   * not be below `base`, or the path that is found may not be the cheapest. `Infinity` forbids the step.
   */
  step(base: number, occupancy: number, history: number): number;
}

/** The base cost of a step along an axis. */
const ORTHOGONAL = 10;
/** The base cost of a step at 45°. */
const DIAGONAL = 14;

/**
 * What a move on a layer with a preferred axis costs more for each lattice step across that axis: half a step along
 * it. A move across the axis and one at 45° each take one such step.
 */
export const CROSS_AXIS = 5;

/** The base cost of a via. */
export const VIA_COST = 20 * ORTHOGONAL;

/** Keeps the clearance to every routed net. */
export const HARD_BLOCK: CostModel = {
  via: VIA_COST,
  step: (base, occupancy) => (occupancy > 0 ? Infinity : base),
};

export interface SearchResult {
  readonly connection: RoutedConnection | null;
  readonly expansions: number;
}

export interface SearchRequest {
  readonly net: NetId;
  readonly sources: readonly Endpoint[];
  readonly targets: readonly Target[];
  /** The nodes that the path may use, as node indices like those of `Lattice`, limits included. Endpoints outside do not count. */
  readonly window: { readonly ix0: number; readonly iy0: number; readonly ix1: number; readonly iy1: number };
  /** How many nodes the search may expand before it gives up. */
  readonly maxExpansions: number;
}

/** A few milliseconds of work. */
const EXPANSIONS_PER_STEP = 2 ** 14;

// How a node was reached: 0 as a source, 1 to 8 by a move, and from 9 by a via from layer slot 0, 1 and so on.
const FROM_SOURCE = 0;
const FROM_MOVE = 1;

/** The 8 in-plane moves. The order is part of the result: it decides between paths of the same cost. */
const MOVES = [
  { dx: 1, dy: 0, base: ORTHOGONAL },
  { dx: -1, dy: 0, base: ORTHOGONAL },
  { dx: 0, dy: 1, base: ORTHOGONAL },
  { dx: 0, dy: -1, base: ORTHOGONAL },
  { dx: 1, dy: 1, base: DIAGONAL },
  { dx: 1, dy: -1, base: DIAGONAL },
  { dx: -1, dy: 1, base: DIAGONAL },
  { dx: -1, dy: -1, base: DIAGONAL },
].map((move, index) => ({ ...move, from: FROM_MOVE + index }));

const FROM_VIA = FROM_MOVE + MOVES.length;

/** The base cost of each move of `MOVES`, in that order, on a layer with this preferred axis, or none. */
const moveBases = (axis: Axis | undefined): readonly number[] =>
  MOVES.map(({ dx, dy, base }) => base + (axis === undefined ? 0 : CROSS_AXIS * Math.abs(axis === 'horizontal' ? dy : dx)));

/** The cost of a node that has not been reached. No step can lead to a node at this cost or a higher one. */
const UNREACHED = 2 ** 32 - 1;

/** The cheapest endpoint at a node. */
interface Terminal {
  /** Of the entry segment; 0 without one. */
  readonly cost: number;
  readonly entry: number | null;
}

/** The cheapest known way to connect a source and a target. */
interface Goal {
  readonly cost: number;
  /** Where the path ends. */
  readonly node: number;
  /** Whether a source is there as well, so that the path has no other node. */
  readonly isMeeting: boolean;
  readonly endEntry: number | null;
  /** Whether it ends with a via into a plane. */
  readonly planeDrop: boolean;
  /** Of that via, as an index into `Profiles.viasOf`; 0 without one. */
  readonly dropVia: number;
}

/**
 * The cheapest legal connection from any source to any target, by A*. Nodes of the same estimated total cost are
 * expanded in a fixed order, so the result depends on the arguments only. `connection` is null if there is none
 * inside the window, or if it takes more than `maxExpansions`.
 *
 * Throws `RangeError` for a net without a wire profile, and for an endpoint that does not exist or is an entry
 * segment or a plane of another net.
 */
export function findPath(context: RouterContext, request: SearchRequest, cost: CostModel): SearchResult {
  const search = searchPath(context, request, cost);
  for (;;) {
    const { done, value } = search.next();
    if (done) return value;
  }
}

/**
 * Does what `findPath` does, and yields after every `EXPANSIONS_PER_STEP` nodes, so that other tasks can run meanwhile.
 * It holds the scratch of the context from its first step until it ends or is closed with `return` or `throw`.
 * Throws `Error` if another search holds it.
 */
export function* searchPath(context: RouterContext, request: SearchRequest, cost: CostModel): Generator<void, SearchResult> {
  const { scratch } = context;
  if (scratch.inUse) throw new Error('another search on this context has not ended');
  scratch.inUse = true;
  try {
    return yield* search(context, request, cost);
  } finally {
    scratch.inUse = false;
  }
}

function* search(context: RouterContext, request: SearchRequest, cost: CostModel): Generator<void, SearchResult> {
  const { board, profiles, lattice, maps, access, occupancy, scratch, directions } = context;
  const { history } = occupancy;
  const basesOf = lattice.layers.map((layer) => moveBases(directions?.get(layer)));
  const { net, maxExpansions } = request;
  const wireProfile = profiles.wireOf(net);
  const viaProfiles = profiles.viasOf(net);
  if (wireProfile < 0) throw new RangeError(`net ${net} has no wire profile`);
  if (viaProfiles.length > MOST_VIAS) throw new RangeError(`the class of net ${net} has more than ${MOST_VIAS} vias`);
  const { transitions, drops, hops } = layerChanges(context, viaProfiles);

  // The window in columns and rows of the lattice, counted from 0.
  const left = Math.max(0, request.window.ix0 - lattice.ix0);
  const bottom = Math.max(0, request.window.iy0 - lattice.iy0);
  const width = Math.min(lattice.nx, request.window.ix1 - lattice.ix0 + 1) - left;
  const height = Math.min(lattice.ny, request.window.iy1 - lattice.iy0 + 1) - bottom;
  if (width <= 0 || height <= 0) return { connection: null, expansions: 0 };

  // The search numbers the nodes of the window by x, then y, then layer slot.
  const layerSize = width * height;
  const slotCount = lattice.layers.length;
  const columnAt = (x: number, y: number): number => (bottom + y) * lattice.nx + left + x;
  const xOf = (node: number): number => node % width;
  const yOf = (node: number): number => Math.floor((node % layerSize) / width);
  /** The nodes within `reach` units of the box, or a little more. */
  const nodesTouching = ({ minX, minY, maxX, maxY }: BBox, reach: number): BBox => ({
    minX: Math.floor((minX - reach) / lattice.pitch) - lattice.ix0 - left,
    minY: Math.floor((minY - reach) / lattice.pitch) - lattice.iy0 - bottom,
    maxX: Math.ceil((maxX + reach) / lattice.pitch) - lattice.ix0 - left,
    maxY: Math.ceil((maxY + reach) / lattice.pitch) - lattice.iy0 - bottom,
  });
  const stepAt = (node: number): PathStep => ({ layerSlot: Math.floor(node / layerSize), column: columnAt(xOf(node), yOf(node)) });

  const wireCost = (base: number, layerSlot: number, column: number): number =>
    wireLegal(maps, net, wireProfile, layerSlot, column)
      ? cost.step(base, occupancy.wire(wireProfile, layerSlot, column), history.wire(wireProfile, layerSlot, column))
      : Infinity;
  /**
   * The cost of a via that a wire leaves on the layer. The same nets may be too close to both, or have been, so
   * neither they nor the histories are added up.
   */
  const layerChangeCost = (viaProfile: number, layerSlot: number, column: number): number =>
    viaLegal(maps, net, viaProfile, column) && wireLegal(maps, net, wireProfile, layerSlot, column)
      ? cost.step(
          cost.via,
          Math.max(occupancy.via(viaProfile, column), occupancy.wire(wireProfile, layerSlot, column)),
          Math.max(history.via(viaProfile, column), history.wire(wireProfile, layerSlot, column)),
        )
      : Infinity;
  /** The cost of a via that only has to touch a plane. */
  const planeDropCost = (viaProfile: number, column: number): number =>
    viaLegal(maps, net, viaProfile, column) ? cost.step(cost.via, occupancy.via(viaProfile, column), history.via(viaProfile, column)) : Infinity;

  /** The cheapest endpoint at each node of the window. Planes are skipped: a net can have many thousands of endpoints. */
  const terminalsAt = (endpoints: readonly Target[]): Map<number, Terminal> => {
    const terminals = new Map<number, Terminal>();
    for (const endpoint of endpoints) {
      if (endpoint.kind === 'plane') continue;
      const { layerSlot, column, terminal } = locate(endpoint, context, net, cost);
      const x = (column % lattice.nx) - left;
      const y = Math.floor(column / lattice.nx) - bottom;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const node = layerSlot * layerSize + y * width + x;
      if (terminal.cost < (terminals.get(node)?.cost ?? Infinity)) terminals.set(node, terminal);
    }
    return terminals;
  };
  const widestVia = Math.max(0, ...viaProfiles.map((id) => profiles.via[id]?.diameter ?? 0));
  const sources = terminalsAt(request.sources);
  const targets = terminalsAt(request.targets);
  const planes = request.targets
    .flatMap((target) => (target.kind === 'plane' ? [target.plane] : []))
    .map((index) => {
      const plane = board.planes[index];
      if (plane?.net !== net) throw new RangeError(`net ${net} has no plane ${index}`);
      return { index, layer: plane.layer, slot: lattice.layers.indexOf(plane.layer), box: nodesTouching(bbox(plane.shape), widestVia / 2) };
    })
    .filter(({ box }) => box.minX < width && box.maxX >= 0 && box.minY < height && box.maxY >= 0);
  if (sources.size === 0 || (targets.size === 0 && planes.length === 0)) return { connection: null, expansions: 0 };
  // A board with many layers has many planes, of which a node can only be in those on its own layer.
  const planesBySlot = lattice.layers.map((_, slot) => planes.flatMap(({ index, slot: own }) => (own === slot ? [index] : [])));
  const isInPlane = (layerSlot: number, column: number): boolean => planesBySlot[layerSlot]?.some((index) => access.inPlane(index, column)) ?? false;
  const estimate = estimator(
    [
      ...[...targets.keys()].map((node) => {
        const [x, y] = [xOf(node), yOf(node)];
        const slot = Math.floor(node / layerSize);
        return { slot, hops: hops.toSlot(slot), minX: x, minY: y, maxX: x, maxY: y };
      }),
      ...planes.map(({ slot, layer, box }) => ({ slot, hops: hops.toPlane(slot, layer), ...box })),
    ],
    cost.via,
  );

  // 5 bytes per node of the window, of the 7 that ARCHITECTURE section 3.4 allows per node of the lattice. Views of
  // the scratch: a node outside the window reads as undefined, as in arrays of its own.
  const nodeCount = slotCount * layerSize;
  if (nodeCount > scratch.costs.length) throw new RangeError(`the scratch has ${scratch.costs.length} nodes, but the window ${nodeCount}`);
  const costs = scratch.costs.subarray(0, nodeCount).fill(UNREACHED);
  const cameFrom = scratch.cameFrom.subarray(0, nodeCount);
  // Only needed to tell the vias of a class apart.
  const cameVia = viaProfiles.length > 1 ? (scratch.cameVia ??= new Uint8Array(scratch.costs.length)).subarray(0, nodeCount) : undefined;
  const open = new OpenSet();
  /** Whether the node is reached at a lower cost than before, and some target can be reached from there. */
  const reach = (node: number, x: number, y: number, layerSlot: number, nodeCost: number, from: number): boolean => {
    if (nodeCost >= (costs[node] ?? 0)) return false;
    const total = nodeCost + estimate(x, y, layerSlot);
    if (total === Infinity) return false; // No via of the net leads from this layer to a target.
    costs[node] = nodeCost;
    cameFrom[node] = from;
    open.push(total, nodeCost, node);
    return true;
  };

  /** Each is cheaper than the one before. */
  const goals: Goal[] = [];
  /** A goal is in the open set like a node, numbered after all others. */
  const goalNode = nodeCount;
  const reachGoal = (goal: Goal): void => {
    if (goal.cost >= (goals.at(-1)?.cost ?? Infinity)) return;
    goals.push(goal);
    open.push(goal.cost, goal.cost, goalNode);
  };

  for (const [node, source] of sources) {
    const { layerSlot, column } = stepAt(node);
    const target = isInPlane(layerSlot, column) ? AT_NODE : targets.get(node);
    if (target !== undefined) reachGoal({ cost: source.cost + target.cost, node, isMeeting: true, endEntry: target.entry, planeDrop: false, dropVia: 0 });
    reach(node, xOf(node), yOf(node), layerSlot, source.cost + wireCost(ORTHOGONAL, layerSlot, column), FROM_SOURCE);
  }

  let expansions = 0;
  /** Expands the next nodes. `done` if the last goal is the cheapest, or if no goal can be reached. */
  const expand = (): 'go on' | 'give up' | 'done' => {
    const pause = expansions + EXPANSIONS_PER_STEP;
    while (expansions < pause) {
      const next = open.pop();
      if (next === undefined || next.node === goalNode) return 'done';
      const { node, cost: nodeCost } = next;
      if (nodeCost > (costs[node] ?? 0)) continue; // It was reached at a lower cost since.
      if (expansions >= maxExpansions) return 'give up';
      expansions += 1;

      const target = targets.get(node);
      if (target !== undefined) reachGoal({ cost: nodeCost + target.cost, node, isMeeting: false, endEntry: target.entry, planeDrop: false, dropVia: 0 });
      const layerSlot = Math.floor(node / layerSize);
      const [x, y] = [xOf(node), yOf(node)];
      if (planes.length > 0) {
        const column = columnAt(x, y);
        if (isInPlane(layerSlot, column)) reachGoal({ cost: nodeCost, node, isMeeting: false, endEntry: null, planeDrop: false, dropVia: 0 });
        else {
          // The cheapest via from this layer that touches a plane. Each one checks that it spans the layer of the plane.
          let [least, dropVia] = [Infinity, -1];
          for (const choice of drops[layerSlot] ?? NONE) {
            const viaProfile = viaProfiles[choice] ?? -1;
            if (!planes.some(({ index }) => access.viaInPlane(index, column, viaProfile))) continue;
            const dropCost = planeDropCost(viaProfile, column);
            if (dropVia < 0 || dropCost < least) [least, dropVia] = [dropCost, choice];
          }
          if (dropVia >= 0) reachGoal({ cost: nodeCost + least, node, isMeeting: false, endEntry: null, planeDrop: true, dropVia });
        }
      }
      const bases = basesOf[layerSlot] ?? [];
      for (const { dx, dy, from } of MOVES) {
        const [toX, toY] = [x + dx, y + dy];
        if (toX < 0 || toX >= width || toY < 0 || toY >= height) continue;
        const to = node + dy * width + dx;
        const base = bases[from - FROM_MOVE] ?? Infinity;
        if (nodeCost + base >= (costs[to] ?? 0)) continue; // Saves the lookups. The cost of a step is not below its base.
        reach(to, toX, toY, layerSlot, nodeCost + wireCost(base, layerSlot, columnAt(toX, toY)), from);
      }
      // In the order of the layer slots, whatever vias lead there, so that a board with only a through via is routed as before.
      const changes = transitions[layerSlot] ?? NONE_EACH;
      for (let toSlot = 0; toSlot < slotCount; toSlot++) {
        const ways = changes[toSlot] ?? NONE;
        if (ways.length === 0) continue; // Also for the own layer slot.
        const to = node + (toSlot - layerSlot) * layerSize;
        if (nodeCost + cost.via >= (costs[to] ?? 0)) continue;
        const column = columnAt(x, y);
        let [least, way] = [Infinity, 0];
        for (const choice of ways) {
          const changeCost = layerChangeCost(viaProfiles[choice] ?? -1, toSlot, column);
          if (changeCost < least) [least, way] = [changeCost, choice];
        }
        if (reach(to, x, y, toSlot, nodeCost + least, FROM_VIA + layerSlot) && cameVia !== undefined) cameVia[to] = way;
      }
    }
    return 'go on';
  };
  for (let state = expand(); state !== 'done'; state = expand()) {
    if (state === 'give up') return { connection: null, expansions };
    yield;
  }
  const goal = goals.at(-1);
  if (goal === undefined) return { connection: null, expansions };

  let { node } = goal;
  const { endEntry, planeDrop } = goal;
  const steps = [stepAt(node)];
  /** Of the vias from the last to the first, as indices into `viaProfiles`. */
  const chosen = planeDrop ? [goal.dropVia] : [];
  for (let from = cameFrom[node]; !goal.isMeeting && from !== undefined && from !== FROM_SOURCE; from = cameFrom[node]) {
    const move = MOVES[from - FROM_MOVE];
    if (move === undefined) chosen.push(cameVia?.[node] ?? 0);
    node = move === undefined ? (from - FROM_VIA) * layerSize + (node % layerSize) : node - move.dy * width - move.dx;
    steps.push(stepAt(node));
  }
  const connection: RoutedConnection = { net, steps: steps.reverse(), startEntry: sources.get(node)?.entry ?? null, endEntry, planeDrop };
  // Without them, every via is the primary one, which is the only one of most classes.
  if (viaProfiles.length > 1) return { connection: { ...connection, viaProfiles: chosen.reverse().map((choice) => viaProfiles[choice] ?? -1) }, expansions };
  return { connection, expansions };
}

/** A class may have at most this many vias, so that `SearchScratch.cameVia` can tell them apart. */
const MOST_VIAS = 2 ** 8;

const NONE: readonly number[] = [];
const NONE_EACH: readonly (readonly number[])[] = [];

/** The vias that a net may change layers with, and how many it takes at least, by layer slot. */
interface LayerChanges {
  /** By the layer slots from and to: the vias that span both layers, as indices into `Profiles.viasOf`. None to the same slot. */
  readonly transitions: readonly (readonly (readonly number[])[])[];
  /** By layer slot: the vias that span its layer, the same way. */
  readonly drops: readonly (readonly number[])[];
  readonly hops: {
    /** By layer slot: the fewest vias from there to the layer slot. Infinity if no vias lead there. */
    toSlot(slot: number): readonly number[];
    /** By layer slot: the fewest vias from there into a plane on the layer, whose slot is -1 if it is not routable. */
    toPlane(slot: number, layer: LayerId): readonly number[];
  };
}

/**
 * Lists the vias of the net that join each pair of layer slots, and counts the fewest vias from each layer slot to each
 * other one, by Floyd and Warshall. Every via costs at least `CostModel.via`, so that many vias are a lower bound on the
 * cost of a change of layers. On a board where the net only has a through via, each pair of layer slots is one via apart.
 */
function layerChanges({ profiles, lattice }: RouterContext, viaProfiles: readonly number[]): LayerChanges {
  const { layers } = lattice;
  const spanning = (...wanted: LayerId[]): number[] =>
    viaProfiles.flatMap((id, choice) => (wanted.every((layer) => profiles.via[id]?.layers.includes(layer) === true) ? [choice] : []));
  const transitions = layers.map((from) => layers.map((to) => (from === to ? NONE : spanning(from, to))));
  const drops = layers.map((layer) => spanning(layer));
  const fewest = transitions.map((row, from) => row.map((ways, to) => (from === to ? 0 : ways.length > 0 ? 1 : Infinity)));
  for (const middle of layers.keys()) {
    for (const from of layers.keys()) {
      for (const to of layers.keys()) {
        const [row, viaMiddle] = [fewest[from], (fewest[from]?.[middle] ?? Infinity) + (fewest[middle]?.[to] ?? Infinity)];
        if (row !== undefined && viaMiddle < (row[to] ?? Infinity)) row[to] = viaMiddle;
      }
    }
  }
  // One list for each layer slot, which all targets there share.
  const toSlots = layers.map((_, slot) => fewest.map((row) => row[slot] ?? Infinity));
  const toPlane = (slot: number, layer: LayerId): number[] => {
    // To the layer of the plane on a wire, or into the plane by a via from a layer that it spans along with the plane.
    const dropsFrom = layers.map((from) => (spanning(from, layer).length > 0 ? 1 : Infinity));
    return fewest.map((row) => Math.min(row[slot] ?? Infinity, ...row.map((count, via) => count + (dropsFrom[via] ?? Infinity))));
  };
  return { transitions, drops, hops: { toSlot: (slot) => toSlots[slot] ?? NONE, toPlane } };
}

/** An endpoint without an entry segment: a node, or a place in a plane. */
const AT_NODE: Terminal = { cost: 0, entry: null };

/** The node of an endpoint and the cost of its entry segment. */
function locate(endpoint: Endpoint, { lattice, access, occupancy }: RouterContext, net: NetId, cost: CostModel): PathStep & { terminal: Terminal } {
  if (endpoint.kind === 'node') {
    const { layerSlot, column } = endpoint;
    if (lattice.layers[layerSlot] === undefined || !(column >= 0 && column < lattice.nx * lattice.ny)) {
      throw new RangeError(`the lattice has no column ${column} in layer slot ${layerSlot}`);
    }
    return { layerSlot, column, terminal: AT_NODE };
  }
  const { entry } = endpoint;
  const segment = entryAt(access.entries, entry);
  if (segment.net !== net) throw new RangeError(`entry segment ${entry} is of net ${segment.net}, not ${net}`);
  return {
    layerSlot: lattice.layers.indexOf(segment.layer),
    column: segment.column,
    terminal: { cost: cost.step(entryBase(segment, lattice), occupancy.entry(entry), occupancy.history.entry(entry)), entry },
  };
}

/** An entry segment costs what its length costs along an axis, rounded up, because a price may be a multiple of it. */
const entryBase = ({ anchor, end }: EntrySegment, { pitch }: Lattice): number => Math.ceil((ORTHOGONAL * Math.sqrt(sqDist(anchor, end))) / pitch);

/** A box around targets, and the fewest vias to them from each layer slot. */
interface TargetBox extends BBox {
  readonly hops: readonly number[];
}

/**
 * A lower bound on the cost from a place to the nearest target: the octile distance to the box around the targets
 * of a layer, and the fewest vias that lead there, each at its base cost. The slot of a layer that is not routable is -1.
 */
function estimator(targets: readonly (TargetBox & { readonly slot: number })[], via: number): (x: number, y: number, layerSlot: number) => number {
  const boxes = new Map<number, TargetBox>();
  for (const { slot, ...target } of targets) {
    const box = boxes.get(slot) ?? target;
    boxes.set(slot, {
      minX: Math.min(box.minX, target.minX),
      minY: Math.min(box.minY, target.minY),
      maxX: Math.max(box.maxX, target.maxX),
      maxY: Math.max(box.maxY, target.maxY),
      hops: box.hops === target.hops ? box.hops : box.hops.map((count, from) => Math.min(count, target.hops[from] ?? Infinity)),
    });
  }
  const list = [...boxes.values()];
  return (x, y, layerSlot) => {
    let least = Infinity;
    for (const { minX, minY, maxX, maxY, hops } of list) {
      const count = hops[layerSlot] ?? Infinity;
      if (count === Infinity) continue;
      const dx = Math.max(minX - x, 0, x - maxX);
      const dy = Math.max(minY - y, 0, y - maxY);
      const distance = ORTHOGONAL * Math.max(dx, dy) + (DIAGONAL - ORTHOGONAL) * Math.min(dx, dy);
      least = Math.min(least, count === 0 ? distance : distance + count * via);
    }
    return least;
  };
}

interface OpenNode {
  readonly cost: number;
  readonly node: number;
}

/** The entries that an open set has room for before it first grows. */
const INITIAL_CAPACITY = 1024;

/**
 * A binary heap of nodes, by total: the cost and the estimate from there. Nodes of the same total are in the order
 * of their cost, the deepest first, and then of their number. So the order is total: no two entries have the same
 * cost and node.
 */
class OpenSet {
  // Typed arrays instead of one of objects, because most of the time of a search goes into the heap. A total can pass
  // 2 ** 32, but every total and cost is an integer, which a double holds exactly.
  private totals = new Float64Array(INITIAL_CAPACITY);
  private costs = new Float64Array(INITIAL_CAPACITY);
  private nodes = new Uint32Array(INITIAL_CAPACITY);
  private size = 0;

  push(total: number, cost: number, node: number): void {
    if (this.size === this.nodes.length) this.grow();
    let index = this.size;
    this.size += 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.isAfter(parent, total, cost, node)) break;
      this.move(parent, index);
      index = parent;
    }
    this.put(index, total, cost, node);
  }

  /** Removes the first entry. */
  pop(): OpenNode | undefined {
    if (this.size === 0) return undefined;
    const { totals, costs, nodes } = this;
    const first = { cost: costs[0] ?? 0, node: nodes[0] ?? 0 };
    this.size -= 1;
    const length = this.size;
    if (length === 0) return first;
    const [total, cost, node] = [totals[length] ?? 0, costs[length] ?? 0, nodes[length] ?? 0];
    let index = 0;
    for (;;) {
      let child = 2 * index + 1;
      if (child + 1 < length && this.isAfter(child, totals[child + 1] ?? 0, costs[child + 1] ?? 0, nodes[child + 1] ?? 0)) child += 1;
      if (child >= length || this.isAfter(child, total, cost, node)) break;
      this.move(child, index);
      index = child;
    }
    this.put(index, total, cost, node);
    return first;
  }

  /** Doubles the room. */
  private grow(): void {
    const capacity = 2 * this.nodes.length;
    const totals = new Float64Array(capacity);
    const costs = new Float64Array(capacity);
    const nodes = new Uint32Array(capacity);
    totals.set(this.totals);
    costs.set(this.costs);
    nodes.set(this.nodes);
    [this.totals, this.costs, this.nodes] = [totals, costs, nodes];
  }

  /** Whether the entry at the index comes after one with these values. */
  private isAfter(index: number, total: number, cost: number, node: number): boolean {
    const ownTotal = this.totals[index] ?? 0;
    if (ownTotal !== total) return ownTotal > total;
    const ownCost = this.costs[index] ?? 0;
    return ownCost !== cost ? ownCost < cost : (this.nodes[index] ?? 0) > node;
  }

  private move(from: number, to: number): void {
    this.put(to, this.totals[from] ?? 0, this.costs[from] ?? 0, this.nodes[from] ?? 0);
  }

  private put(index: number, total: number, cost: number, node: number): void {
    this.totals[index] = total;
    this.costs[index] = cost;
    this.nodes[index] = node;
  }
}
