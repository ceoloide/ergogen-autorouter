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
