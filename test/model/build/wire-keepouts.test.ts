import { describe, expect, it } from 'vitest';
import { parseDsn } from '../../../src/dsn/parse.js';
import { writeDsn } from '../../../src/dsn/write.js';
import { contains, gap } from '../../../src/geom/distance.js';
import { capsule, circle } from '../../../src/geom/shapes.js';
import { autoroute, verifySes } from '../../../src/index.js';
import { parseSes } from '../../../src/ses/parse.js';
import { readFixture } from '../../helpers/fixtures.js';
import { buildClean, dsn, outcome, parse } from './dsn.js';

// Pads of J1 on F at x = 5000 and 35000. Two walls keep wires off F over the whole height of the board: one of the structure
// from x = 12000 to 13000, and one of the part W on the back from x = 27000 to 28000, which its placement mirrors from B to F.
// W also has a round wire_keepout of radius 1000 around (32500, -10000), which the placement mirrors from F to B.
const text = readFixture('model/build/wire-keepouts.dsn');

describe('the wire_keepouts of the structure and of an image', () => {
  it('are parsed, and written back', () => {
    const { document, diagnostics } = parseDsn(text);
    expect(diagnostics).toEqual([]);
    expect(document?.structure.wireKeepouts).toMatchObject([{ id: '', shape: { kind: 'polygon', layer: 'F', points: { length: 4 } }, windows: [] }]);
    expect(document?.library.images[1]?.wireKeepouts).toMatchObject([
      { shape: { kind: 'polygon', layer: 'B' }, windows: [{ kind: 'rect' }] },
      { shape: { kind: 'circle', layer: 'F', diameter: '2000' }, windows: [] },
    ]);

    const again = parse(writeDsn(parse(text)));
    expect(again.structure.wireKeepouts).toStrictEqual(document?.structure.wireKeepouts);
    expect(again.library.images).toStrictEqual(document?.library.images);
  });

  it('are absent from a document without any', () => {
    const { structure, library } = parse(dsn({ library: '(image I)' }));
    expect(structure).not.toHaveProperty('wireKeepouts');
    expect(library.images[0]).not.toHaveProperty('wireKeepouts');
  });

  it('are rule areas that block wires and vias, and a circle is no hole', () => {
    const { ruleAreas, holes, cutouts } = buildClean(text);
    expect(ruleAreas.map(({ layer, blocks, enforced }) => [layer, blocks, enforced])).toEqual([
      [0, 'wires-and-vias', true],
      [0, 'wires-and-vias', true],
      [1, 'wires-and-vias', true],
    ]);
    const [structure, image, round] = ruleAreas.map(({ shape }) => shape);
    const covers = (shape: typeof image, x: number): boolean => shape !== undefined && contains(shape, { x: x * 10, y: -100_000 });
    expect([11900, 12500, 13100].map((x) => covers(structure, x))).toEqual([false, true, false]);
    expect([26900, 27200, 27500, 27800, 28100].map((x) => covers(image, x))).toEqual([false, true, false, true, false]);
    expect(round).toEqual(circle({ x: 325_000, y: -100_000 }, 10_000));
    expect([holes, cutouts]).toEqual([[], []]);
  });

  it('must be on a layer of the board: on signal they are no opening', () => {
    const placement = '(component I (place A 0 0 front 0))';
    expect(outcome(dsn({ structure: '(wire_keepout "" (rect signal 0 0 9 9))' }))).toEqual(['error unknown-layer']);
    expect(outcome(dsn({ placement, library: '(image I (wire_keepout "" (rect signal 0 0 9 9)))' }))).toEqual(['error unknown-layer']);
  });
});

describe('routing around wire_keepouts', { timeout: 60_000 }, () => {
  it('crosses both walls on B, with no wire or via in a keepout, and verifies clean', async () => {
    const result = await autoroute(text);
    expect([result.status, result.report.unrouted, result.report.routerIntroduced]).toEqual(['complete', 0, []]);
    const report = verifySes(text, result.ses);
    expect([report.unrouted, report.routerIntroduced, report.preExisting]).toEqual([0, [], []]);

    const board = buildClean(text);
    const routed = parseSes(result.ses, board).content?.routed;
    if (routed === undefined) throw new Error('the SES cannot be read');
    // The keepouts as drawn, not as modelled.
    const keepouts = [
      { layer: 0, shape: capsule({ x: 125_000, y: 0 }, { x: 125_000, y: -200_000 }, 5000) },
      { layer: 0, shape: capsule({ x: 275_000, y: 0 }, { x: 275_000, y: -200_000 }, 5000) },
      { layer: 1, shape: circle({ x: 325_000, y: -100_000 }, 10_000) },
    ];
    for (const { layer, shape } of keepouts) {
      const wires = routed.wires.filter((wire) => wire.layer === layer);
      expect(wires.length).toBeGreaterThan(0);
      for (const { points, width } of wires) {
        for (const [index, b] of points.slice(1).entries()) expect(gap(capsule(points[index] ?? b, b, width / 2), shape)).toBeGreaterThan(0);
      }
      for (const { at } of routed.vias) expect(gap(circle(at, 3000), shape)).toBeGreaterThan(0);
    }
  });
});
