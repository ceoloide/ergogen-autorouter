import { pointSkeletonDistance } from '../geom/distance.js';
import { type Point, sqDist } from '../geom/point.js';
import { type Board, type NetConnectivity, canLandIn, needsConnection } from '../model/board.js';
import { type OnNetNode, fixedCopper } from './access.js';
import type { RouterContext } from './context.js';
import { type Lattice, pointOf } from './lattice.js';
import { type RoutedConnection, viasOf } from './routed.js';
import type { Endpoint, SearchRequest, Target } from './search.js';

/** A search that is needed to connect a net. */
export type TreeSearch = Omit<SearchRequest, 'maxExpansions'>;

type Window = SearchRequest['window'];

/** What is left of a net that `growTree` could not connect as a whole. */
export interface Remainder {
  /** How many more connections it would take to connect all parts that need it. */
  readonly missing: number;
  /** The pads that could not be connected to others, as indices into `Board.pads`. If it can be either of two, it has both. */
  readonly cutOff: readonly number[];
}

/** A connected part of a net. */
interface Part {
  /** Indices into `Board.pads`. */
  readonly pads: readonly number[];
  /** Whether it must be joined to the others: `needsConnection` holds for it. If not, it is a plane that others may be joined to. */
  readonly needed: boolean;
  /** Where a path may meet the part, but for its planes: at its pads, in its input wiring, and at every node of its connections. */
  readonly endpoints: readonly Endpoint[];
  /** Indices into `Board.planes`. */
  readonly planes: readonly number[];
  /** The pad centres, and the nodes in the input wiring and of the connections. */
  readonly points: readonly Point[];
}

/** The room around the gap between two parts in the windows to search first, in nodes. */
const WINDOW_MARGINS: readonly number[] = [20, 80];

/**
 * Every way to end a wire in each item of fixed copper, by its kind and index. A plane is a target of its own, because
 * its on-net nodes can be millions.
 */
export type FixedEndpoints = Readonly<Record<Exclude<OnNetNode['item']['kind'], 'plane'>, readonly (readonly Endpoint[])[]>>;

export function fixedEndpoints({ board, lattice, access }: RouterContext): FixedEndpoints {
  const noneOf = (items: readonly unknown[]): Endpoint[][] => items.map(() => []);
  const endpoints = { pad: noneOf(board.pads), 'input-wire': noneOf(board.wiring.wires), 'input-via': noneOf(board.wiring.vias) };
  for (const { item, layerSlot, column } of access.onNet) {
    if (item.kind === 'plane') break; // They come last.
    endpoints[item.kind][item.index]?.push({ kind: 'node', layerSlot, column });
  }
  for (const { id, pad, net, layer, column, end, endsIn } of access.entries) {
    endpoints.pad[pad]?.push({ kind: 'entry', entry: id });
    if (endsIn === 'node') continue;
    // No wire may be at the end, so it is not an on-net node of the copper around it, but the segment may meet it there.
    for (const piece of fixedCopper(board, net, layer)) {
      const { item } = piece;
      if (item.kind === 'plane' || (item.kind === 'pad' && item.index === pad) || !canLandIn(piece, end)) continue;
      endpoints[item.kind][item.index]?.push({ kind: 'node', layerSlot: lattice.layers.indexOf(layer), column });
    }
  }
  return endpoints;
}

/**
 * Connects the parts of a net, one connection at a time. Yields each search to make, and takes its result: a
 * connection, or null if there is none. The connections that it was given are then the routed net. Returns what
 * could not be connected.
 *
 * Every search starts from the part with the fewest pads, one without a plane if there is one, and leads to the part
 * nearest to it and to all parts with a plane. A part that a connection has joined to another is one part with it.
 * Input wiring that `needsConnection` does not hold for is not a part, but a plane without a pad is one that others may
 * be joined to.
 * If there is no path inside the window, the window widens. The last window is the whole lattice, with all other parts
 * as targets. If that fails as well, the part is left out, because nothing that is routed later can bring it in reach:
 * it would be in reach of that already.
 *
 * No search starts from a plane. So if the part has one, there is another search at the end, from all other parts to
 * this one.
 *
 * The first `skippedWindows` windows are left out. The last one never is.
 */
export function* growTree(
  context: RouterContext,
  endpointsOf: FixedEndpoints,
  { net, components }: NetConnectivity,
  skippedWindows = 0,
): Generator<TreeSearch, Remainder, RoutedConnection | null> {
  const { board, lattice } = context;
  const all = components
    .filter((component) => needsConnection(component) || component.planes.length > 0)
    .map((component): Part => {
      const { pads, planes, inputWires, inputVias } = component;
      const inWiring = [
        ...inputWires.flatMap((wire) => endpointsOf['input-wire'][wire] ?? []),
        ...inputVias.flatMap((via) => endpointsOf['input-via'][via] ?? []),
      ];
      return {
        pads,
        needed: needsConnection(component),
        endpoints: [...pads.flatMap((pad) => endpointsOf.pad[pad] ?? []), ...inWiring],
        planes,
        points: [
          ...pads.flatMap((pad) => board.pads[pad]?.center ?? []),
          ...inWiring.flatMap((endpoint) => (endpoint.kind === 'node' ? [pointOf(lattice, endpoint.column)] : [])),
        ],
      };
    });
  let parts = all.filter(({ endpoints, planes }) => endpoints.length > 0 || planes.length > 0);
  const leftOut = all.filter((part) => !parts.includes(part));
  const cutOff = leftOut.flatMap(({ pads }) => pads);
  // The first part that needs a connection needs none itself. It can be one that is left out.
  let missing = Math.max(0, leftOut.length - (parts.some(({ needed }) => needed) ? 0 : 1));

  for (;;) {
    const [first, ...rest] = parts.filter(({ needed }) => needed);
    if (first === undefined || rest.length === 0) return { missing, cutOff };
    const source = rest.reduce((least, part) => (isBetterSource(part, least) ? part : least), first);
    const others = parts.filter((part) => part !== source);
    const { targets, gap } = nearestParts(board, source, others);
    const searches: Omit<TreeSearch, 'net'>[] = [
      ...windowsAround(lattice, gap, skippedWindows).map((window) => ({ sources: source.endpoints, targets, window })),
      { sources: source.endpoints, targets: others.flatMap(targetsOf), window: wholeOf(lattice) },
      ...(source.planes.length === 0 ? [] : [{ sources: others.flatMap(({ endpoints }) => endpoints), targets: targetsOf(source), window: wholeOf(lattice) }]),
    ];
    let connection: RoutedConnection | null = null;
    for (const search of searches) {
      connection = yield { net, ...search };
      if (connection !== null) break;
    }
    if (connection === null) {
      missing += 1;
      // The last two parts may be alike. It can then be either of them that has no way out.
      cutOff.push(...source.pads, ...(rest.length === 1 ? others.flatMap(({ pads }) => (pads.length === source.pads.length ? pads : [])) : []));
    }
    parts = connection === null ? others : joined(context, source, others, connection);
  }
}

const isBetterSource = (a: Part, b: Part): boolean => {
  const [aHasPlane, bHasPlane] = [a.planes.length > 0, b.planes.length > 0];
  return aHasPlane === bHasPlane ? a.pads.length < b.pads.length : bHasPlane;
};

const targetsOf = ({ endpoints, planes }: Part): Target[] => [...endpoints, ...planes.map((plane) => ({ kind: 'plane', plane }) as const)];

/**
 * The targets in the part whose points are nearest to those of `source`, and in all parts with a plane, and the
 * corners of a box that reaches from `source` to the nearest point or plane.
 */
function nearestParts(board: Board, source: Part, others: readonly Part[]): { targets: readonly Target[]; gap: readonly Point[] } {
  let least = Infinity;
  let nearest: { part: Part | undefined; gap: readonly Point[] } = { part: undefined, gap: source.points.slice(0, 1) };
  for (const part of others) {
    for (const to of part.points) {
      for (const from of source.points) {
        const distance = sqDist(from, to);
        if (distance >= least) continue;
        least = distance;
        nearest = { part, gap: [from, to] };
      }
    }
  }
  const targets = others.filter((part) => part === nearest.part || part.planes.length > 0).flatMap(targetsOf);
  let { gap } = nearest;
  for (const plane of others.flatMap(({ planes }) => planes)) {
    const shape = board.planes[plane]?.shape;
    if (shape === undefined) continue;
    for (const from of source.points) {
      const distance = pointSkeletonDistance(from, shape.skeleton);
      if (distance * distance >= least) continue;
      least = distance * distance;
      gap = [-distance, distance].map((by) => ({ x: from.x + by, y: from.y + by }));
    }
  }
  return { targets, gap };
}

/**
 * The parts after `connection` has joined `source` to the one of `others` at its other end. It also joins every part
 * with a plane that its vias or nodes are in.
 */
function joined({ board, profiles, lattice, access }: RouterContext, source: Part, others: readonly Part[], connection: RoutedConnection): Part[] {
  const { steps, startEntry, endEntry, planeDrop } = connection;
  const vias = viasOf(profiles, connection);
  const ends = [{ step: steps[0], entry: startEntry }, ...(planeDrop ? [] : [{ step: steps.at(-1), entry: endEntry }])];
  const isAtEnd = (endpoint: Endpoint): boolean =>
    ends.some(({ step, entry }) =>
      endpoint.kind === 'entry' ? endpoint.entry === entry : entry === null && endpoint.layerSlot === step?.layerSlot && endpoint.column === step.column,
    );
  const isOnPlane = (plane: number): boolean =>
    vias.some(({ column, viaProfile }) => access.viaInPlane(plane, column, viaProfile)) ||
    steps.some(({ layerSlot, column }) => lattice.layers[layerSlot] === board.planes[plane]?.layer && access.inPlane(plane, column));
  const reached = others.filter(({ endpoints, planes }) => endpoints.some(isAtEnd) || planes.some(isOnPlane));
  if (reached.length === 0) throw new RangeError('the connection does not end at a target of its search');
  const met = [source, ...reached];
  const whole: Part = {
    pads: met.flatMap(({ pads }) => pads),
    needed: true,
    endpoints: [...met.flatMap(({ endpoints }) => endpoints), ...steps.map((step): Endpoint => ({ kind: 'node', ...step }))],
    planes: met.flatMap(({ planes }) => planes),
    points: [...met.flatMap(({ points }) => points), ...steps.map(({ column }) => pointOf(lattice, column))],
  };
  return others.flatMap((part) => (part === reached[0] ? [whole] : reached.includes(part) ? [] : [part]));
}

const wholeOf = ({ ix0, iy0, nx, ny }: Lattice): Window => ({ ix0, iy0, ix1: ix0 + nx - 1, iy1: iy0 + ny - 1 });

/** The windows around the points, from the narrowest that is not skipped, without those that hold the whole lattice. */
function windowsAround(lattice: Lattice, points: readonly Point[], skipped: number): Window[] {
  const xs = points.map(({ x }) => x / lattice.pitch);
  const ys = points.map(({ y }) => y / lattice.pitch);
  const whole = wholeOf(lattice);
  return WINDOW_MARGINS.slice(skipped).map((margin) => ({
    ix0: Math.floor(Math.min(...xs)) - margin,
    iy0: Math.floor(Math.min(...ys)) - margin,
    ix1: Math.ceil(Math.max(...xs)) + margin,
    iy1: Math.ceil(Math.max(...ys)) + margin,
  })).filter(({ ix0, iy0, ix1, iy1 }) => ix0 > whole.ix0 || iy0 > whole.iy0 || ix1 < whole.ix1 || iy1 < whole.iy1);
}
