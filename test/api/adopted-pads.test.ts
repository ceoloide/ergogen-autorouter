import { describe, expect, it } from 'vitest';
import { autoroute, verifyDsn, verifySes } from '../../src/index.js';
import { gap } from '../../src/geom/distance.js';
import { capsule, circle } from '../../src/geom/shapes.js';
import { type Pad, EMPTY_WIRING, type Wire, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { dsn } from '../model/build/dsn.js';

/** Net A has the pads 1 and 2. Pad `none` has no net in the DSN and overlaps pad 1, on the straight way to pad 2. */
const between = (wiring = ''): string =>
  dsn({
    placement: '(component Pads (place J1 0 0 front 0))',
    library: `(image Pads (pin Big 1 0 0) (pin Small none 700 0) (pin Big 2 6000 0))
      (padstack Big (shape (circle F 1000)) (attach off)) (padstack Small (shape (circle F 600)) (attach off))`,
    network: '(net A (pins J1-1 J1-2))',
    wiring,
  });

/** Pad `none` has no net in the DSN and joins the copper of both pads of net A. */
const BRIDGE = dsn({
  placement: '(component Pads (place J1 0 0 front 0))',
  library: '(image Pads (pin Big 1 0 0) (pin Big none 800 0) (pin Big 2 1600 0)) (padstack Big (shape (circle F 1000)) (attach off))',
  network: '(net A (pins J1-1 J1-2))',
});

const adoptedPad = (text: string): Pad => {
  const pad = loadBoard(text).board.pads.find(({ pin }) => pin === 'none');
  if (pad?.net !== 0) throw new Error('the pad has not joined net A');
  return pad;
};

/** The smallest gap on layer F between the routed copper and the pad. */
function nearest(ses: string, text: string): number {
  const { board } = loadBoard(text);
  const { wires, vias } = parseSes(ses, board).content?.routed ?? EMPTY_WIRING;
  const shapes = [
    ...wires.filter(({ layer }) => layer === 0).flatMap(({ width, points }) => points.slice(1).map((to, index) => capsule(points[index] ?? to, to, width / 2))),
    ...vias.map(({ at, via }) => circle(at, (board.vias[via]?.diameter ?? 0) / 2)),
  ];
  return Math.min(...adoptedPad(text).copper.flatMap(({ shape }) => shapes.map((other) => gap(other, shape))));
}

describe('a pad that has joined a net only by overlapping its copper', () => {
  const { board } = loadBoard(between());
  const wire = (y: number, from = 0): Wire => ({ net: 0, layer: 0, width: 2000, points: [{ x: from, y }, { x: 60000, y }], origin: 'router' });
  const verified = (routed: Partial<Wiring>) => verifySes(between(), writeSes(board, { ...EMPTY_WIRING, ...routed }));

  it('is passed by the router at the clearance of the net', async () => {
    const { ses, status, diagnostics, report } = await autoroute(between());
    expect([status, diagnostics.map(({ code }) => code)]).toEqual(['complete', ['netless-pad-adopted']]);
    expect(report).toEqual(verifySes(between(), ses));
    expect(report).toMatchObject({ unrouted: 0, routerIntroduced: [], preExisting: [] });
    expect(nearest(ses, between())).toBeGreaterThanOrEqual(2000);
  });

  it('makes a routed wire or via of the net that touches or crowds it a violation that the router introduced', () => {
    const pad = { kind: 'pad', index: adoptedPad(between()).id, net: null };
    expect(verified({ wires: [wire(0)] }).routerIntroduced).toMatchObject([{ kind: 'short', a: pad, b: { kind: 'wire', origin: 'router' } }]);
    const crowding = verified({ wires: [wire(-4500)] }).routerIntroduced.filter(({ b }) => b !== undefined);
    expect(crowding).toMatchObject([{ kind: 'clearance', a: pad, gap: 500, required: 2000 }]);
    const via = verified({ vias: [{ net: 0, at: { x: 14000, y: 0 }, via: 0, origin: 'router' }] }).routerIntroduced;
    expect(via).toContainEqual(expect.objectContaining({ kind: 'clearance', a: expect.objectContaining(pad), gap: 1000, required: 2000 }));
  });

  it('is copper of the net for the wiring of the DSN', () => {
    const wired = between('(wire (path F 200 0 0 6000 0) (net A))');
    expect(verifyDsn(wired)).toMatchObject({ unrouted: 0, preExisting: [] });
    const unchanged = verifySes(wired, writeSes(loadBoard(wired).board, EMPTY_WIRING));
    expect(unchanged).toMatchObject({ unrouted: 0, routerIntroduced: [], preExisting: [] });
  });

  it('connects the pads of the net in the input, but not for the router', async () => {
    expect(verifyDsn(BRIDGE).unrouted).toBe(0);
    expect(verifySes(BRIDGE, writeSes(loadBoard(BRIDGE).board, EMPTY_WIRING)).unrouted).toBe(1);
    const { ses, status } = await autoroute(BRIDGE);
    expect(status).toBe('complete');
    expect(verifySes(BRIDGE, ses)).toMatchObject({ unrouted: 0, routerIntroduced: [] });
    expect(nearest(ses, BRIDGE)).toBeGreaterThanOrEqual(2000);
  });
});
