import { surfaceDistance } from '../geom/creepage.js';
import { gap, skeletonDistance } from '../geom/distance.js';
import { buildGridIndex } from '../geom/grid-index.js';
import { type Point, sqDist } from '../geom/point.js';
import { type BBox, type Shape, type Skeleton, bbox, capsule, circle } from '../geom/shapes.js';
import { EPS, atLeast, roundHalfEven } from '../geom/units.js';
import type { Board, ItemOrigin, LayerId, NetId, Wiring } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';
import type { ItemRef, Violation, ViolationKind } from './report.js';

/** A pad, wire or via. Planes are not among them, because a plane does not obstruct other nets. */
export interface CopperItem {
  readonly ref: ItemRef;
  readonly rule: ClearanceItem;
  readonly copper: readonly { readonly layer: LayerId; readonly shape: Shape }[];
}

/** The pads and the input wiring in board order, then the routed wiring. A via is on the layers of its padstack. */
export function copperItems(board: Board, routed: Wiring): CopperItem[] {
  return [
    ...board.pads.map(({ net, smd, copper }, index): CopperItem => ({
      ref: { kind: 'pad', index, origin: 'board', net },
      rule: { kind: 'pad', net, smd },
      copper,
    })),
    ...wiringItems(board, board.wiring, 'input'),
    ...wiringItems(board, routed, 'router'),
  ];
}

function wiringItems({ vias: padstacks }: Board, { wires, vias }: Wiring, origin: ItemOrigin): CopperItem[] {
  const item = (kind: 'wire' | 'via', index: number, net: NetId | null, copper: CopperItem['copper']): CopperItem => ({
    ref: { kind, index, origin, net },
    rule: { kind, net },
    copper,
  });
  return [
    ...wires.map(({ net, layer, width, points }, index) => {
      const segments = points.slice(1).map((to, segment) => capsule(points[segment] ?? to, to, width / 2));
      return item('wire', index, net, segments.map((shape) => ({ layer, shape })));
    }),
    ...vias.map(({ net, at, via }, index) => {
      const padstack = padstacks[via];
      const shape = circle(at, (padstack?.diameter ?? 0) / 2);
      return item('via', index, net, (padstack?.layers ?? []).map((layer) => ({ layer, shape })));
    }),
  ];
}

/** One shape of the copper of `items[item]`. */
export interface Piece {
  readonly item: number;
  readonly shape: Shape;
}

/** The pieces on `layer` whose bounding box is within `distance` of `box`, in the order of the items. */
export type CopperIndex = (layer: LayerId, box: BBox, distance: number) => Piece[];

export function indexCopper(items: readonly CopperItem[]): CopperIndex {
  const piecesOf = new Map<LayerId, Piece[]>();
  items.forEach(({ copper }, item) => {
    for (const { layer, shape } of copper) {
      const pieces = piecesOf.get(layer);
      if (pieces === undefined) piecesOf.set(layer, [{ item, shape }]);
      else pieces.push({ item, shape });
    }
  });
  const layers = new Map(
    [...piecesOf].map(([layer, pieces]) => {
      const boxes = pieces.map(({ shape }) => bbox(shape));
      return [layer, { pieces, grid: buildGridIndex(boxes, cellSizeFor(boxes)) }];
    }),
  );
  return (layer, box, distance) => {
    const found = layers.get(layer);
    if (found === undefined) return [];
    const hits: number[] = [];
    found.grid.query(inflate(box, distance + EPS), (piece) => hits.push(piece));
    // The order of the grid depends on all boxes, and so on the routed wiring.
    return hits.sort((a, b) => a - b).flatMap((piece) => found.pieces[piece] ?? []);
  };
}

/** A cell size that gives about one cell per box, and about three if all boxes are in a line. */
function cellSizeFor(boxes: readonly BBox[]): number {
  const extent = (low: (box: BBox) => number, high: (box: BBox) => number): number =>
    boxes.reduce((max, box) => Math.max(max, high(box)), -Infinity) - boxes.reduce((min, box) => Math.min(min, low(box)), Infinity);
  const width = extent(({ minX }) => minX, ({ maxX }) => maxX);
  const height = extent(({ minY }) => minY, ({ maxY }) => maxY);
  return Math.max(1, Math.sqrt((width * height) / boxes.length), width / boxes.length, height / boxes.length);
}

const inflate = ({ minX, minY, maxX, maxY }: BBox, by: number): BBox => ({ minX: minX - by, minY: minY - by, maxX: maxX + by, maxY: maxY + by });

const overlap = (a: BBox, b: BBox): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

/** Where two items come closest. */
interface Approach {
  readonly gap: number;
  readonly required: number;
  readonly layer: LayerId;
  readonly a: Shape;
  readonly b: Shape;
}

/** How far apart two pieces of copper are, and the rule that they are below. */
export interface Shortfall {
  readonly kind: ViolationKind;
  readonly gap: number;
  readonly required: number;
}

/**
 * Every pair of items of different nets whose pieces `measure` finds below a rule: one violation per pair and shared
 * layer, where the gap is smallest. Two items without a net count as one net. `measure` sees each pair of pieces whose
 * bounding boxes are within `reach`, once, with the item of the lower index first.
 */
export function closestShortfalls(
  items: readonly CopperItem[],
  copper: CopperIndex,
  reach: number,
  measure: (item: CopperItem, other: CopperItem, layer: LayerId, a: Shape, b: Shape) => Shortfall | undefined,
): Violation[] {
  return items.flatMap((item, index) => {
    const closest = new Map<string, Approach & Shortfall & { readonly other: ItemRef }>();
    for (const { layer, shape } of item.copper) {
      for (const piece of copper(layer, bbox(shape), reach)) {
        const other = items[piece.item];
        if (other === undefined || piece.item <= index || other.ref.net === item.ref.net) continue;
        const found = measure(item, other, layer, shape, piece.shape);
        if (found === undefined) continue;
        const key = `${layer} ${piece.item}`;
        if (found.gap < (closest.get(key)?.gap ?? Infinity)) closest.set(key, { ...found, layer, a: shape, b: piece.shape, other: other.ref });
      }
    }
    return [...closest.values()].map(({ kind, gap: smallest, required, layer, a, b, other }): Violation => ({
      kind,
      layer,
      at: nearestPoint(a.skeleton, b.skeleton),
      a: item.ref,
      b: other,
      gap: smallest,
      required,
    }));
  });
}

/**
 * Every pair of items of different nets that is closer than the rule: one violation per pair and shared layer,
 * where the gap is smallest. Two items without a net count as one net. A gap of zero is a short, also if the
 * rule is zero.
 */
export function clearanceViolations(board: Board, items: readonly CopperItem[], copper: CopperIndex, rules: Rules): Violation[] {
  const { defaults, classes } = board;
  const reach = Math.max(defaults.clearance, defaults.smdSmdClearance ?? 0, ...classes.map(({ clearance }) => clearance));
  return closestShortfalls(items, copper, reach, (item, other, _, a, b) => {
    const required = rules.required(item.rule, other.rule);
    const distance = gap(a, b);
    if (!isShort(distance) && atLeast(distance, required)) return undefined;
    return { kind: isShort(distance) ? 'short' : 'clearance', gap: distance, required };
  });
}

/**
 * Every pair of items under a creepage rule whose path over the surface, around the outline and the cutouts, is
 * shorter than the rule: one violation per pair and layer, with that path as its gap. A short is not one, as it is
 * reported as such. A cutout that is the slot of a pad is copper, not a barrier, and neither is an outline that is
 * not enforced. Nothing to do without a rule.
 */
export function creepageViolations(board: Board, items: readonly CopperItem[], copper: CopperIndex, rules: Rules): Violation[] {
  if (rules.creepageRules.length === 0) return [];
  const reach = Math.max(...rules.creepageRules.map(({ clearance }) => clearance));
  const barriers = [
    board.outline?.enforced ? board.outline.shape : undefined,
    ...board.cutouts.filter(({ exemptNet }) => exemptNet === null).map(({ shape }) => shape),
  ].flatMap((shape) => (shape?.skeleton.kind === 'region' ? shape.skeleton.rings : []));
  return closestShortfalls(items, copper, reach, (item, other, layer, a, b) => {
    const required = rules.creepageRequired(item.rule, other.rule, layer);
    if (required === 0) return undefined;
    const distance = gap(a, b);
    if (isShort(distance) || atLeast(distance, required)) return undefined;
    const surface = surfaceDistance(a, b, barriers, required);
    return atLeast(surface, required) ? undefined : { kind: 'creepage', gap: surface, required };
  });
}

export const isShort = (distance: number): boolean => atLeast(0, distance);

/** Something that is not copper and that wires and vias must keep clear of. */
interface Obstacle {
  readonly violation: 'edge' | 'hole' | 'rule-area';
  readonly ref: ItemRef;
  readonly shape: Shape;
  readonly box: BBox;
  /** Null for every layer. */
  readonly layer: LayerId | null;
  readonly exemptNet: NetId | null;
  readonly viasOnly: boolean;
  readonly required: (net: NetId | null) => number;
}

function obstaclesOf({ outline, cutouts, holes, ruleAreas }: Board, rules: Rules): Obstacle[] {
  const obstacle = (
    kind: 'outline' | 'cutout' | 'hole' | 'rule-area',
    index: number,
    shape: Shape,
    rest: Pick<Obstacle, 'violation' | 'required'> & Partial<Pick<Obstacle, 'layer' | 'exemptNet' | 'viasOnly'>>,
  ): Obstacle => ({
    ref: { kind, index, origin: 'board', net: null },
    shape,
    box: bbox(shape),
    layer: null,
    exemptNet: null,
    viasOnly: false,
    ...rest,
  });
  const edge = { violation: 'edge', required: rules.edgeClearance } as const;
  return [
    ...(outline?.enforced ? [obstacle('outline', 0, outline.shape, edge)] : []),
    ...cutouts.map(({ shape, exemptNet }, index) => obstacle('cutout', index, shape, { ...edge, exemptNet })),
    ...holes.map(({ shape, exemptNet }, index) => obstacle('hole', index, shape, { violation: 'hole', required: rules.holeClearance, exemptNet })),
    ...ruleAreas.flatMap(({ shape, layer, blocks, enforced }, index) =>
      enforced ? [obstacle('rule-area', index, shape, { violation: 'rule-area', required: () => 0, layer, viasOnly: blocks === 'vias' })] : [],
    ),
  ];
}

/**
 * Every wire or via that is too close to the outline, a cutout or a hole, or that overlaps a rule area: one
 * violation per pair, where the gap is smallest. The layer is null for a via at an obstacle on every layer.
 */
export function obstacleViolations(board: Board, items: readonly CopperItem[], rules: Rules): Violation[] {
  const obstacles = obstaclesOf(board, rules);
  return items.flatMap(({ ref, copper }) => {
    if (ref.kind === 'pad') return [];
    const pieces = copper.map(({ layer, shape }) => ({ layer, shape, box: bbox(shape) }));
    return obstacles.flatMap((obstacle): Violation[] => {
      if (obstacle.viasOnly && ref.kind !== 'via') return [];
      if (obstacle.exemptNet !== null && obstacle.exemptNet === ref.net) return [];
      const required = obstacle.required(ref.net);
      let closest: Approach | undefined;
      for (const { layer, shape, box } of pieces) {
        if (obstacle.layer !== null && obstacle.layer !== layer) continue;
        if (!overlap(inflate(box, required), obstacle.box)) continue;
        const distance = gap(shape, obstacle.shape);
        if (distance < (closest?.gap ?? Infinity)) closest = { gap: distance, required, layer, a: shape, b: obstacle.shape };
      }
      if (closest === undefined || atLeast(closest.gap, required)) return [];
      return [
        {
          kind: obstacle.violation,
          layer: ref.kind === 'via' ? obstacle.layer : closest.layer,
          at: nearestPoint(closest.a.skeleton, closest.b.skeleton),
          a: ref,
          b: obstacle.ref,
          gap: closest.gap,
          required,
        },
      ];
    });
  });
}

type Segment = Extract<Skeleton, { kind: 'segment' }>;

/**
 * The point of `a` that is nearest to `b`, within a unit. If only `a` is a region, the point is on `b`. Where the
 * skeletons overlap it is any common point.
 */
function nearestPoint(a: Skeleton, b: Skeleton): Point {
  if (a.kind === 'point') return a.at;
  if (a.kind === 'segment') return nearestOnSegment(a, b);
  if (b.kind !== 'region') return nearestPoint(b, a);
  const edges = a.rings.flatMap(({ points }) => points.map((to, index): Segment => ({ kind: 'segment', a: points.at(index - 1) ?? to, b: to })));
  const nearest = edges.reduce((best, edge) => (skeletonDistance(edge, b) < skeletonDistance(best, b) ? edge : best));
  return nearestOnSegment(nearest, b);
}

/** Halves the segment and keeps the half that is nearer, until it is shorter than a unit. */
function nearestOnSegment(segment: Segment, b: Skeleton): Point {
  let { a: from, b: to } = segment;
  while (sqDist(from, to) > 1) {
    const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const first = skeletonDistance({ kind: 'segment', a: from, b: middle }, b);
    if (first <= skeletonDistance({ kind: 'segment', a: middle, b: to }, b)) to = middle;
    else from = middle;
  }
  return { x: roundHalfEven((from.x + to.x) / 2), y: roundHalfEven((from.y + to.y) / 2) };
}
