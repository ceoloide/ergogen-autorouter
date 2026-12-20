import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contains } from '../../src/geom/distance.js';
import type { Point } from '../../src/geom/point.js';
import { capsule } from '../../src/geom/shapes.js';
import { type AutorouteResult, autoroute, verifyDsn, verifySes } from '../../src/index.js';
import type { Board, LayerId, Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { parseSes } from '../../src/ses/parse.js';
import { readFixture } from '../helpers/fixtures.js';

/** Makes the SES writer leave out the first input wire. */
const forgetful = vi.hoisted(() => ({ on: false }));
vi.mock(import('../../src/ses/write.js'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    writeSes: (board, routed) => original.writeSes(forgetful.on ? { ...board, wiring: { ...board.wiring, wires: board.wiring.wires.slice(1) } } : board, routed),
  };
});

afterEach(() => {
  forgetful.on = false;
});

const FIXTURES = readdirSync(new URL('../fixtures/router/wiring/', import.meta.url)).filter((name) => name.endsWith('.dsn'));
const fixture = (name: string): string => readFixture(`router/wiring/${name}.dsn`);

interface Routed {
  readonly board: Board;
  readonly result: AutorouteResult;
  readonly echoed: Wiring;
  readonly routed: Wiring;
}

/** Routes a board, and checks that the result is complete and clean and that the input wiring is as it was. */
async function routeClean(dsn: string): Promise<Routed> {
  const { board } = loadBoard(dsn);
  const result = await autoroute(dsn);
  expect([result.status, result.stoppedBy, result.diagnostics]).toEqual(['complete', 'converged', []]);
  const report = verifySes(dsn, result.ses);
  expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
  const { content } = parseSes(result.ses, board);
  if (content === undefined) throw new Error('the SES cannot be read');
  expect(content.echoed).toEqual(board.wiring);
  return { board, result, ...content };
}

/** Whether p is in an input wire on the layer. */
const inInputWire = ({ wiring }: Board, layer: LayerId, p: Point): boolean =>
  wiring.wires.some(({ layer: own, width, points }) => own === layer && points.slice(1).some((to, index) => contains(capsule(points[index] ?? to, to, width / 2), p)));
const endsOf = ({ points }: { readonly points: readonly Point[] }): Point[] => [points[0], points.at(-1)].filter((end) => end !== undefined);

describe('from DSN to SES', () => {
  it.each(FIXTURES)('routes %s cleanly, the same way every time, and keeps its input wiring', async (name) => {
    const dsn = readFixture(`router/wiring/${name}`);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const { result } = await routeClean(dsn);
    expect((await autoroute(dsn)).ses).toBe(result.ses);
  });

  it.each(['pad-centre', 'off-centre', 'vertex'])('adds one connection to the two pads that the input wiring joins, and ends it in a wire: %s', async (name) => {
    const dsn = fixture(name);
    expect(verifyDsn(dsn).unrouted).toBe(1);
    const { board, routed } = await routeClean(dsn);
    expect([routed.wires.length, routed.vias.length]).toEqual([1, 0]);
    expect(routed.wires.flatMap((wire) => endsOf(wire).filter((end) => inInputWire(board, wire.layer, end)))).toHaveLength(1);
  });

  it('adds no copper to a net that the input wiring connects', async () => {
    const dsn = fixture('pad-centre').replace('(wiring', '(wiring (wire (path F.Cu 200  10000 -9000  10000 -3000)(net A))');
    const { routed } = await routeClean(dsn);
    expect(routed).toEqual({ wires: [], vias: [] });
  });

  it('changes the layer by an input via, and needs no other', async () => {
    const { board, routed } = await routeClean(fixture('via'));
    expect(routed.vias).toEqual([]);
    expect(routed.wires.map(({ layer }) => board.layers[layer]?.name)).toEqual(['B.Cu']);
  });

  it('joins input vias that no pad is in to the pads of their net, as KiCad counts them as unconnected otherwise', async () => {
    const dsn = fixture('standalone-vias');
    // Net A has its two pads and two vias apart, net B its two pads.
    expect(verifyDsn(dsn).nets.map(({ unrouted }) => unrouted)).toEqual([3, 1]);
    const { result } = await routeClean(dsn);
    const [netA] = result.report.nets;
    expect(netA?.components.map(({ pads, inputVias }) => [pads.length, inputVias])).toEqual([[2, [0, 1]]]);
  });

  it('joins input vias to the one pad of their net, as they need connecting as much as a second pad would', async () => {
    const dsn = fixture('standalone-vias').replace('(pins J1-a1 J1-a2)', '(pins J1-a1)');
    expect(verifyDsn(dsn).nets.map(({ unrouted }) => unrouted)).toEqual([2, 1]);
    const { result } = await routeClean(dsn);
    const [netA] = result.report.nets;
    expect(netA?.components.map(({ pads, inputVias }) => [pads.length, inputVias])).toEqual([[1, [0, 1]]]);
  });

  it('leads a net around input wires that are wider than its class, and gives its own wires the width of the class', async () => {
    const { board, routed } = await routeClean(fixture('wide'));
    expect(board.wiring.wires.map(({ width }) => width)).toEqual([2500, 2500, 2500]);
    expect(new Set(routed.wires.map(({ width }) => width))).toEqual(new Set([2000]));
    expect(routed.vias.map(({ net }) => board.nets[net ?? -1]?.name)).toEqual(['B', 'B']);
  });

  it.each(FIXTURES)('gives the same result whatever the type of the input wiring is: %s', async (name) => {
    const dsn = readFixture(`router/wiring/${name}`);
    const { ses } = await autoroute(dsn);
    const untyped = dsn.replace(/(\(net A\))\(type (route|protect|fix)\)/g, '$1');
    for (const type of ['', '(type route)', '(type protect)', '(type fix)']) {
      expect((await autoroute(untyped.replace(/\(net A\)\)$/gm, `(net A)${type})`))).ses).toBe(ses);
    }
  });
});

it('rejects instead of returning an SES that lacks input wiring', async () => {
  forgetful.on = true;
  await expect(autoroute(fixture('vertex'))).rejects.toThrow('the SES does not hold the wiring of the DSN unchanged');
});
