import type { Diagnostic } from '../dsn/diagnostics.js';
import { surfaceDistance } from '../geom/creepage.js';
import { contains, gap } from '../geom/distance.js';
import { type Point, cross, dot, sqDist } from '../geom/point.js';
import { type BBox, type Ring, type Shape, bbox, capsule, circle } from '../geom/shapes.js';
import { GUARD, MAX_COORD, UNIT_NM, atLeast } from '../geom/units.js';
import type { Board, LayerId, NetId, Wire, Wiring } from '../model/board.js';
import type { ClearanceItem, ResolvedDiffPair, Rules } from '../model/rules.js';

export interface MeanderResult {
  readonly wiring: Wiring;
  readonly diagnostics: readonly Diagnostic[];
  /** Maps each output wire index in `wiring.wires` back to its source wire index in input `wiring.wires` (for session.drop). */
  readonly sourceWireIndex: readonly number[];
}

/** The highest a lobe may rise from the wire that it lengthens, in spacings of the net: width, clearance and guard band. */
const LOBE_HEIGHT = 8;
/** The same for a phase bump on one net of a differential pair, which is to stay close to its partner. */
const BUMP_HEIGHT = 2;
/** Added to a minimum length, in units, so that the last lobe, which is rounded down to the unit grid, cannot fall short. */
const MARGIN = 4;
/** By how much a chamfer of c shortens a lobe whose corners would otherwise be square: c (8 - 4√2). */
const CHAMFER_LOSS = 8 - 4 * Math.SQRT2;
/** What the lowest lobe of chamfer c, a trapezoid 2c high with 45° sides, adds: 4c (√2 - 1). */
const LOWEST_GAIN = 4 * Math.SQRT2 - 4;

/**
 * Lengthens router wires with 45° chamfered lobes until the length rules, match groups and differential pair skews of
 * `rules` are met, or there is no legal room left. Pure: `wiring`, the cleaned router wiring of the board, is not
 * changed. Only router wires on the pad-to-pad path of a net are lengthened, and only along straight segments that run
 * at a multiple of 45°; every new vertex is on the unit grid. Each lobe keeps the clearance and the creepage distance,
 * plus the guard band unless its host is already closer, to all other copper and to the outline, cutouts, holes and
 * rule areas, keeps the gap to the partner of a differential pair and stays within its uncoupled length, and keeps the
 * clearance of its own net to the other copper of that net, so that it joins nothing new. A wire keeps its index, so
 * `sourceWireIndex` is the identity.
 *
 * First the shorter net of each differential pair with a skew bound gets phase bumps. Then each net with a length rule
 * or in a match group, in ascending net order, is lengthened to the most that its rules ask for, and each accepted lobe
 * is an obstacle for the nets after it. Both nets of a differential pair are lengthened to the same length. A net of
 * more than two pads is lengthened between the pins of its first length rule that gives both, and is skipped with
 * `length-branched-net-skipped` without one. A length or skew that is still missed is a `length-unmet` or `skew-unmet`
 * warning. A net that is not connected yet is left alone.
 */
export function tuneLengths(board: Board, rules: Rules, wiring: Wiring): MeanderResult {
  const sourceWireIndex = wiring.wires.map((_, index) => index);
  const skewed = rules.diffPairs.filter(({ maxSkew }) => maxSkew !== null);
  if (skewed.length === 0 && rules.lengthRules.length === 0 && rules.matchGroups.length === 0) {
    return { wiring, diagnostics: [], sourceWireIndex };
  }
  const tuner = new Tuner(board, rules, wiring);
  const diagnostics: Diagnostic[] = [];
  const nameOf = (net: NetId): string => board.nets[net]?.name ?? `${net}`;
  const warn = (code: string, message: string): void => {
    diagnostics.push({ severity: 'warning', code, message });
  };

  const skipped = new Set<NetId>();
  /** The pads between which the net is measured and tuned, or null if it is not. Warns once for a branched net. */
  const pinsOf = (net: NetId): Pins | null => {
    const pins = measuredPins(board, rules, net);
    if (pins === 'branched' && !skipped.has(net)) {
      skipped.add(net);
      const count = board.nets[net]?.pads.length ?? 0;
      warn('length-branched-net-skipped', `net "${nameOf(net)}" has ${count} pins and no length rule that names two of them: its length is not tuned`);
    }
    return pins === 'branched' ? null : pins;
  };
  const lengthOf = (net: NetId): number | null => {
    const pins = pinsOf(net);
    return pins === null ? null : tuner.measure(net, pins);
  };

  // Pass 1: the skew of each differential pair.
  for (const { positive, negative, maxSkew } of skewed) {
    const pinsP = pinsOf(positive);
    const pinsN = pinsOf(negative);
    if (pinsP === null || pinsN === null) continue;
    const lengthP = tuner.measure(positive, pinsP);
    const lengthN = tuner.measure(negative, pinsN);
    if (lengthP === null || lengthN === null || atLeast(maxSkew ?? Infinity, Math.abs(lengthP - lengthN))) continue;
    if (lengthP < lengthN) tuner.lengthen(positive, pinsP, lengthN - lengthP, BUMP_HEIGHT);
    else tuner.lengthen(negative, pinsN, lengthP - lengthN, BUMP_HEIGHT);
  }

  // Pass 2: the length rules and match groups, in ascending net order.
  const targets = new Map<NetId, Target>();
  const targetOf = (net: NetId): Target | undefined => {
    if (targets.has(net)) return targets.get(net);
    const pins = pinsOf(net);
    const length = pins === null ? null : tuner.measure(net, pins);
    const target = pins === null || length === null ? undefined : { pins, upper: [], wanted: length };
    if (target !== undefined) targets.set(net, target);
    return target;
  };
  for (const rule of rules.lengthRules) {
    const target = targetOf(rule.net);
    if (target === undefined || !onPath(board, rule, target.pins)) continue;
    if (rule.min !== null) target.wanted = Math.max(target.wanted, rule.min + MARGIN);
    if (rule.max !== null) target.upper.push(rule.max);
  }
  for (const { nets, tolerance, target: fixed } of rules.matchGroups) {
    const members = nets.flatMap((net) => targetOf(net) ?? []);
    // A member that is not tuned still counts towards the aim, measured as the verifier measures it.
    const fixedLengths = nets.flatMap((net) => (targets.has(net) ? [] : (tuner.verifierLength(net) ?? [])));
    const aim = fixed ?? Math.max(...members.map(({ wanted }) => wanted), ...fixedLengths);
    for (const member of members) {
      member.upper.push(aim + tolerance);
      member.wanted = Math.max(member.wanted, aim);
    }
  }
  // Both nets of a differential pair to the same length, so that pass 2 keeps the skew of pass 1.
  for (const { positive, negative } of rules.diffPairs) {
    if (!targets.has(positive) && !targets.has(negative)) continue;
    const legs = [targetOf(positive), targetOf(negative)].filter((leg) => leg !== undefined);
    const both = Math.max(...legs.map(({ wanted }) => wanted));
    for (const leg of legs) leg.wanted = both;
  }
  for (const [net, { pins, upper, wanted }] of [...targets].sort(([a], [b]) => a - b)) {
    const goal = Math.min(wanted, ...upper);
    const length = tuner.measure(net, pins);
    if (length !== null && goal > length) tuner.lengthen(net, pins, goal - length, LOBE_HEIGHT);
  }

  // What is still missed.
  for (const { positive, negative, maxSkew, name } of skewed) {
    const lengthP = lengthOf(positive);
    const lengthN = lengthOf(negative);
    if (lengthP === null || lengthN === null || atLeast(maxSkew ?? Infinity, Math.abs(lengthP - lengthN))) continue;
    const pair = name ?? `${nameOf(positive)}/${nameOf(negative)}`;
    warn('skew-unmet', `differential pair "${pair}" has a skew of ${toUm(Math.abs(lengthP - lengthN))} µm, more than ${toUm(maxSkew ?? 0)} µm`);
  }
  for (const rule of rules.lengthRules) {
    const target = targets.get(rule.net);
    if (target === undefined || !onPath(board, rule, target.pins)) continue;
    const length = tuner.measure(rule.net, target.pins);
    if (length === null) continue;
    if (rule.min !== null && !atLeast(length, rule.min)) {
      warn('length-unmet', `net "${nameOf(rule.net)}" is ${toUm(length)} µm long, less than the ${toUm(rule.min)} µm of its length rule`);
    }
    if (rule.max !== null && !atLeast(rule.max, length)) {
      warn('length-unmet', `net "${nameOf(rule.net)}" is ${toUm(length)} µm long, more than the ${toUm(rule.max)} µm of its length rule`);
    }
  }
  for (const { name, nets, tolerance, target: fixed } of rules.matchGroups) {
    const measured = nets.flatMap((net) => {
      const length = tuner.verifierLength(net);
      return length === null ? [] : [{ net, length }];
    });
    const aim = fixed ?? Math.max(...measured.map(({ length }) => length));
    for (const { net, length } of measured) {
      if (!targets.has(net) || atLeast(tolerance, Math.abs(length - aim))) continue;
      warn('length-unmet', `net "${nameOf(net)}" is ${toUm(length)} µm long, more than ${toUm(tolerance)} µm from the ${toUm(aim)} µm of match group "${name}"`);
    }
  }

  return { wiring: tuner.wiring(), diagnostics, sourceWireIndex };
}

/** The two pads between which a net is measured. */
interface Pins {
  readonly from: number;
  readonly to: number;
}

/** What pass 2 aims at for a net, in units: the length that it wants, and the bounds that it must stay below. */
interface Target {
  readonly pins: Pins;
  readonly upper: number[];
  wanted: number;
}

const toUm = (units: number): number => Number(((units * UNIT_NM) / 1000).toFixed(3));

/**
 * The pads between which the verifier measures the net: those of its first length rule that names a pin, the other
 * pad of a 2-pin net standing for a missing one. A net of more than two pads needs a rule that names both. Null for a
 * net with fewer than two pads.
 */
function measuredPins(board: Board, rules: Rules, net: NetId): Pins | 'branched' | null {
  const pads = board.nets[net]?.pads ?? [];
  const rule = rules.lengthRules.find((candidate) => candidate.net === net && (candidate.fromPad !== null || candidate.toPad !== null));
  if (pads.length > 2) {
    if (rule === undefined || rule.fromPad === null || rule.toPad === null || rule.fromPad === rule.toPad) return 'branched';
    return { from: rule.fromPad, to: rule.toPad };
  }
  const [first, second] = pads;
  if (first === undefined || second === undefined) return null;
  const other = (pad: number | null | undefined): number => (pad === first ? second : first);
  const from = rule?.fromPad ?? other(rule?.toPad);
  const to = rule?.toPad ?? other(from);
  return from === to ? null : { from, to };
}

/** Whether a length rule measures the net between the pins that it is tuned between. */
function onPath(board: Board, { net, fromPad, toPad }: { readonly net: NetId; readonly fromPad: number | null; readonly toPad: number | null }, pins: Pins): boolean {
  if ((board.nets[net]?.pads.length ?? 0) <= 2) return true;
  return (fromPad === pins.from && toPad === pins.to) || (fromPad === pins.to && toPad === pins.from);
}

const distance = (a: Point, b: Point): number => Math.sqrt(sqDist(a, b));

const pathLength = (points: readonly Point[]): number =>
  points.slice(1).reduce((sum, b, index) => sum + distance(points[index] ?? b, b), 0);

// The length of a net, measured as the verifier measures it, and the path that it is measured along.

/** A stretch of a segment of a router wire, by where it starts and ends along it: 0 at its first point, 1 at its last. */
interface Stretch {
  readonly wire: number;
  readonly segment: number;
  readonly from: number;
  readonly to: number;
}

interface Edge {
  readonly to: number;
  readonly length: number;
  readonly stretch: Stretch | null;
}

class Graph {
  private readonly edges: Edge[][] = [];

  node(): number {
    return this.edges.push([]) - 1;
  }

  link(a: number, b: number, length: number, stretch: Stretch | null = null): void {
    this.edges[a]?.push({ to: b, length, stretch });
    this.edges[b]?.push({ to: a, length, stretch });
  }

  /** The shortest path from `start` to `end`, with the stretches of router wire along it in order. Null if there is none. */
  shortestPath(start: number, end: number): { readonly length: number; readonly stretches: readonly Stretch[] } | null {
    const reached = this.edges.map(() => Infinity);
    const came: ({ readonly from: number; readonly edge: Edge } | undefined)[] = this.edges.map(() => undefined);
    const heap = new Heap();
    reached[start] = 0;
    heap.push(0, start);
    for (let next = heap.pop(); next !== undefined; next = heap.pop()) {
      const [length, node] = next;
      if (length > (reached[node] ?? Infinity)) continue;
      if (node === end) break;
      for (const edge of this.edges[node] ?? []) {
        const via = length + edge.length;
        if (via >= (reached[edge.to] ?? Infinity)) continue;
        reached[edge.to] = via;
        came[edge.to] = { from: node, edge };
        heap.push(via, edge.to);
      }
    }
    const length = reached[end] ?? Infinity;
    if (length === Infinity) return null;
    const stretches: Stretch[] = [];
    let step = came[end];
    while (step !== undefined) {
      if (step.edge.stretch !== null) stretches.push(step.edge.stretch);
      step = came[step.from];
    }
    return { length, stretches: stretches.reverse() };
  }
}

/** A binary min-heap of (key, node), ties to the lower node. */
class Heap {
  private readonly items: [number, number][] = [];

  push(key: number, node: number): void {
    const { items } = this;
    items.push([key, node]);
    for (let at = items.length - 1; at > 0; ) {
      const parent = (at - 1) >> 1;
      if (!this.less(at, parent)) break;
      this.swap(at, parent);
      at = parent;
    }
  }

  pop(): [number, number] | undefined {
    const { items } = this;
    const top = items[0];
    const last = items.pop();
    if (top === undefined || last === undefined || items.length === 0) return top;
    items[0] = last;
    for (let at = 0; ; ) {
      let smallest = at;
      for (const child of [2 * at + 1, 2 * at + 2]) if (child < items.length && this.less(child, smallest)) smallest = child;
      if (smallest === at) break;
      this.swap(at, smallest);
      at = smallest;
    }
    return top;
  }

  private less(a: number, b: number): boolean {
    const [keyA = 0, nodeA = 0] = this.items[a] ?? [];
    const [keyB = 0, nodeB = 0] = this.items[b] ?? [];
    return keyA < keyB || (keyA === keyB && nodeA < nodeB);
  }

  private swap(a: number, b: number): void {
    const { items } = this;
    const itemA = items[a];
    const itemB = items[b];
    if (itemA === undefined || itemB === undefined) return;
    items[a] = itemB;
    items[b] = itemA;
  }
}

interface GraphSegment {
  readonly layer: LayerId;
  /** Among the wires of the net. */
  readonly wire: number;
  /** Into the router wiring, or null for input wiring. */
  readonly routed: { readonly wire: number; readonly segment: number } | null;
  readonly a: Point;
  readonly b: Point;
  readonly shape: Shape;
  readonly stops: { readonly t: number; readonly node: number }[];
}

/** Where along the segment p projects, clamped: 0 at `a`, 1 at `b`. */
function along({ a, b }: GraphSegment, p: Point): number {
  const sqLength = sqDist(a, b);
  return sqLength === 0 ? 0 : Math.min(1, Math.max(0, dot(a, b, p) / sqLength));
}

const at = ({ a, b }: GraphSegment, t: number): Point => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });

function stopAt(graph: Graph, segment: GraphSegment, t: number): number {
  const found = segment.stops.find((stop) => stop.t === t);
  if (found !== undefined) return found.node;
  const node = graph.node();
  segment.stops.push({ t, node });
  return node;
}

/**
 * The centre-line graph of a net over the wires and vias of the board and `routed`, by the rules of the length
 * verifier: a wire end joins a segment whose copper holds it, at the nearest point of that centre line; a pad or via
 * joins, at no length, each segment in its copper, at the point nearest its centre, and every via whose centre it
 * holds on a shared layer. Returns the node of each pad of the net.
 */
function netGraph(board: Board, routed: Wiring, net: NetId): { readonly graph: Graph; readonly padNodes: ReadonlyMap<number, number> } {
  const graph = new Graph();
  const vertices = new Map<string, number>();
  const vertex = (layer: LayerId, { x, y }: Point): number => {
    const key = `${layer} ${x} ${y}`;
    const node = vertices.get(key) ?? graph.node();
    vertices.set(key, node);
    return node;
  };

  const wires = [...board.wiring.wires.map((wire) => ({ wire, index: -1 })), ...routed.wires.map((wire, index) => ({ wire, index }))].filter(
    ({ wire }) => wire.net === net,
  );
  const segments = wires.flatMap(({ wire: { layer, width, points }, index }, wire) =>
    points.slice(1).map((b, segment): GraphSegment => {
      const a = points[segment] ?? b;
      return {
        layer,
        wire,
        routed: index < 0 ? null : { wire: index, segment },
        a,
        b,
        shape: capsule(a, b, width / 2),
        stops: [{ t: 0, node: vertex(layer, a) }, { t: 1, node: vertex(layer, b) }],
      };
    }),
  );
  const onLayer = (layer: LayerId): GraphSegment[] => segments.filter((segment) => segment.layer === layer);

  wires.forEach(({ wire: { layer, points } }, wire) => {
    for (const end of [points[0], points.at(-1)]) {
      if (end === undefined) continue;
      for (const segment of onLayer(layer)) {
        if (segment.wire === wire || !contains(segment.shape, end)) continue;
        const t = along(segment, end);
        graph.link(vertex(layer, end), stopAt(graph, segment, t), distance(end, at(segment, t)));
      }
    }
  });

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
      const stretch = segment.routed === null ? null : { ...segment.routed, from: previous.t, to: t };
      graph.link(previous.node, node, (t - previous.t) * length, stretch);
    });
  }
  return { graph, padNodes };
}

function shortestBetween(board: Board, routed: Wiring, net: NetId, { from, to }: Pins): { readonly length: number; readonly stretches: readonly Stretch[] } | null {
  const { graph, padNodes } = netGraph(board, routed, net);
  const start = padNodes.get(from);
  const end = padNodes.get(to);
  return start === undefined || end === undefined ? null : graph.shortestPath(start, end);
}

// The uncoupled length of a differential pair, measured as the verifier measures it.

/** The length of the centre lines of `wires` whose copper is more than the gap, plus the guard band, from all of `partners`. */
function uncoupledLength(wires: readonly Wire[], partners: readonly Wire[], pairGap: number): number {
  let total = 0;
  for (const { layer, width, points } of wires) {
    const others = partners.filter((partner) => partner.layer === layer);
    points.slice(1).forEach((b, index) => {
      const a = points[index] ?? b;
      const intervals = others.flatMap((other) =>
        other.points.slice(1).flatMap((d, segment) => {
          const found = withinReach(a, b, other.points[segment] ?? d, d, pairGap + GUARD + (width + other.width) / 2);
          return found === null ? [] : [found];
        }),
      );
      total += (1 - coveredLength(intervals)) * distance(a, b);
    });
  }
  return total;
}

function coveredLength(intervals: readonly (readonly [number, number])[]): number {
  let covered = 0;
  let end = 0;
  for (const [from, to] of [...intervals].sort((x, y) => x[0] - y[0])) {
    covered += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return covered;
}

function linearWithin(c0: number, c1: number, low: number, high: number): readonly [number, number] | null {
  if (c1 === 0) return c0 >= low && c0 <= high ? [-Infinity, Infinity] : null;
  const u1 = (low - c0) / c1;
  const u2 = (high - c0) / c1;
  return [Math.min(u1, u2), Math.max(u1, u2)];
}

function diskWithin(a: Point, b: Point, center: Point, radius: number): readonly [number, number] | null {
  const qa = sqDist(a, b);
  const qb = -2 * dot(a, b, center);
  const qc = sqDist(a, center) - radius * radius;
  const discriminant = qb * qb - 4 * qa * qc;
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  return [(-qb - root) / (2 * qa), (-qb + root) / (2 * qa)];
}

function intersect(x: readonly [number, number] | null, y: readonly [number, number] | null): readonly [number, number] | null {
  if (x === null || y === null) return null;
  const from = Math.max(x[0], y[0]);
  const to = Math.min(x[1], y[1]);
  return from <= to ? [from, to] : null;
}

/** Where along ab, from 0 to 1, the centre line is within `reach` of the segment cd. Null if nowhere, or if ab is a point. */
function withinReach(a: Point, b: Point, c: Point, d: Point, reach: number): readonly [number, number] | null {
  if (sqDist(a, b) === 0) return null;
  const parts = [diskWithin(a, b, c, reach), diskWithin(a, b, d, reach)];
  const sqLength = sqDist(c, d);
  if (sqLength > 0) {
    const delta = { x: b.x - a.x, y: b.y - a.y };
    const e = { x: d.x - c.x, y: d.y - c.y };
    const alongCd = linearWithin(dot(c, d, a), delta.x * e.x + delta.y * e.y, 0, sqLength);
    const side = Math.sqrt(sqLength) * reach;
    const offCd = linearWithin(cross(c, d, a), e.x * delta.y - e.y * delta.x, -side, side);
    parts.push(intersect(alongCd, offCd));
  }
  const found = parts.filter((part) => part !== null);
  if (found.length === 0) return null;
  const from = Math.max(0, Math.min(...found.map(([low]) => low)));
  const to = Math.min(1, Math.max(...found.map(([, high]) => high)));
  return from <= to ? [from, to] : null;
}

// The copper and obstacles that a lobe must keep clear of.

/** One piece of copper. `host` is the router segment that it is part of or lengthens, or -1. */
interface Copper {
  readonly layer: LayerId;
  readonly shape: Shape;
  readonly rule: ClearanceItem;
  readonly host: number;
}

/** A bucket grid over the copper of each layer, to which lobes are added as they are accepted. */
class CopperIndex {
  private readonly items: Copper[] = [];
  private readonly cells = new Map<string, number[]>();

  constructor(private readonly cell: number) {}

  add(item: Copper): void {
    const id = this.items.push(item) - 1;
    this.forEachCell(item.layer, bbox(item.shape), (key) => {
      const bucket = this.cells.get(key);
      if (bucket === undefined) this.cells.set(key, [id]);
      else bucket.push(id);
    });
  }

  /** The pieces on the layer whose cells meet the box, in the order in which they were added. */
  near(layer: LayerId, box: BBox): Copper[] {
    const found = new Set<number>();
    this.forEachCell(layer, box, (key) => {
      for (const id of this.cells.get(key) ?? []) found.add(id);
    });
    return [...found].sort((a, b) => a - b).flatMap((id) => this.items[id] ?? []);
  }

  private forEachCell(layer: LayerId, { minX, minY, maxX, maxY }: BBox, visit: (key: string) => void): void {
    const { cell } = this;
    for (let row = Math.floor(minY / cell); row <= Math.floor(maxY / cell); row++) {
      for (let column = Math.floor(minX / cell); column <= Math.floor(maxX / cell); column++) visit(`${layer} ${column} ${row}`);
    }
  }
}

/** Something that is not copper and that wires must keep clear of. */
interface Obstacle {
  readonly shape: Shape;
  readonly box: BBox;
  /** Null for every layer. */
  readonly layer: LayerId | null;
  readonly exemptNet: NetId | null;
  readonly required: (net: NetId) => number;
}

function obstaclesOf({ outline, cutouts, holes, ruleAreas }: Board, rules: Rules): Obstacle[] {
  const obstacle = (shape: Shape, required: (net: NetId) => number, exemptNet: NetId | null = null, layer: LayerId | null = null): Obstacle => ({
    shape,
    box: bbox(shape),
    layer,
    exemptNet,
    required,
  });
  return [
    ...(outline?.enforced ? [obstacle(outline.shape, rules.edgeClearance)] : []),
    ...cutouts.map(({ shape, exemptNet }) => obstacle(shape, rules.edgeClearance, exemptNet)),
    ...holes.map(({ shape, exemptNet }) => obstacle(shape, rules.holeClearance, exemptNet)),
    ...ruleAreas.flatMap(({ shape, layer, blocks, enforced }) => (enforced && blocks === 'wires-and-vias' ? [obstacle(shape, () => 0, null, layer)] : [])),
  ];
}

const inflate = ({ minX, minY, maxX, maxY }: BBox, by: number): BBox => ({ minX: minX - by, minY: minY - by, maxX: maxX + by, maxY: maxY + by });

const overlap = (a: BBox, b: BBox): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

// Lobes.

/** A straight segment of a router wire that runs at a multiple of 45°, as `steps` steps of `step` from `start`. */
interface Host {
  readonly id: number;
  readonly wire: number;
  readonly segment: number;
  readonly start: Point;
  readonly step: Point;
  readonly steps: number;
  /** The length of a step: 1 or √2. */
  readonly scale: number;
  /** In the order in which they were accepted. */
  readonly lobes: Lobe[];
}

/** A detour of a host between two of its steps. `points` run from the step `from` to the step `to`, both included. */
interface Lobe {
  readonly from: number;
  readonly to: number;
  readonly points: readonly Point[];
}

/** The size of a lobe in steps: its chamfer, the width of its top and its height. */
interface LobeSize {
  readonly chamfer: number;
  readonly top: number;
  readonly height: number;
}

/**
 * The points of a lobe that leaves the host at step `from` and rises `height` steps to the side: +1 is to the left of
 * the host. Each corner is cut at 45° by `chamfer`; a lobe `2 * chamfer` high is a trapezoid. Null if a point would
 * not be a valid coordinate.
 */
function lobePoints(host: Host, from: number, { chamfer: c, top, height }: LobeSize, side: 1 | -1): Point[] | null {
  const { start, step } = host;
  const local: (readonly [number, number])[] =
    height === 2 * c
      ? [[from, 0], [from + 2 * c, height], [from + 2 * c + top, height], [from + 4 * c + top, 0]]
      : [
          [from, 0],
          [from + c, c],
          [from + c, height - c],
          [from + 2 * c, height],
          [from + 2 * c + top, height],
          [from + 3 * c + top, height - c],
          [from + 3 * c + top, c],
          [from + 4 * c + top, 0],
        ];
  const points = local.map(([t, s]) => ({ x: start.x + t * step.x - s * side * step.y, y: start.y + t * step.y + s * side * step.x }));
  return points.every(({ x, y }) => Math.abs(x) < MAX_COORD && Math.abs(y) < MAX_COORD) ? points : null;
}

/**
 * The lobe of chamfer up to `chamfer` that adds the most length up to `need`, in steps, and rises at most `cap` steps.
 * Null if even the lowest lobe of the smallest chamfer adds more.
 */
function sizeFor(need: number, chamfer: number, top: number, cap: number): LobeSize | null {
  const c = need < chamfer * LOWEST_GAIN ? Math.floor(need / LOWEST_GAIN) : chamfer;
  if (c < 1) return null;
  const height = Math.min(cap, Math.floor((need + c * CHAMFER_LOSS) / 2));
  return height < 2 * c ? null : { chamfer: c, top, height };
}

/** The highest h in [low, high] for which `legal(h)` holds, by bisection, given that it holds for h up to some bound. */
function tallest(low: number, high: number, legal: (height: number) => boolean): number | null {
  if (!legal(low)) return null;
  if (legal(high)) return high;
  let [lo, hi] = [low, high];
  while (hi - lo > 1) {
    const middle = Math.floor((lo + hi) / 2);
    if (legal(middle)) lo = middle;
    else hi = middle;
  }
  return lo;
}

class Tuner {
  private readonly copper: CopperIndex;
  private readonly obstacles: readonly Obstacle[];
  private readonly barriers: readonly Ring[];
  private readonly reach: number;
  private readonly pairOf = new Map<NetId, ResolvedDiffPair>();
  private readonly hostIds = new Map<string, number>();
  private readonly hosts = new Map<number, Host | null>();

  constructor(
    private readonly board: Board,
    private readonly rules: Rules,
    private readonly routed: Wiring,
  ) {
    for (const pair of rules.diffPairs) {
      this.pairOf.set(pair.positive, pair);
      this.pairOf.set(pair.negative, pair);
    }
    const { defaults, classes } = board;
    this.reach =
      Math.max(
        defaults.clearance,
        defaults.smdSmdClearance ?? 0,
        ...classes.map(({ clearance }) => clearance),
        ...rules.creepageRules.map(({ clearance }) => clearance),
        ...rules.diffPairs.map(({ gap: pairGap }) => pairGap),
      ) +
      GUARD +
      1;
    this.copper = new CopperIndex(Math.max(1000, 16 * this.reach));
    this.obstacles = obstaclesOf(board, rules);
    this.barriers = [board.outline?.enforced ? board.outline.shape : undefined, ...board.cutouts.filter(({ exemptNet }) => exemptNet === null).map(({ shape }) => shape)].flatMap(
      (shape) => (shape?.skeleton.kind === 'region' ? shape.skeleton.rings : []),
    );

    const addWire = ({ net, layer, width, points }: Wire, host: (segment: number) => number): void => {
      points.slice(1).forEach((b, segment) => {
        this.copper.add({ layer, shape: capsule(points[segment] ?? b, b, width / 2), rule: { kind: 'wire', net }, host: host(segment) });
      });
    };
    const addVias = ({ vias }: Wiring): void => {
      for (const { net, at: center, via } of vias) {
        const padstack = board.vias[via];
        const shape = circle(center, (padstack?.diameter ?? 0) / 2);
        for (const layer of padstack?.layers ?? []) this.copper.add({ layer, shape, rule: { kind: 'via', net }, host: -1 });
      }
    };
    for (const { net, smd, copper } of board.pads) {
      for (const { layer, shape } of copper) this.copper.add({ layer, shape, rule: { kind: 'pad', net, smd }, host: -1 });
    }
    for (const wire of board.wiring.wires) addWire(wire, () => -1);
    addVias(board.wiring);
    routed.wires.forEach((wire, index) => {
      addWire(wire, (segment) => {
        const id = this.hostIds.size;
        this.hostIds.set(`${index} ${segment}`, id);
        return id;
      });
    });
    addVias(routed);
  }

  /** The router wiring with every accepted lobe. A wire without lobes is the same object. */
  wiring(): Wiring {
    return { wires: this.routed.wires.map((wire, index) => this.withLobes(wire, index)), vias: this.routed.vias };
  }

  /** The length of the net between the pads, as the verifier measures it now. Null if they are not connected. */
  measure(net: NetId, pins: Pins): number | null {
    return shortestBetween(this.board, this.wiring(), net, pins)?.length ?? null;
  }

  /**
   * The length of the net now as the verifier measures it for a match group: between the pins of its first length rule
   * that names one, where a missing pin is any pad of the net and the length the longest of those paths. Null if one
   * of those paths does not exist.
   */
  verifierLength(net: NetId): number | null {
    const rule = this.rules.lengthRules.find((candidate) => candidate.net === net && (candidate.fromPad !== null || candidate.toPad !== null));
    const { graph, padNodes } = netGraph(this.board, this.wiring(), net);
    const pads = [...padNodes.keys()];
    let longest: number | null = null;
    for (const from of rule === undefined || rule.fromPad === null ? pads : [rule.fromPad]) {
      for (const to of rule === undefined || rule.toPad === null ? pads : [rule.toPad]) {
        if (to === from) continue;
        const start = padNodes.get(from);
        const end = padNodes.get(to);
        const path = start === undefined || end === undefined ? null : graph.shortestPath(start, end);
        if (path === null) return null;
        longest = Math.max(longest ?? 0, path.length);
      }
    }
    return longest;
  }

  /**
   * Adds lobes along the path of the net between the pads until it is `need` units longer, or no legal lobe is left.
   * A lobe rises at most `height` spacings. The path is that of the wiring before tuning, which lobes do not change.
   */
  lengthen(net: NetId, pins: Pins, need: number, height: number): void {
    const path = shortestBetween(this.board, this.routed, net, pins);
    if (path === null) return;
    const width = this.rules.wireWidth(net);
    const probe: ClearanceItem = { kind: 'wire', net };
    const spacing = width + this.rules.required(probe, probe) + GUARD;
    const pair = this.pairOf.get(net);
    const coupling =
      pair === undefined || pair.maxUncoupledLength === null ? null : { pair, bound: Math.max(pair.maxUncoupledLength, this.uncoupled(pair)) };
    let remaining = need;

    for (const stretch of hostStretches(path.stretches)) {
      const host = this.host(stretch.wire, stretch.segment);
      if (host === null || this.routed.wires[host.wire]?.width !== width) continue;
      // In steps: the spacing, the chamfer, the top of a lobe and the gap to the next lobe on the same host.
      const pitch = Math.ceil(spacing / host.scale);
      const chamfer = Math.max(1, Math.round(pitch / 4));
      const top = Math.max(1, pitch - 2 * chamfer);
      const after = Math.max(0, pitch - 2 * chamfer);
      const cap = Math.max(2 * chamfer, Math.floor((height * spacing) / host.scale));
      const last = Math.floor(stretch.to * host.steps + 1e-9);
      let from = Math.ceil(stretch.from * host.steps - 1e-9);
      while (remaining > 0) {
        const size = sizeFor(remaining / host.scale, chamfer, top, cap);
        if (size === null) return;
        const to = from + 4 * size.chamfer + top;
        if (to > last) break;
        const taken = host.lobes.find((lobe) => from < lobe.to + after && lobe.from < to + after);
        if (taken !== undefined) {
          from = Math.max(from + 1, taken.to + after);
          continue;
        }
        const lobe = this.bestLobe(net, host, from, size, coupling);
        if (lobe === null) {
          from += Math.max(1, Math.floor(pitch / 4));
          continue;
        }
        this.accept(net, host, lobe);
        remaining -= pathLength(lobe.points) - (lobe.to - lobe.from) * host.scale;
        from = lobe.to + after;
      }
    }
  }

  /** The uncoupled length of the pair now: that of the net with more wire away from its partner. */
  private uncoupled({ positive, negative, gap: pairGap }: ResolvedDiffPair): number {
    const wires = [...this.board.wiring.wires, ...this.wiring().wires];
    const of = (net: NetId): Wire[] => wires.filter((wire) => wire.net === net);
    return Math.max(uncoupledLength(of(positive), of(negative), pairGap), uncoupledLength(of(negative), of(positive), pairGap));
  }

  /** The legal lobe at the step that rises highest up to `size.height`, to either side; the left one of two as high. */
  private bestLobe(
    net: NetId,
    host: Host,
    from: number,
    size: LobeSize,
    coupling: { readonly pair: ResolvedDiffPair; readonly bound: number } | null,
  ): Lobe | null {
    let best: Lobe | null = null;
    let bestHeight = -1;
    for (const side of [1, -1] as const) {
      const lobeOf = (height: number): Lobe | null => {
        const points = lobePoints(host, from, { ...size, height }, side);
        return points === null ? null : { from, to: from + 4 * size.chamfer + size.top, points };
      };
      const legal = (height: number): boolean => {
        const lobe = lobeOf(height);
        return lobe !== null && this.isLegal(net, host, lobe) && (coupling === null || this.keepsCoupling(host, lobe, coupling));
      };
      const height = tallest(2 * size.chamfer, size.height, legal);
      if (height !== null && height > bestHeight) {
        best = lobeOf(height);
        bestHeight = height;
      }
    }
    return best;
  }

  /** Whether the pair stays within its bound on the uncoupled length with the lobe. */
  private keepsCoupling(host: Host, lobe: Lobe, { pair, bound }: { readonly pair: ResolvedDiffPair; readonly bound: number }): boolean {
    host.lobes.push(lobe);
    try {
      return atLeast(bound, this.uncoupled(pair));
    } finally {
      host.lobes.pop();
    }
  }

  /**
   * Whether the lobe keeps clear of everything but its host: the rules plus the guard band to other copper and to the
   * obstacles, and the clearance of its own net to the other copper of that net, also over the stretch of the host
   * that it replaces, so that it neither joins nor cuts off anything. Where the host itself is closer to something than
   * the rule plus the guard band, the lobe may come as close as the host, but never closer than the rule: a lobe leaves
   * its host at the host's own distance.
   */
  private isLegal(net: NetId, host: Host, { points }: Lobe): boolean {
    const wire = this.routed.wires[host.wire];
    const first = points[0];
    const end = points.at(-1);
    const hostEnd = wire?.points[host.segment + 1];
    if (wire === undefined || first === undefined || end === undefined || hostEnd === undefined) return false;
    const { layer, width } = wire;
    const radius = width / 2;
    const hostShape = capsule(host.start, hostEnd, radius);
    /** The distance to keep from a shape under a rule. */
    const bound = (required: number, other: Shape): number => {
      const guarded = required + GUARD;
      const hostGap = gap(hostShape, other);
      return atLeast(hostGap, guarded) ? guarded : Math.max(required, hostGap);
    };
    const probe: ClearanceItem = { kind: 'wire', net };
    const partner = this.pairOf.get(net);
    const partnerNet = partner === undefined ? null : partner.positive === net ? partner.negative : partner.positive;

    /** Whether the shape keeps clear of the copper near it: of its own net only, or of all. */
    const clearOfCopper = (shape: Shape, ownOnly: boolean): boolean =>
      this.copper.near(layer, inflate(bbox(shape), this.reach)).every((item) => {
        if (item.host === host.id || (ownOnly && item.rule.net !== net)) return true;
        let required = this.rules.required(probe, item.rule);
        if (item.rule.kind === 'wire' && partner !== undefined && item.rule.net === partnerNet) required = Math.max(required, partner.gap);
        const between = gap(shape, item.shape);
        if (!atLeast(between, bound(required, item.shape))) return false;
        if (item.rule.net === net) return true;
        const creepage = this.rules.creepageRequired(probe, item.rule, layer);
        if (creepage === 0) return true;
        const keep = bound(creepage, item.shape);
        return atLeast(between, keep) || atLeast(surfaceDistance(shape, item.shape, this.barriers, keep), keep);
      });
    const clearOfObstacles = (shape: Shape): boolean => {
      const box = bbox(shape);
      return this.obstacles.every((obstacle) => {
        if ((obstacle.layer !== null && obstacle.layer !== layer) || obstacle.exemptNet === net) return true;
        const required = obstacle.required(net);
        return !overlap(inflate(box, required + GUARD + 1), obstacle.box) || atLeast(gap(shape, obstacle.shape), bound(required, obstacle.shape));
      });
    };

    const pieces = points.slice(1).map((b, index) => capsule(points[index] ?? b, b, radius));
    return (
      pieces.every((shape) => clearOfObstacles(shape) && clearOfCopper(shape, false)) && clearOfCopper(capsule(first, end, radius), true)
    );
  }

  private accept(net: NetId, host: Host, lobe: Lobe): void {
    host.lobes.push(lobe);
    const wire = this.routed.wires[host.wire];
    if (wire === undefined) return;
    const { points } = lobe;
    points.slice(1).forEach((b, index) => {
      this.copper.add({ layer: wire.layer, shape: capsule(points[index] ?? b, b, wire.width / 2), rule: { kind: 'wire', net }, host: host.id });
    });
  }

  /** The segment of a router wire as a host, or null if it does not run at a multiple of 45°. */
  private host(wire: number, segment: number): Host | null {
    const id = this.hostIds.get(`${wire} ${segment}`);
    if (id === undefined) return null;
    if (this.hosts.has(id)) return this.hosts.get(id) ?? null;
    const points = this.routed.wires[wire]?.points ?? [];
    const a = points[segment];
    const b = points[segment + 1];
    let host: Host | null = null;
    if (a !== undefined && b !== undefined) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      if (steps > 0 && (dx === 0 || dy === 0 || Math.abs(dx) === Math.abs(dy))) {
        const step = { x: Math.sign(dx), y: Math.sign(dy) };
        host = { id, wire, segment, start: a, step, steps, scale: dx === 0 || dy === 0 ? 1 : Math.SQRT2, lobes: [] };
      }
    }
    this.hosts.set(id, host);
    return host;
  }

  private withLobes(wire: Wire, index: number): Wire {
    const segments = wire.points.slice(1).map((_, segment) => {
      const id = this.hostIds.get(`${index} ${segment}`);
      return id === undefined ? [] : (this.hosts.get(id)?.lobes ?? []);
    });
    if (segments.every((lobes) => lobes.length === 0)) return wire;
    const points: Point[] = [];
    const push = (point: Point): void => {
      const previous = points.at(-1);
      if (previous === undefined || previous.x !== point.x || previous.y !== point.y) points.push(point);
    };
    wire.points.forEach((point, segment) => {
      push(point);
      for (const lobe of [...(segments[segment] ?? [])].sort((x, y) => x.from - y.from)) lobe.points.forEach(push);
    });
    return { ...wire, points };
  }
}

/** The stretches of the path merged by segment, in the order of the path. */
function hostStretches(stretches: readonly Stretch[]): Stretch[] {
  const merged: Stretch[] = [];
  for (const stretch of stretches) {
    const last = merged.at(-1);
    if (last !== undefined && last.wire === stretch.wire && last.segment === stretch.segment) {
      merged[merged.length - 1] = { ...last, from: Math.min(last.from, stretch.from, stretch.to), to: Math.max(last.to, stretch.from, stretch.to) };
    } else {
      merged.push({ ...stretch, from: Math.min(stretch.from, stretch.to), to: Math.max(stretch.from, stretch.to) });
    }
  }
  return merged;
}
