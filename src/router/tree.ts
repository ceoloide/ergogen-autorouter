import { contains } from '../geom/distance.js';
import { type Point, sqDist } from '../geom/point.js';
import type { NetConnectivity } from '../model/board.js';
import { type OnNetNode, fixedCopper } from './access.js';
import type { RouterContext } from './context.js';
import { type Lattice, pointOf } from './lattice.js';
import type { RoutedConnection } from './routed.js';
import type { Endpoint, SearchRequest } from './search.js';

/** A search that is needed to connect a net. */
export type TreeSearch = Omit<SearchRequest, 'maxExpansions'>;

type Window = SearchRequest['window'];

/** A connected part of a net. */
interface Part {
  readonly pads: number;
  /** Where a path may meet the part: at its pads, in its input wiring, and at every node of its connections. */
  readonly endpoints: readonly Endpoint[];
  /** The pad centres, and the nodes in the input wiring and of the connections. */
  readonly points: readonly Point[];
}

/** The room around the gap between two parts in the windows to search first, in nodes. */
const WINDOW_MARGINS: readonly number[] = [20, 80];

/**
 * Every way to end a wire in each item of fixed copper, by its kind and index. A plane has only the ends of entry
 * segments, because no search leads to a plane yet, and its on-net nodes can be millions.
 */
export type FixedEndpoints = Readonly<Record<OnNetNode['item']['kind'], readonly (readonly Endpoint[])[]>>;

export function fixedEndpoints({ board, lattice, access }: RouterContext): FixedEndpoints {
  const noneOf = (items: readonly unknown[]): Endpoint[][] => items.map(() => []);
  const endpoints = { pad: noneOf(board.pads), 'input-wire': noneOf(board.wiring.wires), 'input-via': noneOf(board.wiring.vias), plane: noneOf(board.planes) };
  for (const { item, layerSlot, column } of access.onNet) {
    if (item.kind === 'plane') break; // They come last.
    endpoints[item.kind][item.index]?.push({ kind: 'node', layerSlot, column });
  }
  for (const { id, pad, net, layer, column, end, endsIn } of access.entries) {
    endpoints.pad[pad]?.push({ kind: 'entry', entry: id });
    if (endsIn === 'node') continue;
    // No wire may be at the end, so it is not an on-net node of the copper around it, but the segment may meet it there.
    const around = fixedCopper(board, net, layer).filter(({ item, shape }) => !(item.kind === 'pad' && item.index === pad) && contains(shape, end));
    for (const { item } of around) endpoints[item.kind][item.index]?.push({ kind: 'node', layerSlot: lattice.layers.indexOf(layer), column });
  }
  return endpoints;
}

/**
 * Connects the parts of a net, one connection at a time. Yields each search to make, and takes its result: a
 * connection, or null if there is none. The connections that it was given are then the routed net.
 *
 * Every search starts from the part with the fewest pads and leads to the part nearest to it. A part that a
 * connection has joined to another is one part with it. Input wiring that no pad is joined to is not a part. If there
 * is no path inside the window, the window widens. The last window is the whole lattice, with all other parts as
 * targets. If that fails as well, the part is left out, because nothing that is routed later can bring it in reach: it
 * would be in reach of that already.
 *
 * The first `skippedWindows` windows are left out. The last one never is.
 */
export function* growTree(
  { board, lattice }: RouterContext,
  endpointsOf: FixedEndpoints,
  { net, components }: NetConnectivity,
  skippedWindows = 0,
): Generator<TreeSearch, void, RoutedConnection | null> {
  let parts = components
    .filter(({ pads }) => pads.length > 0)
    .map(({ pads, inputWires, inputVias }): Part => {
      const inWiring = [
        ...inputWires.flatMap((wire) => endpointsOf['input-wire'][wire] ?? []),
        ...inputVias.flatMap((via) => endpointsOf['input-via'][via] ?? []),
      ];
      return {
        pads: pads.length,
        endpoints: [...pads.flatMap((pad) => endpointsOf.pad[pad] ?? []), ...inWiring],
        points: [
          ...pads.flatMap((pad) => board.pads[pad]?.center ?? []),
          ...inWiring.flatMap((endpoint) => (endpoint.kind === 'node' ? [pointOf(lattice, endpoint.column)] : [])),
        ],
      };
    })
    .filter(({ endpoints }) => endpoints.length > 0);

  for (;;) {
    const [first, ...rest] = parts;
    if (first === undefined || rest.length === 0) return;
    const source = rest.reduce((least, part) => (part.pads < least.pads ? part : least), first);
    const others = parts.filter((part) => part !== source);
    const { targets, gap } = nearestPart(source, others);
    const searches = [
      ...windowsAround(lattice, gap, skippedWindows).map((window) => ({ targets, window })),
      { targets: others.flatMap(({ endpoints }) => endpoints), window: wholeOf(lattice) },
    ];
    let connection: RoutedConnection | null = null;
    for (const search of searches) {
      connection = yield { net, sources: source.endpoints, ...search };
      if (connection !== null) break;
    }
    parts = connection === null ? others : joined(lattice, source, others, connection);
  }
}

/** The endpoints of the part nearest to `source`, and the two points where they are nearest. */
function nearestPart(source: Part, others: readonly Part[]): { targets: readonly Endpoint[]; gap: readonly Point[] } {
  let least = Infinity;
  let nearest: { targets: readonly Endpoint[]; gap: readonly Point[] } = { targets: [], gap: [] };
  for (const { endpoints, points } of others) {
    for (const to of points) {
      for (const from of source.points) {
        const distance = sqDist(from, to);
        if (distance >= least) continue;
        least = distance;
        nearest = { targets: endpoints, gap: [from, to] };
      }
    }
  }
  return nearest;
}

/** The parts after `connection` has joined `source` to the one of `others` that it ends at. */
function joined(lattice: Lattice, source: Part, others: readonly Part[], { steps, endEntry }: RoutedConnection): Part[] {
  const last = steps.at(-1);
  const reached = others.find(({ endpoints }) =>
    endpoints.some((endpoint) =>
      endpoint.kind === 'entry'
        ? endpoint.entry === endEntry
        : endEntry === null && endpoint.layerSlot === last?.layerSlot && endpoint.column === last.column,
    ),
  );
  if (reached === undefined) throw new RangeError('the connection does not end at a target of its search');
  const whole: Part = {
    pads: source.pads + reached.pads,
    endpoints: [...source.endpoints, ...reached.endpoints, ...steps.map((step): Endpoint => ({ kind: 'node', ...step }))],
    points: [...source.points, ...reached.points, ...steps.map(({ column }) => pointOf(lattice, column))],
  };
  return others.map((part) => (part === reached ? whole : part));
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
