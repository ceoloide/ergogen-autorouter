import { describe, expect, it } from 'vitest';
import { gap } from '../../src/geom/distance.js';
import type { Point } from '../../src/geom/point.js';
import { type Board, EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { type RuleOptions, resolveRules } from '../../src/model/rules.js';
import { copperItems } from '../../src/verify/clearance.js';
import type { Violation } from '../../src/verify/report.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';
import { type Sections, buildClean, dsn } from '../model/build/dsn.js';

/**
 * A board with the pads of `pins`, such as `Front 1 0 0`, as component J1, and the nets A (200 µm), B (200 µm)
 * and Wide (300 µm). The structure clearance is 150 µm.
 */
function board(pins: string, nets: { A?: string; B?: string; Wide?: string }, sections: Sections = {}): Board {
  const net = (name: 'A' | 'B' | 'Wide'): string => `(net ${name} ${nets[name] === undefined ? '' : `(pins ${nets[name]})`})`;
  return buildClean(
    dsn({
      rule: '(rule (width 200) (clearance 150))',
      placement: '(component Pads (place J1 0 0 front 0))',
      library: `(image Pads ${pins})
        (padstack Front (shape (circle F 1000))) (padstack Back (shape (circle B 1000)))
        (padstack Through (shape (circle F 1000)) (shape (circle B 1000)))
        (padstack Square (shape (rect F -500 -500 500 500))) (padstack Small (shape (rect F -100 -100 100 100)))`,
      network: `${net('A')} ${net('B')} ${net('Wide')}
        (class Default A B (circuit (use_via V)) (rule (width 200) (clearance 200)))
        (class Wide Wide (circuit (use_via V)) (rule (width 200) (clearance 300)))`,
      ...sections,
    }),
  );
}

const preExisting = (input: Board, options?: RuleOptions): readonly Violation[] => verifyBoard(input, EMPTY_WIRING, options).preExisting;

/** The kind, gap and rule of each violation, in units and rounded to hide float noise. */
const figures = (violations: readonly Violation[]): string[] =>
  violations.map(({ kind, gap: found = NaN, required }) => `${kind} ${Number(found.toFixed(4))} < ${required}`);

describe('clearance', () => {
  it.each([
    ['above the rule', '1200.1', []],
    ['at the rule', '1200', []],
    ['below the rule', '1199.9', ['clearance 1999 < 2000']],
    ['barely apart', '1000.1', ['clearance 1 < 2000']],
    ['touching', '1000', ['short 0 < 2000']],
    ['overlapping', '900', ['short -1000 < 2000']],
  ])('of two pads %s', (_, x, expected) => {
    expect(figures(preExisting(board(`(pin Front 1 0 0) (pin Front 2 ${x} 0)`, { A: 'J1-1', B: 'J1-2' })))).toEqual(expected);
  });

  it.each([
    ['the larger class clearance', { A: 'J1-1', Wide: 'J1-2' }, '1300', '1299.9', 'clearance 2999 < 3000'],
    ['the class clearance against a pad without a net', { A: 'J1-1' }, '1200', '1199.9', 'clearance 1999 < 2000'],
  ])('uses %s', (_, nets, atRule, below, expected) => {
    expect(preExisting(board(`(pin Front 1 0 0) (pin Front 2 ${atRule} 0)`, nets))).toEqual([]);
    expect(figures(preExisting(board(`(pin Front 1 0 0) (pin Front 2 ${below} 0)`, nets)))).toEqual([expected]);
  });

  it('uses the structure clearance for a pad without a net, also if it is the largest', () => {
    const at = (x: string) => board(`(pin Front 1 0 0) (pin Front 2 ${x} 0)`, { A: 'J1-1' }, { rule: '(rule (width 200) (clearance 400))' });
    expect(preExisting(at('1400'))).toEqual([]);
    expect(figures(preExisting(at('1399.9')))).toEqual(['clearance 3999 < 4000']);
  });

  it('uses the smd_smd clearance between SMD pads only, also if it is larger than that of the classes', () => {
    const rule = (clearance: number) => ({ rule: `(rule (width 200) (clearance 150) (clearance ${clearance} (type smd_smd)))` });
    const nets = { A: 'J1-1', B: 'J1-2' };
    const pair = (other: string, x: string) => `(pin Front 1 0 0) (pin ${other} 2 ${x} 0)`;
    expect(preExisting(board(pair('Front', '1050'), nets, rule(50)))).toEqual([]);
    expect(figures(preExisting(board(pair('Front', '1049.9'), nets, rule(50))))).toEqual(['clearance 499 < 500']);
    expect(figures(preExisting(board(pair('Through', '1050'), nets, rule(50))))).toEqual(['clearance 500 < 2000']);
    expect(figures(preExisting(board(pair('Front', '1499.9'), nets, rule(500))))).toEqual(['clearance 4999 < 5000']);
  });

  it('is a short at a gap of zero, also if the rule is zero', () => {
    const zero = (x: string) =>
      buildClean(
        dsn({
          rule: '(rule (width 200) (clearance 0))',
          placement: '(component Pads (place J1 0 0 front 0))',
          library: `(image Pads (pin Square 1 0 0) (pin Square 2 ${x} 0)) (padstack Square (shape (rect F -500 -500 500 500)))`,
          network: '(net A (pins J1-1)) (net B (pins J1-2))',
        }),
      );
    expect(preExisting(zero('1000.1'))).toEqual([]);
    expect(figures(preExisting(zero('1000')))).toEqual(['short 0 < 0']);
  });

  it('measures wires and vias along the true shapes', () => {
    // The via is beside the middle of a 3-4-5 wire. From centre to centre it is 600 µm, then 599.5 µm.
    const beside = (at: string) =>
      board('', {}, { wiring: `(wire (path F 200 0 0 3000 4000)(net A)) (via V ${at} (net B))` });
    expect(preExisting(beside('1980 1640'))).toEqual([]);
    expect(preExisting(beside('1979.6 1640.3'))).toEqual([
      {
        kind: 'clearance',
        layer: 0,
        at: { x: 15000, y: 20000 },
        a: { kind: 'wire', index: 0, origin: 'input', net: 0 },
        b: { kind: 'via', index: 0, origin: 'input', net: 1 },
        gap: expect.closeTo(1995, 6),
        required: 2000,
      },
    ]);
    // Crossing wires.
    const crossing = board('', {}, { wiring: '(wire (path F 200 0 0 4000 4000)(net A)) (wire (path F 200 0 2000 4000 2000)(net B))' });
    expect(preExisting(crossing)).toMatchObject([{ kind: 'short', at: { x: 20000, y: 20000 }, gap: -2000 }]);
  });

  it('reports a pair once per shared layer, where the gap is smallest', () => {
    const nets = { A: 'J1-1', B: 'J1-2' };
    expect(preExisting(board('(pin Front 1 0 0) (pin Back 2 0 0)', nets))).toEqual([]);
    expect(preExisting(board('(pin Front 1 0 0) (pin Through 2 1100 0)', nets))).toMatchObject([{ layer: 0 }]);
    expect(preExisting(board('(pin Through 1 0 0) (pin Through 2 1100 0)', nets))).toMatchObject([{ layer: 0 }, { layer: 1 }]);
    // Every segment is too close to the pad; the third is the closest, at 650 µm from its centre.
    const around = board('(pin Front 1 0 0)', { A: 'J1-1' }, { wiring: '(wire (path F 200 -700 -700 -700 700 650 700 650 -700)(net B))' });
    const violations = preExisting(around);
    expect(violations).toHaveLength(1);
    expect(violations).toMatchObject([{ gap: 500, at: { x: 0, y: 0 } }]);
  });

  it('locates a violation of two rectangular pads on the edge that faces the other pad', () => {
    const violations = preExisting(board('(pin Square 1 0 0) (pin Small 2 700 0)', { A: 'J1-1', B: 'J1-2' }));
    expect(violations).toMatchObject([{ kind: 'clearance', gap: 1000, at: { x: 5000 } }]);
    // The small pad faces this part of the edge.
    expect(Math.abs(violations[0]?.at.y ?? NaN)).toBeLessThanOrEqual(1001);
  });

  it('does not apply within a net, between items without a net, or to planes', () => {
    expect(preExisting(board('(pin Front 1 0 0) (pin Front 2 1100 0)', { A: 'J1-1 J1-2' }))).toEqual([]);
    expect(preExisting(board('(pin Front 1 0 0) (pin Front 2 1100 0)', {}))).toEqual([]);
    const plane = '(plane B (polygon F 0 -5000 -5000 5000 -5000 5000 5000 -5000 5000))';
    expect(preExisting(board('(pin Front 1 0 0)', { A: 'J1-1' }, { structure: plane }))).toEqual([]);
  });
});

describe('outline, cutouts, holes and rule areas', () => {
  const obstacles = (): Board => {
    const { board: loaded, diagnostics } = loadBoard(readFixture('verify/clearance/obstacles.dsn'));
    expect(diagnostics).toEqual([]);
    return loaded;
  };
  const describeAll = (violations: readonly Violation[]): string[] =>
    violations.map(({ a, b, layer }, index) => `${a.kind}${a.index} ${b?.kind}${b?.index} layer ${layer}: ${figures(violations)[index]}`);

  // The wires and vias come in pairs: the first has exactly the gap of the rule, the second 0.1 µm less.
  const EXPECTED = [
    'wire1 outline0 layer 0: edge 1999 < 2000',
    'wire3 outline0 layer 0: edge 2999 < 3000',
    'wire5 outline0 layer 0: edge 1499 < 1500',
    'wire7 hole0 layer 0: hole 1499 < 1500',
    'wire9 hole1 layer 1: hole 1999 < 2000',
    'wire11 cutout0 layer 0: edge 1999 < 2000',
    'wire13 rule-area0 layer 0: rule-area -1 < 0',
    'via1 outline0 layer null: edge 1999 < 2000',
    'via3 hole1 layer null: hole 1499 < 1500',
    'via5 rule-area0 layer 0: rule-area -1 < 0',
    'via7 rule-area1 layer 1: rule-area -1 < 0',
  ];

  it('limit input wires and vias, with the structure clearance for those without a net', () => {
    const report = verifyBoard(obstacles(), EMPTY_WIRING);
    expect(describeAll(report.preExisting)).toEqual(EXPECTED);
    expect(report.routerIntroduced).toEqual([]);
    expect(report.preExisting[2]).toEqual({
      kind: 'edge',
      layer: 0,
      at: { x: 220000, y: -2499 },
      a: { kind: 'wire', index: 5, origin: 'input', net: null },
      b: { kind: 'outline', index: 0, origin: 'board', net: null },
      gap: 1499,
      required: 1500,
    });
  });

  it('limit routed wires and vias in the same way', () => {
    const { wiring, ...rest } = obstacles();
    const routed: Wiring = {
      wires: wiring.wires.map((wire) => ({ ...wire, origin: 'router' })),
      vias: wiring.vias.map((via) => ({ ...via, origin: 'router' })),
    };
    const report = verifyBoard({ ...rest, wiring: EMPTY_WIRING }, routed);
    expect(report.preExisting).toEqual([]);
    const spatial = report.routerIntroduced.filter(({ kind }) => kind === 'edge' || kind === 'hole' || kind === 'rule-area');
    expect(describeAll(spatial)).toEqual(EXPECTED);
    expect(spatial.every(({ a }) => a.origin === 'router')).toBe(true);
  });

  it('take the clearances of the options, which do not change rule areas', () => {
    const areas = EXPECTED.filter((line) => line.includes('rule-area'));
    const only = (options: RuleOptions): string[] => describeAll(preExisting(obstacles(), options));
    expect(only({ edgeClearance: 0, holeClearance: 0 })).toEqual(areas);
    expect(only({ edgeClearance: 0 })).toEqual(EXPECTED.filter((line) => !/ (outline|cutout)/.test(line)));
    expect(only({ holeClearance: 0 })).toEqual(EXPECTED.filter((line) => !/ hole/.test(line)));
    expect(only({ holeClearance: 200 }).filter((line) => / hole/.test(line))).toEqual([
      'wire6 hole0 layer 0: hole 1500 < 2000',
      'wire7 hole0 layer 0: hole 1499 < 2000',
      'wire9 hole1 layer 1: hole 1999 < 2000',
      'via2 hole0 layer null: hole 1500 < 2000',
      'via3 hole1 layer null: hole 1499 < 2000',
    ]);
  });

  it('do not count where the board does not enforce them', () => {
    const input = obstacles();
    const without = (pattern: RegExp): string[] => EXPECTED.filter((line) => !pattern.test(line));
    const outline = input.outline && { ...input.outline, enforced: false };
    expect(describeAll(preExisting({ ...input, outline }))).toEqual(without(/ outline/));
    expect(describeAll(preExisting({ ...input, outline: null }))).toEqual(without(/ outline/));
    const ruleAreas = input.ruleAreas.map((area, index) => ({ ...area, enforced: index === 1 }));
    expect(describeAll(preExisting({ ...input, ruleAreas }))).toEqual(without(/ rule-area0/));
  });

  it('do not limit the net that a hole or cutout exempts', () => {
    const input = obstacles();
    const exempt = (exemptNet: number): Board => ({
      ...input,
      holes: input.holes.map((hole) => ({ ...hole, exemptNet })),
      cutouts: input.cutouts.map((cutout) => ({ ...cutout, exemptNet })),
    });
    // Wires 9 and 11 are of net A; wire 7 and via 3 have no net.
    expect(describeAll(preExisting(exempt(0)))).toEqual(EXPECTED.filter((line) => !/^wire(9|11) /.test(line)));
    expect(describeAll(preExisting(exempt(1)))).toEqual(EXPECTED);
  });

  it('count once for a wire, where the gap is smallest', () => {
    const points = [{ x: 20000, y: -2500 }, { x: 40000, y: -2500 }, { x: 40000, y: -2000 }, { x: 60000, y: -2800 }];
    const wiring: Wiring = { wires: [{ net: 0, layer: 0, width: 2000, points, origin: 'input' }], vias: [] };
    expect(preExisting({ ...obstacles(), wiring })).toMatchObject([{ kind: 'edge', gap: 1000, at: { x: 40000, y: -2000 } }]);
  });

  it('meet an item that is wholly outside the board or inside a hole', () => {
    const { wiring: _, ...rest } = obstacles();
    const wiring: Wiring = {
      wires: [{ net: 0, layer: 0, width: 2000, points: [{ x: -50000, y: 50000 }, { x: -90000, y: 50000 }], origin: 'input' }],
      vias: [{ net: 0, at: { x: 50000, y: -100000 }, via: 0, origin: 'input' }],
    };
    expect(describeAll(preExisting({ ...rest, wiring }))).toEqual([
      'wire0 outline0 layer 0: edge -1000 < 2000',
      'via0 hole0 layer null: hole -8000 < 2000',
    ]);
  });
});

describe('verifyBoard on random wirings', () => {
  const pins = Array.from({ length: 12 }, (_, pin) => `(pin ${['Front', 'Back', 'Through', 'Square'][pin % 4]} ${pin} ${4000 * (pin % 4)} ${5000 * Math.floor(pin / 4)})`);
  const base = board(pins.join(' '), { A: 'J1-0 J1-5 J1-10', B: 'J1-1 J1-6', Wide: 'J1-2 J1-7' }, {
    structure: '(boundary (path pcb 0 -1000 -1000 14000 -1000 14000 12000 -1000 12000)) (keepout "" (polygon F 0 6000 6500 8000 6500 8000 8500))',
  });
  let state = 11;
  const random = (bound: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
  const point = (): Point => ({ x: random(160_000) - 15_000, y: random(140_000) - 15_000 });
  const wiring = (origin: 'input' | 'router', nets: number): Wiring => ({
    wires: Array.from({ length: random(8) }, () => {
      const net = random(nets);
      return { net: net === 3 ? null : net, layer: random(2), width: 1000 + random(2000), points: [point(), point(), point()], origin };
    }),
    vias: Array.from({ length: random(8) }, () => {
      const net = random(nets);
      return { net: net === 3 ? null : net, at: point(), via: 0, origin };
    }),
  });

  it('reports the same pre-existing violations with and without the routed wiring', () => {
    let found = 0;
    for (let run = 0; run < 100; run++) {
      const input: Board = { ...base, wiring: wiring('input', 4) };
      const before = verifyBoard(input, EMPTY_WIRING);
      const after = verifyBoard(input, wiring('router', 4));
      expect(before.routerIntroduced).toEqual([]);
      expect(after.preExisting).toEqual(before.preExisting);
      const isRouted = ({ a, b }: Violation): boolean => a.origin === 'router' || b?.origin === 'router';
      expect(after.routerIntroduced.every(isRouted)).toBe(true);
      expect(after.preExisting.some(isRouted)).toBe(false);
      found += before.preExisting.length;
    }
    expect(found).toBeGreaterThan(100);
  });

  it('finds the pairs that a comparison of all copper finds', () => {
    const rules = resolveRules(base);
    let found = 0;
    for (let run = 0; run < 100; run++) {
      const input: Board = { ...base, wiring: wiring('input', 4) };
      const routed = wiring('router', 3);
      const items = copperItems(input, routed);
      const expected = items.flatMap((a, index) =>
        items.slice(index + 1).flatMap((b) => {
          if (a.ref.net === b.ref.net) return [];
          return input.layers.flatMap(({ id }) => {
            const on = (item: typeof a) => item.copper.filter(({ layer }) => layer === id);
            const closest = Math.min(...on(a).flatMap((p) => on(b).map((q) => gap(p.shape, q.shape))));
            return closest < rules.required(a.rule, b.rule) - 0.001 ? [{ a: a.ref, b: b.ref, layer: id, gap: closest }] : [];
          });
        }),
      );
      const report = verifyBoard(input, routed);
      const pairs = [...report.preExisting, ...report.routerIntroduced]
        .filter(({ kind }) => kind === 'clearance' || kind === 'short')
        .map(({ a, b, layer, gap: closest }) => ({ a, b, layer, gap: closest }));
      const sorted = (list: readonly object[]): string[] => list.map((entry) => JSON.stringify(entry)).sort();
      expect(sorted(pairs)).toEqual(sorted(expected));
      found += pairs.length;
    }
    expect(found).toBeGreaterThan(500);
  });
});
