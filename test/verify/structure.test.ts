import { describe, expect, it } from 'vitest';
import { type Board, EMPTY_WIRING, type Via, type Wire } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import type { RuleOptions } from '../../src/model/rules.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';

// Net ids, layer ids and via padstack ids of the fixture. The class has the padstack SMALL; TWIN is as large.
const [A, B, GND] = [0, 1, 2];
const [FRONT, INNER, BACK] = [0, 1, 2];
const [SMALL, LARGE, TWIN] = [0, 1, 2];

type XY = readonly [x: number, y: number];
// The pads have a radius of 5000 units. A3 is on every layer, the others are on the front only.
const A1: XY = [50000, -50000];
const A2: XY = [150000, -50000];
const A3: XY = [50000, -150000];

function board(): Board {
  const { board: loaded, diagnostics } = loadBoard(readFixture('verify/clearance/router.dsn'));
  expect(diagnostics).toEqual([]);
  return loaded;
}

const wire = (points: readonly XY[], { net = A, layer = FRONT, width = 2000 }: Partial<Pick<Wire, 'net' | 'layer' | 'width'>> = {}): Wire => ({
  net,
  layer,
  width,
  points: points.map(([x, y]) => ({ x, y })),
  origin: 'router',
});

const via = ([x, y]: XY, { net = A, via: padstack = SMALL }: Partial<Pick<Via, 'net' | 'via'>> = {}): Via => ({
  net,
  at: { x, y },
  via: padstack,
  origin: 'router',
});

/** The violations of routed items as text. There must be none that does not involve one. */
function check(items: readonly (Wire | Via)[], options?: RuleOptions): string[] {
  const routed = {
    wires: items.filter((item): item is Wire => 'points' in item),
    vias: items.filter((item): item is Via => 'via' in item),
  };
  const { routerIntroduced, preExisting } = verifyBoard(board(), routed, options);
  expect(preExisting).toEqual([]);
  return routerIntroduced.map(({ kind, a, b, at }) => `${kind} ${a.kind}${a.index}${b === undefined ? '' : ` ${b.kind}${b.index}`} at ${at.x},${at.y}`);
}

describe('router structure', () => {
  it('does not apply to the input, whose wires and vias may have any size and end anywhere', () => {
    const input = board();
    expect(input.wiring.wires.map(({ width }) => width)).toEqual([2500, 2500, 2500]);
    expect(input.wiring.vias.map(({ via: padstack }) => padstack)).toEqual([LARGE]);
    const report = verifyBoard(input, EMPTY_WIRING);
    expect(report.routerIntroduced).toEqual([]);
    expect(report.preExisting).toEqual([]);
  });

  it('accepts a route over two layers', () => {
    const corner: XY = [100000, -100000];
    expect(check([wire([A1, A2]), wire([A1, corner]), via(corner), wire([corner, A3], { layer: BACK })])).toEqual([]);
  });

  describe('width', () => {
    it.each([
      ['as wide as the class', 2000, []],
      ['necked to the minimum', 1000, []],
      ['narrower than the minimum', 999, ['width wire0 at 50000,-50000']],
      ['wider than the class', 2001, ['width wire0 at 50000,-50000']],
    ])('of a segment from a pad: %s', (_, width, expected) => {
      expect(check([wire([A1, A2], { width })])).toEqual(expected);
    });

    it('takes the minimum of the options', () => {
      expect(check([wire([A1, A2], { width: 1500 })], { minNeckWidth: 150 })).toEqual([]);
      expect(check([wire([A1, A2], { width: 1499 })], { minNeckWidth: 150 })).toEqual(['width wire0 at 50000,-50000']);
    });

    it('may be less only in segments that have an end in a pad', () => {
      const first: XY = [80000, -50000];
      const second: XY = [120000, -50000];
      expect(check([wire([A1, [100000, -50000], A2], { width: 1500 })])).toEqual([]);
      expect(check([wire([A1, first, second, A2], { width: 1500 })])).toEqual(['width wire0 at 80000,-50000']);
      expect(check([wire([A1, first, second, A2])])).toEqual([]);
    });

    it('may be less from just inside the edge of a pad, but not from outside', () => {
      // A full-width wire beneath anchors every end.
      const neckFrom = (x: number) => [wire([A1, A2]), wire([[x, -50000], [100000, -50000]], { width: 1500 })];
      expect(check(neckFrom(54999))).toEqual([]);
      expect(check(neckFrom(55000))).toEqual([]);
      expect(check(neckFrom(55001))).toEqual(['width wire1 at 55001,-50000']);
      // The pad may be at either end.
      expect(check([wire([A1, A2]), wire([[100000, -50000], [145001, -50000]], { width: 1500 })])).toEqual([]);
    });

    it('may not be less at a pad of another net or layer, or at a wire or via', () => {
      const width = 1500;
      expect(check([wire([A1, [50000, -80000]], { width, layer: BACK })])).toContain('width wire0 at 50000,-50000');
      expect(check([wire([[50000, -250000], [50000, -220000]], { width })])).toContain('width wire0 at 50000,-250000');
      // The input wires and the via of net B.
      expect(check([wire([[70000, -250000], [90000, -280000]], { width, net: B })])).toEqual(['width wire0 at 70000,-250000']);
    });
  });

  it('requires the via padstack of the class, not only its diameter', () => {
    const corner: XY = [100000, -50000];
    const through = (padstack: number) => check([wire([A1, A2]), via(corner, { via: padstack })]);
    expect(through(SMALL)).toEqual([]);
    expect(through(TWIN)).toEqual(['via-padstack via0 at 100000,-50000']);
    expect(through(LARGE)).toEqual(['via-padstack via0 at 100000,-50000']);
  });

  it('requires a routable layer', () => {
    // Both ends are in the plane.
    expect(check([wire([[300000, -300000], [350000, -300000]], { net: GND, layer: INNER })])).toEqual(['layer wire0 at 300000,-300000']);
    expect(check([wire([A1, A2], { layer: 7 })])).toContain('layer wire0 at 50000,-50000');
  });

  it('requires coordinates on the unit grid, of any point', () => {
    expect(check([wire([A1, [100000, -50000.5], A2])])).toEqual(['off-grid wire0 at 100000,-50000.5']);
    expect(check([wire([A1, A2]), via([100000.25, -50000])])).toEqual(['off-grid via0 at 100000.25,-50000']);
    // Coordinates that are on no coarser grid are fine.
    expect(check([wire([A1, [100001, -50003], A2])])).toEqual([]);
  });

  describe('dangling', () => {
    it('is each wire end and via centre that is in no other copper of the net', () => {
      expect(check([wire([A1, [100000, -80000]])])).toEqual(['dangling wire0 at 100000,-80000']);
      expect(check([wire([[90000, -80000], [100000, -80000]])])).toEqual(['dangling wire0 at 90000,-80000', 'dangling wire0 at 100000,-80000']);
      expect(check([via([100000, -80000])])).toEqual(['dangling via0 at 100000,-80000']);
      // The wire ends in its own first segment.
      expect(check([wire([A1, [90000, -50000], [90000, -80000], [70000, -80000], [70000, -50000]])])).toEqual(['dangling wire0 at 70000,-50000']);
    });

    it('needs the end point in the copper, not only an overlap', () => {
      const from = (x: number) => check([wire([[x, -50000], A2])]);
      expect(from(55000)).toEqual([]);
      expect(from(55001)).toEqual(['dangling wire0 at 55001,-50000']);
      // In the bounding box of the pad, but not in the pad.
      expect(check([wire([[54000, -54000], A2])])).toEqual(['dangling wire0 at 54000,-54000']);
    });

    it('does not accept copper of another net or another layer', () => {
      expect(check([wire([A1, [90000, -50000]]), wire([[90000, -50000], A3], { layer: BACK })])).toEqual([
        'dangling wire0 at 90000,-50000',
        'dangling wire1 at 90000,-50000',
      ]);
      expect(check([wire([[70000, -250000], [70000, -200000]])])).toContain('dangling wire0 at 70000,-250000');
    });

    it('accepts input wires, input vias, routed wires, routed vias and planes of the net', () => {
      const end: XY = [150000, -250000];
      expect(check([wire([[70000, -250000], [70000, -230000], [140000, -230000], end], { net: B })])).toEqual([]);
      expect(check([wire([[90000, -280000], [150000, -280000], end], { net: B, layer: BACK })])).toEqual(['dangling wire0 at 150000,-250000']);
      expect(check([wire([A1, A2]), wire([[100000, -50000], [100000, -80000]]), via([100000, -80000])])).toEqual([]);
      // A via that ends only in the plane of its net, and one whose net has no plane there.
      expect(check([via([350000, -300000], { net: GND })])).toEqual([]);
      expect(check([via([350000, -300000])])).toEqual(['dangling via0 at 350000,-300000']);
      expect(check([via([450000, -300000], { net: GND })])).toEqual(['dangling via0 at 450000,-300000']);
      // The plane ends at x = 400000. A via only has to touch it, with its radius of 3000, but a wire has to end in it.
      expect(check([via([403000, -300000], { net: GND })])).toEqual([]);
      expect(check([via([403001, -300000], { net: GND })])).toEqual(['dangling via0 at 403001,-300000']);
      expect(check([wire([[390000, -300000], [400001, -300000]], { net: GND, layer: INNER })])).toContain('dangling wire0 at 400001,-300000');
      // The plane is not on the layer of this wire.
      expect(check([wire([[350000, -300000], [360000, -300000]], { net: GND })])).toHaveLength(2);
    });

    it('is every end of an item without a net, which has no width or padstack to check', () => {
      // Both ends are in the input wire without a net.
      expect(check([wire([[210000, -350000], [240000, -350000]], { net: null, layer: BACK, width: 77 })])).toEqual([
        'dangling wire0 at 210000,-350000',
        'dangling wire0 at 240000,-350000',
      ]);
      expect(check([via([220000, -350000], { net: null, via: LARGE })])).toEqual(['dangling via0 at 220000,-350000']);
    });

    it('is the end of a wire in a KiCad custom pad outside its anchor, where the hull in the DSN may have no copper', () => {
      // The anchor is 700 by 1500 µm around (5000, -6000) µm, the hull reaches 2850 µm to the right. A wire from the other pad.
      const { board: custom, diagnostics } = loadBoard(readFixture('router/access/custom-pad.dsn'));
      expect(diagnostics).toEqual([]);
      const ends = (end: XY): string[] =>
        verifyBoard(custom, { wires: [wire([[160000, -60000], end], { net: 0 })], vias: [] }).routerIntroduced.map(({ kind, at }) => `${kind} at ${at.x},${at.y}`);
      expect(ends([50000, -60000])).toEqual([]);
      expect(ends([53500, -60000])).toEqual([]);
      expect(ends([53501, -60000])).toEqual(['dangling at 53501,-60000']);
      expect(ends([75000, -60000])).toEqual(['dangling at 75000,-60000']);
    });

    it('is the end of a wire in the anchor of a KiCad custom pad outside the polygon that the DSN has for the pad', () => {
      // A polygon of 32 sides in a circle of 1600 µm around (5000, -6000) µm: its sides across the axes are 796.1 µm away.
      const round = readFixture('router/access/round-anchor.dsn');
      const ends = (dsn: string, end: XY): string[] =>
        verifyBoard(loadBoard(dsn).board, { wires: [wire([[160000, -60000], end], { net: 0 })], vias: [] }).routerIntroduced.map(({ kind, at }) => `${kind} at ${at.x},${at.y}`);
      expect(ends(round, [57961, -60000])).toEqual([]);
      expect(ends(round, [57969, -60003])).toEqual(['dangling at 57969,-60003']);
      // A size of 1600 by 1168 µm is that of a round anchor, as a rectangle of it sticks out of the polygon.
      const oblong = round.replaceAll('Pad_1600.000000x1600.000000', 'Pad_1600.000000x1168.000000');
      expect(ends(oblong, [55840, -60000])).toEqual([]);
      expect(ends(oblong, [57000, -60000])).toEqual(['dangling at 57000,-60000']);
      expect(ends(oblong, [57500, -54500])).toEqual(['dangling at 57500,-54500']);
    });

    it('is not the end of a wire anywhere in the hull of a KiCad custom pad whose anchor is crowded', () => {
      // The anchor is a circle of 50 µm around (10000, -6000) µm, 75 µm from the pad of B, which the hull overlaps: the end of
      // a wire needs 200 µm of clearance from that pad and half a neck of 100 µm. The hull reaches 1000 µm to the left.
      const crowded = readFixture('router/access/crowded-landing.dsn');
      const ends = (dsn: string, end: XY): string[] =>
        verifyBoard(loadBoard(dsn).board, { wires: [wire([[30000, -60000], end], { net: 0, width: 2500 })], vias: [] }).routerIntroduced.map(
          ({ kind, at }) => `${kind} at ${at.x},${at.y}`,
        );
      expect(ends(crowded, [92000, -60000])).toEqual([]);
      expect(ends(crowded, [89999, -60000])).toEqual(['dangling at 89999,-60000']);
      // With the pad of B far away, the anchor is not crowded, and the end must lie in it.
      const apart = crowded.replace('(pin Notched b1 700 0)', '(pin Notched b1 2700 0)');
      expect(ends(apart, [92000, -60000])).toEqual(['dangling at 92000,-60000']);
      expect(ends(apart, [100000, -60000])).toEqual([]);
    });
  });
});
