import { describe, expect, it } from 'vitest';
import { type AutorouteResult, DsnParseError, type RuleOptions, autoroute, verifyDsn, verifySes } from '../../src/index.js';
import { gap } from '../../src/geom/distance.js';
import { capsule } from '../../src/geom/shapes.js';
import type { Board, Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/overrides/${name}.dsn`);

/** The routed wiring of a result, read with the board of the same options. */
function routedOf(dsn: string, { ses }: AutorouteResult, options?: RuleOptions): { board: Board; routed: Wiring } {
  const { board } = loadBoard(dsn, options);
  const content = parseSes(ses, board).content;
  if (content === undefined) throw new Error('the SES does not parse');
  return { board, routed: content.routed };
}

function thrownBy(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    return error;
  }
}

/** Routes and checks that the result is complete and that verifySes with the same options agrees. */
async function routeClean(dsn: string, options: RuleOptions): Promise<AutorouteResult> {
  const result = await autoroute(dsn, options);
  expect([result.status, result.report.unrouted, result.report.routerIntroduced]).toEqual(['complete', 0, []]);
  expect(verifySes(dsn, result.ses, options)).toEqual(result.report);
  return result;
}

describe('rule overrides in autoroute, verifyDsn and verifySes', { timeout: 120_000 }, () => {
  it('routes a board with input vias on Via[0-1]_600:300_um, with allNetClasses.via of that size, and verifies it clean', async () => {
    const dsn = fixture('input-vias');
    const options = { allNetClasses: { via: { diameter: 600, drill: 300 } } };
    const { board } = loadBoard(dsn, options);
    expect(board.vias.map(({ name }) => name)).toEqual(['Via[0-1]_800:400_um', 'Via[0-1]_600:300_um']);
    expect(board.classes.map(({ via }) => via)).toEqual([1]);
    const result = await routeClean(dsn, options);
    const { routed } = routedOf(dsn, result, options);
    expect(routed.vias.length).toBeGreaterThan(0);
    expect(routed.vias.every(({ via }) => via === 1)).toBe(true);
    expect(result.ses).not.toContain('Via[0-1]_800:400_um');
  });

  it('lets a wire pass 150 µm from a net-less pad with allNetClasses.clearance 150, in router and verifier', async () => {
    const dsn = fixture('net-less-wall');
    const options = { allNetClasses: { clearance: 150 } };
    expect((await autoroute(dsn)).report.unrouted).toBe(1);
    // The same as input wiring: 180 µm from both pads of the wall.
    const wired = dsn.replace('(wiring', '(wiring (wire (path F.Cu 200  1500 -2000  8500 -2000) (net A))');
    expect(verifyDsn(wired).preExisting.map(({ kind }) => kind)).toEqual(['clearance', 'clearance']);
    expect(verifyDsn(wired, options)).toMatchObject({ unrouted: 0, preExisting: [] });

    const result = await routeClean(dsn, options);
    const { board, routed } = routedOf(dsn, result, options);
    const wall = board.pads.filter(({ net }) => net === null).flatMap(({ copper }) => copper.map(({ shape }) => shape));
    const nearest = Math.min(...routed.wires.flatMap(({ width, points }) =>
      points.slice(1).flatMap((to, segment) => wall.map((shape) => gap(capsule(points[segment] ?? to, to, width / 2), shape))),
    ));
    expect(nearest).toBeGreaterThanOrEqual(1500);
    expect(nearest).toBeLessThan(2000);
    expect(verifySes(dsn, result.ses).routerIntroduced.map(({ kind }) => kind)).toContain('clearance');
  });

  it('floors the neck with minimums.width in router and verifier', async () => {
    const dsn = fixture('neck');
    const options = { minimums: { width: 150 } };
    const narrowest = (result: AutorouteResult, rules?: RuleOptions): number => Math.min(...routedOf(dsn, result, rules).routed.wires.map(({ width }) => width));
    // The fingers leave room for a 200 µm neck; without the option, a narrower one is legal too.
    expect(narrowest(await routeClean(dsn, {}))).toBeLessThan(1500);
    expect(narrowest(await routeClean(dsn, options), options)).toBeGreaterThanOrEqual(1500);

    // A 100 µm neck out of the middle finger, then the class width.
    const { board } = loadBoard(dsn);
    const neck: Wiring = {
      wires: [
        { net: 0, layer: 0, width: 1000, points: [{ x: 25100, y: -30000 }, { x: 25100, y: -40000 }], origin: 'router' },
        { net: 0, layer: 0, width: 2500, points: [{ x: 25100, y: -40000 }, { x: 25100, y: -50000 }], origin: 'router' },
      ],
      vias: [],
    };
    const ses = writeSes(board, neck);
    expect(verifySes(dsn, ses).routerIntroduced.filter(({ kind }) => kind === 'width')).toEqual([]);
    expect(verifySes(dsn, ses, options).routerIntroduced.filter(({ kind }) => kind === 'width')).toMatchObject([{ kind: 'width', a: { kind: 'wire', index: 0, origin: 'router' } }]);
  });

  it('routes clean at 250 µm with a 0.8/0.4 via, which only the same options can verify', async () => {
    const dsn = fixture('via-swap');
    const options = { allNetClasses: { width: 250, via: { diameter: 800, drill: 400 } } };
    const result = await routeClean(dsn, options);
    const { routed } = routedOf(dsn, result, options);
    expect(new Set(routed.wires.map(({ width }) => width))).toEqual(new Set([2500]));
    expect(routed.vias.length).toBeGreaterThan(0);
    expect(result.ses).toContain('Via[0-1]_800:400_um');

    const error = thrownBy(() => verifySes(dsn, result.ses));
    expect(error).toBeInstanceOf(DsnParseError);
    expect((error as DsnParseError).diagnostics.map(({ code }) => code)).toContain('unknown-padstack');
  });

  it('reports the wires of a width-only override as router-introduced without the option', async () => {
    const dsn = fixture('via-swap');
    const options = { allNetClasses: { width: 250 } };
    const result = await routeClean(dsn, options);
    expect(result.ses).toContain('Via[0-1]_600:300_um');
    expect(verifySes(dsn, result.ses).routerIntroduced.map(({ kind }) => kind)).toContain('width');
  });

  it('names a via raised by minimums.viaDiameter by its sizes', async () => {
    const dsn = fixture('via-swap');
    const options = { minimums: { viaDiameter: 800 } };
    const result = await routeClean(dsn, options);
    expect(result.ses).toContain('Via[0-1]_800:300_um');
    expect(result.diagnostics.map(({ code }) => code)).toEqual(['rule-raised-to-minimum']);
    await expect(autoroute(dsn, { minimums: { viaDrill: 700 } })).rejects.toThrow(RangeError);
    expect(() => verifyDsn(dsn, { minimums: { viaDrill: 700 } })).toThrow(RangeError);
  });
});
