import { describe, expect, it } from 'vitest';
import { contains, gap } from '../../../src/geom/distance.js';
import { type Shape, capsule, circle } from '../../../src/geom/shapes.js';
import { autoroute, verifySes } from '../../../src/index.js';
import { loadBoard } from '../../../src/model/load.js';
import { parseSes } from '../../../src/ses/parse.js';
import { readFixture } from '../../helpers/fixtures.js';
import { buildClean, dsn, outcome } from './dsn.js';

type Um = readonly [number, number];

/** Whether the shape covers each of the points, which are given in µm. */
const covers = (shape: Shape | undefined, ...points: readonly Um[]): boolean[] =>
  points.map(([x, y]) => shape !== undefined && contains(shape, { x: x * 10, y: y * 10 }));

describe('the keepouts and via_keepouts of an image', () => {
  const board = buildClean(readFixture('model/build/image-keepouts.dsn'));
  // Where each placement of image K puts a point of the image, in µm: rotated counterclockwise, mirrored in x first on the back.
  const placements: readonly { readonly ref: string; readonly side: 'front' | 'back'; readonly place: (point: Um) => Um }[] = [
    { ref: 'K1', side: 'front', place: ([x, y]) => [10000 + x, -10000 + y] },
    { ref: 'K2', side: 'front', place: ([x, y]) => [30000 - y, -10000 + x] },
    { ref: 'K3', side: 'back', place: ([x, y]) => [50000 - x, -10000 + y] },
    { ref: 'K4', side: 'back', place: ([x, y]) => [70000 - y, -10000 - x] },
  ];

  it('gives each placement its rule areas in image order, on the layers of its side', () => {
    const [front, back] = [[0, 1, 0, 1], [1, 0, 1, 0]];
    const blocks = ['wires-and-vias', 'wires-and-vias', 'vias', 'vias'];
    expect(board.ruleAreas.map(({ layer, blocks: what, enforced }) => [layer, what, enforced])).toEqual(
      placements.flatMap(({ side }) => (side === 'front' ? front : back).map((layer, index) => [layer, blocks[index], true])),
    );
  });

  it.each(placements.map((placement, index) => [placement.ref, placement, index] as const))('%s: places each area with the component', (_, { place }, index) => {
    const [rect, windowed, polygon, round] = board.ruleAreas.slice(4 * index, 4 * index + 4);
    expect(covers(rect?.shape, place([2000, 500]), place([2000, -500]))).toEqual([true, false]);
    expect(covers(windowed?.shape, place([500, 4000]), place([2000, 2500]), place([2000, 4000]))).toEqual([true, true, false]);
    expect(covers(polygon?.shape, place([-2000, 500]), place([2000, 500]))).toEqual([true, false]);
    const [x, y] = place([0, -3000]);
    expect(round?.shape).toEqual(circle({ x: x * 10, y: y * 10 }, 5000));
  });

  it('makes a keepout on signal a cutout of each placement', () => {
    expect(board.cutouts.map(({ exemptNet }) => exemptNet)).toEqual([null, null, null, null]);
    expect(placements.map(({ place }, index) => covers(board.cutouts[index]?.shape, place([-2000, -2000]), place([2000, 2000])))).toEqual(
      placements.map(() => [true, false]),
    );
  });

  it('keeps a keepout circle a hole through the board', () => {
    expect(board.holes).toEqual(
      placements.map(({ place }) => {
        const [x, y] = place([5000, -5000]);
        return { shape: circle({ x: x * 10, y: y * 10 }, 4000), exemptNet: null };
      }),
    );
  });

  it('does not enforce an area that blocks wires over the centre of a connected pad, like one of the structure', () => {
    const placement = '(component I (place A 0 0 front 0) (place B 9000 0 front 0))';
    const library = '(image I (pin V 1 0 0) (keepout "" (rect F -1000 -1000 1000 1000)) (via_keepout "" (circle B 2000)))';
    expect(outcome(dsn({ placement, library, network: '(net N (pins A-1 B-1))' }))).toEqual(Array.from({ length: 2 }, () => 'warning rule-area-not-enforced'));
  });

  it('reports a layer that does not exist, or a point that the placement moves out of bounds', () => {
    const placement = (x: number): string => `(component I (place A ${x} 0 front 0))`;
    expect(outcome(dsn({ placement: placement(0), library: '(image I (keepout "" (rect X 0 0 9 9)))' }))).toEqual(['error unknown-layer']);
    expect(outcome(dsn({ placement: placement(0), library: '(image I (via_keepout "" (rect signal 0 0 9 9)))' }))).toEqual(['error unknown-layer']);
    for (const area of ['(keepout "" (polygon F 0 0 0 2000000 0 0 9))', '(via_keepout "" (circle F 100 2000000 0))']) {
      expect(outcome(dsn({ placement: placement(2000000), library: `(image I ${area})` }))).toEqual(['error number-out-of-bounds']);
    }
  });
});

describe('routing around the keepouts of a component on the back', { timeout: 60_000 }, () => {
  // Pads of A on F at x = 5000 and 25000. W, on the back, keeps wires off F from x = 14500 to 15500 over the whole
  // board, and vias out from x = 11000 to 15000. Both areas are on B in its image, so it is the mirroring that puts the
  // wall on F, and the via keepout left of the wall.
  const text = `(pcb walls (resolution um 10) (unit um)
    (structure (layer F (type signal)) (layer B (type signal)) (boundary (rect pcb 0 0 30000 -20000)) (via V) (rule (width 200) (clearance 200)))
    (placement (component I (place J1 0 0 front 0)) (component W (place W1 15000 -10000 back 0)))
    (library
      (image I (pin P 1 5000 -10000) (pin P 2 25000 -10000))
      (image W (keepout "" (rect B -500 -10000 500 10000)) (via_keepout "" (polygon B 0 0 -10000 4000 -10000 4000 10000 0 10000)))
      (padstack P (shape (circle F 800)))
      (padstack V (shape (circle F 600)) (shape (circle B 600))))
    (network (net A (pins J1-1 J1-2))) (wiring))`;

  it('crosses the wall on B, with every via outside the via keepout, and verifies clean', async () => {
    const result = await autoroute(text);
    expect([result.status, result.report.unrouted, result.report.routerIntroduced]).toEqual(['complete', 0, []]);
    const report = verifySes(text, result.ses);
    expect([report.unrouted, report.routerIntroduced, report.preExisting]).toEqual([0, [], []]);

    const { board } = loadBoard(text);
    expect(board.ruleAreas.map(({ layer, blocks }) => [board.layers[layer]?.name, blocks])).toEqual([['F', 'wires-and-vias'], ['F', 'vias']]);
    const routed = parseSes(result.ses, board).content?.routed;
    if (routed === undefined) throw new Error('the SES cannot be read');
    const wall = capsule({ x: 150_000, y: 0 }, { x: 150_000, y: -200_000 }, 5000);
    const onF = routed.wires.filter(({ layer }) => board.layers[layer]?.name === 'F');
    expect(Math.min(...onF.flatMap(({ points, width }) => points.slice(1).map((b, index) => gap(capsule(points[index] ?? b, b, width / 2), wall))))).toBeGreaterThan(0);
    expect(routed.wires.some(({ layer }) => board.layers[layer]?.name === 'B')).toBe(true);
    expect(routed.vias.length).toBeGreaterThanOrEqual(2);
    for (const { at } of routed.vias) expect(at.x <= 110_000 - 3000 || at.x >= 155_000 + 3000, `via at ${at.x}`).toBe(true);
  });
});
