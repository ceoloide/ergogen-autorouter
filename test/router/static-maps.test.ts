import { describe, expect, it } from 'vitest';
import { verifySes } from '../../src/api.js';
import { gap, pointSkeletonDistance } from '../../src/geom/distance.js';
import { type Point, sqDist } from '../../src/geom/point.js';
import { type Shape, circle } from '../../src/geom/shapes.js';
import { EPS, GUARD } from '../../src/geom/units.js';
import { type Board, EMPTY_WIRING, type NetId, type Via, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { withoutAdoption } from '../../src/model/normalise.js';
import { type RuleOptions, type Rules, resolveRules } from '../../src/model/rules.js';
import { type Lattice, buildLattice, columnOf, pointOf, rho } from '../../src/router/lattice.js';
import { type Profiles, buildProfiles } from '../../src/router/profiles.js';
import { BLOCKED, FREE, type StaticMaps, buildStaticMaps, viaLegal, wireLegal } from '../../src/router/static-maps.js';
import { writeSes } from '../../src/ses/write.js';
import { copperItems } from '../../src/verify/clearance.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';

interface Setup {
  readonly board: Board;
  readonly rules: Rules;
  readonly profiles: Profiles;
  readonly lattice: Lattice;
  readonly maps: StaticMaps;
}

function setup(board: Board, { maxLatticeNodes = Infinity, ...options }: RuleOptions & { maxLatticeNodes?: number } = {}): Setup {
  const rules = resolveRules(board, options);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes });
  return { board, rules, profiles, lattice, maps: buildStaticMaps(board, rules, profiles, lattice) };
}

/** The columns of the lattice, from 0. */
const columnsOf = ({ nx, ny }: Lattice): number[] => Array.from({ length: nx * ny }, (_, column) => column);

const activeNets = ({ board: { nets } }: Setup): NetId[] => nets.filter(({ pads }) => pads.length >= 2).map(({ id }) => id);

describe('the keep-away of each kind of item', () => {
  const { board } = loadBoard(readFixture('router/static/obstacles.dsn'));
  const netNamed = (name: string): NetId => board.nets.findIndex((net) => net.name === name);
  const [A, B, Wide] = [netNamed('A'), netNamed('B'), netNamed('Wide')];
  const plain = setup(board);

  /** The distances from `center` of the nearest node that is legal for the net and the farthest that is not, within 10 mm. */
  function limits({ profiles, lattice, maps }: Setup, net: NetId, center: Point, slot: number | 'via'): { legal: number; illegal: number } {
    let legal = Infinity;
    let illegal = -Infinity;
    for (const column of columnsOf(lattice)) {
      const distance = Math.sqrt(sqDist(center, pointOf(lattice, column)));
      if (distance > 40_000) continue;
      const isLegal = slot === 'via' ? viaLegal(maps, net, profiles.viaOf(net), column) : wireLegal(maps, net, profiles.wireOf(net), slot, column);
      if (isLegal) legal = Math.min(legal, distance);
      else illegal = Math.max(illegal, distance);
    }
    return { legal, illegal };
  }

  /** Checks that exactly the nodes nearer than rho(R) to a round item are illegal. R is in units. */
  function expectRound(found: Setup, net: NetId, [x, y]: readonly [number, number], slot: number | 'via', R: number): void {
    const reach = rho(R, found.lattice.pitch);
    const { legal, illegal } = limits(found, net, { x, y }, slot);
    expect(legal).toBeGreaterThanOrEqual(reach - EPS);
    expect(illegal).toBeLessThan(reach);
    // No node lies in between, but there are some close by on both sides.
    expect(legal - illegal).toBeLessThan(500);
  }
  const expectAllLegal = (found: Setup, net: NetId, [x, y]: readonly [number, number], slot: number | 'via'): void =>
    expect(limits(found, net, { x, y }, slot).illegal).toBe(-Infinity);

  it('has wire maps for the routable layers only: the plane layer has none', () => {
    expect(plain.lattice.layers).toEqual([0, 2]);
    expect(() => plain.maps.wireOwner(0, 2, 0)).toThrow(RangeError);
    expect(() => plain.maps.wireOwner(-1, 0, 0)).toThrow(RangeError);
    expect(() => plain.maps.viaOwner(-1, 0)).toThrow(RangeError);
    expect(() => plain.maps.viaOwner(0, plain.lattice.nx * plain.lattice.ny)).toThrow(RangeError);
  });

  it('of a pad is half the width, the radius, the clearance and the guard, on its layer', () => {
    expectRound(plain, B, [50_000, -50_000], 0, 1000 + 5000 + 2000 + GUARD);
    expectRound(plain, Wide, [50_000, -50_000], 0, 2000 + 5000 + 3000 + GUARD);
    expectRound(plain, B, [350_000, -50_000], 0, 1000 + 5000 + 3000 + GUARD);
    expectAllLegal(plain, B, [50_000, -50_000], 1);
    expectRound(plain, B, [150_000, -50_000], 1, 1000 + 5000 + 2000 + GUARD);
  });

  it('is passable by the net of the pad, but a via may not overlap the pad', () => {
    expectAllLegal(plain, A, [50_000, -50_000], 0);
    const { legal, illegal } = limits(plain, A, { x: 50_000, y: -50_000 }, 'via');
    expect(legal).toBeGreaterThan(3000 + 5000);
    expect(illegal).toBeLessThanOrEqual(3000 + 5000 + EPS);
    // So a via may be nearer to its own pad than a foreign one.
    expect(legal).toBeLessThan(rho(3000 + 5000 + 2000 + GUARD, plain.lattice.pitch));
  });

  it('of a pad without a net holds for every net', () => {
    for (const net of [A, B]) expectRound(plain, net, [250_000, -50_000], 0, 1000 + 5000 + 2000 + GUARD);
  });

  it('holds for vias on every copper layer, with the radius of the via', () => {
    expectRound(plain, A, [550_000, -50_000], 'via', 3000 + 5000 + 2000 + GUARD);
    expectRound(plain, B, [50_000, -50_000], 'via', 4000 + 5000 + 2000 + GUARD);
  });

  it('of input wiring is passable by its own net, also for vias', () => {
    expectRound(plain, B, [250_000, -250_000], 0, 1000 + 3000 + 2000 + GUARD);
    expectRound(plain, B, [250_000, -250_000], 1, 1000 + 3000 + 2000 + GUARD);
    for (const center of [[250_000, -250_000], [150_000, -250_000]] as const) {
      for (const slot of [0, 1, 'via'] as const) expectAllLegal(plain, A, center, slot);
    }
    expectAllLegal(plain, B, [150_000, -250_000], 0);
    expect(limits(plain, B, { x: 150_000, y: -250_000 }, 1).legal).toBeGreaterThanOrEqual(4002);
  });

  it('of a hole takes the hole clearance on every layer, for every net but the exempt one', () => {
    const strict = setup(board, { holeClearance: 500 });
    for (const slot of [0, 1] as const) {
      expectRound(plain, A, [50_000, -250_000], slot, 1000 + 5000 + 2000 + GUARD);
      expectRound(strict, A, [50_000, -250_000], slot, 1000 + 5000 + 5000 + GUARD);
    }
    expectRound(strict, A, [50_000, -250_000], 'via', 3000 + 5000 + 5000 + GUARD);
    // The other hole is the drill of a pad of A.
    expect(board.holes.map(({ exemptNet }) => exemptNet)).toEqual([null, A]);
    expectAllLegal(strict, A, [350_000, -250_000], 1);
    expectRound(strict, B, [350_000, -250_000], 1, 1000 + 2000 + 5000 + GUARD);
  });

  /** Along the row through the middle of a square area of 2 mm, the distance of the first legal node to its right side. */
  function besideSquare({ profiles, lattice, maps }: Setup, net: NetId, centerX: number, slot: number | 'via'): number {
    const iy = Math.round(-150_000 / lattice.pitch);
    for (let ix = Math.round(centerX / lattice.pitch); ; ix++) {
      const column = columnOf(lattice, ix, iy);
      const isLegal = slot === 'via' ? viaLegal(maps, net, profiles.viaOf(net), column) : wireLegal(maps, net, profiles.wireOf(net), slot, column);
      if (isLegal) return ix * lattice.pitch - (centerX + 10_000);
    }
  }
  const expectBeside = (found: Setup, net: NetId, centerX: number, slot: number | 'via', R: number): void => {
    const reach = rho(R, found.lattice.pitch);
    const distance = besideSquare(found, net, centerX, slot);
    expect(distance).toBeGreaterThanOrEqual(reach);
    expect(distance).toBeLessThan(reach + found.lattice.pitch);
  };
  const isOpen = (found: Setup, net: NetId, centerX: number, slot: number | 'via'): boolean => besideSquare(found, net, centerX, slot) < 0;

  it('of a cutout takes the edge clearance on every layer', () => {
    const strict = setup(board, { edgeClearance: 500 });
    for (const slot of [0, 1] as const) {
      expectBeside(plain, A, 50_000, slot, 1000 + 2000 + GUARD);
      expectBeside(strict, A, 50_000, slot, 1000 + 5000 + GUARD);
    }
    expectBeside(strict, A, 50_000, 'via', 3000 + 5000 + GUARD);
  });

  it('of a rule area for wires and vias takes no clearance, and blocks wires on its own layer only', () => {
    expectBeside(plain, A, 150_000, 0, 1000 + GUARD);
    expect(isOpen(plain, A, 150_000, 1)).toBe(true);
    expectBeside(plain, A, 150_000, 'via', 3000 + GUARD);
  });

  it('of a rule area on a layer that is not routable blocks vias', () => {
    for (const slot of [0, 1] as const) expect(isOpen(plain, A, 250_000, slot)).toBe(true);
    expectBeside(plain, A, 250_000, 'via', 3000 + GUARD);
  });

  it('of a rule area for vias blocks vias only', () => {
    for (const slot of [0, 1] as const) expect(isOpen(plain, A, 350_000, slot)).toBe(true);
    expectBeside(plain, A, 350_000, 'via', 3000 + GUARD);
  });

  it('ignores a rule area and an outline that are not enforced', () => {
    if (board.outline === null) throw new Error('the board must have an outline');
    const released = setup({
      ...board,
      outline: { ...board.outline, enforced: false },
      ruleAreas: board.ruleAreas.map((area) => ({ ...area, enforced: false })),
    });
    expect(isOpen(released, A, 150_000, 0)).toBe(true);
    expect(isOpen(released, A, 350_000, 'via')).toBe(true);
    const { lattice, maps } = released;
    expect(maps.wireOwner(0, 0, columnOf(lattice, 0, 5))).toBe(FREE);
    expect(plain.maps.wireOwner(0, 0, columnOf(plain.lattice, 0, -5))).toBe(BLOCKED);
  });

  it('stores the one net that may pass as its id plus 1, and blocks a node near two nets', () => {
    const owner = (x: number, y: number): number => {
      const { pitch } = plain.lattice;
      return plain.maps.wireOwner(0, 0, columnOf(plain.lattice, Math.round(x / pitch), Math.round(y / pitch)));
    };
    expect(owner(50_000, -50_000)).toBe(A + 1);
    expect(owner(550_000, -50_000)).toBe(B + 1);
    expect(owner(100_000, -50_000)).toBe(FREE);
    expect(owner(250_000, -50_000)).toBe(BLOCKED);
    expect(owner(456_000, -150_000)).toBe(BLOCKED); // between the pads a3 and b3
    expect(owner(445_000, -150_000)).toBe(A + 1);
    expect(owner(467_000, -150_000)).toBe(B + 1);
  });

  it('shares the wire maps of classes that differ in the via, which have via maps of their own', () => {
    const { profiles } = plain;
    expect(profiles.wireOf(A)).toBe(profiles.wireOf(B));
    expect(profiles.viaOf(A)).not.toBe(profiles.viaOf(B));
    const center = { x: 250_000, y: -50_000 };
    expect(limits(plain, A, center, 'via').legal).toBeLessThan(limits(plain, B, center, 'via').legal);
  });

  it('gives the same owner at a point whatever the outline is', () => {
    const box = [[-20_000, 20_000], [620_000, 20_000], [620_000, -320_000], [-20_000, -320_000]] as const;
    const points = box.map(([x, y]) => ({ x, y }));
    const outline = { shape: { skeleton: { kind: 'region', rings: [{ points }], inverted: true }, radius: 0 }, enforced: true } as const;
    const larger = setup({ ...board, outline });
    expect(larger.lattice.ix0).toBeLessThan(plain.lattice.ix0);
    const inner = columnsOf(plain.lattice).filter((column) => {
      const { x, y } = pointOf(plain.lattice, column);
      return x > 20_000 && x < 580_000 && y < -20_000 && y > -280_000;
    });
    expect(inner.length).toBeGreaterThan(100_000);
    const changed = inner.filter((column) => {
      const { x, y } = pointOf(plain.lattice, column);
      const other = columnOf(larger.lattice, x / larger.lattice.pitch, y / larger.lattice.pitch);
      return larger.maps.wireOwner(0, 0, other) !== plain.maps.wireOwner(0, 0, column);
    });
    expect(changed).toEqual([]);
  });
});

describe('two wires of the finest class on parallel rows', () => {
  const { board } = loadBoard(`(pcb rows (resolution um 10) (unit um)
    (structure (layer F (type signal)) (boundary (path pcb 0 0 0 10000 0 10000 10000 0 10000 0 0)) (via V) (rule (width 200) (clearance 200)))
    (placement (component I (place J1 0 0 front 0)))
    (library (image I (pin P 1 9000 1000) (pin P 2 9000 9000)) (padstack P (shape (circle F 200))) (padstack V (shape (circle F 600))))
    (network (net A) (net B (pins J1-1 J1-2)))
    (wiring (wire (path F 200 2034 5085 7119 5085)(net A))))`);
  const { profiles, lattice, maps } = setup(board);
  const rowLegal = (iy: number): boolean => [30, 40, 50, 60].every((ix) => wireLegal(maps, 1, profiles.wireOf(1), 0, columnOf(lattice, ix, iy)));

  it('are legal k nodes apart, and not k - 1', () => {
    expect(lattice.pitch).toBe(1017);
    expect([46, 47, 53, 54].map(rowLegal)).toEqual([true, false, false, true]);
  });

  it('are k nodes apart for the verifier too', () => {
    const wire = (iy: number): Wiring => ({ wires: [{ net: 1, layer: 0, width: 2000, points: [pointAt(30, iy), pointAt(60, iy)], origin: 'router' }], vias: [] });
    const pointAt = (ix: number, iy: number): Point => ({ x: ix * lattice.pitch, y: iy * lattice.pitch });
    const kinds = (iy: number): string[] => verifyBoard(board, wire(iy)).routerIntroduced.map(({ kind }) => kind).filter((kind) => kind !== 'dangling');
    expect(kinds(54)).toEqual([]);
    expect(kinds(53)).toEqual(['clearance']);
  });
});

it.each([32_767, 32_768, 70_000])('the owner of a node can be the last of %d nets', (count) => {
  const { board } = loadBoard(readFixture('router/static/obstacles.dsn'));
  const last = count - 1;
  const unused = Array.from({ length: count - board.nets.length }, (_, index) => ({ id: board.nets.length + index, name: `N${index}`, classId: 0, pads: [] }));
  const pads = board.pads.map((pad) => (pad.net === null ? { ...pad, net: last } : pad));
  const { lattice, maps } = setup({ ...board, nets: [...board.nets, ...unused], pads });
  const column = columnOf(lattice, Math.round(250_000 / lattice.pitch), Math.round(-50_000 / lattice.pitch));
  expect(maps.wireOwner(0, 0, column)).toBe(count);
  expect([wireLegal(maps, last, 0, 0, column), wireLegal(maps, 0, 0, 0, column)]).toEqual([true, false]);
});

/** Returns a function that gives integers from 0 to below `bound`, from a fixed Lehmer sequence. */
function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
}

/** The layer types of the random boards. A `plane` is a power layer with a plane, which is not routable. */
const STACKS: readonly (readonly ('signal' | 'plane')[])[] = [
  ['signal'],
  ['signal', 'plane'],
  ['signal', 'signal'],
  ['signal', 'plane', 'signal'],
  ['signal', 'signal', 'signal'],
  ['signal', 'plane', 'signal', 'signal'],
  ['signal', 'signal', 'signal', 'signal'],
];

/**
 * A board of 6 by 6 mm with pads of every shape at any angle, some of them without a net, an input wire and via
 * per net, and openings and rule areas anywhere. The classes of A and B share a wire profile.
 */
function randomBoard(stack: (typeof STACKS)[number], random: (bound: number) => number): Board {
  const at = (): string => `${400 + random(52_000) / 10} ${400 + random(52_000) / 10}`;
  const layers = stack.map((_, id) => `L${id}`);
  const onAll = (shape: (layer: string) => string): string => layers.map((layer) => `(shape ${shape(layer)})`).join(' ');
  const anyLayer = (): string => `L${random(stack.length)}`;
  const square = (layer: string): string => {
    const [x, y, size] = [random(5000), random(5000), 300 + random(900)];
    return `(polygon ${layer} 0 ${x} ${y} ${x + size} ${y} ${x + size} ${y + size} ${x} ${y + size} ${x} ${y})`;
  };
  const window = (): string => '(polygon signal 0 3000 3000 3200 3000 3200 3200 3000 3000)';
  const shapes = ['Round', 'Oval', 'Rect', 'Arrow', 'Through'];
  const pads = Array.from({ length: 11 }, (_, id) => id);
  const { board } = loadBoard(`(pcb random (resolution um 10) (unit um)
    (structure
      ${stack.map((type, id) => `(layer L${id} (type ${type === 'plane' ? 'power' : 'signal'}))`).join(' ')}
      (boundary (path pcb 0 0 0 6000 0 6000 5400 5400 6000 0 6000 0 0))
      ${stack.map((type, id) => (type === 'plane' ? `(plane GND (polygon L${id} 0 0 0 6000 0 6000 6000 0 6000 0 0))` : '')).join(' ')}
      (keepout "" ${square('signal')} (window ${window()}))
      (keepout "" ${square(anyLayer())}) (keepout "" ${square(anyLayer())}) (via_keepout "" ${square(anyLayer())})
      (via Small Large) (rule (width 200) (clearance 150) (clearance 50 (type smd_smd))))
    (placement ${pads.map((id) => `(component I${id} (place J${id} ${at()} front ${random(24) * 15}))`).join(' ')})
    (library
      ${pads.map((id) => `(image I${id} (pin ${shapes[random(shapes.length)]} 1 0 0) ${id < 2 ? `(keepout "" (circle L0 ${300 + random(900)} ${id * 2000} 0))` : ''})`).join('\n')}
      (padstack Round (shape (circle L0 700))) (padstack Oval (shape (path L0 500 -400 0 400 100)))
      (padstack Rect (shape (rect L0 -500 -200 500 200))) (padstack Arrow (shape (polygon L0 0 -500 -400 500 0 -500 400 -200 0 -500 -400)))
      (padstack Through ${onAll((layer) => `(circle ${layer} 800)`)})
      (padstack Small ${onAll((layer) => `(circle ${layer} 600)`)}) (padstack Large ${onAll((layer) => `(circle ${layer} 800)`)}))
    (network (net A (pins J0-1 J1-1 J2-1)) (net B (pins J3-1 J4-1 J5-1)) (net Wide (pins J6-1 J7-1 J8-1))
      (class One A (circuit (use_via Small)) (rule (width 200) (clearance 200)))
      (class Two B (circuit (use_via Large)) (rule (width 200) (clearance 200)))
      (class Three Wide (circuit (use_via Small)) (rule (width 350) (clearance 300))))
    (wiring ${['A', 'B', 'Wide'].map((net) => `(wire (path ${anyLayer()} 250 ${at()} ${at()})(net ${net})) (via Large ${at()} (net ${net}))`).join(' ')}
      (wire (path ${anyLayer()} 250 ${at()} ${at()}))))`);
  // As the router sees it, because the verifier holds new wires to that.
  return withoutAdoption(board);
}

/** Cases of every stack of layers, at the pitch of the rules and at one that is coarser than width + clearance. */
const CASES = STACKS.flatMap((stack) => {
  const routable = stack.filter((type) => type === 'signal').length;
  return [
    { stack, cap: Infinity, runs: 1 },
    { stack, cap: 120 * routable, runs: 25 },
  ];
}).map((parts, index) => ({
  ...parts,
  name: `${parts.stack.join('-')}${parts.cap === Infinity ? '' : ' coarse'}`,
  seed: 20261217 + index,
}));

describe('random boards', () => {
  it.each(CASES)('follow the legality rule at every node: $name', ({ stack, cap, runs, seed }) => {
    const random = generator(seed);
    const wrong: string[] = [];
    let [legalNodes, illegalNodes] = [0, 0];

    const compare = (found: Setup, net: NetId): void => {
      const { board, rules, profiles, lattice, maps } = found;
      const viaRadius = rules.viaDiameter(net) / 2;
      /** Every shape that a wire or via of the net must keep away from, and how far the centre line must be. */
      const foreign = (kind: 'wire' | 'via', radius: number, onLayer: (layer: number) => boolean): { shape: Shape; reach: number }[] => {
        const items = [
          ...copperItems(board, EMPTY_WIRING)
            .filter(({ rule }) => rule.net !== net)
            .flatMap(({ rule, copper }) => copper.filter(({ layer }) => onLayer(layer)).map(({ shape }) => ({ shape, required: rules.required({ kind, net }, rule) }))),
          ...(board.outline?.enforced ? [{ shape: board.outline.shape, required: 2500 }] : []),
          ...board.cutouts.filter(({ exemptNet }) => exemptNet !== net).map(({ shape }) => ({ shape, required: 2500 })),
          ...board.holes.filter(({ exemptNet }) => exemptNet !== net).map(({ shape }) => ({ shape, required: 3000 })),
          ...board.ruleAreas
            .filter(({ enforced, layer, blocks }) => enforced && onLayer(layer) && (kind === 'via' || blocks === 'wires-and-vias'))
            .map(({ shape }) => ({ shape, required: 0 })),
        ];
        return items.map(({ shape, required }) => ({ shape, reach: rho(radius + shape.radius + required + GUARD, lattice.pitch) }));
      };
      const check = (what: string, node: Point, actual: boolean, expected: boolean): void => {
        if (actual !== expected) wrong.push(`net ${net}, ${what} at ${node.x} ${node.y}: ${actual}`);
        if (expected) legalNodes += 1;
        else illegalNodes += 1;
      };
      const clear = (node: Point, items: readonly { shape: Shape; reach: number }[]): boolean =>
        items.every(({ shape, reach }) => pointSkeletonDistance(node, shape.skeleton) >= reach - EPS);

      const viaItems = foreign('via', viaRadius, () => true);
      const padShapes = board.pads.flatMap(({ copper }) => copper.map(({ shape }) => shape));
      const wireItems = lattice.layers.map((slotLayer) => foreign('wire', rules.wireWidth(net) / 2, (layer) => layer === slotLayer));
      for (const column of columnsOf(lattice)) {
        const node = pointOf(lattice, column);
        wireItems.forEach((items, slot) => check(`wire in slot ${slot}`, node, wireLegal(maps, net, profiles.wireOf(net), slot, column), clear(node, items)));
        const onPad = padShapes.some((shape) => gap(circle(node, viaRadius), shape) <= EPS);
        check('via', node, viaLegal(maps, net, profiles.viaOf(net), column), !onPad && clear(node, viaItems));
      }
    };
    for (let run = 0; run < runs; run++) {
      const found = setup(randomBoard(stack, random), { maxLatticeNodes: cap, edgeClearance: 250, holeClearance: 300 });
      for (const net of activeNets(found)) compare(found, net);
    }
    expect(wrong).toEqual([]);
    expect(Math.min(legalNodes, illegalNodes)).toBeGreaterThan(50);
  });

  it.each(CASES)('have no violation along any path over legal nodes: $name', ({ stack, cap, runs, seed }) => {
    const options = { edgeClearance: 250, holeClearance: 300 };
    const random = generator(seed + 1000);
    let copper = 0;
    for (let run = 0; run < runs; run++) {
      const found = setup(randomBoard(stack, random), { ...options, maxLatticeNodes: cap });
      if (cap !== Infinity) expect(found.lattice.pitch).toBeGreaterThan(found.profiles.finest);
      for (const net of activeNets(found)) {
        const routed = allLegalCopper(found, net);
        copper += routed.wires.length + routed.vias.length;
        const violations = verifyBoard(found.board, routed, options).routerIntroduced;
        expect(violations.filter(({ kind }) => ['clearance', 'short', 'edge', 'hole', 'rule-area'].includes(kind))).toEqual([]);
      }
    }
    expect(copper).toBeGreaterThan(100);
  }, 30_000);
});

/**
 * Every path over legal nodes at once: a wire along each longest run of legal nodes in each of the four
 * directions, so that every lattice edge between two legal nodes is in one, and a via at each legal column.
 */
function allLegalCopper({ board, profiles, lattice, rules, maps }: Setup, net: NetId): Wiring {
  const { ix0, iy0, nx, ny, layers } = lattice;
  const inside = (ix: number, iy: number): boolean => ix >= ix0 && ix < ix0 + nx && iy >= iy0 && iy < iy0 + ny;
  const wires = layers.flatMap((layer, slot): Wire[] => {
    const legal = (ix: number, iy: number): boolean => inside(ix, iy) && wireLegal(maps, net, profiles.wireOf(net), slot, columnOf(lattice, ix, iy));
    return columnsOf(lattice).flatMap((column) => {
      const [ix, iy] = [ix0 + (column % nx), iy0 + Math.floor(column / nx)];
      return [[1, 0], [0, 1], [1, 1], [1, -1]].flatMap(([dx = 0, dy = 0]): Wire[] => {
        if (!legal(ix, iy) || legal(ix - dx, iy - dy)) return [];
        let length = 0;
        while (legal(ix + (length + 1) * dx, iy + (length + 1) * dy)) length += 1;
        if (length === 0) return [];
        const end = pointOf(lattice, columnOf(lattice, ix + length * dx, iy + length * dy));
        return [{ net, layer, width: rules.wireWidth(net), points: [pointOf(lattice, column), end], origin: 'router' }];
      });
    });
  });
  const via = board.classes[board.nets[net]?.classId ?? -1]?.via ?? -1;
  const vias = columnsOf(lattice)
    .filter((column) => viaLegal(maps, net, profiles.viaOf(net), column))
    .map((column): Via => ({ net, at: pointOf(lattice, column), via, origin: 'router' }));
  return { wires, vias };
}

describe('from DSN to SES', () => {
  /** A shortest path over legal nodes between two nodes on slot 0, by breadth-first search. */
  function connect({ board, profiles, lattice, rules, maps }: Setup, net: NetId, from: number, to: number): Wiring {
    const { nx, ny, layers } = lattice;
    const size = nx * ny;
    const legal = (slot: number, column: number): boolean => wireLegal(maps, net, profiles.wireOf(net), slot, column);
    const before = new Map<number, number>([[from, from]]);
    for (const state of before.keys()) {
      const [slot, column] = [Math.floor(state / size), state % size];
      const visit = (nextSlot: number, next: number): void => {
        const key = nextSlot * size + next;
        if (!before.has(key) && legal(nextSlot, next)) before.set(key, state);
      };
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          const [ix, iy] = [(column % nx) + dx, Math.floor(column / nx) + dy];
          if (ix >= 0 && ix < nx && iy >= 0 && iy < ny) visit(slot, iy * nx + ix);
        }
      }
      if (viaLegal(maps, net, profiles.viaOf(net), column)) layers.forEach((_, other) => visit(other, column));
    }
    const wires: Wire[] = [];
    const vias: Via[] = [];
    for (let state = to; state !== from; ) {
      const previous = before.get(state);
      if (previous === undefined) throw new Error('there is no path');
      const [a, b] = [pointOf(lattice, previous % size), pointOf(lattice, state % size)];
      const layer = layers[Math.floor(state / size)] ?? -1;
      if (previous % size === state % size) vias.push({ net, at: a, via: board.classes[board.nets[net]?.classId ?? -1]?.via ?? -1, origin: 'router' });
      else wires.push({ net, layer, width: rules.wireWidth(net), points: [a, b], origin: 'router' });
      state = previous;
    }
    return { wires, vias };
  }

  it('connects two pads across a wire and a rule area without a violation', () => {
    const dsn = readFixture('router/static/crossing.dsn');
    const { board } = loadBoard(dsn);
    const found = setup(board);
    const [from = -1, to = -1] = board.pads
      .filter(({ net }) => net === 0)
      .map(({ center }) => columnOf(found.lattice, center.x / found.lattice.pitch, center.y / found.lattice.pitch));
    const routed = connect(found, 0, from, to);
    expect(new Set(routed.wires.map(({ layer }) => layer))).toEqual(new Set([0, 2]));
    expect(routed.vias).toHaveLength(2);
    const before = verifyBoard(board, EMPTY_WIRING);
    expect([before.unrouted, before.preExisting]).toEqual([1, []]);
    const report = verifySes(dsn, writeSes(board, routed));
    expect([report.unrouted, report.routerIntroduced, report.preExisting]).toEqual([0, [], []]);
  });
});
