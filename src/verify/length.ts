import { contains } from '../geom/distance.js';
import { type Point, dot, sqDist } from '../geom/point.js';
import { type Shape, capsule, circle } from '../geom/shapes.js';
import { UNIT_NM, atLeast } from '../geom/units.js';
import type { Board, LayerId, NetId, Wiring } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import type { ConstraintIssue } from './report.js';

/** Units to µm, for a constraint issue. */
export const toUm = (units: number): number => (units * UNIT_NM) / 1000;

const distance = (a: Point, b: Point): number => Math.sqrt(sqDist(a, b));

/** A graph of the centre lines of a net, with a node per pad. Edge lengths are in units. */
class Graph {
  private readonly edges: { readonly to: number; readonly length: number }[][] = [];

  node(): number {
    return this.edges.push([]) - 1;
  }

  link(a: number, b: number, length: number): void {
    this.edges[a]?.push({ to: b, length });
    this.edges[b]?.push({ to: a, length });
  }

  /** The shortest distance from `start` to every node: Infinity where it cannot reach. */
  distancesFrom(start: number): number[] {
    const reached = this.edges.map(() => Infinity);
    const done = this.edges.map(() => false);
    reached[start] = 0;
    for (;;) {
      let next = -1;
      reached.forEach((length, node) => {
        if (!done[node] && length < (reached[next] ?? Infinity)) next = node;
      });
      if (next < 0) return reached;
      done[next] = true;
      const from = reached[next] ?? Infinity;
      for (const { to, length } of this.edges[next] ?? []) reached[to] = Math.min(reached[to] ?? Infinity, from + length);
    }
  }
}

interface Segment {
  readonly layer: LayerId;
  readonly wire: number;
  readonly a: Point;
  readonly b: Point;
  readonly shape: Shape;
  /** The nodes on the centre line, by where they are along it: 0 at `a`, 1 at `b`. */
  readonly stops: { readonly t: number; readonly node: number }[];
}

/** Where along the segment p projects, clamped: 0 at `a`, 1 at `b`. */
function along({ a, b }: Segment, p: Point): number {
  const sqLength = sqDist(a, b);
  return sqLength === 0 ? 0 : Math.min(1, Math.max(0, dot(a, b, p) / sqLength));
}

const at = ({ a, b }: Segment, t: number): Point => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });

/** The node at `t` along the segment, added if there is none. */
function stopAt(graph: Graph, segment: Segment, t: number): number {
  const found = segment.stops.find((stop) => stop.t === t);
  if (found !== undefined) return found.node;
  const node = graph.node();
  segment.stops.push({ t, node });
  return node;
}

/**
 * The centre-line graph of a net over the wires and vias of the board and `routed`. Each wire segment is an edge, cut
 * where something joins it. A wire end joins a segment of another wire whose copper holds it, at the nearest point of
 * that centre line, over the distance between them. A pad or via joins, at no length, each segment and wire end in its
 * copper on its layers, at the point nearest its centre, and every via whose centre it holds on a shared layer.
 * A plane joins nothing. Returns the node of each pad of the net.
 */
function netGraph(board: Board, routed: Wiring, net: NetId): { graph: Graph; padNodes: ReadonlyMap<number, number> } {
  const graph = new Graph();
  const vertices = new Map<string, number>();
  const vertex = (layer: LayerId, { x, y }: Point): number => {
    const key = `${layer} ${x} ${y}`;
    const node = vertices.get(key) ?? graph.node();
    vertices.set(key, node);
    return node;
  };

  const wires = [...board.wiring.wires, ...routed.wires].filter((wire) => wire.net === net);
  const segments = wires.flatMap(({ layer, width, points }, wire) =>
    points.slice(1).map((b, index): Segment => {
      const a = points[index] ?? b;
      return { layer, wire, a, b, shape: capsule(a, b, width / 2), stops: [{ t: 0, node: vertex(layer, a) }, { t: 1, node: vertex(layer, b) }] };
    }),
  );
  const onLayer = (layer: LayerId): Segment[] => segments.filter((segment) => segment.layer === layer);

  // A wire end on another wire.
  wires.forEach(({ layer, points }, wire) => {
    for (const end of [points[0], points.at(-1)]) {
      if (end === undefined) continue;
      for (const segment of onLayer(layer)) {
        if (segment.wire === wire || !contains(segment.shape, end)) continue;
        const t = along(segment, end);
        graph.link(vertex(layer, end), stopAt(graph, segment, t), distance(end, at(segment, t)));
      }
    }
  });

  /** Joins the node to the wiring in the copper of a pad or via: `shapeOn` gives it by layer. */
  const joinCopper = (node: number, center: Point, layers: readonly LayerId[], shapeOn: (layer: LayerId) => Shape | undefined): void => {
    for (const layer of layers) {
      const shape = shapeOn(layer);
      if (shape === undefined) continue;
      for (const segment of onLayer(layer)) {
        const t = [along(segment, center), 0, 1].find((candidate) => contains(shape, at(segment, candidate)));
        if (t !== undefined) graph.link(node, stopAt(graph, segment, t), 0);
      }
    }
  };

  const vias = [...board.wiring.vias, ...routed.vias]
    .filter((via) => via.net === net)
    .map(({ at: center, via }) => {
      const padstack = board.vias[via];
      return { center, layers: padstack?.layers ?? [], shape: circle(center, (padstack?.diameter ?? 0) / 2), node: graph.node() };
    });
  vias.forEach((via, index) => {
    joinCopper(via.node, via.center, via.layers, () => via.shape);
    for (const other of vias.slice(index + 1)) {
      if (other.layers.some((layer) => via.layers.includes(layer)) && (contains(via.shape, other.center) || contains(other.shape, via.center))) {
        graph.link(via.node, other.node, 0);
      }
    }
  });

  const padNodes = new Map<number, number>();
  for (const index of board.nets[net]?.pads ?? []) {
    const pad = board.pads[index];
    if (pad === undefined) continue;
    const node = graph.node();
    padNodes.set(index, node);
    const shapeOn = (layer: LayerId): Shape | undefined => pad.copper.find((piece) => piece.layer === layer)?.shape;
    joinCopper(node, pad.center, pad.copper.map(({ layer }) => layer), shapeOn);
    for (const via of vias) {
      const inPad = (layer: LayerId): boolean => {
        const shape = shapeOn(layer);
        return shape !== undefined && contains(shape, via.center);
      };
      if (via.layers.some(inPad)) graph.link(node, via.node, 0);
    }
  }

  for (const segment of segments) {
    const stops = segment.stops.sort((x, y) => x.t - y.t);
    const length = distance(segment.a, segment.b);
    stops.slice(1).forEach(({ t, node }, index) => {
      const previous = stops[index] ?? { t, node };
      graph.link(previous.node, node, (t - previous.t) * length);
    });
  }
  return { graph, padNodes };
}

export interface LengthMeter {
  /**
   * The centre-line length of the net between `fromPad` and `toPad`, indices into `Board.pads`. A pad that is not given
   * is any pad of the net: the length is that of the longest of the shortest paths between such pads, which is the
   * path between the two pads of a 2-pin net. Null if one of those pairs is not connected through wires and vias,
   * or if there is no such pair.
   */
  between(net: NetId, fromPad: number | null, toPad: number | null): number | null;
  /** The length of the net between the pins of its first length rule that gives one, else between any of its pads. */
  of(net: NetId): number | null;
}

/** Measures the nets of the board with `routed`. Each net's graph is built once, when it is first measured. */
export function lengthMeter(board: Board, routed: Wiring, rules: Rules): LengthMeter {
  const graphs = new Map<NetId, ReturnType<typeof netGraph>>();
  const between = (net: NetId, fromPad: number | null, toPad: number | null): number | null => {
    const built = graphs.get(net) ?? netGraph(board, routed, net);
    graphs.set(net, built);
    const { graph, padNodes } = built;
    const pads = [...padNodes.keys()];
    let longest: number | null = null;
    for (const from of fromPad === null ? pads : [fromPad]) {
      const start = padNodes.get(from);
      if (start === undefined) return null;
      const reached = graph.distancesFrom(start);
      for (const to of toPad === null ? pads : [toPad]) {
        if (to === from) continue;
        const length = reached[padNodes.get(to) ?? -1] ?? Infinity;
        if (length === Infinity) return null;
        longest = Math.max(longest ?? 0, length);
      }
    }
    return longest;
  };
  return {
    between,
    of: (net) => {
      const rule = rules.lengthRules.find((candidate) => candidate.net === net && (candidate.fromPad !== null || candidate.toPad !== null));
      return between(net, rule?.fromPad ?? null, rule?.toPad ?? null);
    },
  };
}

/**
 * The length rules and match groups that the routing misses. A net that is not yet connected is not measured. A match
 * group aims at its target, else at the longest of its measured nets, and reports each net that is too far from it.
 */
export function lengthConstraints(rules: Rules, meter: LengthMeter): ConstraintIssue[] {
  const issues: ConstraintIssue[] = [];
  for (const { net, min, max, fromPad, toPad } of rules.lengthRules) {
    const length = meter.between(net, fromPad, toPad);
    if (length === null) continue;
    if (min !== null && !atLeast(length, min)) issues.push({ kind: 'length-min', nets: [net], actualUm: toUm(length), targetUm: toUm(min) });
    if (max !== null && !atLeast(max, length)) issues.push({ kind: 'length-max', nets: [net], actualUm: toUm(length), targetUm: toUm(max) });
  }
  for (const { name, nets, tolerance, target } of rules.matchGroups) {
    const measured = nets.flatMap((net) => {
      const length = meter.of(net);
      return length === null ? [] : [{ net, length }];
    });
    const aim = target ?? Math.max(...measured.map(({ length }) => length));
    for (const { net, length } of measured) {
      if (atLeast(tolerance, Math.abs(length - aim))) continue;
      issues.push({ kind: 'length-match', nets: [net], actualUm: toUm(length), targetUm: toUm(aim), toleranceUm: toUm(tolerance), group: name });
    }
  }
  return issues;
}
