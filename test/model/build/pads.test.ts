import { describe, expect, it } from 'vitest';
import type { Pad } from '../../../src/model/board.js';
import type { Point } from '../../../src/geom/point.js';
import type { Shape } from '../../../src/geom/shapes.js';
import { readFixture } from '../../helpers/fixtures.js';
import { buildClean, dsn } from './dsn.js';

const text = ({ x, y }: Point): string => `${x},${y}`;

function describeShape({ skeleton, radius }: Shape): string {
  switch (skeleton.kind) {
    case 'point':
      return `circle ${text(skeleton.at)} r${radius}`;
    case 'segment':
      return `capsule ${text(skeleton.a)} ${text(skeleton.b)} r${radius}`;
    case 'region':
      expect(radius).toBe(0);
      expect(skeleton.inverted).toBe(false);
      return `region ${skeleton.rings.map(({ points }) => points.map(text).join(' ')).join(' | ')}`;
  }
}

/** The centre of a pad, then `<layer> <shape>` for each piece of copper. */
const describePad = ({ center, copper }: Pad): string[] => [
  text(center),
  ...copper.map(({ layer, shape }) => `${layer} ${describeShape(shape)}`),
];

// Computed outside this repository with the formula of ARCHITECTURE §3.2. The fixture has 4 layers.
const GOLDEN: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  F0: {
    circle: ['110000,-200000', '0 circle 109500,-199000 r5000'],
    oval: ['100000,-180000', '0 capsule 97000,-180000 105000,-180000 r3000', '1 capsule 97000,-180000 105000,-180000 r2000'],
    dot: ['70000,-200000', '3 circle 70000,-200000 r4000.5'],
    rect: ['90000,-205000', '0 region 92000,-209000 92000,-199000 88000,-199000 88000,-209000'],
    polygon: ['120000,-190000', '0 region 120000,-190000 124830,-188706 119224,-187102'],
  },
  F90: {
    circle: ['100000,-190000', '0 circle 99000,-190500 r5000'],
    oval: ['80000,-200000', '0 capsule 80000,-203000 80000,-195000 r3000', '1 capsule 80000,-203000 80000,-195000 r2000'],
    dot: ['100000,-230000', '3 circle 100000,-230000 r4000.5'],
    rect: ['105000,-210000', '0 region 109000,-208000 99000,-208000 99000,-212000 109000,-212000'],
    polygon: ['90000,-180000', '0 region 90000,-180000 88706,-175170 87102,-180776'],
  },
  F15: {
    circle: ['109659,-197412', '0 circle 108917,-196575 r5000'],
    oval: ['94824,-180681', '0 capsule 91926,-181458 99653,-179387 r3000', '1 capsule 91926,-181458 99653,-179387 r2000'],
    dot: ['71022,-207765', '3 circle 71022,-207765 r4000.5'],
    rect: ['91635,-207418', '0 region 94602,-210764 92014,-201105 88150,-202140 90738,-211799'],
    polygon: ['116730,-185164', '0 region 116730,-185164 121060,-182664 115230,-182566'],
  },
  B0: {
    circle: ['90000,-200000', '3 circle 90500,-199000 r5000'],
    oval: ['100000,-180000', '3 capsule 103000,-180000 95000,-180000 r3000', '2 capsule 103000,-180000 95000,-180000 r2000'],
    dot: ['130000,-200000', '0 circle 130000,-200000 r4000.5'],
    rect: ['110000,-205000', '3 region 108000,-209000 108000,-199000 112000,-199000 112000,-209000'],
    polygon: ['80000,-190000', '3 region 80000,-190000 75170,-188706 80776,-187102'],
  },
  B90: {
    circle: ['100000,-210000', '3 circle 99000,-209500 r5000'],
    oval: ['80000,-200000', '3 capsule 80000,-197000 80000,-205000 r3000', '2 capsule 80000,-197000 80000,-205000 r2000'],
    dot: ['100000,-170000', '0 circle 100000,-170000 r4000.5'],
    rect: ['105000,-190000', '3 region 109000,-192000 99000,-192000 99000,-188000 109000,-188000'],
    polygon: ['90000,-220000', '3 region 90000,-220000 88706,-224830 87102,-219224'],
  },
  B15: {
    circle: ['90341,-202588', '3 circle 90565,-201493 r5000'],
    oval: ['94824,-180681', '3 capsule 97721,-179905 89994,-181976 r3000', '2 capsule 97721,-179905 89994,-181976 r2000'],
    dot: ['128978,-192235', '0 circle 128978,-192235 r4000.5'],
    rect: ['110953,-202241', '3 region 110057,-206623 107469,-196964 111332,-195928 113920,-205588'],
    polygon: ['78093,-195517', '3 region 78093,-195517 73093,-195517 78093,-192517'],
  },
};

describe('pad copper', () => {
  const board = buildClean(readFixture('model/build/pads.dsn'));

  it.each(Object.entries(GOLDEN))('%s: every shape in world space on its layers', (ref, expected) => {
    const pads = board.pads.filter((pad) => pad.ref === ref);
    expect(Object.fromEntries(pads.map((pad) => [pad.pin, describePad(pad)]))).toEqual(expected);
  });

  it('numbers the pads in file order and marks those with copper on one layer as smd', () => {
    expect(board.pads.map(({ id }) => id)).toEqual(Array.from({ length: 30 }, (_, id) => id));
    expect(board.pads.filter(({ smd }) => !smd).map(({ pin }) => pin)).toEqual(Array.from({ length: 6 }, () => 'oval'));
  });

  it('leaves pads of no net without one', () => {
    expect(new Set(board.pads.map(({ net }) => net))).toEqual(new Set([null]));
  });

  it('keeps the placements', () => {
    expect(board.components).toHaveLength(6);
    expect(board.components[5]).toEqual({ ref: 'B15', image: 'Shapes', at: { x: 100000, y: -200000 }, side: 'back', rotation: '15' });
  });

  it('snaps only the placed point, not the placement, the pin or the shape on their own', () => {
    // Each of the three adds 0.04 µm: snapped one by one they would give 0, together they are 0.12 µm.
    const { pads, components } = buildClean(
      dsn({
        placement: '(component I (place A 0.04 0 front 0))',
        library: '(image I (pin P 1 0.04 0)) (padstack P (shape (circle F 100 0.04 0)))',
      }),
    );
    expect(components[0]?.at).toEqual({ x: 0, y: 0 });
    expect(pads.map(describePad)).toEqual([['1,0', '0 circle 1,0 r500']]);
  });
});

describe('the anchor of a KiCad custom pad', () => {
  // KiCad names the padstack of a custom pad after the size of its anchor, and writes the hull of the anchor and its
  // other shapes, which can cover what is not copper. This hull reaches from -350 to 2850 µm along x, and ±1250 µm along y.
  const HULL = '2850 1200 2800 1250 400 1250 -350 750 -350 -750 400 -1250 2300 -1250 2850 -800';
  const board = buildClean(
    dsn({
      placement: '(component I (place A 1000 -2000 front 0) (place B 3000 -2000 back 90))',
      library: `(image I (pin Cust[F]Pad_700.000000x1500.000000_3200.000000x2500.000000_15_um_A0 1 100 0)
          (pin Cust[F]Pad_600.000000x600.000000_2000.000000x1000.000000_5_um_B1 2 -100 0) (pin R 3 0 200))
        (padstack Cust[F]Pad_700.000000x1500.000000_3200.000000x2500.000000_15_um_A0 (shape (polygon F 0 ${HULL})))
        (padstack Cust[F]Pad_600.000000x600.000000_2000.000000x1000.000000_5_um_B1 (shape (polygon F 0 1500 500 -300 300 -300 -300 1500 -500)))
        (padstack R (shape (rect F -100 -100 100 100)))`,
    }),
  );
  const landings = (ref: string): string[] =>
    board.pads.filter((pad) => pad.ref === ref).map(({ pin, copper }) => `${pin} ${copper.map(({ layer, landing }) => `${layer} ${landing === undefined ? 'all' : describeShape(landing)}`).join(' ')}`);

  it('is where a wire may end in it: a rectangle, or a circle if the anchor is square, placed as the pad is', () => {
    expect(landings('A')).toEqual([
      '1 0 region 7500,-27500 14500,-27500 14500,-12500 7500,-12500',
      '2 0 circle 9000,-20000 r3000',
      '3 0 all',
    ]);
  });

  it('is turned and mirrored with the pad, onto the other side', () => {
    expect(landings('B')).toEqual([
      '1 1 region 37500,-17500 37500,-24500 22500,-24500 22500,-17500',
      '2 1 circle 30000,-19000 r3000',
      '3 1 all',
    ]);
  });

  it('is the circle that fits in its size if the corners of a rectangle of that size lie outside the copper', () => {
    // A polygon of 32 sides in a circle of 1600 µm, which a rectangle of 1600 by 1168 µm sticks out of: the size is that
    // of a round anchor, whose height differs from its width.
    const round = Array.from({ length: 32 }, (_, index) => ((index + 0.5) * Math.PI) / 16)
      .map((angle) => `${(800 * Math.cos(angle)).toFixed(3)} ${(800 * Math.sin(angle)).toFixed(3)}`)
      .join(' ');
    const names = ['1600.000000x1168.000000', '1600x1600.000000', '1168.000000x1600.000000', '0.000000x0.000000'].map((size) => `Cust[F]Pad_${size}_1600x1600_33_um_C`);
    const { pads } = buildClean(
      dsn({
        placement: '(component I (place C 5000 -6000 front 0))',
        library: `(image I ${names.map((name, index) => `(pin ${name} ${index + 1} ${index * 2000} 0)`).join(' ')})
          ${[...new Set(names)].map((name) => `(padstack ${name} (shape (polygon F 0 ${round})))`).join(' ')}`,
      }),
    );
    expect(pads.map(({ pin, copper }) => `${pin} ${copper.map(({ landing }) => (landing === undefined ? 'all' : describeShape(landing))).join(' ')}`)).toEqual([
      '1 circle 50000,-60000 r5840',
      '2 circle 70000,-60000 r8000',
      '3 circle 90000,-60000 r5840',
      '4 all',
    ]);
  });
});
