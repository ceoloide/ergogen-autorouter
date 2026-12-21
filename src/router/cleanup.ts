import { contains, intersects } from '../geom/distance.js';
import { type Point, cross, dot, orient } from '../geom/point.js';
import { type Shape, capsule, circle } from '../geom/shapes.js';
import { roundHalfEven } from '../geom/units.js';
import { type Board, type LayerId, type NetId, type Plane, type Via, type Wire, type Wiring, canLandIn } from '../model/board.js';
import { planeContains } from './planes.js';

/** A straight centre line of copper, or a single point. */
interface Line {
  readonly layer: LayerId;
  readonly a: Point;
  readonly b: Point;
}

/** A place on one layer where router copper of the net ends, bends, or meets other copper of the net. */
interface Vertex {
  readonly layer: LayerId;
  readonly at: Point;
  readonly pieces: Set<Piece>;
}

/** The part of one segment of a wire between two neighbouring vertices. */
interface Piece {
  readonly from: Vertex;
  readonly to: Vertex;
  readonly segment: Line;
}

/** The pieces that make up one wire of the result, and its points. */
interface Chain {
  /** Of the first wire that is part of this one, in the routed wiring. */
  readonly index: number;
  readonly wire: Wire;
  readonly pieces: Set<Piece>;
  path: Vertex[];
}

/** The router vias of a net at one point that have one padstack. */
interface ViaStack {
  readonly vias: readonly Via[];
  /** Those of the padstack. */
  readonly layers: readonly LayerId[];
  /** The vertices at the point on those layers. */
  readonly vertices: readonly Vertex[];
  /** The planes of the net on those layers that the vias touch without having their centre in them. */
  readonly touched: ReadonlySet<Plane>;
}

/** The router copper of one net, and what it can end in. */
interface NetGraph {
  readonly vertices: ReadonlySet<Vertex>;
  /** The pieces of every wire from its start to its end. */
  readonly wires: readonly { readonly index: number; readonly wire: Wire; readonly pieces: readonly Piece[] }[];
  /** The router vias that are left, by `pointKey`. Vias whose spans do not overlap can be at one point. */
  readonly viasAt: Map<string, ViaStack[]>;
  readonly inPad: (vertex: Vertex) => boolean;
  /** Whether the vertex is inside a pad, input wiring or a plane of the net. */
  readonly anchored: (vertex: Vertex) => boolean;
}

const pointKey = ({ x, y }: Point): string => `${x} ${y}`;

/** The vias that are left at the vertex and have copper on its layer. */
const viasOn = (viasAt: NetGraph['viasAt'], { layer, at }: Vertex): ViaStack[] =>
  (viasAt.get(pointKey(at)) ?? []).filter(({ layers }) => layers.includes(layer));

/**
 * Removes the copper of `routed` that leads nowhere and merges segments that continue each other in a straight
 * line, but not through a point outside fixed copper where another wire of the net meets them. Nothing else moves: the
 * result is in the order of `routed`, and cleaning it again changes nothing.
 *
 * Copper of a net is joined where centre lines share a point of the unit grid, at a vertex or not. A wire end or
 * a via centre also counts as joined to the pad, input wiring or plane that it is in, and a via to every plane that
 * it touches.
 *
 * A wire narrower than `widthOf` its net is a neck, which must end in a pad: it is not merged through one. The width
 * is that of the class by default; that of the rules honours the width of a differential pair.
 */
export function cleanupWiring(board: Board, routed: Wiring, widthOf: (net: NetId) => number = (net) => classWidth(board, net)): Wiring {
  const chains: Chain[] = [];
  const vias = new Set<Via>();
  for (const net of new Set([...routed.wires, ...routed.vias].map((item) => item.net))) {
    const graph = buildGraph(board, net, routed);
    prune(graph);
    chains.push(...mergeWires(graph, net === null ? 0 : widthOf(net)));
    for (const stacks of graph.viasAt.values()) for (const { vias: kept } of stacks) for (const via of kept) vias.add(via);
  }
  return {
    wires: chains.sort((a, b) => a.index - b.index).map(({ wire, path }) => ({ ...wire, points: path.map(({ at }) => at) })),
    vias: routed.vias.filter((via) => vias.has(via)),
  };
}

const classWidth = ({ nets, classes }: Board, net: NetId): number => classes[nets[net]?.classId ?? -1]?.width ?? 0;

function segmentsOf({ layer, points }: Wire): Line[] {
  return points.slice(1).map((b, index) => ({ layer, a: points[index] ?? b, b }));
}

function buildGraph(board: Board, net: NetId | null, routed: Wiring): NetGraph {
  const ofNet = (item: { readonly net: NetId | null }): boolean => item.net === net;
  const pads = board.pads.filter(ofNet);
  const inputWires = board.wiring.wires.filter(ofNet);
  const inputVias = board.wiring.vias.filter(ofNet);
  const padCopper = pads.flatMap(({ copper }) => copper);
  const inputCopper = inputWires.flatMap((wire) => segmentsOf(wire).map(({ layer, a, b }) => ({ layer, shape: capsule(a, b, wire.width / 2) })));
  const inputDiscs = inputVias.map(({ at, via }) => ({ layers: board.vias[via]?.layers ?? [], shape: circle(at, (board.vias[via]?.diameter ?? 0) / 2) }));
  const inside = (copper: readonly { readonly layer: LayerId; readonly shape: Shape }[], { layer, at }: Vertex): boolean =>
    copper.some((piece) => piece.layer === layer && contains(piece.shape, at));
  const inPad = ({ layer, at }: Vertex): boolean => padCopper.some((piece) => piece.layer === layer && canLandIn(piece, at));
  const anchored = (vertex: Vertex): boolean =>
    inPad(vertex) ||
    inside(inputCopper, vertex) ||
    inputDiscs.some(({ layers, shape }) => layers.includes(vertex.layer) && contains(shape, vertex.at)) ||
    (net !== null && planeContains(board, net, vertex.layer, vertex.at));

  const vertices = new Map<string, Vertex>();
  const vertexAt = (layer: LayerId, at: Point): Vertex => {
    const key = `${layer} ${pointKey(at)}`;
    const vertex = vertices.get(key) ?? { layer, at, pieces: new Set() };
    vertices.set(key, vertex);
    return vertex;
  };

  const planes = board.planes.filter(ofNet);
  const viasAt = new Map<string, ViaStack[]>();
  for (const via of routed.vias.filter(ofNet)) {
    const stacks = viasAt.get(pointKey(via.at)) ?? [];
    const stack = stacks.find(({ vias }) => vias[0]?.via === via.via);
    const layers = board.vias[via.via]?.layers ?? [];
    const touched = new Set(stack?.touched);
    const disc = circle(via.at, (board.vias[via.via]?.diameter ?? 0) / 2);
    for (const plane of planes) if (layers.includes(plane.layer) && intersects(plane.shape, disc) && !contains(plane.shape, via.at)) touched.add(plane);
    const grown: ViaStack = { vias: [...(stack?.vias ?? []), via], layers, vertices: layers.map((layer) => vertexAt(layer, via.at)), touched };
    viasAt.set(pointKey(via.at), stack === undefined ? [...stacks, grown] : stacks.map((other) => (other === stack ? grown : other)));
  }

  const wires = routed.wires.flatMap((wire, index) => (ofNet(wire) ? [{ index, wire, segments: segmentsOf(wire) }] : []));
  const onLayersOf = ({ at, via }: Via): Line[] => (board.vias[via]?.layers ?? []).map((layer) => ({ layer, a: at, b: at }));
  const meetings = meetingPoints([
    ...wires.flatMap(({ segments }) => segments),
    ...[...routed.vias.filter(ofNet), ...inputVias].flatMap(onLayersOf),
    ...inputWires.flatMap(segmentsOf),
    ...pads.flatMap(({ center, copper }) => copper.map(({ layer }) => ({ layer, a: center, b: center }))),
  ]);
  const piecesOf = (segment: Line): Piece[] => {
    const { layer, a, b } = segment;
    const stops = [a, ...(meetings.get(segment) ?? []), b].sort((p, q) => dot(a, b, p) - dot(a, b, q)).map((at) => vertexAt(layer, at));
    return stops.slice(1).flatMap((to, index) => {
      const from = stops[index];
      if (from === undefined || from === to) return [];
      const piece: Piece = { from, to, segment };
      from.pieces.add(piece);
      to.pieces.add(piece);
      return [piece];
    });
  };
  const graphWires = wires.map(({ index, wire, segments }) => ({ index, wire, pieces: segments.flatMap(piecesOf) }));
  return { vertices: new Set(vertices.values()), wires: graphWires, viasAt, inPad, anchored };
}

/** The points of the unit grid that each line shares with another line on its layer, in any order. */
function meetingPoints(lines: readonly Line[]): Map<Line, Point[]> {
  const meetings = new Map(lines.map((line): [Line, Point[]] => [line, []]));
  // From left to right, so that a line is compared only with those that start before it ends.
  const sorted = lines
    .map((line) => ({ line, minX: Math.min(line.a.x, line.b.x), maxX: Math.max(line.a.x, line.b.x) }))
    .sort((p, q) => p.minX - q.minX);
  sorted.forEach(({ line, maxX }, index) => {
    for (let next = index + 1; next < sorted.length; next++) {
      const other = sorted[next];
      if (other === undefined || other.minX > maxX) break;
      if (other.line.layer !== line.layer) continue;
      const shared = [line.a, line.b, other.line.a, other.line.b, ...crossing(line, other.line)].filter(
        (point) => isOn(point, line) && isOn(point, other.line),
      );
      meetings.get(line)?.push(...shared);
      meetings.get(other.line)?.push(...shared);
    }
  });
  return meetings;
}

const isOn = (point: Point, { a, b }: Line): boolean => orient(a, b, point) === 0 && dot(point, a, b) <= 0;

/** The point of the unit grid that is nearest to where the infinite lines cross. None if they are parallel. */
function crossing({ a, b }: Line, other: Line): Point[] {
  const sideOfA = cross(other.a, other.b, a);
  const sideOfB = cross(other.a, other.b, b);
  if (sideOfA === sideOfB) return [];
  const ratio = sideOfA / (sideOfA - sideOfB);
  return [{ x: roundHalfEven(a.x + ratio * (b.x - a.x)), y: roundHalfEven(a.y + ratio * (b.y - a.y)) }];
}

/**
 * Removes every piece that ends in a vertex with nothing else, and every via that joins nothing, until none is left.
 * A via joins what is at its centre on each of its layers, another via there among it, and each plane that only its
 * disc touches, also if that is on a layer where there is something at the centre.
 */
function prune({ vertices, viasAt, anchored }: NetGraph): void {
  const queue = [...vertices];
  // The loop also visits what is added to the queue meanwhile.
  for (const vertex of queue) {
    const stacks = viasOn(viasAt, vertex);
    if (stacks.length > 0) {
      const key = pointKey(vertex.at);
      for (const stack of stacks) {
        const isJoined = (end: Vertex): boolean => end.pieces.size > 0 || anchored(end) || viasOn(viasAt, end).some((other) => other !== stack);
        if (stack.vertices.filter(isJoined).length + stack.touched.size >= 2) continue;
        viasAt.set(key, (viasAt.get(key) ?? []).filter((other) => other !== stack));
        queue.push(...stack.vertices);
      }
    } else {
      // Wires may lie on top of each other, so the pieces to one neighbour count once.
      const neighbours = new Set([...vertex.pieces].map(({ from, to }) => (from === vertex ? to : from)));
      if (neighbours.size !== 1 || anchored(vertex)) continue;
      for (const piece of vertex.pieces) {
        piece.from.pieces.delete(piece);
        piece.to.pieces.delete(piece);
      }
      queue.push(...neighbours);
    }
  }
}

/** Whether the way from a over b to c is straight and does not turn back. */
const isStraight = (a: Vertex, b: Vertex, c: Vertex): boolean => orient(a.at, b.at, c.at) === 0 && dot(b.at, a.at, c.at) < 0;

/** The wires that the pieces left by `prune` form. A segment narrower than `fullWidth` is necked. */
function mergeWires(graph: NetGraph, fullWidth: number): Chain[] {
  const { wires, vertices, viasAt, anchored, inPad } = graph;
  /** A necked segment must end in a pad, so it may not continue through one. */
  const mayVanish = (vertex: Vertex, { width }: Wire): boolean => width >= fullWidth || !inPad(vertex);

  const chains = new Set<Chain>();
  const endingAt = new Map<Vertex, Set<Chain>>();
  for (const { index, wire, pieces } of wires) {
    let chain: Chain | undefined;
    let last: Piece | undefined;
    for (const piece of pieces) {
      const { from, to, segment } = piece;
      if (!from.pieces.has(piece)) continue;
      if (chain === undefined || last?.to !== from) {
        chain = { index, wire, pieces: new Set(), path: [from] };
        chains.add(chain);
      }
      const before = chain.path.at(-2);
      // Where another wire meets this one outside fixed copper, it meets a vertex: KiCad can call an end in the middle
      // of a segment unconnected.
      const isJunction = from.pieces.size > 2 && !anchored(from);
      const goesOn = before !== undefined && !isJunction && isStraight(before, from, to) && (last?.segment === segment || mayVanish(from, wire));
      if (goesOn) chain.path.pop();
      chain.path.push(to);
      chain.pieces.add(piece);
      last = piece;
    }
  }
  const endsOf = ({ path }: Chain): Vertex[] => [path[0], path.at(-1)].filter((end) => end !== undefined);
  for (const chain of chains) {
    for (const end of endsOf(chain)) endingAt.set(end, (endingAt.get(end) ?? new Set()).add(chain));
  }

  /** Joins the two wires that end in the vertex into the first of them, if their segments there are one line. */
  const joinAt = (vertex: Vertex): void => {
    const [first, second] = endingAt.get(vertex) ?? [];
    if (first === undefined || second === undefined || vertex.pieces.size !== 2 || viasOn(viasAt, vertex).length > 0) return;
    const [kept, added] = first.index <= second.index ? [first, second] : [second, first];
    if (kept.wire.width !== added.wire.width || !mayVanish(vertex, kept.wire)) return;
    const atEnd = kept.path.at(-1) === vertex;
    const rest = (added.path[0] === vertex) === atEnd ? added.path : [...added.path].reverse();
    const [head, tail] = atEnd ? [kept.path, rest] : [rest, kept.path];
    const [before, after] = [head.at(-2), tail[1]];
    if (before === undefined || after === undefined || !isStraight(before, vertex, after)) return;
    const path = [...head.slice(0, -1), ...tail.slice(1)];
    // In a loop, an end may touch nothing but the other wire. Joined, it would be an end in its own wire.
    const isHeld = (end: Vertex): boolean =>
      viasOn(viasAt, end).length > 0 || anchored(end) || [...end.pieces].some((piece) => !kept.pieces.has(piece) && !added.pieces.has(piece));
    if (!endsOf({ ...kept, path }).every(isHeld)) return;

    for (const chain of [kept, added]) for (const end of endsOf(chain)) endingAt.get(end)?.delete(chain);
    kept.path = path;
    for (const piece of added.pieces) kept.pieces.add(piece);
    chains.delete(added);
    for (const end of endsOf(kept)) endingAt.get(end)?.add(kept);
  };
  for (const vertex of vertices) joinAt(vertex);
  return [...chains];
}
