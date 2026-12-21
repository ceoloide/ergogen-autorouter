import { gap, intersects } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type BBox, bbox, circle } from '../geom/shapes.js';
import { atLeast } from '../geom/units.js';
import { type Board, type LayerId, type NetId, type PadCopper, type Via, type Wire, type Wiring, canLandIn } from '../model/board.js';
import type { Rules } from '../model/rules.js';
import type { CopperIndex, CopperItem } from './clearance.js';
import type { ItemRef, Violation } from './report.js';

/**
 * The rules for the copper that a router adds: width, via padstack, layer, unit grid and anchored ends.
 * `items` is what `copper` indexes. An item without a net has no copper to end in, and no width or padstack.
 */
export function structureViolations(board: Board, routed: Wiring, items: readonly CopperItem[], copper: CopperIndex, rules: Rules): Violation[] {
  const crowded = crowdedLandings(board, rules);
  /**
   * Whether p is inside copper of the net on the layer: a pad, or anything but the item `self` if it is given. In a pad,
   * it must be where a wire may end: in its landing too, unless that is crowded.
   */
  const inCopper = (p: Point, net: NetId, layer: LayerId, self?: ItemRef): boolean =>
    copper(layer, { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y }, 0).some(({ item, shape }) => {
      const ref = items[item]?.ref;
      if (ref === undefined || ref.net !== net) return false;
      const eligible = self === undefined ? ref.kind === 'pad' : !(ref.kind === self.kind && ref.index === self.index && ref.origin === self.origin);
      const piece = ref.kind === 'pad' ? board.pads[ref.index]?.copper.find((own) => own.shape === shape) : undefined;
      return eligible && canLandIn(piece === undefined || crowded.has(piece) ? { shape } : piece, p);
    });
  /** Whether the end of a wire or the centre of a via is in copper of the net. A plane only has to be within `planeReach` of it. */
  const anchored = (p: Point, self: ItemRef, layers: readonly LayerId[], planeReach: number): boolean => {
    const { net } = self;
    const inPlane = (layer: LayerId): boolean =>
      board.planes.some((plane) => plane.net === net && plane.layer === layer && intersects(plane.shape, circle(p, planeReach)));
    return net !== null && layers.some((layer) => inCopper(p, net, layer, self) || inPlane(layer));
  };

  const wireViolations = (wire: Wire, index: number): Violation[] => {
    const { net, layer, points } = wire;
    const a: ItemRef = { kind: 'wire', index, origin: 'router', net };
    const start = points[0];
    const end = points.at(-1);
    if (start === undefined || end === undefined) return [];
    const badWidth = net === null ? undefined : badWidthAt(wire, net);
    const offGrid = points.find((point) => !onGrid(point));
    return [
      ...(badWidth === undefined ? [] : [{ kind: 'width', layer, at: badWidth, a } as const]),
      ...(board.layers[layer]?.routable === true ? [] : [{ kind: 'layer', layer, at: start, a } as const]),
      ...(offGrid === undefined ? [] : [{ kind: 'off-grid', layer, at: offGrid, a } as const]),
      ...[start, end].filter((point) => !anchored(point, a, [layer], 0)).map((at) => ({ kind: 'dangling', layer, at, a }) as const),
    ];
  };

  /** The start of the first segment whose width is not allowed. */
  const badWidthAt = ({ layer, width, points }: Wire, net: NetId): Point | undefined => {
    if (width === rules.wireWidth(net)) return undefined;
    const mayNeck = width < rules.wireWidth(net) && width >= rules.minNeckWidth(net);
    return points.slice(0, -1).find((from, segment) => {
      const to = points[segment + 1] ?? from;
      return !(mayNeck && (inCopper(from, net, layer) || inCopper(to, net, layer)));
    });
  };

  /** A via of a net must be one that its class allows, and is anchored on the layers of its padstack only. */
  const viaViolations = ({ net, at, via }: Via, index: number): Violation[] => {
    const a: ItemRef = { kind: 'via', index, origin: 'router', net };
    const violation = (kind: Violation['kind']): Violation => ({ kind, layer: null, at, a });
    const padstack = board.vias[via];
    return [
      ...(net === null || board.classes[board.nets[net]?.classId ?? -1]?.vias.includes(via) === true ? [] : [violation('via-padstack')]),
      ...(onGrid(at) ? [] : [violation('off-grid')]),
      ...(anchored(at, a, padstack?.layers ?? [], (padstack?.diameter ?? 0) / 2) ? [] : [violation('dangling')]),
    ];
  };

  return [...routed.wires.flatMap(wireViolations), ...routed.vias.flatMap(viaViolations)];
}

const onGrid = ({ x, y }: Point): boolean => Number.isInteger(x) && Number.isInteger(y);

/**
 * The pieces of pad copper whose landing is crowded: a pad of another net that the piece already conflicts with comes
 * closer to it than the clearance of a wire to that pad and half the narrowest wire of the net. The shapes are then
 * larger than the copper, and a wire may end anywhere in the shape of the piece, as the router allows.
 */
function crowdedLandings(board: Board, rules: Rules): ReadonlySet<PadCopper> {
  const crowded = new Set<PadCopper>();
  for (const { net, smd, copper } of board.pads) {
    if (net === null) continue;
    const narrowest = Math.min(rules.minNeckWidth(net), rules.wireWidth(net));
    for (const own of copper) {
      const { layer, shape, landing } = own;
      if (landing === undefined) continue;
      const box = bbox(shape);
      const isCrowded = board.pads.some(
        (other) =>
          other.net !== net &&
          other.copper.some((piece) => {
            if (piece.layer !== layer) return false;
            const conflicts = rules.required({ kind: 'pad', net, smd }, { kind: 'pad', net: other.net, smd: other.smd });
            const wireEnd = rules.required({ kind: 'wire', net }, { kind: 'pad', net: other.net, smd: other.smd }) + narrowest / 2;
            return (
              isNear(box, bbox(piece.shape), conflicts) && !atLeast(gap(shape, piece.shape), conflicts) && !atLeast(gap(landing, piece.shape), wireEnd)
            );
          }),
      );
      if (isCrowded) crowded.add(own);
    }
  }
  return crowded;
}

const isNear = (a: BBox, b: BBox, distance: number): boolean =>
  a.minX - distance <= b.maxX && b.minX - distance <= a.maxX && a.minY - distance <= b.maxY && b.minY - distance <= a.maxY;

/**
 * One violation if `echoed`, the protected items of an SES, are not the wiring of the board in some order.
 * `a` is the first item of the board that is missing; without one, or else as `b`, the first item that was
 * added: its origin is `router` and its index is into `echoed`.
 */
export function inputViolation(board: Board, echoed: Wiring): Violation | undefined {
  const own = keyed(board.wiring, 'input');
  const other = keyed(echoed, 'router');
  const missing = firstExtra(own, other);
  const added = firstExtra(other, own);
  const first = missing ?? added;
  if (first === undefined) return undefined;
  const { layer, at, ref: a } = first;
  return { kind: 'input-changed', layer, at, a, ...(missing && added ? { b: added.ref } : {}) };
}

interface Keyed {
  readonly key: string;
  readonly layer: LayerId | null;
  readonly at: Point;
  readonly ref: ItemRef;
}

function keyed({ wires, vias }: Wiring, origin: ItemRef['origin']): Keyed[] {
  return [
    ...wires.map(({ net, layer, width, points }, index): Keyed => ({
      key: JSON.stringify([net, layer, width, points.map(({ x, y }) => [x, y])]),
      layer,
      at: points[0] ?? { x: 0, y: 0 },
      ref: { kind: 'wire', index, origin, net },
    })),
    ...vias.map(({ net, at, via }, index): Keyed => ({
      key: JSON.stringify([net, at.x, at.y, via]),
      layer: null,
      at,
      ref: { kind: 'via', index, origin, net },
    })),
  ];
}

/** The first item that occurs more often in `items` than in `others`, counted up to that item. */
function firstExtra(items: readonly Keyed[], others: readonly Keyed[]): Keyed | undefined {
  const left = new Map<string, number>();
  for (const { key } of others) left.set(key, (left.get(key) ?? 0) + 1);
  return items.find(({ key }) => {
    const count = left.get(key) ?? 0;
    left.set(key, count - 1);
    return count <= 0;
  });
}
