import { pointSkeletonDistance } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type Ring, type Shape, type Skeleton, capsule, circle } from '../geom/shapes.js';
import { EPS, GUARD } from '../geom/units.js';
import type { Board, LayerId, NetId } from '../model/board.js';
import type { ClearanceItem, Rules } from '../model/rules.js';
import { type Lattice, firstNode, lastNode, rho } from './lattice.js';
import type { Profiles } from './profiles.js';

/** The owner of a node that every net may use. */
export const FREE = 0;
/** The owner of a node that no net may use. Any other owner is the id of the only net that may, plus 1. */
export const BLOCKED = -1;

/** Where the fixed items of the board allow the centre of a wire or via, by profile and node. */
export interface StaticMaps {
  readonly lattice: Lattice;
  /** Throws `RangeError` for a profile, layer slot or column that does not exist. */
  wireOwner(wireProfile: number, layerSlot: number, column: number): number;
  /** One owner for all copper layers together. Throws `RangeError` for a profile or column that does not exist. */
  viaOwner(viaProfile: number, column: number): number;
}

/** A fixed item, or the part of it on one layer. */
interface Item {
  readonly shape: Shape;
  /** Null for every layer. */
  readonly layer: LayerId | null;
  /** The owner of a node that only this item keeps others away from. */
  readonly owner: number;
  /** `via` for the part of an input via on one of its layers. */
  readonly kind: 'pad' | 'via' | 'via-keepout' | 'other';
  /** The clearance that the wire or via of a net must keep. */
  readonly required: (probe: Probe) => number;
}

interface Probe {
  readonly kind: 'wire' | 'via';
  readonly net: NetId;
}

const ownerOf = (net: NetId | null): number => (net === null ? BLOCKED : net + 1);

/** Planes are not among the items, because a plane does not obstruct other nets. */
export function itemsOf({ pads, wiring, vias, outline, cutouts, holes, ruleAreas }: Board, rules: Rules): Item[] {
  const copper = (rule: ClearanceItem, layer: LayerId | null, shape: Shape): Item => ({
    shape,
    layer,
    owner: ownerOf(rule.net),
    kind: rule.kind === 'pad' || rule.kind === 'via' ? rule.kind : 'other',
    required: (probe) => rules.required(probe, rule),
  });
  const opening = (shape: Shape, exemptNet: NetId | null, required: (net: NetId) => number): Item => ({
    shape,
    layer: null,
    owner: ownerOf(exemptNet),
    kind: 'other',
    required: ({ net }) => required(net),
  });
  return [
    ...pads.flatMap(({ net, smd, copper: pieces }) => pieces.map(({ layer, shape }) => copper({ kind: 'pad', net, smd }, layer, shape))),
    ...wiring.wires.flatMap(({ net, layer, width, points }) =>
      points.slice(1).map((to, index) => copper({ kind: 'wire', net }, layer, capsule(points[index] ?? to, to, width / 2))),
    ),
    ...wiring.vias.flatMap(({ net, at, via }) => {
      const shape = circle(at, (vias[via]?.diameter ?? 0) / 2);
      return (vias[via]?.layers ?? []).map((layer) => copper({ kind: 'via', net }, layer, shape));
    }),
    ...(outline?.enforced ? [opening(outline.shape, null, rules.edgeClearance)] : []),
    ...cutouts.map(({ shape, exemptNet }) => opening(shape, exemptNet, rules.edgeClearance)),
    ...holes.map(({ shape, exemptNet }) => opening(shape, exemptNet, rules.holeClearance)),
    ...ruleAreas
      .filter(({ enforced }) => enforced)
      .map(({ shape, layer, blocks }): Item => ({ shape, layer, owner: BLOCKED, kind: blocks === 'vias' ? 'via-keepout' : 'other', required: () => 0 })),
  ];
}

/** The owners of one map, by column. */
type Owners = Int16Array | Int32Array;

/** Evaluates the legality rule of ARCHITECTURE section 3.4 for every profile at every node. */
export function buildStaticMaps(board: Board, rules: Rules, profiles: Profiles, lattice: Lattice): StaticMaps {
  const items = itemsOf(board, rules);
  // The largest owner is the number of nets.
  const OwnerArray = board.nets.length < 2 ** 15 ? Int16Array : Int32Array;
  const emptyMap = (): Owners => new OwnerArray(lattice.nx * lattice.ny);
  /** Any net of a profile stands for all of them, because the rules depend on the class only. */
  const netWith = (hasProfile: (net: NetId) => boolean, profile: number): NetId => {
    const net = board.nets.find(({ id }) => hasProfile(id));
    if (net === undefined) throw new RangeError(`no net has profile ${profile}`);
    return net.id;
  };
  /** A node is legal at this distance from the skeleton of the item. */
  const keepAway = ({ shape, required }: Item, probe: Probe, radius: number): number =>
    rho(radius + shape.radius + required(probe) + GUARD, lattice.pitch) - EPS;

  const wire = profiles.wire.map(({ id, width }) => {
    const probe: Probe = { kind: 'wire', net: netWith((net) => profiles.wireOf(net) === id, id) };
    return lattice.layers.map((slotLayer) => {
      const owners = emptyMap();
      for (const item of items) {
        if (item.kind === 'via-keepout' || (item.layer !== null && item.layer !== slotLayer)) continue;
        claim(owners, lattice, item.shape.skeleton, keepAway(item, probe, width / 2), item.owner);
      }
      return owners;
    });
  });
  const via = profiles.via.map(({ id, diameter, layers }) => {
    const probe: Probe = { kind: 'via', net: netWith((net) => profiles.viasOf(net).includes(id), id) };
    const owners = emptyMap();
    for (const item of items) {
      // Only what is on a layer of the via is in its way, and an input via anywhere at all if vias may not stack.
      const isInWay = item.layer === null || layers.includes(item.layer) || (item.kind === 'via' && !rules.allowStackedVias);
      if (!isInWay) continue;
      const { skeleton, radius } = item.shape;
      claim(owners, lattice, skeleton, keepAway(item, probe, diameter / 2), item.owner);
      // No via on a pad, not even on one of its own net.
      if (item.kind === 'pad') claim(owners, lattice, skeleton, diameter / 2 + radius + EPS, BLOCKED);
    }
    return owners;
  });

  return {
    lattice,
    wireOwner: (wireProfile, layerSlot, column) => ownerAt(wire[wireProfile]?.[layerSlot], column),
    viaOwner: (viaProfile, column) => ownerAt(via[viaProfile], column),
  };
}

function ownerAt(owners: Owners | undefined, column: number): number {
  const owner = owners?.[column];
  if (owner === undefined) throw new RangeError(`there is no such map, or it has no column ${column}`);
  return owner;
}

/** Whether the centre line of a wire of the net may pass the node. */
export function wireLegal(maps: StaticMaps, net: NetId, wireProfile: number, layerSlot: number, column: number): boolean {
  return mayPass(net, maps.wireOwner(wireProfile, layerSlot, column));
}

/** Whether a via of the net may be at the column. The wires that meet it there need `wireLegal` as well. */
export function viaLegal(maps: StaticMaps, net: NetId, viaProfile: number, column: number): boolean {
  return mayPass(net, maps.viaOwner(viaProfile, column));
}

const mayPass = (net: NetId, owner: number): boolean => owner === FREE || owner === net + 1;

/**
 * Reserves the nodes nearer than `reach` to the skeleton for `owner`. A node that is reserved for another owner
 * already becomes blocked, so the order of the claims does not matter. `reach` must be positive.
 */
function claim(owners: Owners, lattice: Lattice, skeleton: Skeleton, reach: number, owner: number): void {
  const { pitch, ix0, iy0, nx } = lattice;

  /** Claims the nodes of row `iy` from x = `from` to x = `to`, or those of them nearer than `reach` to `near`. */
  const claimRow = (iy: number, from: number, to: number, near?: Skeleton): void => {
    const last = Math.min(ix0 + nx - 1, lastNode(to, pitch));
    for (let ix = Math.max(ix0, firstNode(from, pitch)); ix <= last; ix++) {
      const column = (iy - iy0) * nx + (ix - ix0);
      const current = owners[column];
      if (current === BLOCKED || current === owner) continue;
      if (near !== undefined && pointSkeletonDistance({ x: ix * pitch, y: iy * pitch }, near) >= reach) continue;
      owners[column] = current === FREE ? owner : BLOCKED;
    }
  };

  /** Claims around the segment ab, which may be a single point. */
  const claimAround = (a: Point, b: Point): void => {
    const segment: Skeleton = { kind: 'segment', a, b };
    const [low, high] = a.y <= b.y ? [a, b] : [b, a];
    const xAt = (y: number): number => low.x + ((y - low.y) * (high.x - low.x)) / (high.y - low.y);
    forEachRow(lattice, low.y - reach, high.y + reach, (iy, y) => {
      // The point of the segment that is nearest to a claimed node is within `reach` of it along either axis.
      const start = y - reach <= low.y ? low.x : xAt(y - reach);
      const end = y + reach >= high.y ? high.x : xAt(y + reach);
      claimRow(iy, Math.min(start, end) - reach, Math.max(start, end) + reach, segment);
    });
  };

  switch (skeleton.kind) {
    case 'point':
      return claimAround(skeleton.at, skeleton.at);
    case 'segment':
      return claimAround(skeleton.a, skeleton.b);
    case 'region':
      // Rounding can only misplace nodes on an edge, and those are claimed with the edge.
      forEachRunInside(lattice, skeleton, claimRow);
      return forEachEdge(skeleton.rings, claimAround);
  }
}

/** Visits the rows of nodes from y = `from` to y = `to`. */
function forEachRow({ pitch, iy0, ny }: Lattice, from: number, to: number, visit: (iy: number, y: number) => void): void {
  const last = Math.min(iy0 + ny - 1, lastNode(to, pitch));
  for (let iy = Math.max(iy0, firstNode(from, pitch)); iy <= last; iy++) visit(iy, iy * pitch);
}

/**
 * Visits the runs inside a region, by its even-odd fill: from x = `from` to x = `to` on row `iy`. They may reach
 * beyond the lattice. Rounding can put a node that is on an edge outside the run.
 */
export function forEachRunInside(
  lattice: Lattice,
  { rings, inverted }: Extract<Skeleton, { kind: 'region' }>,
  visit: (iy: number, from: number, to: number) => void,
): void {
  const crossings = new Map<number, number[]>();
  forEachEdge(rings, (a, b) => {
    forEachRow(lattice, Math.min(a.y, b.y), Math.max(a.y, b.y), (iy, y) => {
      if (a.y > y === b.y > y) return;
      const x = a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y);
      const row = crossings.get(iy);
      if (row === undefined) crossings.set(iy, [x]);
      else row.push(x);
    });
  });
  const visitRuns = (iy: number, ends: readonly number[]): void => {
    ends.forEach((end, index) => {
      if (index % 2 === 1) visit(iy, ends[index - 1] ?? end, end);
    });
  };
  const sorted = (xs: readonly number[]): number[] => [...xs].sort((a, b) => a - b);
  if (inverted) forEachRow(lattice, -Infinity, Infinity, (iy) => visitRuns(iy, [-Infinity, ...sorted(crossings.get(iy) ?? []), Infinity]));
  else for (const [iy, xs] of crossings) visitRuns(iy, sorted(xs));
}

function forEachEdge(rings: readonly Ring[], visit: (a: Point, b: Point) => void): void {
  for (const { points } of rings) points.forEach((to, index) => visit(points.at(index - 1) ?? to, to));
}
