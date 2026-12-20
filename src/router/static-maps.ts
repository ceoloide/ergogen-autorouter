import { surfaceDistance } from '../geom/creepage.js';
import { gap, pointSkeletonDistance } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type BBox, type Ring, type Shape, type Skeleton, bbox, capsule, circle } from '../geom/shapes.js';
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
  /** The clearance that the wire or via of a net must keep through the air. */
  readonly required: (probe: Probe) => number;
  /** The creepage distance that the wire or via of a net must keep over the surface, on the layer of the item; 0 without a rule. */
  readonly creepage: (probe: Probe) => number;
}

interface Probe {
  readonly kind: 'wire' | 'via';
  readonly net: NetId;
}

const ownerOf = (net: NetId | null): number => (net === null ? BLOCKED : net + 1);

/** The clearance that a wire or via must keep from the item, as a straight distance: through the air and over the surface. */
export const keepOf = ({ required, creepage }: Item, probe: Probe): number => Math.max(required(probe), creepage(probe));

const NO_CREEPAGE = (): number => 0;

/**
 * Planes are not among the items, because a plane does not obstruct other nets. A wire of a net of a differential pair
 * keeps the gap of the pair from the input wires of its partner.
 */
export function itemsOf({ pads, wiring, vias, outline, cutouts, holes, ruleAreas }: Board, rules: Rules): Item[] {
  const hasCreepage = rules.creepageRules.length > 0;
  const partners = new Map(rules.diffPairs.flatMap(({ positive, negative, gap }) => [[positive, { net: negative, gap }], [negative, { net: positive, gap }]] as const));
  const required = (probe: Probe, rule: ClearanceItem): number => {
    const partner = partners.get(probe.net);
    const isPartner = partner !== undefined && partner.net === rule.net && probe.kind === 'wire' && rule.kind === 'wire';
    return isPartner ? Math.max(partner.gap, rules.required(probe, rule)) : rules.required(probe, rule);
  };
  const copper = (rule: ClearanceItem, layer: LayerId, shape: Shape): Item => ({
    shape,
    layer,
    owner: ownerOf(rule.net),
    kind: rule.kind === 'pad' || rule.kind === 'via' ? rule.kind : 'other',
    required: (probe) => required(probe, rule),
    creepage: hasCreepage ? (probe) => rules.creepageRequired(probe, rule, layer) : NO_CREEPAGE,
  });
  const opening = (shape: Shape, exemptNet: NetId | null, required: (net: NetId) => number): Item => ({
    shape,
    layer: null,
    owner: ownerOf(exemptNet),
    kind: 'other',
    required: ({ net }) => required(net),
    creepage: NO_CREEPAGE,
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
      .map(({ shape, layer, blocks }): Item => ({ shape, layer, owner: BLOCKED, kind: blocks === 'vias' ? 'via-keepout' : 'other', required: () => 0, creepage: NO_CREEPAGE })),
  ];
}

/** The owners of one map, by column. */
type Owners = Int16Array | Int32Array;

/**
 * Evaluates the legality rule of ARCHITECTURE section 3.4 for every profile at every node. A creepage distance counts
 * as a clearance, as a straight distance, which is never longer than the path over the surface. Near a slot, a node
 * that the creepage distance alone keeps away from fixed copper is legal if the path around the slot is long enough.
 */
export function buildStaticMaps(board: Board, rules: Rules, profiles: Profiles, lattice: Lattice): StaticMaps {
  const items = itemsOf(board, rules);
  const slots = slotsOf(board, rules);
  // The largest owner is the number of nets.
  const OwnerArray = board.nets.length < 2 ** 15 ? Int16Array : Int32Array;
  const emptyMap = (): Owners => new OwnerArray(lattice.nx * lattice.ny);
  /** Any net of a profile stands for all of them, because the rules depend on the class only. */
  const netWith = (hasProfile: (net: NetId) => boolean, profile: number): NetId => {
    const net = board.nets.find(({ id }) => hasProfile(id));
    if (net === undefined) throw new RangeError(`no net has profile ${profile}`);
    return net.id;
  };
  /**
   * Reserves the nodes where the probe, with this radius, is too close to the item. Near a slot, the nodes that only the
   * creepage distance keeps away are left to a claim in `later`, which is to run once the other claims of the map are
   * in, so that it passes over the nodes that they block. It leaves out a node if the path over the surface around the
   * slot is longer than the creepage distance by the guard band and `slack`. A probe whose copper reaches `slack` beyond
   * its node cannot then come too close either.
   */
  const claimItem = (owners: Owners, item: Item, probe: Probe, radius: number, slack: number, later: (() => void)[]): void => {
    const { shape, owner } = item;
    const reach = (clearance: number): number => rho(radius + shape.radius + clearance + GUARD, lattice.pitch) - EPS;
    const [required, creepage] = [item.required(probe), item.creepage(probe)];
    const around = creepage > required && slots !== null ? slots.around(shape, reach(creepage)) : null;
    if (around === null) return claim(owners, lattice, shape.skeleton, reach(Math.max(required, creepage)), owner);
    claim(owners, lattice, shape.skeleton, reach(required), owner);
    const distance = creepage + GUARD + slack;
    later.push(() => claim(owners, lattice, shape.skeleton, reach(creepage), owner, (at) => around(at, radius, distance) < distance));
  };
  // The copper of a wire between two nodes is within a step of the nearer one, and a step is at most a diagonal.
  const wireSlack = lattice.pitch * Math.SQRT2;

  // The probe of a coupled pair keeps the clearances of both of its nets.
  const probesOf = (kind: Probe['kind'], legs: readonly NetId[] | undefined, net: () => NetId): readonly Probe[] =>
    (legs ?? [net()]).map((leg) => ({ kind, net: leg }));
  const wire = profiles.wire.map(({ id, width, legs }) => {
    const probes = probesOf('wire', legs, () => netWith((net) => profiles.wireOf(net) === id, id));
    return lattice.layers.map((slotLayer) => {
      const owners = emptyMap();
      const later: (() => void)[] = [];
      for (const item of items) {
        if (item.kind === 'via-keepout' || (item.layer !== null && item.layer !== slotLayer)) continue;
        for (const probe of probes) claimItem(owners, item, probe, width / 2, wireSlack, later);
      }
      for (const claimNearSlot of later) claimNearSlot();
      return owners;
    });
  });
  const via = profiles.via.map(({ id, diameter, layers, legs }) => {
    const probes = probesOf('via', legs, () => netWith((net) => profiles.viasOf(net).includes(id), id));
    const owners = emptyMap();
    const later: (() => void)[] = [];
    for (const item of items) {
      // Only what is on a layer of the via is in its way, and an input via anywhere at all if vias may not stack.
      // Creepage is over the surface of a layer that both have copper on.
      const sharesLayer = item.layer === null || layers.includes(item.layer);
      if (!sharesLayer && !(item.kind === 'via' && !rules.allowStackedVias)) continue;
      const { skeleton, radius } = item.shape;
      for (const probe of probes) claimItem(owners, sharesLayer ? item : { ...item, creepage: NO_CREEPAGE }, probe, diameter / 2, 0, later);
      // No via on a pad, not even on one of its own net.
      if (item.kind === 'pad') claim(owners, lattice, skeleton, diameter / 2 + radius + EPS, BLOCKED);
    }
    for (const claimNearSlot of later) claimNearSlot();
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

/** The milled slots of a board with creepage rules, which the path over the surface between two pieces of copper goes around. */
interface Slots {
  /**
   * The creepage distance to the shape from a probe of this radius at a point within `reach` of its skeleton, around
   * the slots and the outline: exact below `maxDistance`. Null if no slot is within `reach` of the shape.
   */
  around(shape: Shape, reach: number): ((at: Point, radius: number, maxDistance: number) => number) | null;
}

const overlap = (a: BBox, b: BBox): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

/**
 * Null without a creepage rule or a slot. Slots and outline are those that the verifier goes around: a cutout that is the
 * slot of a pad is copper, and an outline that is not enforced is no barrier.
 */
function slotsOf({ outline, cutouts }: Board, rules: Rules): Slots | null {
  const slots = cutouts.filter(({ exemptNet }) => exemptNet === null).map(({ shape }) => shape);
  if (rules.creepageRules.length === 0 || slots.length === 0) return null;
  const barriers = [...(outline?.enforced ? [outline.shape] : []), ...slots].flatMap(({ skeleton }) => (skeleton.kind === 'region' ? skeleton.rings : []));
  const slotBoxes = slots.map(bbox);
  const edgeBoxes: BBox[] = [];
  forEachEdge(barriers, (a, b) => edgeBoxes.push(bbox(capsule(a, b, 0))));
  return {
    around: (shape, reach) => {
      const box = bbox({ skeleton: shape.skeleton, radius: shape.radius + reach });
      if (!slotBoxes.some((slot) => overlap(slot, box))) return null;
      const edges = edgeBoxes.filter((edge) => overlap(edge, box));
      const own = bbox({ skeleton: shape.skeleton, radius: 0 });
      return (at, radius, maxDistance) => {
        const probe = circle(at, radius);
        // A straight path from the centre of the probe to the skeleton of the shape stays in this box. If no edge of a
        // barrier comes into it, the path over the surface is the gap.
        const span = { minX: Math.min(own.minX, at.x), minY: Math.min(own.minY, at.y), maxX: Math.max(own.maxX, at.x), maxY: Math.max(own.maxY, at.y) };
        return edges.some((edge) => overlap(edge, span)) ? surfaceDistance(probe, shape, barriers, maxDistance) : gap(probe, shape);
      };
    },
  };
}

/**
 * Reserves the nodes nearer than `reach` to the skeleton for `owner`, or those of them that `isClaimed` accepts. A node
 * that is reserved for another owner already becomes blocked, so the order of the claims does not matter. `reach` must
 * be positive.
 */
function claim(owners: Owners, lattice: Lattice, skeleton: Skeleton, reach: number, owner: number, isClaimed?: (at: Point) => boolean): void {
  const { pitch, ix0, iy0, nx } = lattice;

  /** Claims the nodes of row `iy` from x = `from` to x = `to`, or those of them nearer than `reach` to `near`. */
  const claimRow = (iy: number, from: number, to: number, near?: Skeleton): void => {
    const last = Math.min(ix0 + nx - 1, lastNode(to, pitch));
    for (let ix = Math.max(ix0, firstNode(from, pitch)); ix <= last; ix++) {
      const column = (iy - iy0) * nx + (ix - ix0);
      const current = owners[column];
      if (current === BLOCKED || current === owner) continue;
      const at = { x: ix * pitch, y: iy * pitch };
      if (near !== undefined && pointSkeletonDistance(at, near) >= reach) continue;
      if (isClaimed !== undefined && !isClaimed(at)) continue;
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
