import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { autoroute, verifyDsn, verifySes } from '../../src/index.js';
import type { Board, Via, Wire, Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { planeContains, viaPlaneLayers } from '../../src/router/planes.js';
import { parseSes } from '../../src/ses/parse.js';
import { readFixture } from '../helpers/fixtures.js';

const namesIn = (directory: string): string[] =>
  readdirSync(new URL(`../fixtures/${directory}/`, import.meta.url)).filter((name) => name.endsWith('.dsn')).map((name) => `${directory}/${name}`);
const FIXTURES = [...namesIn('router/plane-routing'), ...namesIn('router/planes')];
const fixture = (name: string): string => readFixture(`router/plane-routing/${name}.dsn`);

interface Routed extends Wiring {
  readonly board: Board;
  readonly ses: string;
  /** The wires and vias of a net. */
  of(net: string): { readonly wires: readonly Wire[]; readonly vias: readonly Via[] };
}

/** Routes a board, and checks that the SES is complete and clean, and that all of its wires are on routable layers. */
async function routeClean(dsn: string): Promise<Routed> {
  const { board } = loadBoard(dsn);
  const { ses, status, stoppedBy, diagnostics } = await autoroute(dsn);
  expect([status, stoppedBy, diagnostics]).toEqual(['complete', 'converged', []]);
  const report = verifySes(dsn, ses);
  expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
  const routed = parseSes(ses, board).content?.routed;
  if (routed === undefined) throw new Error('the SES cannot be read');
  expect(routed.wires.filter(({ layer }) => board.layers[layer]?.routable !== true)).toEqual([]);
  const ofNet = (name: string) => (item: Wire | Via): boolean => board.nets[item.net ?? -1]?.name === name;
  return { board, ses, ...routed, of: (net) => ({ wires: routed.wires.filter(ofNet(net)), vias: routed.vias.filter(ofNet(net)) }) };
}

const layersOf = ({ layers }: Board, wires: readonly Wire[]): Set<string | undefined> => new Set(wires.map(({ layer }) => layers[layer]?.name));

describe('from DSN to SES', () => {
  it.each(FIXTURES)('routes %s cleanly, the same way every time', async (name) => {
    const dsn = readFixture(name);
    expect(verifyDsn(dsn).unrouted).toBeGreaterThan(0);
    const { ses } = await routeClean(dsn);
    expect((await autoroute(dsn)).ses).toBe(ses);
  });

  it('connects the pads of one routable layer by a power layer that has no wires', async () => {
    const { board, of } = await routeClean(fixture('power-plane'));
    expect(board.layers.map(({ type, routable }) => [type, routable])).toEqual([['signal', true], ['power', false]]);
    const { vias } = of('GND');
    expect(vias).toHaveLength(3);
    for (const { net, at, via } of vias) expect(viaPlaneLayers(board, net ?? -1, at, (board.vias[via]?.diameter ?? 0) / 2)).toEqual([1]);
  });

  it('connects a net whose wires are wider than its vias, where only the plane can', async () => {
    const dsn = fixture('wide-wire');
    const { board, of } = await routeClean(dsn);
    const { wires, vias } = of('GND');
    expect(wires.every(({ width }) => width > (board.vias[vias[0]?.via ?? -1]?.diameter ?? Infinity))).toBe(true);
    expect([vias.length, layersOf(board, wires)]).toEqual([2, new Set(['F.Cu'])]);
    expect((await autoroute(dsn.replace(/\(plane .*\n/, '\n'))).report.unrouted).toBe(1);
  });

  it('connects two planes by a via, if a pad has no other way out', async () => {
    const dsn = fixture('two-planes');
    const { board, of } = await routeClean(dsn);
    const { wires, vias } = of('GND');
    expect([layersOf(board, wires), vias.length]).toEqual([new Set(['B.Cu']), 1]);
    expect(viaPlaneLayers(board, vias[0]?.net ?? -1, vias[0]?.at ?? { x: 0, y: 0 }, 3000)).toEqual([0, 1]);
  });

  it('ends with a via beside a plane on the layer of the wire, if no wire can reach into it', async () => {
    // Net A crosses the plane, and the wires of GND are too wide to get in beside it.
    const dsn = fixture('strip-plane');
    const { board, of } = await routeClean(dsn);
    expect(of('GND').vias).toHaveLength(2);
    expect(planeContains(board, of('GND').vias[0]?.net ?? -1, 0, of('GND').vias[0]?.at ?? { x: 0, y: 0 })).toBe(false);
    // With g1 in a plane of its own that ends 50 um before the other, its via has its centre in one and touches the other.
    const twoPlanes = dsn.replace('(via Via)', '(plane GND (polygon F.Cu 0  500 -500  5500 -500  5500 -7500  500 -7500  500 -500)) (via Via)');
    expect((await routeClean(twoPlanes)).of('GND').vias).toHaveLength(2);
  });

  it('leads other nets through the planes on routable layers', async () => {
    const three = await routeClean(fixture('three-layers'));
    // There are walls on the two outer layers, and the plane is on the third.
    for (const net of ['A', 'B']) expect(layersOf(three.board, three.of(net).wires)).toContain('Inner');
    expect(three.of('GND').vias).toHaveLength(2);

    const four = await routeClean(fixture('four-layers'));
    expect(layersOf(four.board, four.of('A').wires)).toEqual(new Set(['F.Cu', 'Inner1', 'Inner2']));
    expect(four.of('GND').vias).toHaveLength(2);
    // One of its pads is in the plane, and the other is far from it.
    expect(layersOf(four.board, four.of('VCC').wires)).toEqual(new Set(['F.Cu', 'Inner2']));
  });
});
