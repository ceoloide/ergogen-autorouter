import { contains, gap } from '../geom/distance.js';
import { type GridIndex, buildGridIndex } from '../geom/grid-index.js';
import { type Point, sqDist } from '../geom/point.js';
import { type BBox, type Shape, bbox, capsule, circle } from '../geom/shapes.js';
import { EPS, GUARD, atLeast, roundHalfEven } from '../geom/units.js';
import type { LayerId, NetConnectivity, NetId, Pad, Via, Wire } from '../model/board.js';
import type { RouterContext } from './context.js';
import { columnOf } from './lattice.js';
import type { PairProfile } from './profiles.js';
import type { CoupledRoute, Escape, PathStep, RoutedConnection, RoutedVia } from './routed.js';
import { CROSS_AXIS, type CostModel } from './search.js';
import { FREE, itemsOf, keepOf } from './static-maps.js';

// A differential pair is routed as one: a centre line on the lattice, which the coupled probe of the pair keeps legal
// for both of its wires, and the two wires either side of it, off the lattice. A wire leaves its pad on a
// straight escape to where the coupled wires start. The centre line turns by 45° at a time, and runs straight for a few
// steps after each bend, so that the wire on the inside of every bend keeps a segment of its own. The wire on the
// outside bends on an arc about the bend of the wire on the inside, so that the two stay coupled through the bend. Its
// two vias at a change of layer stand side by side, across the centre line.

/** The 8 directions of the lattice, counterclockwise: a bend of 45° is a step of 1. */
const DIRECTIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

/** The base cost of a step along an axis, as in `search.ts`. */
const ORTHOGONAL = 10;
/** The base cost of a step at 45°. */
const DIAGONAL = 14;

/** How much more a length of the escapes costs than the same length of the coupled wires, which they are not. */
const UNCOUPLED = 2;

/** What a bend costs on top of its steps: a fraction of a step, so that of two routes alike the one with fewer bends wins. */
const BEND = 4;

/**
 * How many chords an arc of 45° of radius r gets, over √r: π / 4 over the widest angle φ whose chord sags no more than a
 * tenth of a unit, r φ² / 8 ≤ 0.1, with some room for the chords in the middle, which are a little wider.
 */
const ARC_STEP = (1.06 * Math.PI) / 4 / Math.sqrt(0.8);

/** tan(22.5°). The wire on the inside of a bend of 45° ends `offset` times this before the bend. */
const TAN_HALF_BEND = Math.SQRT2 - 1;

/** How many states a search may number: its window in nodes, times the layers, times the 8 directions. 5 bytes each. */
const MOST_STATES = 2 ** 22;

/** The room around the pads of a pair in the windows to search first, in nodes, as in `tree.ts`. */
const WINDOW_MARGINS: readonly number[] = [20, 80];

/** A few milliseconds of work. */
const EXPANSIONS_PER_STEP = 2 ** 14;

/** The cost of a state that has not been reached. */
const UNREACHED = 2 ** 32 - 1;

// How a state was reached: from a source, straight on, by a bend to the left or the right, or by a pair of vias from
// layer slot 0, 1 and so on.
const FROM_SOURCE = 0;
const STRAIGHT = 1;
const LEFT = 2;
const RIGHT = 3;
const FROM_VIA = 4;

/** The pads of both nets of a pair at one end, as indices into `Board.pads`. */
interface PairEnd {
  readonly positive: number;
  readonly negative: number;
}

/** A differential pair to route as one: both of its nets connect one pad to one other. */
export interface CoupledTask {
  readonly pair: PairProfile;
  readonly ends: readonly [PairEnd, PairEnd];
}

/**
 * The task of the pair if both nets miss exactly one connection, each between two pads that nothing else of the net
 * touches. The pads at each end are those that are nearer to each other. Null otherwise.
 */
export function coupledTask(pair: PairProfile, board: RouterContext['board'], positive?: NetConnectivity, negative?: NetConnectivity): CoupledTask | null {
  const ofP = positive === undefined ? null : lonePads(positive);
  const ofN = negative === undefined ? null : lonePads(negative);
  if (ofP === null || ofN === null) return null;
  const centre = (pad: number): Point => board.pads[pad]?.center ?? { x: 0, y: 0 };
  const apart = (a: number, b: number): number => Math.sqrt(sqDist(centre(a), centre(b)));
  const [p0, p1] = ofP;
  const [n0, n1] = apart(p0, ofN[0]) + apart(p1, ofN[1]) <= apart(p0, ofN[1]) + apart(p1, ofN[0]) ? ofN : [ofN[1], ofN[0]];
  return { pair, ends: [{ positive: p0, negative: n0 }, { positive: p1, negative: n1 }] };
}

function lonePads({ components, unrouted }: NetConnectivity): readonly [number, number] | null {
  if (unrouted !== 1 || components.length !== 2) return null;
  const pads = components.flatMap(({ pads: own, planes, inputWires, inputVias }) =>
    own.length === 1 && planes.length === 0 && inputWires.length === 0 && inputVias.length === 0 ? own : [],
  );
  const [a, b] = pads;
  return pads.length === 2 && a !== undefined && b !== undefined ? [a, b] : null;
}

/** Where the coupled wires of a pair start at one end, with the escapes that lead there from the pads. */
interface Launch {
  readonly slot: number;
  readonly column: number;
  /** Away from the pads at the start, towards them at the end: an index into `DIRECTIONS`. */
  readonly direction: number;
  /** Of both nets, those that are not of length 0. */
  readonly escapes: readonly Escape[];
}

/** A launch at the price of a search, for its escapes. */
interface PricedLaunch {
  readonly slot: number;
  readonly column: number;
  readonly direction: number;
  readonly cost: number;
}

export interface CoupledResult {
  /** The positive net, then the negative one. Null if the pair cannot be routed as one. */
  readonly legs: readonly [RoutedConnection, RoutedConnection] | null;
  readonly expansions: number;
}

export interface CoupledRouter {
  /**
   * Routes the pair as one at the price of `cost`, in windows that widen around its pads, the first `skippedWindows`
   * of them left out. It yields after every few thousand states, like `searchPath`. The legs are null if no route is
   * found within `maxExpansions`, or if the copper of the routes found in a window, one with the positive net on each
   * side, is not exactly legal.
   */
  route(task: CoupledTask, cost: CostModel, maxExpansions: number, skippedWindows: number): Generator<void, CoupledResult>;
}

/** A side of the centre line: +1 to the left of its direction, -1 to the right. */
type Side = 1 | -1;

/**
 * Routes coupled pairs on the maps of the context. It keeps what does not change while they are routed: the index of
 * the fixed items, the launches of each pair and the memory of a search.
 */
export function createCoupledRouter(context: RouterContext): CoupledRouter {
  const { board, rules, lattice, maps, occupancy, directions } = context;
  const { pitch, nx, ny, layers } = lattice;
  let fixed: FixedIndex | undefined;
  const fixedIndex = (): FixedIndex => (fixed ??= buildFixedIndex(context));
  const launches = new Map<string, readonly Launch[]>();
  let scratch: { costs: Uint32Array; came: Uint8Array } | undefined;

  /** The fewest steps the centre line goes straight after a bend, a change of layer or its start. */
  const minRunOf = ({ offset }: PairProfile): number => Math.max(1, Math.ceil((2 * offset * TAN_HALF_BEND + 2) / pitch));

  const nodeAt = (column: number): Point => ({ x: (lattice.ix0 + (column % nx)) * pitch, y: (lattice.iy0 + Math.floor(column / nx)) * pitch });

  /** The longest escape of a wire of the pair. */
  const escapeLimit = (pair: PairProfile, end: PairEnd): number => {
    const budget = rules.diffPairs[pair.rule]?.maxUncoupledLength ?? null;
    if (budget !== null) return budget / 2;
    const radius = Math.max(...[end.positive, end.negative].map((pad) => padRadius(board.pads[pad])));
    const clearance = context.profiles.wire[pair.wire]?.clearance ?? 0;
    return radius + 2 * (pair.spread + pair.width / 2 + clearance + GUARD) + 4 * pitch;
  };

  /** The launches of one end on one side, for the start of the centre line (`along` 1) or for its end (-1). */
  const launchesOf = (pair: PairProfile, end: PairEnd, side: Side, along: 1 | -1): readonly Launch[] => {
    const key = `${pair.id} ${end.positive} ${end.negative} ${side} ${along}`;
    const found = launches.get(key) ?? findLaunches(pair, end, side, along);
    launches.set(key, found);
    return found;
  };

  /** `along` is 1 if the coupled wires leave the launch in its direction, -1 if they arrive there. */
  const findLaunches = (pair: PairProfile, end: PairEnd, side: Side, along: 1 | -1): Launch[] => {
    const padP = board.pads[end.positive];
    const padN = board.pads[end.negative];
    if (padP === undefined || padN === undefined) return [];
    const limit = escapeLimit(pair, end);
    const minRun = minRunOf(pair);
    const [widthP, widthN] = [rules.wireWidth(pair.positive), rules.wireWidth(pair.negative)];
    const index = fixedIndex();
    const found: Launch[] = [];
    for (const [slot, layer] of layers.entries()) {
      if (!centredOn(padP, layer) || !centredOn(padN, layer)) continue;
      const reach = limit + pair.offset;
      const ix0 = Math.max(lattice.ix0, Math.ceil((Math.min(padP.center.x, padN.center.x) - reach) / pitch));
      const ix1 = Math.min(lattice.ix0 + nx - 1, Math.floor((Math.max(padP.center.x, padN.center.x) + reach) / pitch));
      const iy0 = Math.max(lattice.iy0, Math.ceil((Math.min(padP.center.y, padN.center.y) - reach) / pitch));
      const iy1 = Math.min(lattice.iy0 + ny - 1, Math.floor((Math.max(padP.center.y, padN.center.y) + reach) / pitch));
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const column = (iy - lattice.iy0) * nx + (ix - lattice.ix0);
          if (maps.wireOwner(pair.wire, slot, column) !== FREE) continue;
          const at = { x: ix * pitch, y: iy * pitch };
          for (const [direction, [dx, dy]] of DIRECTIONS.entries()) {
            const launchP = offsetPoint(pair, at, direction, side);
            const launchN = offsetPoint(pair, at, direction, side === 1 ? -1 : 1);
            const [lengthP, lengthN] = [Math.sqrt(sqDist(padP.center, launchP)), Math.sqrt(sqDist(padN.center, launchN))];
            if (lengthP > limit || lengthN > limit) continue;
            // Each escape comes from behind the start of the coupled wires, or goes on past their end, not back over them.
            const isBehind = (pad: Point, launch: Point): boolean => along * ((launch.x - pad.x) * dx + (launch.y - pad.y) * dy) >= 0;
            if (!isBehind(padP.center, launchP) || !isBehind(padN.center, launchN)) continue;
            const escapeP = capsule(padP.center, launchP, widthP / 2);
            const escapeN = capsule(padN.center, launchN, widthN / 2);
            // The first steps of the coupled wires, which the escapes of the other net must not come near either.
            const run = { x: along * minRun * dx * pitch, y: along * minRun * dy * pitch };
            const runP = capsule(launchP, { x: launchP.x + run.x, y: launchP.y + run.y }, widthP / 2);
            const runN = capsule(launchN, { x: launchN.x + run.x, y: launchN.y + run.y }, widthN / 2);
            if (gap(escapeP, escapeN) < pair.gap || gap(escapeP, runN) < pair.gap || gap(escapeN, runP) < pair.gap) continue;
            if (!index.isClear(escapeP, { kind: 'wire', net: pair.positive }, [layer])) continue;
            if (!index.isClear(escapeN, { kind: 'wire', net: pair.negative }, [layer])) continue;
            const escapes = [escapeOf(pair.positive, slot, widthP, padP.center, launchP), escapeOf(pair.negative, slot, widthN, padN.center, launchN)];
            found.push({ slot, column, direction, escapes: escapes.filter((escape) => escape !== null) });
          }
        }
      }
    }
    return found;
  };

  /**
   * The straight wire from `a` to `b` on the layer slot, with the nodes nearest to points of its centre line at most a
   * pitch apart. Null if it is of length 0.
   */
  const escapeOf = (net: NetId, slot: number, width: number, a: Point, b: Point): Escape | null => {
    const layer = layers[slot];
    if (layer === undefined || sqDist(a, b) === 0) return null;
    const count = Math.ceil(Math.sqrt(sqDist(a, b)) / pitch);
    const steps: PathStep[] = [];
    for (let at = 0; at <= count; at++) {
      const [x, y] = [a.x + ((b.x - a.x) * at) / count, a.y + ((b.y - a.y) * at) / count];
      const ix = Math.min(lattice.ix0 + nx - 1, Math.max(lattice.ix0, Math.round(x / pitch)));
      const iy = Math.min(lattice.iy0 + ny - 1, Math.max(lattice.iy0, Math.round(y / pitch)));
      const column = columnOf(lattice, ix, iy);
      if (steps.at(-1)?.column !== column) steps.push({ layerSlot: slot, column });
    }
    return { wire: { net, layer, width, points: [a, b], origin: 'router' }, steps };
  };

  /**
   * What the escapes of the launch cost at the price of `cost`: their length, at `UNCOUPLED` times that of the coupled
   * wires, the other nets too close to them, and the history of the coupled probe at the nodes along them. The nets of
   * the pair are not counted.
   */
  const priceOf = (pair: PairProfile, { slot, column, direction, escapes }: Launch, cost: CostModel): PricedLaunch => {
    const legs = [pair.positive, pair.negative];
    const escapeCost = ({ wire, steps }: Escape): number => {
      const [a, b] = [wire.points[0] ?? { x: 0, y: 0 }, wire.points[1] ?? { x: 0, y: 0 }];
      const base = Math.ceil((UNCOUPLED * ORTHOGONAL * Math.sqrt(sqDist(a, b))) / (2 * pitch));
      const history = steps.reduce((sum, { layerSlot, column: at }) => sum + occupancy.history.wire(pair.wire, layerSlot, at), 0);
      return cost.step(base, occupancy.near(wire, legs), history);
    };
    return { slot, column, direction, cost: escapes.reduce((sum, escape) => sum + escapeCost(escape), 0) };
  };

  /** The base costs of the 8 moves on each layer slot, which may have a preferred axis. */
  const basesOf = layers.map((layer) => {
    const axis = directions?.get(layer);
    return DIRECTIONS.map(([dx, dy]) => (dx !== 0 && dy !== 0 ? DIAGONAL : ORTHOGONAL) + (axis === undefined ? 0 : CROSS_AXIS * Math.abs(axis === 'horizontal' ? dy : dx)));
  });

  function* route(task: CoupledTask, cost: CostModel, maxExpansions: number, skippedWindows: number): Generator<void, CoupledResult> {
    const { pair, ends } = task;
    let expansions = 0;
    // The positive net to the left of the centre line, or to the right: the cheaper route wins.
    const priced = (found: readonly Launch[]): PricedLaunch[] => found.map((launch) => priceOf(pair, launch, cost));
    const sides = ([1, -1] as const).map((side) => ({ side, sources: priced(launchesOf(pair, ends[0], side, 1)), targets: priced(launchesOf(pair, ends[1], side, -1)) }));
    for (const window of windowsOf(task, skippedWindows)) {
      const routes: { side: Side; path: NonNullable<Found['path']>; cost: number }[] = [];
      for (const { side, sources, targets } of sides) {
        if (sources.length === 0 || targets.length === 0) continue;
        const found = yield* search(pair, sources, targets, window, cost, maxExpansions - expansions);
        expansions += found.expansions;
        if (found.path !== null) routes.push({ side, path: found.path, cost: found.cost });
        if (expansions >= maxExpansions) return { legs: null, expansions };
      }
      // The cheaper side first; the other if the copper of that one is not exactly legal.
      for (const { side, path } of routes.sort((a, b) => a.cost - b.cost)) {
        const legs = legsOf(task, side, path, cost);
        if (legs !== null) return { legs, expansions };
      }
      if (routes.length > 0) return { legs: null, expansions };
    }
    return { legs: null, expansions };
  }

  type Window = { readonly ix0: number; readonly iy0: number; readonly ix1: number; readonly iy1: number };

  /** The windows around the pads, from the narrowest that is not skipped, each with at most `MOST_STATES` states. */
  const windowsOf = ({ pair, ends }: CoupledTask, skipped: number): Window[] => {
    const centres = ends.flatMap(({ positive, negative }) => [positive, negative]).flatMap((pad) => board.pads[pad]?.center ?? []);
    const reach = Math.ceil(Math.max(...ends.map((end) => escapeLimit(pair, end)), 0) / pitch) + minRunOf(pair) + 1;
    const box = {
      ix0: Math.floor(Math.min(...centres.map(({ x }) => x)) / pitch) - reach,
      iy0: Math.floor(Math.min(...centres.map(({ y }) => y)) / pitch) - reach,
      ix1: Math.ceil(Math.max(...centres.map(({ x }) => x)) / pitch) + reach,
      iy1: Math.ceil(Math.max(...centres.map(({ y }) => y)) / pitch) + reach,
    };
    const clip = (margin: number): Window => ({
      ix0: Math.max(lattice.ix0, box.ix0 - margin),
      iy0: Math.max(lattice.iy0, box.iy0 - margin),
      ix1: Math.min(lattice.ix0 + nx - 1, box.ix1 + margin),
      iy1: Math.min(lattice.iy0 + ny - 1, box.iy1 + margin),
    });
    const statesOf = ({ ix0, iy0, ix1, iy1 }: Window): number => (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * layers.length * DIRECTIONS.length;
    const windows: Window[] = [];
    for (const wanted of [...WINDOW_MARGINS.slice(skipped), Math.max(nx, ny)]) {
      let margin = wanted;
      while (margin > 0 && statesOf(clip(margin)) > MOST_STATES) margin = Math.floor(margin / 2);
      const window = clip(margin);
      const last = windows.at(-1);
      if (statesOf(window) > MOST_STATES) continue;
      if (last === undefined || last.ix0 !== window.ix0 || last.iy0 !== window.iy0 || last.ix1 !== window.ix1 || last.iy1 !== window.iy1) windows.push(window);
    }
    return windows;
  };

  /** A state of the search: a node of the window, by layer slot, row and column, and the direction it was reached in. */
  interface Found {
    /** The states from the start to the end. */
    readonly path: readonly { readonly slot: number; readonly column: number; readonly direction: number }[] | null;
    /** Of the path, escapes included. */
    readonly cost: number;
    readonly expansions: number;
  }

  /** The cheapest pair of vias at the column from one layer slot to another, as an index into `PairProfile.vias`, and its cost. */
  const viaChoice = (pair: PairProfile, fromSlot: number, toSlot: number, column: number, cost: CostModel): { choice: number; price: number } => {
    let [choice, price] = [-1, Infinity];
    if (maps.wireOwner(pair.wire, toSlot, column) !== FREE) return { choice, price };
    const [from, to] = [layers[fromSlot], layers[toSlot]];
    for (const [index, viaProfile] of pair.vias.entries()) {
      const spans = context.profiles.via[viaProfile]?.layers ?? [];
      if (from === undefined || to === undefined || !spans.includes(from) || !spans.includes(to)) continue;
      if (maps.viaOwner(viaProfile, column) !== FREE) continue;
      const step = cost.step(
        cost.via,
        Math.max(occupancy.via(viaProfile, column), occupancy.wire(pair.wire, toSlot, column)),
        Math.max(occupancy.history.via(viaProfile, column), occupancy.history.wire(pair.wire, toSlot, column)),
      );
      if (step < price) [choice, price] = [index, step];
    }
    return { choice, price };
  };

  function* search(
    pair: PairProfile,
    sources: readonly PricedLaunch[],
    targets: readonly PricedLaunch[],
    window: Window,
    cost: CostModel,
    maxExpansions: number,
  ): Generator<void, Found> {
    const minRun = minRunOf(pair);
    const left = window.ix0 - lattice.ix0;
    const bottom = window.iy0 - lattice.iy0;
    const width = window.ix1 - window.ix0 + 1;
    const height = window.iy1 - window.iy0 + 1;
    const slots = layers.length;
    const stateCount = slots * width * height * DIRECTIONS.length;
    scratch ??= { costs: new Uint32Array(Math.min(MOST_STATES, nx * ny * slots * DIRECTIONS.length)), came: new Uint8Array(Math.min(MOST_STATES, nx * ny * slots * DIRECTIONS.length)) };
    if (stateCount > scratch.costs.length) return { path: null, cost: Infinity, expansions: 0 };
    const costs = scratch.costs.subarray(0, stateCount).fill(UNREACHED);
    const came = scratch.came.subarray(0, stateCount);
    const columnAt = (x: number, y: number): number => (bottom + y) * nx + left + x;
    const stateOf = (slot: number, x: number, y: number, direction: number): number => ((slot * height + y) * width + x) * DIRECTIONS.length + direction;
    const local = (column: number): { x: number; y: number } => ({ x: (column % nx) - left, y: Math.floor(column / nx) - bottom });

    const stepCost = (base: number, slot: number, column: number): number =>
      maps.wireOwner(pair.wire, slot, column) === FREE
        ? cost.step(base, occupancy.wire(pair.wire, slot, column), occupancy.history.wire(pair.wire, slot, column))
        : Infinity;
    /** The cost of `count` steps from (x, y) in the direction, and where they lead. Infinity if one leaves the window or is not legal. */
    const runOf = (slot: number, x: number, y: number, direction: number, count: number): { price: number; x: number; y: number } => {
      const [dx, dy] = DIRECTIONS[direction] ?? [0, 0];
      const base = basesOf[slot]?.[direction] ?? Infinity;
      let price = 0;
      for (let step = 1; step <= count; step++) {
        const [toX, toY] = [x + step * dx, y + step * dy];
        if (toX < 0 || toX >= width || toY < 0 || toY >= height) return { price: Infinity, x, y };
        price += stepCost(base, slot, columnAt(toX, toY));
        if (price === Infinity) return { price, x, y };
      }
      return { price, x: x + count * dx, y: y + count * dy };
    };

    const goalsAt = new Map<number, number>();
    const boxes = new Map<number, BBox>();
    for (const { slot, column, direction, cost: price } of targets) {
      const { x, y } = local(column);
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const state = stateOf(slot, x, y, direction);
      goalsAt.set(state, Math.min(price, goalsAt.get(state) ?? Infinity));
      const box = boxes.get(slot);
      boxes.set(slot, box === undefined ? { minX: x, minY: y, maxX: x, maxY: y } : { minX: Math.min(box.minX, x), minY: Math.min(box.minY, y), maxX: Math.max(box.maxX, x), maxY: Math.max(box.maxY, y) });
    }
    if (goalsAt.size === 0) return { path: null, cost: Infinity, expansions: 0 };
    const estimate = (x: number, y: number, slot: number): number => {
      let least = Infinity;
      for (const [targetSlot, { minX, minY, maxX, maxY }] of boxes) {
        const dx = Math.max(minX - x, 0, x - maxX);
        const dy = Math.max(minY - y, 0, y - maxY);
        least = Math.min(least, ORTHOGONAL * Math.max(dx, dy) + (DIAGONAL - ORTHOGONAL) * Math.min(dx, dy) + (targetSlot === slot ? 0 : cost.via));
      }
      return least;
    };

    const open = new Heap();
    const reach = (state: number, x: number, y: number, slot: number, stateCost: number, from: number): void => {
      if (!(stateCost < (costs[state] ?? 0))) return;
      costs[state] = stateCost;
      came[state] = from;
      open.push(stateCost + estimate(x, y, slot), stateCost, state);
    };
    /** The cheapest end found so far: its cost, and its state, -1 for none. */
    const best = { cost: Infinity, state: -1 };
    const goalState = stateCount;
    const reachGoal = (price: number, state: number): void => {
      if (price >= best.cost) return;
      [best.cost, best.state] = [price, state];
      open.push(price, price, goalState);
    };

    for (const { slot, column, direction, cost: price } of sources) {
      const { x, y } = local(column);
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const start = price + stepCost(ORTHOGONAL, slot, column);
      const run = runOf(slot, x, y, direction, minRun);
      if (start + run.price === Infinity) continue;
      reach(stateOf(slot, run.x, run.y, direction), run.x, run.y, slot, start + run.price, FROM_SOURCE);
    }

    let expansions = 0;
    for (;;) {
      const pause = expansions + EXPANSIONS_PER_STEP;
      let state = -1;
      while (expansions < pause) {
        const next = open.pop();
        if (next === undefined || next.node === goalState) {
          state = -2;
          break;
        }
        const { node, cost: stateCost } = next;
        if (stateCost > (costs[node] ?? 0)) continue;
        if (expansions >= maxExpansions) return { path: null, cost: Infinity, expansions };
        expansions += 1;
        const direction = node % DIRECTIONS.length;
        const rest = Math.floor(node / DIRECTIONS.length);
        const x = rest % width;
        const y = Math.floor(rest / width) % height;
        const slot = Math.floor(rest / (width * height));
        const goal = goalsAt.get(node);
        if (goal !== undefined) reachGoal(stateCost + goal, node);
        const straight = runOf(slot, x, y, direction, 1);
        if (straight.price !== Infinity) reach(stateOf(slot, straight.x, straight.y, direction), straight.x, straight.y, slot, stateCost + straight.price, STRAIGHT);
        for (const [turn, from] of [[1, LEFT], [-1, RIGHT]] as const) {
          const bent = (direction + turn + DIRECTIONS.length) % DIRECTIONS.length;
          const run = runOf(slot, x, y, bent, minRun);
          if (run.price !== Infinity) reach(stateOf(slot, run.x, run.y, bent), run.x, run.y, slot, stateCost + BEND + run.price, from);
        }
        const column = columnAt(x, y);
        for (let toSlot = 0; toSlot < slots; toSlot++) {
          if (toSlot === slot) continue;
          const { price } = viaChoice(pair, slot, toSlot, column, cost);
          if (price === Infinity) continue;
          const run = runOf(toSlot, x, y, direction, minRun);
          if (run.price !== Infinity) reach(stateOf(toSlot, run.x, run.y, direction), run.x, run.y, toSlot, stateCost + price + run.price, FROM_VIA + slot);
        }
      }
      if (state === -2) break;
      yield;
    }
    if (best.state < 0) return { path: null, cost: Infinity, expansions };

    // Back from the end to the start. Each state of a run of steps after a bend, a change of layer or the start is on the path.
    const path: { slot: number; column: number; direction: number }[] = [];
    let node = best.state;
    for (;;) {
      const direction = node % DIRECTIONS.length;
      const rest = Math.floor(node / DIRECTIONS.length);
      const [x, y] = [rest % width, Math.floor(rest / width) % height];
      const slot = Math.floor(rest / (width * height));
      const [dx, dy] = DIRECTIONS[direction] ?? [0, 0];
      const from = came[node] ?? FROM_SOURCE;
      const run = from === STRAIGHT ? 1 : minRun;
      for (let step = 0; step < run; step++) path.push({ slot, column: columnAt(x - step * dx, y - step * dy), direction });
      const [backX, backY] = [x - run * dx, y - run * dy];
      if (from === FROM_SOURCE) {
        path.push({ slot, column: columnAt(backX, backY), direction });
        break;
      }
      if (from >= FROM_VIA) {
        // The node on this layer slot where the vias are, then the same node on the other one.
        path.push({ slot, column: columnAt(backX, backY), direction });
        node = stateOf(from - FROM_VIA, backX, backY, direction);
        continue;
      }
      const before = from === STRAIGHT ? direction : (direction + (from === LEFT ? -1 : 1) + DIRECTIONS.length) % DIRECTIONS.length;
      node = stateOf(slot, backX, backY, before);
    }
    return { path: path.reverse(), cost: best.cost, expansions };
  }

  /**
   * The copper of both nets along the path, and the connections that hold it. Null if that copper is not exactly legal
   * against the fixed items, or the wires of the two nets come closer than the gap of the pair.
   */
  const legsOf = (
    { pair, ends }: CoupledTask,
    side: Side,
    path: readonly { readonly slot: number; readonly column: number; readonly direction: number }[],
    cost: CostModel,
  ): readonly [RoutedConnection, RoutedConnection] | null => {
    const steps: PathStep[] = path.map(({ slot, column }) => ({ layerSlot: slot, column }));
    // The runs of the path on one layer slot, and the pairs of vias between them.
    const runs: { slot: number; nodes: { column: number; direction: number }[] }[] = [];
    const vias: { column: number; direction: number; choice: number }[] = [];
    for (const { slot, column, direction } of path) {
      const run = runs.at(-1);
      if (run !== undefined && run.slot !== slot) {
        const { choice } = viaChoice(pair, run.slot, slot, column, cost);
        if (choice < 0) return null;
        vias.push({ column, direction, choice });
      }
      if (run === undefined || run.slot !== slot) runs.push({ slot, nodes: [] });
      // The direction of a node is that of the step to it, and at the start that of the step from it.
      runs.at(-1)?.nodes.push({ column, direction });
    }

    const legOf = (net: NetId, sign: Side, endPads: readonly [number, number]): { wires: Wire[]; vias: Via[]; escapes: Escape[] } | null => {
      const wireWidth = rules.wireWidth(net);
      const wires: Wire[] = [];
      const ownVias: Via[] = [];
      const escapes: Escape[] = [];
      for (const [index, { slot, nodes }] of runs.entries()) {
        const layer = layers[slot];
        const first = nodes[0];
        const last = nodes.at(-1);
        if (layer === undefined || first === undefined || last === undefined) return null;
        const points: Point[] = [];
        const start = offsetPoint(pair, nodeAt(first.column), first.direction, sign);
        const end = offsetPoint(pair, nodeAt(last.column), last.direction, sign);
        if (index === 0) {
          const pad = board.pads[endPads[0]];
          if (pad === undefined) return null;
          points.push(pad.center);
          const escape = escapeOf(net, slot, wireWidth, pad.center, start);
          if (escape !== null) escapes.push(escape);
        } else {
          const via = vias[index - 1];
          if (via === undefined) return null;
          points.push(viaPoint(nodeAt(via.column), via.direction, sign * (pair.viaOffsets[via.choice] ?? 0)));
        }
        points.push(start);
        for (const [at, node] of nodes.entries()) {
          const after = nodes[at + 1];
          if (after === undefined || after.direction === node.direction) continue;
          // A bend counterclockwise has its inside on the left, side 1.
          const inside: Side = (after.direction - node.direction + 8) % 8 === 1 ? 1 : -1;
          const corner = joinOf(pair, nodeAt(node.column), node.direction, after.direction, inside);
          if (sign === inside) points.push(corner);
          else points.push(...arcAround(pair, corner, node.direction, after.direction, sign, spacing));
        }
        points.push(end);
        if (index === runs.length - 1) {
          const pad = board.pads[endPads[1]];
          if (pad === undefined) return null;
          points.push(pad.center);
          const escape = escapeOf(net, slot, wireWidth, end, pad.center);
          if (escape !== null) escapes.push(escape);
        } else {
          const via = vias[index];
          const padstack = via === undefined ? undefined : context.profiles.via[pair.vias[via.choice] ?? -1]?.via;
          if (via === undefined || padstack === undefined) return null;
          const at = viaPoint(nodeAt(via.column), via.direction, sign * (pair.viaOffsets[via.choice] ?? 0));
          points.push(at);
          ownVias.push({ net, at, via: padstack, origin: 'router' });
        }
        const distinct = points.filter((point, at) => at === 0 || sqDist(point, points[at - 1] ?? point) > 0);
        if (distinct.length >= 2) wires.push({ net, layer, width: wireWidth, points: distinct, origin: 'router' });
      }
      return { wires, vias: ownVias, escapes };
    };

    // The centre lines of the two wires are at least `low` apart, so that their copper keeps the gap, and at most
    // `high`, so that the verifier sees them coupled.
    const low = pair.gap + (rules.wireWidth(pair.positive) + rules.wireWidth(pair.negative)) / 2;
    const spacing = { low, high: low + GUARD };
    const copperP = legOf(pair.positive, side, [ends[0].positive, ends[1].positive]);
    const copperN = legOf(pair.negative, side === 1 ? -1 : 1, [ends[0].negative, ends[1].negative]);
    if (copperP === null || copperN === null) return null;
    if (!isCoupledLegal(pair, copperP, copperN)) return null;
    const route: CoupledRoute = {
      pair: pair.id,
      steps,
      vias: vias.map(({ column, choice }): RoutedVia => ({ column, viaProfile: pair.vias[choice] ?? -1 })),
      escapes: [...copperP.escapes, ...copperN.escapes],
    };
    const connection = (net: NetId, { wires, vias: ownVias }: { wires: Wire[]; vias: Via[] }): RoutedConnection => ({
      net,
      steps: [],
      startEntry: null,
      endEntry: null,
      planeDrop: false,
      coupled: { route, copper: { wires, vias: ownVias } },
    });
    return [connection(pair.positive, copperP), connection(pair.negative, copperN)];
  };

  /** Whether the copper of each net keeps its clearances to the fixed items, and the two nets their gap and clearance. */
  const isCoupledLegal = (pair: PairProfile, copperP: { wires: Wire[]; vias: Via[] }, copperN: { wires: Wire[]; vias: Via[] }): boolean => {
    const index = fixedIndex();
    const piecesOf = ({ wires, vias }: { wires: Wire[]; vias: Via[] }) => [
      ...wires.flatMap(({ layer, width, points }) => points.slice(1).map((b, at) => ({ kind: 'wire' as const, layers: [layer], shape: capsule(points[at] ?? b, b, width / 2) }))),
      ...vias.map(({ at, via }) => ({ kind: 'via' as const, layers: board.vias[via]?.layers ?? [], shape: circle(at, (board.vias[via]?.diameter ?? 0) / 2) })),
    ];
    const [piecesP, piecesN] = [piecesOf(copperP), piecesOf(copperN)];
    for (const [net, pieces] of [[pair.positive, piecesP], [pair.negative, piecesN]] as const) {
      for (const { kind, layers: own, shape } of pieces) if (!index.isClear(shape, { kind, net }, own)) return false;
    }
    for (const p of piecesP) {
      for (const n of piecesN) {
        if (!p.layers.some((layer) => n.layers.includes(layer))) continue;
        // The wires are just the gap apart, and the vias the clearance.
        const required = p.kind === 'wire' && n.kind === 'wire' ? pair.gap : rules.required({ kind: p.kind, net: pair.positive }, { kind: n.kind, net: pair.negative });
        if (!atLeast(gap(p.shape, n.shape), required)) return false;
      }
    }
    return true;
  };

  return { route };
}

/** How far the centre line of a wire of the pair is from a node of its centre line, as a vector of the unit grid. */
function offsetOf({ axisOffsets, diagonalOffsets }: PairProfile, direction: number, side: Side): Point {
  const [dx, dy] = DIRECTIONS[direction] ?? [0, 0];
  const offsets = dx !== 0 && dy !== 0 ? diagonalOffsets : axisOffsets;
  const steps = side === 1 ? offsets[0] : -offsets[1];
  return { x: -dy * steps, y: dx * steps };
}

/** Where the centre line of the wire on the side passes the node, for a centre line in the direction there. */
function offsetPoint(pair: PairProfile, at: Point, direction: number, side: Side): Point {
  const { x, y } = offsetOf(pair, direction, side);
  return { x: at.x + x, y: at.y + y };
}

/** The point `offset` from a node to the left of the direction, on the unit grid. A negative offset is to the right. */
function viaPoint(at: Point, direction: number, offset: number): Point {
  const [dx, dy] = DIRECTIONS[direction] ?? [0, 0];
  const length = Math.sqrt(dx * dx + dy * dy);
  return { x: roundHalfEven(at.x - (offset * dy) / length), y: roundHalfEven(at.y + (offset * dx) / length) };
}

/**
 * Where the wire on the side bends, for a centre line that bends at `at` from one direction to the next by 45°: where
 * its centre lines before and after meet. They are on lines of the unit grid, one along an axis and one at 45°, so they
 * meet on the unit grid.
 */
function joinOf(pair: PairProfile, at: Point, from: number, to: number, side: Side): Point {
  const [u, v] = [DIRECTIONS[from] ?? [0, 0], DIRECTIONS[to] ?? [0, 0]];
  const [a, b] = [offsetPoint(pair, at, from, side), offsetPoint(pair, at, to, side)];
  // a + t u = b + r v, with u × v = ±1.
  const t = ((b.x - a.x) * v[1] - (b.y - a.y) * v[0]) / (u[0] * v[1] - u[1] * v[0]);
  return { x: a.x + t * u[0], y: a.y + t * u[1] };
}

/**
 * The bend of the wire on the outside, around the bend of the wire on the inside at `corner`: an arc about the corner
 * from the end of its centre line before to the start of its centre line after, so that every point of it stays within
 * `spacing` of the corner. Its first and last points are on the unit grid; those between are rounded to it.
 */
function arcAround(pair: PairProfile, corner: Point, from: number, to: number, side: Side, spacing: { readonly low: number; readonly high: number }): Point[] {
  const inside: Side = side === 1 ? -1 : 1;
  const footOf = (direction: number): Point => {
    const [outer, inner] = [offsetOf(pair, direction, side), offsetOf(pair, direction, inside)];
    return { x: corner.x + outer.x - inner.x, y: corner.y + outer.y - inner.y };
  };
  const [start, end] = [footOf(from), footOf(to)];
  const [r1, r2] = [Math.sqrt(sqDist(corner, start)), Math.sqrt(sqDist(corner, end))];
  if (r1 === 0 || r2 === 0) return [start, end];
  const u = { x: (start.x - corner.x) / r1, y: (start.y - corner.y) / r1 };
  const v = { x: (end.x - corner.x) / r2, y: (end.y - corner.y) / r2 };
  // A chord of the arc sags by r φ² / 8 at its middle for an angle φ: a tenth of a unit or so, which the rounding
  // margin below covers.
  const count = Math.max(2, Math.ceil(ARC_STEP * Math.sqrt(Math.max(r1, r2))));
  const [least, most] = spacing.high - spacing.low >= 1.3 ? [spacing.low + 0.8, spacing.high - 0.5] : [(spacing.low + spacing.high) / 2, (spacing.low + spacing.high) / 2];
  const points: Point[] = [start];
  for (let k = 1; k < count; k += 1) {
    const s = k / count;
    const [x, y] = [u.x * (1 - s) + v.x * s, u.y * (1 - s) + v.y * s];
    const norm = Math.sqrt(x * x + y * y);
    const radius = Math.min(most, Math.max(least, r1 + (r2 - r1) * s));
    const ideal = { x: corner.x + (x / norm) * radius, y: corner.y + (y / norm) * radius };
    let best: Point | undefined;
    let bestError = Infinity;
    for (const cx of [Math.floor(ideal.x), Math.ceil(ideal.x)]) {
      for (const cy of [Math.floor(ideal.y), Math.ceil(ideal.y)]) {
        const distance = Math.sqrt(sqDist(corner, { x: cx, y: cy }));
        const error = Math.abs(distance - radius) + (distance < spacing.low + 0.3 || distance > spacing.high ? 4 : 0);
        if (error < bestError) [best, bestError] = [{ x: cx, y: cy }, error];
      }
    }
    if (best !== undefined) points.push(best);
  }
  points.push(end);
  return points;
}

/** Whether the pad has copper on the layer that its centre is inside of, so that a wire from there is joined to it. */
function centredOn(pad: Pad, layer: LayerId): boolean {
  return pad.copper.some((piece) => piece.layer === layer && contains(piece.shape, pad.center));
}

/** How far the copper of a pad reaches from its centre, at most. */
function padRadius(pad: Pad | undefined): number {
  if (pad === undefined) return 0;
  const { center } = pad;
  return Math.max(
    0,
    ...pad.copper.map(({ shape }) => {
      const { minX, minY, maxX, maxY } = bbox(shape);
      return Math.sqrt(Math.max((minX - center.x) ** 2, (maxX - center.x) ** 2) + Math.max((minY - center.y) ** 2, (maxY - center.y) ** 2));
    }),
  );
}

/** The fixed items of the board, for exact checks of copper off the lattice. */
interface FixedIndex {
  /**
   * Whether copper of this kind and net, on these layers, keeps the clearance and the guard band from every fixed item
   * of other nets, as the static maps have it: a via also stays off every pad, and off input vias on other layers if vias
   * may not stack.
   */
  isClear(shape: Shape, probe: { readonly kind: 'wire' | 'via'; readonly net: NetId }, layers: readonly LayerId[]): boolean;
}

function buildFixedIndex({ board, rules, lattice }: RouterContext): FixedIndex {
  const items = itemsOf(board, rules);
  const boxes = items.map(({ shape }) => bbox(shape));
  const index: GridIndex = buildGridIndex(boxes, 16 * lattice.pitch);
  /** The widest keep-away of any item from a probe, by kind and net, which bounds the box to look in. */
  const farthest = new Map<string, number>();
  return {
    isClear: (shape, probe, layers) => {
      const key = `${probe.kind} ${probe.net}`;
      const reach = farthest.get(key) ?? Math.max(0, ...items.map((item) => keepOf(item, probe))) + GUARD + 1;
      farthest.set(key, reach);
      const { minX, minY, maxX, maxY } = bbox(shape);
      const box = { minX: minX - reach, minY: minY - reach, maxX: maxX + reach, maxY: maxY + reach };
      let clear = true;
      index.query(box, (id) => {
        const item = items[id];
        if (!clear || item === undefined) return;
        const onLayer = item.layer === null || layers.includes(item.layer);
        if (probe.kind === 'wire' && (item.kind === 'via-keepout' || !onLayer)) return;
        if (probe.kind === 'via') {
          if (item.kind === 'pad' && onLayer && gap(shape, item.shape) <= EPS) {
            clear = false;
            return;
          }
          if (!onLayer && !(item.kind === 'via' && !rules.allowStackedVias)) return;
        }
        if (item.owner === probe.net + 1) return;
        const keep = onLayer ? keepOf(item, probe) : item.required(probe);
        if (gap(shape, item.shape) < keep + GUARD) clear = false;
      });
      return clear;
    },
  };
}

/**
 * A binary heap of states by total, then by cost, the deepest first, then by number, so that the order is total, as in
 * the open set of `search.ts`.
 */
class Heap {
  private totals = new Float64Array(1024);
  private costs = new Float64Array(1024);
  private nodes = new Uint32Array(1024);
  private size = 0;

  push(total: number, cost: number, node: number): void {
    if (this.size === this.nodes.length) this.grow();
    let index = this.size;
    this.size += 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.isAfter(parent, total, cost, node)) break;
      this.put(index, this.totals[parent] ?? 0, this.costs[parent] ?? 0, this.nodes[parent] ?? 0);
      index = parent;
    }
    this.put(index, total, cost, node);
  }

  pop(): { readonly cost: number; readonly node: number } | undefined {
    if (this.size === 0) return undefined;
    const first = { cost: this.costs[0] ?? 0, node: this.nodes[0] ?? 0 };
    this.size -= 1;
    const length = this.size;
    if (length === 0) return first;
    const [total, cost, node] = [this.totals[length] ?? 0, this.costs[length] ?? 0, this.nodes[length] ?? 0];
    let index = 0;
    for (;;) {
      let child = 2 * index + 1;
      if (child + 1 < length && this.isAfter(child, this.totals[child + 1] ?? 0, this.costs[child + 1] ?? 0, this.nodes[child + 1] ?? 0)) child += 1;
      if (child >= length || this.isAfter(child, total, cost, node)) break;
      this.put(index, this.totals[child] ?? 0, this.costs[child] ?? 0, this.nodes[child] ?? 0);
      index = child;
    }
    this.put(index, total, cost, node);
    return first;
  }

  private grow(): void {
    const capacity = 2 * this.nodes.length;
    const [totals, costs, nodes] = [new Float64Array(capacity), new Float64Array(capacity), new Uint32Array(capacity)];
    totals.set(this.totals);
    costs.set(this.costs);
    nodes.set(this.nodes);
    [this.totals, this.costs, this.nodes] = [totals, costs, nodes];
  }

  private isAfter(index: number, total: number, cost: number, node: number): boolean {
    const ownTotal = this.totals[index] ?? 0;
    if (ownTotal !== total) return ownTotal > total;
    const ownCost = this.costs[index] ?? 0;
    return ownCost !== cost ? ownCost < cost : (this.nodes[index] ?? 0) > node;
  }

  private put(index: number, total: number, cost: number, node: number): void {
    this.totals[index] = total;
    this.costs[index] = cost;
    this.nodes[index] = node;
  }
}
