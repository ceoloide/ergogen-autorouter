import { describe, expect, it } from 'vitest';
import { verifySes } from '../../src/api.js';
import { autoroute } from '../../src/autoroute.js';
import { contains } from '../../src/geom/distance.js';
import { type Point, sqDist } from '../../src/geom/point.js';
import { type Board, EMPTY_WIRING, type Via, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { cleanupWiring } from '../../src/router/cleanup.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';
import { buildClean, dsn } from '../model/build/dsn.js';

type XY = readonly [x: number, y: number];

const [A, B] = [0, 1];
const [FRONT, BACK] = [0, 1];

// Net A has pads on the front, with a radius of 5000 units, and T on both layers. Its input wire on the back ends
// in the input via at H. Net B has two pads on the front. Vias have a radius of 3000, and wires are 2000 wide.
const P: XY = [0, 0];
const Q: XY = [100000, 0];
const R: XY = [200000, 0];
const T: XY = [100000, 100000];
const G: XY = [0, 200000];
const H: XY = [100000, 200000];
const DSN = dsn({
  placement: '(component Pads (place J1 0 0 front 0))',
  library: `(image Pads (pin Front p 0 0) (pin Front q 10000 0) (pin Front r 20000 0) (pin Through t 10000 10000)
      (pin Front b1 0 -10000) (pin Front b2 20000 -10000))
    (padstack Front (shape (circle F 1000)) (attach off))
    (padstack Through (shape (circle F 1000)) (shape (circle B 1000)) (attach off))`,
  network: `(net A (pins J1-p J1-q J1-r J1-t)) (net B (pins J1-b1 J1-b2))
    (class Default A B (circuit (use_via V)) (rule (width 200) (clearance 200)))`,
  wiring: '(wire (path B 200 0 20000 10000 20000)(net A)(type protect)) (via V 10000 20000 (net A)(type protect))',
});
const board = buildClean(DSN);

const wire = (points: readonly XY[], { net = A, layer = FRONT, width = 2000 }: Partial<Pick<Wire, 'net' | 'layer' | 'width'>> = {}): Wire => ({
  net,
  layer,
  width,
  points: points.map(([x, y]) => ({ x, y })),
  origin: 'router',
});
const via = ([x, y]: XY, net = A): Via => ({ net, at: { x, y }, via: 0, origin: 'router' });

function wiring(items: readonly (Wire | Via)[]): Wiring {
  return {
    wires: items.filter((item): item is Wire => 'points' in item),
    vias: items.filter((item): item is Via => 'via' in item),
  };
}

function lengthOf({ wires }: Wiring): number {
  const lengths = wires.flatMap(({ points }) => points.slice(1).map((to, index) => Math.sqrt(sqDist(points[index] ?? to, to))));
  return lengths.reduce((sum, length) => sum + length, 0);
}

/** Checks what cleaning must keep in any wiring, and returns the result. */
function clean(routed: Wiring, on: Board = board): Wiring {
  const cleaned = cleanupWiring(on, routed);
  expect(cleanupWiring(on, cleaned)).toEqual(cleaned);
  expect(lengthOf(cleaned)).toBeLessThanOrEqual(lengthOf(routed) + 1e-3);
  const [before, after] = [verifyBoard(on, routed), verifyBoard(on, cleaned)];
  expect(after.unrouted).toBe(before.unrouted);
  expect(after.preExisting).toEqual(before.preExisting);
  for (const { kind } of after.routerIntroduced) {
    const count = ({ routerIntroduced }: typeof before): number => routerIntroduced.filter((violation) => violation.kind === kind).length;
    expect(count(after), kind).toBeLessThanOrEqual(count(before));
  }
  return cleaned;
}

const expectCleaned = (items: readonly (Wire | Via)[], expected: readonly (Wire | Via)[]): void =>
  expect(clean(wiring(items))).toEqual(wiring(expected));
const expectUnchanged = (items: readonly (Wire | Via)[]): void => expectCleaned(items, items);

describe('merging', () => {
  it('joins consecutive collinear segments of a wire, in any direction', () => {
    expectCleaned([wire([P, [20000, 0], [50000, 0], Q])], [wire([P, Q])]);
    expectCleaned([wire([Q, [100000, 30000], [100000, 60000], T])], [wire([Q, T])]);
    expectCleaned([wire([P, [30000, 30000], [40000, 40000], T])], [wire([P, T])]);
    expectCleaned([wire([P, [30000, 10000], [60000, 20000], [60000, 0], Q])], [wire([P, [60000, 20000], [60000, 0], Q])]);
  });

  it('drops segments without a length', () => {
    expectCleaned([wire([P, P, [50000, 0], [50000, 0], Q])], [wire([P, Q])]);
    expectCleaned([wire([P, P])], []);
  });

  it.each([
    ['end to start', [P, [50000, 0]], [[50000, 0], Q, T], [P, Q, T]],
    ['end to end', [P, [50000, 0]], [T, Q, [50000, 0]], [P, Q, T]],
    ['start to start', [[50000, 0], P], [[50000, 0], Q, T], [T, Q, P]],
    ['start to end', [[50000, 0], P], [T, Q, [50000, 0]], [T, Q, P]],
  ] satisfies [string, XY[], XY[], XY[]][])('joins two wires that continue each other, %s, in the direction of the first', (_, first, second, expected) => {
    expectCleaned([wire(first), wire(second)], [wire(expected)]);
  });

  it('joins a chain of wires in any order, at the place of the first', () => {
    const other = wire([[0, -100000], [200000, -100000]], { net: B });
    const parts = [wire([[60000, 0], Q]), other, wire([P, [30000, 0]]), wire([[60000, 0], [30000, 0]])];
    expectCleaned(parts, [wire([P, Q]), other]);
  });

  it('joins wires across a pad of full width', () => {
    expectCleaned([wire([P, Q]), wire([Q, R])], [wire([P, R])]);
  });

  it('keeps the order of the wires, also between nets', () => {
    const inB = (y: number): Wire => wire([[0, -100000], [50000, y], [200000, -100000]], { net: B });
    expectUnchanged([wire([P, Q]), inB(-110000), wire([P, T]), inB(-120000), wire([Q, T])]);
  });

  it('keeps apart wires that turn, branch, or differ in net, layer or width', () => {
    expectUnchanged([wire([P, [50000, 50000]]), wire([[50000, 50000], Q])]);
    expectUnchanged([wire([P, [50000, 0]]), wire([[50000, 0], Q]), wire([[50000, 0], T])]);
    expectUnchanged([wire([P, [50000, 0]]), wire([[50000, 0], Q], { width: 1500 })]);
    expectUnchanged([wire([P, [50000, 50000]]), via([50000, 50000]), wire([[50000, 50000], T], { layer: BACK })]);
    // Copper of net B that ends where a wire of net A ends is no branch of it, and is not joined to it.
    const foreign = wire([[0, -100000], [50000, 0], [200000, -100000]], { net: B });
    expectCleaned([wire([P, [50000, 0]]), foreign, wire([[50000, 0], Q])], [wire([P, Q]), foreign]);
  });

  it('keeps a vertex where a branch meets a straight wire outside fixed copper, and joins through one in a pad', () => {
    const branch = wire([[50000, 0], T]);
    expectUnchanged([wire([P, [50000, 0], Q]), branch]);
    expectCleaned([wire([P, [20000, 0], [50000, 0], Q]), branch], [wire([P, [50000, 0], Q]), branch]);
    const fromPad = wire([Q, T]);
    expectCleaned([wire([P, Q, R]), fromPad], [wire([P, R]), fromPad]);
  });

  it('never joins a way that turns back', () => {
    expectUnchanged([wire([P, R, Q, T])]);
  });

  it('keeps necked segments that end in a pad', () => {
    const necked = { width: 1200 };
    // The wires of full width below hold the far ends.
    const rest = [wire([[60000, 0], [60000, 50000], T]), wire([[140000, 0], [140000, 50000], T])];
    expectUnchanged([wire([[60000, 0], Q], necked), wire([Q, [140000, 0]], necked), ...rest]);
    expectUnchanged([wire([[60000, 0], Q, [140000, 0]], necked), ...rest]);
    expectUnchanged([wire([P, R], necked)]);
    expectCleaned([wire([P, [50000, 0]], necked), wire([[50000, 0], Q], necked)], [wire([P, Q], necked)]);
  });

  it('does not make a wire that ends only in itself', () => {
    // A loop from (50000, 0) back to it. If all its wires were joined, the result would end in its own copper.
    const start = wire([P, [50000, 0], [80000, 0]]);
    for (const loop of [
      [start, wire([[80000, 0], [90000, 0], [90000, 40000], [50000, 40000], [50000, 0]])],
      [wire([P, [30000, 0]]), wire([[30000, 0], [90000, 0], [90000, 20000]]), wire([[90000, 20000], [90000, 40000], [50000, 40000], [50000, 0]])],
    ]) {
      expect(verifyBoard(board, clean(wiring(loop))).routerIntroduced).toEqual([]);
    }
  });
});

describe('pruning', () => {
  it('removes a dead end from its tip to the branch', () => {
    const stub = [wire([[50000, 0], [50000, 20000]]), wire([[50000, 20000], [60000, 30000], [70000, 30000]])];
    expectCleaned([wire([P, [50000, 0]]), ...stub, wire([[50000, 0], Q])], [wire([P, Q])]);
  });

  it('removes wires that reach no pad, and one that reaches only one', () => {
    expectCleaned([wire([[20000, 50000], [50000, 50000], [70000, 70000]]), wire([P, [50000, 0]])], []);
  });

  it('cuts a wire where another one meets it, at a vertex or not', () => {
    const branch = wire([[50000, 0], T]);
    expectCleaned([wire([P, [50000, 0], [80000, 0]]), branch], [wire([P, [50000, 0]]), branch]);
    expectCleaned([wire([P, [80000, 0]]), branch], [wire([P, [50000, 0]]), branch]);
  });

  it('cuts two wires where they cross, if that is on the unit grid', () => {
    const cross = [wire([P, [80000, 80000]]), wire([Q, [20000, 80000]])];
    expectCleaned(cross, [wire([P, [50000, 50000]]), wire([Q, [50000, 50000]])]);
  });

  it('cuts a wire that runs past the centre of a pad or input via, or over an input wire', () => {
    expectCleaned([wire([P, [150000, 0]])], [wire([P, Q])]);
    expectCleaned([wire([T, [100000, 250000]])], [wire([T, H])]);
    const down = (end: number): Wire => wire([[50000, 150000], [50000, end]], { layer: BACK });
    const rest = [via([50000, 150000]), wire([[50000, 150000], P])];
    expectCleaned([down(250000), ...rest], [down(200000), ...rest]);
  });

  it('keeps a wire that ends anywhere in fixed copper of its net on its layer', () => {
    expectUnchanged([wire([[4000, 3000], [97000, -4000]])]);
    expectUnchanged([wire([T, [30000, 199500]], { layer: BACK }), wire([T, [102000, 198000]])]);
  });

  it('removes a wire whose end is in copper of another layer or net', () => {
    expectCleaned([wire([T, Q], { layer: BACK })], []);
    expectCleaned([wire([T, G])], []);
    expectCleaned([wire([P, [0, -100000]])], []);
  });

  it('removes a wire that only touches a pad with its edge, which the verifier reports as dangling', () => {
    expectUnchanged([wire([P, [95000, 0]])]);
    const touching = wiring([wire([P, [94999, 0]])]);
    expect(verifyBoard(board, touching).routerIntroduced).toMatchObject([{ kind: 'dangling' }]);
    expect(cleanupWiring(board, touching)).toEqual(EMPTY_WIRING);
  });

  it('removes wires that lie on top of each other and lead nowhere', () => {
    const trunk = wire([P, Q]);
    expectCleaned([trunk, wire([[50000, 0], [50000, 30000]]), wire([[50000, 40000], [50000, 0]], { width: 1500 })], [trunk]);
  });

  it('keeps the rest of the board out of it', () => {
    const before = JSON.stringify(board);
    const routed = wiring([wire([P, [50000, 0], [80000, 0]]), via([80000, 0])]);
    const copy = structuredClone(routed);
    cleanupWiring(board, routed);
    expect(routed).toEqual(copy);
    expect(JSON.stringify(board)).toBe(before);
    expect(cleanupWiring(board, EMPTY_WIRING)).toEqual(EMPTY_WIRING);
  });
});

describe('vias', () => {
  const corner: XY = [50000, 50000];

  it('keeps a via that joins wires of two layers', () => {
    expectUnchanged([wire([P, corner]), via(corner), wire([corner, T], { layer: BACK })]);
    // Also in the middle of a segment.
    expectUnchanged([wire([P, T]), via(corner), wire([corner, [50000, 200000]], { layer: BACK })]);
  });

  it('keeps a via that joins a wire to input wiring on another layer', () => {
    expectUnchanged([wire([P, [50000, 200000]]), via([50000, 200000])]);
  });

  it('removes a via at the end of a wire, and the wire with it', () => {
    expectCleaned([wire([P, corner]), via(corner), wire([P, Q])], [wire([P, Q])]);
    expectCleaned([via(corner), via(T)], [via(T)]);
  });

  it('removes a dead branch over several layers, and then joins the wires that the via kept apart', () => {
    const stub = [via([50000, 0]), wire([[50000, 0], corner], { layer: BACK }), via(corner), wire([corner, [60000, 50000]])];
    expectCleaned([wire([P, [50000, 0]]), ...stub, wire([[50000, 0], Q])], [wire([P, Q])]);
  });

  it('does not join two wires at a via that stays', () => {
    expectUnchanged([wire([P, [50000, 0]]), wire([[50000, 0], Q]), via([50000, 0]), wire([[50000, 0], T], { layer: BACK })]);
  });

  it('does not take a via of another net for an attachment', () => {
    expectCleaned([wire([P, corner]), via(corner, B), wire([corner, T], { layer: BACK })], []);
  });
});

/** Returns a function that gives integers from 0 to below `bound`. */
function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
}

describe('random routed trees with dead ends', () => {
  const STEP = 10000;
  interface Node extends Point {
    readonly layer: number;
  }

  /** A walk over both layers that never turns back, as the wires and vias that a router would lay. */
  function walk(random: (bound: number) => number, from: Node, to: Node | undefined): { nodes: Node[]; items: (Wire | Via)[] } {
    const nodes = [from];
    const items: (Wire | Via)[] = [];
    const [signX, signY] = to === undefined ? [random(2) * 2 - 1, random(2) * 2 - 1] : [Math.sign(to.x - from.x), Math.sign(to.y - from.y)];
    let points: Point[] = [from];
    let at = from;
    const endWire = (): void => {
      if (points.length > 1) items.push({ ...wire(points.map(({ x, y }): XY => [x, y])), layer: at.layer });
      points = [at];
    };
    const changeLayer = (): void => {
      endWire();
      items.push(via([at.x, at.y]));
      at = { ...at, layer: 1 - at.layer };
      nodes.push(at);
    };
    for (let left = 1 + random(6); to === undefined ? left > 0 : at.x !== to.x || at.y !== to.y; left--) {
      const move = random(4);
      if (move === 3) {
        if (random(2) === 0) changeLayer();
        continue;
      }
      const x = move === 1 || at.x === to?.x ? at.x : at.x + signX * STEP;
      const y = move === 2 || at.y === to?.y ? at.y : at.y + signY * STEP;
      if (x === at.x && y === at.y) continue;
      at = { ...at, x, y };
      nodes.push(at);
      points.push(at);
      // A wire may stop here, and the next one goes on.
      if (random(5) === 0) endWire();
    }
    if (to !== undefined && at.layer !== to.layer) changeLayer();
    endWire();
    return { nodes, items };
  }

  it.each(['with every grid point as a vertex', 'with vertices at the bends only'])('%s', (mode) => {
    const random = generator(20261217);
    const pads = [P, Q, R, T].map(([x, y]): Node => ({ x, y, layer: FRONT }));
    const bendsOnly = ({ points, ...rest }: Wire): Wire => ({
      ...rest,
      points: points.filter((point, index) => {
        const [before, after] = [points[index - 1], points[index + 1]];
        return before === undefined || after === undefined || point.x - before.x !== after.x - point.x || point.y - before.y !== after.y - point.y;
      }),
    });
    let shortened = 0;
    let keptVias = 0;
    for (let run = 0; run < 300; run++) {
      const tree: Node[] = pads.slice(0, 1);
      const items: (Wire | Via)[] = [];
      const pick = (): Node => tree[random(tree.length)] ?? { x: 0, y: 0, layer: FRONT };
      const add = ({ nodes, items: added }: ReturnType<typeof walk>): void => {
        tree.push(...nodes);
        items.push(...added);
      };
      for (const pad of pads.slice(1)) add(walk(random, pad, pick()));
      // Net B, and the input wiring of net A, which its via makes a part to join, are left.
      expect(verifyBoard(board, wiring(items)).unrouted).toBe(2);
      for (let stubs = random(6); stubs > 0; stubs--) add(walk(random, pick(), undefined));
      // The order and the directions of the wires do not matter.
      const shuffled = items
        .map((item) => ({ item, order: random(2 ** 20) }))
        .sort((a, b) => a.order - b.order)
        .map(({ item }) => ('points' in item && random(2) === 0 ? { ...item, points: [...item.points].reverse() } : item));
      const { wires, vias } = wiring(shuffled);
      const routed = { wires: mode.includes('bends') ? wires.map(bendsOnly) : wires, vias };

      const cleaned = clean(routed);
      const report = verifyBoard(board, cleaned);
      expect(report.unrouted).toBe(2);
      expect(report.routerIntroduced.filter(({ kind }) => kind === 'dangling')).toEqual([]);
      expect(cleaned.wires.every(({ width, origin }) => width === 2000 && origin === 'router')).toBe(true);
      if (lengthOf(cleaned) < lengthOf(routed) - 1) shortened++;
      keptVias += cleaned.vias.length;
    }
    expect(shortened).toBeGreaterThan(150);
    expect(keptVias).toBeGreaterThan(300);
  });
});

describe('DSN to SES', () => {
  it('turns a complete routing with dead ends into one without violations', () => {
    const routed = wiring([
      wire([P, [50000, 0]]),
      wire([[50000, 0], Q, [150000, 0]]),
      wire([R, [150000, 0]]),
      wire([[50000, 0], [50000, 30000]]),
      via([50000, 30000]),
      wire([[50000, 30000], [80000, 30000]], { layer: BACK }),
      wire([Q, [100000, 50000], T]),
      wire([T, [100000, 150000], H, [100000, 240000]], { layer: BACK }),
      wire([[0, -100000], [100000, -100000]], { net: B }),
      wire([[200000, -100000], [100000, -100000]], { net: B }),
    ]);
    const dangling = verifySes(DSN, writeSes(board, routed)).routerIntroduced.map(({ kind }) => kind);
    expect(dangling).toEqual(['dangling', 'dangling']);

    const cleaned = cleanupWiring(board, routed);
    expect(cleaned).toEqual(
      wiring([wire([P, R]), wire([Q, T]), wire([T, H], { layer: BACK }), wire([[0, -100000], [200000, -100000]], { net: B })]),
    );
    expect(verifySes(DSN, writeSes(board, cleaned))).toMatchObject({ unrouted: 0, routerIntroduced: [], preExisting: [] });
  });

  it('routes three pads with the wire to the third ending at a vertex of the wire that it meets, cleanly', async () => {
    // The wire between the two pads above is straight, and the wire up from the third meets it in the middle.
    const tee = readFixture('router/wiring/tee.dsn');
    const result = await autoroute(tee);
    expect([result.status, verifySes(tee, result.ses).routerIntroduced]).toEqual(['complete', []]);
    const { board: loaded } = loadBoard(tee);
    const wires = parseSes(result.ses, loaded).content?.routed.wires ?? [];
    const inPad = (layer: number, p: Point): boolean => loaded.pads.some(({ copper }) => copper.some((piece) => piece.layer === layer && contains(piece.shape, p)));
    const ends = wires.flatMap(({ layer, points }, index) =>
      [points[0], points.at(-1)].filter((end): end is Point => end !== undefined && !inPad(layer, end)).map((end) => ({ index, layer, end })),
    );
    expect(ends.length).toBeGreaterThan(0);
    for (const { index, layer, end } of ends) {
      expect(wires.some((other, at) => at !== index && other.layer === layer && other.points.some((p) => sqDist(p, end) === 0))).toBe(true);
    }
  });
});
