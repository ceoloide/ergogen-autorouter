import { describe, expect, it } from 'vitest';
import { type AutorouteOptions, type AutorouteResult, autoroute, createWorkerClient, verifySes } from '../../src/index.js';
import { loadBoard } from '../../src/model/load.js';
import { parseSes } from '../../src/ses/parse.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import { readFixture } from '../helpers/fixtures.js';

const DSN = readFixture('router/directions/two-layer.dsn');
type Directions = NonNullable<AutorouteOptions['layerDirections']>;

const DIRECTIONS: Directions = { 'F.Cu': 'horizontal', 'B.Cu': 'vertical' };

/** The share of the routed wire length that runs along the axis that `DIRECTIONS` prefers on its layer. */
function preferredShare({ ses }: AutorouteResult): number {
  const { board } = loadBoard(DSN);
  const routed = parseSes(ses, board).content?.routed;
  if (routed === undefined) throw new Error('the SES does not parse');
  let [along, total] = [0, 0];
  for (const { layer, points } of routed.wires) {
    const axis = DIRECTIONS[board.layers[layer]?.name ?? ''];
    points.slice(1).forEach((to, index) => {
      const from = points[index] ?? to;
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      total += length;
      if ((axis === 'horizontal' && from.y === to.y) || (axis === 'vertical' && from.x === to.x)) along += length;
    });
  }
  return along / total;
}

describe('layerDirections in autoroute', { timeout: 60_000 }, () => {
  it('routes more of the wire length along the preferred axes, complete and clean', async () => {
    const plain = await autoroute(DSN);
    const directed = await autoroute(DSN, { layerDirections: DIRECTIONS });
    for (const { status, report } of [plain, directed]) expect([status, report.routerIntroduced]).toEqual(['complete', []]);
    expect(preferredShare(directed)).toBeGreaterThan(preferredShare(plain));
    expect(directed.ses).not.toBe(plain.ses);
    expect(directed.diagnostics).toEqual([]);
  });

  it('gives the same SES on every run and through the worker', async () => {
    const options = { layerDirections: DIRECTIONS };
    const { ses } = await autoroute(DSN, options);
    expect((await autoroute(DSN, options)).ses).toBe(ses);
    expect((await createWorkerClient(new InProcessWorker()).route(DSN, options)).ses).toBe(ses);
  });

  it('is ignored by the verifier', async () => {
    const options: AutorouteOptions = { layerDirections: DIRECTIONS };
    const { ses, report } = await autoroute(DSN, options);
    expect(verifySes(DSN, ses, options)).toEqual(report);
    expect(verifySes(DSN, ses)).toEqual(report);
  });

  it.each<[string, Directions]>([
    ['an empty record', {}],
    ['a layer that the board does not have', { 'In1.Cu': 'vertical' }],
  ])('routes as without the option for %s', async (_case, layerDirections) => {
    expect((await autoroute(DSN, { layerDirections })).ses).toBe((await autoroute(DSN)).ses);
  });

  it.each([
    ['DSN', DSN, 'In1.Cu'],
    ['plane layer', readFixture('router/plane-routing/power-plane.dsn'), 'Inner'],
  ])('warns of a name that is not a routable layer: %s', async (_case, dsn, name) => {
    const { diagnostics } = await autoroute(dsn, { layerDirections: { [name]: 'horizontal' } });
    expect(diagnostics).toContainEqual({
      severity: 'warning',
      code: 'layer-unknown',
      message: `layerDirections names "${name}", which is not a routable layer of the board`,
    });
  });

  it.each(['diagonal', 'Horizontal', 7, null])('rejects the axis %j before routing', async (axis) => {
    const progress: unknown[] = [];
    const options = { layerDirections: { 'In1.Cu': axis }, onProgress: (step: unknown) => progress.push(step) };
    await expect(autoroute(DSN, options as unknown as AutorouteOptions)).rejects.toThrow(RangeError);
    expect(progress).toEqual([]);
  });
});
