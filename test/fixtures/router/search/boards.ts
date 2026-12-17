import { contains } from '../../../../src/geom/distance.js';
import type { Board, NetId, Pad } from '../../../../src/model/board.js';
import { loadBoard } from '../../../../src/model/load.js';
import { type RuleOptions, resolveRules } from '../../../../src/model/rules.js';
import { buildAccess } from '../../../../src/router/access.js';
import type { RouterContext } from '../../../../src/router/context.js';
import { buildLattice } from '../../../../src/router/lattice.js';
import { createOccupancy } from '../../../../src/router/occupancy.js';
import { buildProfiles } from '../../../../src/router/profiles.js';
import type { Endpoint } from '../../../../src/router/search.js';
import { buildStaticMaps } from '../../../../src/router/static-maps.js';

export function contextOf(dsn: string, { maxLatticeNodes = Infinity, ...options }: RuleOptions & { maxLatticeNodes?: number } = {}): RouterContext {
  const { board } = loadBoard(dsn);
  const rules = resolveRules(board, options);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes });
  const maps = buildStaticMaps(board, rules, profiles, lattice);
  const access = buildAccess(board, rules, profiles, maps);
  return { board, rules, profiles, lattice, maps, access, occupancy: createOccupancy(board, rules, profiles, maps, access) };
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
