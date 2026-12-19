import { describe, expect, it } from 'vitest';
import { pointSkeletonDistance } from '../../src/geom/distance.js';
import { autoroute, createWorkerClient, verifySes } from '../../src/index.js';
import type { Board, Via, Wire } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { viaPlaneLayers } from '../../src/router/planes.js';
import { parseSes } from '../../src/ses/parse.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import { readFixture } from '../helpers/fixtures.js';

const fixture = (name: string): string => readFixture(`router/blind-buried/${name}.dsn`);

interface Routed {
  readonly board: Board;
  /** The wires and vias of a net, and the names of the padstacks of its vias. */
  of(net: string): { readonly wires: readonly Wire[]; readonly vias: readonly Via[]; readonly padstacks: readonly (string | undefined)[] };
}

/** Routes a board, and checks that the SES is complete and clean, and the same on every run and through the worker. */
async function routeClean(dsn: string): Promise<Routed> {
  const { board } = loadBoard(dsn);
  const { ses, status, stoppedBy, diagnostics } = await autoroute(dsn);
  expect([status, stoppedBy, diagnostics]).toEqual(['complete', 'converged', []]);
  const report = verifySes(dsn, ses);
  expect([report.unrouted, report.routerIntroduced]).toEqual([0, []]);
  expect((await autoroute(dsn)).ses).toBe(ses);
  expect((await createWorkerClient(new InProcessWorker()).route(dsn)).ses).toBe(ses);
  const routed = parseSes(ses, board).content?.routed;
  if (routed === undefined) throw new Error('the SES cannot be read');
  const ofNet = (name: string) => (item: Wire | Via): boolean => board.nets[item.net ?? -1]?.name === name;
  return {
    board,
    of: (net) => {
      const vias = routed.vias.filter(ofNet(net));
      return { wires: routed.wires.filter(ofNet(net)), vias, padstacks: vias.map(({ via }) => board.vias[via]?.name) };
    },
  };
}

describe('blind and buried vias from DSN to SES', { timeout: 60_000 }, () => {
  it('passes a wire on In2 right under a blind via from F to In1', async () => {
    const { board, of } = await routeClean(fixture('under'));
    const [via, ...others] = of('A').vias;
    if (via === undefined) throw new Error('net A must have a via');
    expect([others, of('A').padstacks]).toEqual([[], ['BlindTop']]);
    // The centre line of a wire of C on In2 crosses the copper of the via, which is not there on In2.
    const radius = (board.vias[via.via]?.diameter ?? 0) / 2;
    const under = of('C').wires.filter(({ layer, points }) => {
      const [a, b] = points;
      return board.layers[layer]?.name === 'In2' && a !== undefined && b !== undefined && pointSkeletonDistance(via.at, { kind: 'segment', a, b }) < radius;
    });
    expect(under).toHaveLength(1);
  });

  it('stacks blind vias of two nets whose spans do not overlap at one point', async () => {
    const { of } = await routeClean(fixture('stacked'));
    const [top, bottom] = [of('A'), of('B')];
    expect([top.padstacks, bottom.padstacks]).toEqual([['BlindTop'], ['BlindBottom']]);
    expect(top.vias[0]?.at).toEqual(bottom.vias[0]?.at);
  });

  it.each(['multi-hop', 'multi-hop-6'])('changes layers by blind and buried vias alone on %s', async (name) => {
    const { of } = await routeClean(fixture(name));
    expect([...of('A').padstacks].sort()).toEqual(['BlindBottom', 'BlindTop', 'Buried']);
  });

  it('drops into a plane on a power layer by blind vias', async () => {
    const { board, of } = await routeClean(fixture('blind-plane'));
    const { vias, padstacks } = of('GND');
    expect(vias.length).toBeGreaterThan(0);
    expect(new Set(padstacks)).toEqual(new Set(['BlindTop']));
    for (const { net, at, via } of vias) {
      const padstack = board.vias[via];
      expect(viaPlaneLayers(board, net ?? -1, at, (padstack?.diameter ?? 0) / 2, padstack?.layers)).toEqual([1]);
    }
  });
});
