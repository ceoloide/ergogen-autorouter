import { contains, intersects } from '../../../../src/geom/distance.js';
import { sqDist } from '../../../../src/geom/point.js';
import { circle } from '../../../../src/geom/shapes.js';
import type { Board, NetId, Pad } from '../../../../src/model/board.js';
import { loadBoard } from '../../../../src/model/load.js';
import { type RuleOptions, resolveRules } from '../../../../src/model/rules.js';
import { buildAccess } from '../../../../src/router/access.js';
import { type RouterContext, createSearchScratch } from '../../../../src/router/context.js';
import { buildLattice, pointOf } from '../../../../src/router/lattice.js';
import { createOccupancy } from '../../../../src/router/occupancy.js';
import { buildProfiles } from '../../../../src/router/profiles.js';
import type { RoutedConnection } from '../../../../src/router/routed.js';
import type { CostModel, Endpoint, SearchRequest } from '../../../../src/router/search.js';
import { buildStaticMaps, viaLegal, wireLegal } from '../../../../src/router/static-maps.js';

export function contextOf(dsn: string, { maxLatticeNodes = Infinity, ...options }: RuleOptions & { maxLatticeNodes?: number } = {}): RouterContext {
  const { board } = loadBoard(dsn);
  const rules = resolveRules(board, options);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  const access = buildAccess(board, rules, profiles, maps);
  return { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access), scratch: createSearchScratch(lattice) };
}

export function netNamed({ nets }: Board, name: string): NetId {
  const net = nets.find((candidate) => candidate.name === name);
  if (net === undefined) throw new Error(`there is no net ${name}`);
  return net.id;
}

/** The pad with this pin name, on a board with one component. */
export function padNamed({ pads }: Board, pin: string): Pad {
  const pad = pads.find((candidate) => candidate.pin === pin);
  if (pad === undefined) throw new Error(`there is no pin ${pin}`);
  return pad;
}

/** Every way to end a wire at a pad. */
export function endpointsOf({ access, lattice, board }: RouterContext, pad: number): Endpoint[] {
  const entries = access.entries.filter((entry) => entry.pad === pad);
  // A segment that ends in another pad of the net needs the node there as an endpoint of that pad.
  const ownCopper = access.entries
    .filter(({ endsIn, net }) => endsIn === 'own-copper' && net === board.pads[pad]?.net)
    .filter(({ end, layer }) => board.pads[pad]?.copper.some((piece) => piece.layer === layer && contains(piece.shape, end)));
  return [
    ...[...access.onNet].filter(({ item }) => item.kind === 'pad' && item.index === pad).map(({ layerSlot, column }): Endpoint => ({ kind: 'node', layerSlot, column })),
    ...ownCopper.map(({ layer, column }): Endpoint => ({ kind: 'node', layerSlot: lattice.layers.indexOf(layer), column })),
    ...entries.map(({ id }): Endpoint => ({ kind: 'entry', entry: id })),
  ];
}

/** Returns a function that gives integers from 0 to below `bound`, from a fixed Lehmer sequence. */
export function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
}

/** The layer types of the random boards. A `plane` is a power layer with a plane, which is not routable. */
export const STACKS: readonly (readonly ('signal' | 'plane')[])[] = [
  ['signal'],
  ['signal', 'signal'],
  ['signal', 'plane', 'signal'],
  ['signal', 'signal', 'signal', 'signal'],
];

/** The options for the random boards. */
export const RANDOM_OPTIONS: RuleOptions = { edgeClearance: 250, holeClearance: 300 };

/**
 * A board of 8 by 8 mm with two rows of fine-pitch pads at any angle, pads of other shapes anywhere, a cutout, a
 * hole, rule areas and some input wiring. Every net has its own class; the wires of `Wide` are wider than its vias.
 */
export function randomDsn(stack: (typeof STACKS)[number], random: (bound: number) => number): string {
  const at = (): string => `${600 + random(68_000) / 10} ${600 + random(68_000) / 10}`;
  const layers = stack.map((_, id) => `L${id}`);
  const onAll = (diameter: number): string => layers.map((layer) => `(shape (circle ${layer} ${diameter}))`).join(' ');
  const numbers = (count: number): number[] => Array.from({ length: count }, (_, id) => id);
  const [rows, singles] = [numbers(2).map((id) => ({ id, pitch: 330 + random(120) })), numbers(8)];
  const shapes = ['Round', 'Oval', 'Beside', 'Through', 'Dot'];
  const nets = ['A', 'B', 'C', 'Wide'];
  const members = new Map(nets.map((name): [string, string[]] => [name, []]));
  for (const ref of [...rows.flatMap(({ id }) => numbers(6).map((pin) => `R${id}-${pin}`)), ...singles.map((id) => `S${id}-1`)]) {
    members.get(nets[random(nets.length)] ?? '')?.push(ref);
  }
  const last = stack.length - 1;
  return `(pcb random (resolution um 10) (unit um)
    (structure ${stack.map((type, id) => `(layer L${id} (type ${type === 'plane' ? 'power' : 'signal'}))`).join(' ')}
      (boundary (path pcb 0 0 0 8000 0 8000 7000 7000 8000 0 8000 0 0))
      ${stack.map((type, id) => (type === 'plane' ? `(plane GND (polygon L${id} 0 0 0 8000 0 8000 8000 0 8000 0 0))` : '')).join(' ')}
      (keepout "" (polygon signal 0 3800 3800 4200 3800 4200 4100 3800 3800)) (keepout "" (polygon L0 0 1000 6000 1800 6000 1800 6200 1000 6000))
      (via_keepout "" (polygon L0 0 2000 5000 2800 5000 2800 5800 2000 5800 2000 5000))
      (via Small Large) (rule (width 200) (clearance 150) (clearance 50 (type smd_smd))))
    (placement
      ${rows.map(({ id }) => `(component Row${id} (place R${id} ${at()} front ${random(24) * 15}))`).join(' ')}
      ${singles.map((id) => `(component I${id} (place S${id} ${at()} front ${random(24) * 15}))`).join(' ')})
    (library
      ${rows.map(({ id, pitch }) => `(image Row${id} ${numbers(6).map((pin) => `(pin Finger ${pin} ${pin * pitch} 0)`).join(' ')})`).join('\n')}
      ${singles.map((id) => `(image I${id} (pin ${shapes[random(shapes.length)]} 1 0 0) ${id === 0 ? '(keepout "" (circle L0 500 900 0))' : ''})`).join('\n')}
      (padstack Finger (shape (rect L0 -60 -400 60 400))) (padstack Round (shape (circle L0 600))) (padstack Oval (shape (path L0 300 -300 0 300 100)))
      (padstack Beside (shape (circle L${last} 300 250 0))) (padstack Through ${onAll(500)}) (padstack Dot (shape (circle L0 60)))
      (padstack Small ${onAll(400)}) (padstack Large ${onAll(600)}))
    (network ${nets.map((name) => `(net ${name} (pins ${members.get(name)?.join(' ')}))`).join(' ')}
      (class One A (circuit (use_via Small)) (rule (width 200) (clearance 150)))
      (class Two B (circuit (use_via Large)) (rule (width 200) (clearance 150)))
      (class Three C (circuit (use_via Small)) (rule (width 150) (clearance 250)))
      (class Four Wide (circuit (use_via Small)) (rule (width 450) (clearance 200))))
    (wiring (wire (path L0 250 ${at()} ${at()})(net A)) (wire (path L${last} 250 ${at()} ${at()})(net B)) (via Large ${at()} (net A))))`;
}

/** Foreign copper at a price, like the one that negotiation uses. */
export const PRICED: CostModel = { via: 70, step: (base, occupancy) => base * (1 + 3 * occupancy) };

/** What a connection costs, step by step. */
export function costOf(context: RouterContext, { net, steps, startEntry, endEntry, planeDrop }: RoutedConnection, cost: CostModel): number {
  const { profiles, lattice, access, occupancy } = context;
  const wire = (layerSlot: number, column: number): number => occupancy.wire(profiles.wireOf(net), layerSlot, column);
  const entries = [startEntry, endEntry].reduce<number>((sum, id) => {
    const entry = id === null ? undefined : access.entries[id];
    return entry === undefined ? sum : sum + cost.step(Math.ceil((10 * Math.sqrt(sqDist(entry.anchor, entry.end))) / lattice.pitch), occupancy.entry(entry.id), 0);
  }, 0);
  const drop = planeDrop ? cost.step(cost.via, occupancy.via(profiles.viaOf(net), steps.at(-1)?.column ?? -1), 0) : 0;
  return steps.reduce((sum, { layerSlot, column }, index) => {
    const before = steps[index - 1];
    if (before === undefined) return steps.length === 1 && !planeDrop ? sum : sum + cost.step(10, wire(layerSlot, column), 0);
    if (before.layerSlot !== layerSlot) return sum + cost.step(cost.via, Math.max(wire(layerSlot, column), occupancy.via(profiles.viaOf(net), column)), 0);
    const { x, y } = pointOf(lattice, column);
    const from = pointOf(lattice, before.column);
    return sum + cost.step(x !== from.x && y !== from.y ? 14 : 10, wire(layerSlot, column), 0);
  }, entries + drop);
}

/** The cost of the cheapest connection, by relaxing every step in the lattice until nothing changes. Infinity if there is none. */
export function cheapest(context: RouterContext, { net, sources, targets }: SearchRequest, cost: CostModel): number {
  const { board, rules, profiles, lattice, maps, access, occupancy } = context;
  const { nx, ny, layers } = lattice;
  const [wireProfile, viaProfile] = [profiles.wireOf(net), profiles.viaOf(net)];
  const step = (base: number, slot: number, column: number): number =>
    wireLegal(maps, net, wireProfile, slot, column) ? cost.step(base, occupancy.wire(wireProfile, slot, column), 0) : Infinity;
  const ends = (endpoints: readonly Endpoint[]): { key: number; price: number }[] =>
    endpoints.map((endpoint) => {
      if (endpoint.kind === 'node') return { key: endpoint.layerSlot * nx * ny + endpoint.column, price: 0 };
      const entry = access.entries[endpoint.entry];
      if (entry === undefined) throw new Error('there must be such an entry segment');
      const base = Math.ceil((10 * Math.sqrt(sqDist(entry.anchor, entry.end))) / lattice.pitch);
      return { key: layers.indexOf(entry.layer) * nx * ny + entry.column, price: cost.step(base, occupancy.entry(entry.id), 0) };
    });
  const costs = new Array<number>(layers.length * nx * ny).fill(Infinity);
  const [from, to] = [ends(sources), ends(targets.filter((target) => target.kind !== 'plane'))];
  const planes = targets.flatMap((target) => (target.kind === 'plane' ? (board.planes[target.plane] ?? []) : []));
  const isInPlane = (slot: number, column: number): boolean => planes.some(({ layer, shape }) => layer === layers[slot] && contains(shape, pointOf(lattice, column)));
  for (const { key, price } of from) costs[key] = Math.min(costs[key] ?? Infinity, price + step(10, Math.floor(key / (nx * ny)), key % (nx * ny)));
  for (let changed = true; changed; ) {
    changed = false;
    costs.forEach((here, key) => {
      if (here === Infinity) return;
      const [slot, column] = [Math.floor(key / (nx * ny)), key % (nx * ny)];
      const [x, y] = [column % nx, Math.floor(column / nx)];
      const relax = (next: number, price: number): void => {
        if (here + price >= (costs[next] ?? 0)) return;
        costs[next] = here + price;
        changed = true;
      };
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          if ((dx === 0 && dy === 0) || x + dx < 0 || x + dx >= nx || y + dy < 0 || y + dy >= ny) continue;
          relax(key + dy * nx + dx, step(dx !== 0 && dy !== 0 ? 14 : 10, slot, column + dy * nx + dx));
        }
      }
      if (!viaLegal(maps, net, viaProfile, column)) return;
      layers.forEach((_, other) => {
        if (other === slot || !wireLegal(maps, net, wireProfile, other, column)) return;
        relax(other * nx * ny + column, cost.step(cost.via, Math.max(occupancy.via(viaProfile, column), occupancy.wire(wireProfile, other, column)), 0));
      });
    });
  }
  const meetings = from.flatMap((source) => to.filter(({ key }) => key === source.key).map(({ price }) => source.price + price));
  const inPlane = from.filter(({ key }) => isInPlane(Math.floor(key / (nx * ny)), key % (nx * ny))).map(({ price }) => price);
  const toPlane = costs.reduce((least, here, key) => {
    if (here >= least || planes.length === 0) return least;
    const [slot, column] = [Math.floor(key / (nx * ny)), key % (nx * ny)];
    if (isInPlane(slot, column)) return here;
    const disc = circle(pointOf(lattice, column), rules.viaDiameter(net) / 2);
    if (!viaLegal(maps, net, viaProfile, column) || !planes.some(({ shape }) => intersects(shape, disc))) return least;
    return Math.min(least, here + cost.step(cost.via, occupancy.via(viaProfile, column), 0));
  }, Infinity);
  return Math.min(toPlane, ...inPlane, ...meetings, ...to.map(({ key, price }) => (costs[key] ?? Infinity) + price));
}
