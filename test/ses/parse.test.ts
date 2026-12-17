import { describe, expect, it } from 'vitest';
import { parseSes } from '../../src/ses/parse.js';
import { readFixture } from '../helpers/fixtures.js';
import { ROUTED, boardWithNets, points, wiredBoard } from './wirings.js';

const board = boardWithNets(['A', 'B']);

function ses(network: string, resolution = '(resolution um 10)'): string {
  return `(session s (routes ${resolution} (network_out ${network})))`;
}

/** The severities and codes of the diagnostics. Checks that the content is absent iff there is an error. */
function outcome(text: string): string[] {
  const { content, diagnostics } = parseSes(text, board);
  expect(content === undefined).toBe(diagnostics.some(({ severity }) => severity === 'error'));
  return diagnostics.map(({ severity, code }) => `${severity} ${code}`);
}

describe('parseSes', () => {
  it('reads the reference dialect, with the wires and vias in source order', () => {
    const wired = wiredBoard();
    const { content, diagnostics } = parseSes(readFixture('ses/wired.ses'), wired);
    expect(diagnostics).toEqual([]);
    const [gndWire, bareWire, signalWire] = wired.wiring.wires;
    const [bareVia, gndVia] = wired.wiring.vias;
    const [routedGnd, ...routedSignal] = ROUTED.wires;
    expect(content).toEqual({
      echoed: { wires: [signalWire, gndWire, bareWire], vias: [gndVia, bareVia] },
      routed: { wires: [...routedSignal, routedGnd], vias: ROUTED.vias },
    });
  });

  it('takes only the type protect as an echo', () => {
    const { content } = parseSes(ses('(net A (wire (path F 1 0 0 1 1) (type route)) (wire (path F 2 0 0 1 1)) (via V 0 0 (type fix)))'), board);
    expect(content?.echoed).toEqual({ wires: [], vias: [] });
    expect(content?.routed.wires.map(({ width, origin }) => [width, origin])).toEqual([[1, 'router'], [2, 'router']]);
    expect(content?.routed.vias.map(({ origin }) => origin)).toEqual(['router']);
  });

  it('reads a net that occurs twice, CRLF line ends and negative zero', () => {
    const { content, diagnostics } = parseSes(ses('(net B (via V -0 1))\r\n(net A)\r\n(net B (wire (path B 5 -0 0 +7 -8)))'), board);
    expect(diagnostics).toEqual([]);
    expect(content?.routed).toEqual({
      wires: [{ net: 1, layer: 1, width: 5, points: points([0, 0], [7, -8]), origin: 'router' }],
      vias: [{ net: 1, at: { x: 0, y: 1 }, via: 0, origin: 'router' }],
    });
  });

  it.each([
    ['unknown-net', ses('(net X)')],
    ['unknown-net', ses('(net a (via V 0 0))')],
    ['unknown-layer', ses('(net A (wire (path X 1 0 0 1 1)))')],
    ['unknown-padstack', ses('(net A (via X 0 0))')],
    ['bad-number', ses('(net A (via V 0.5 0))')],
    ['bad-number', ses('(net A (via V 0 33554432))')],
    ['bad-number', ses('(net A (via V 0 -33554432))')],
    ['bad-number', ses('(net A (via V 0 1e999))')],
    ['bad-number', ses('(net A (via V 0 zero))')],
    ['bad-number', ses('(net A (wire (path F 1.5 0 0 1 1)))')],
    ['negative-length', ses('(net A (wire (path F -1 0 0 1 1)))')],
    ['missing-value', ses('(net A (wire (path F 1 0 0 1)))')],
    ['missing-value', ses('(net A (via V 0))')],
    ['unexpected-value', ses('(net A (via V 0 0 0))')],
    ['missing-keyword', ses('(net A (wire))')],
    ['missing-keyword', ses('', '')],
    ['missing-keyword', '(session s)'],
    ['missing-keyword', '(session s (routes (resolution um 10)))'],
    ['unsupported-unit', ses('', '(resolution mm 10)')],
    ['unsupported-unit', ses('', '(resolution um 100)')],
    ['not-an-ses', '(pcb s)'],
    ['missing-root-list', ''],
    ['trailing-content', `${ses('')} x`],
    ['unexpected-close', ')'],
  ])('%s (case %#)', (code, text) => {
    expect(outcome(text)).toEqual([`error ${code}`]);
  });

  it('warns of an unknown keyword', () => {
    expect(outcome(ses('(net A (comp_order))'))).toEqual(['warning unknown-keyword']);
  });

  it('reports every error in source order, with its place', () => {
    const { diagnostics } = parseSes(ses('\n(net A (via X 0 0)\n(wire (path X 1 0 0 1 1)))\n(net X)'), board);
    expect(diagnostics.map(({ code, path, pos }) => [code, path, pos?.line])).toEqual([
      ['unknown-padstack', 'session/routes/network_out/net/via', 2],
      ['unknown-layer', 'session/routes/network_out/net/wire/path', 3],
      ['unknown-net', 'session/routes/network_out/net', 4],
    ]);
  });

  it('never throws on a truncated file, and gives no content', () => {
    const text = readFixture('ses/wired.ses').trimEnd();
    const wired = wiredBoard();
    for (let end = 0; end < text.length; end += 1) {
      const { content, diagnostics } = parseSes(text.slice(0, end), wired);
      expect(content, `cut at ${end}`).toBeUndefined();
      expect(diagnostics.some(({ severity }) => severity === 'error'), `cut at ${end}`).toBe(true);
    }
  });

  it('never throws on a file with a part missing', () => {
    const tokens = readFixture('ses/wired.ses').split(/(?<=[\s()])/);
    const wired = wiredBoard();
    for (let gap = 0; gap < tokens.length; gap += 1) {
      const { content, diagnostics } = parseSes(tokens.filter((_, index) => index !== gap).join(''), wired);
      expect(content === undefined, `without token ${gap}`).toBe(diagnostics.some(({ severity }) => severity === 'error'));
    }
  });
});
