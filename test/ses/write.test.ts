import { describe, expect, it } from 'vitest';
import { EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { readFixture } from '../helpers/fixtures.js';
import { ROUTED, boardWithNets, points, wiredBoard } from './wirings.js';

const count = (text: string, part: string): number => text.split(part).length - 1;

describe('writeSes', () => {
  it('writes the reference dialect', () => {
    expect(writeSes(wiredBoard(), ROUTED)).toBe(readFixture('ses/wired.ses'));
  });

  it('gives the same text for the same arguments, with LF line ends', () => {
    const text = writeSes(wiredBoard(), ROUTED);
    expect(writeSes(wiredBoard(), ROUTED)).toBe(text);
    expect(text).not.toContain('\r');
  });

  it('echoes every input wire and via once as protected, and nothing else', () => {
    const board = wiredBoard();
    const echoed = board.wiring.wires.length + board.wiring.vias.length;
    expect(echoed).toBe(5);
    for (const routed of [EMPTY_WIRING, ROUTED]) expect(count(writeSes(board, routed), '(type protect)')).toBe(echoed);
  });

  it('writes the empty parts of a board without host, components and wiring', () => {
    expect(writeSes(boardWithNets(['A']), EMPTY_WIRING)).toBe(`(session nets
  (base_design nets)
  (placement
    (resolution um 10)
  )
  (was_is)
  (routes
    (resolution um 10)
    (parser)
    (library_out)
    (network_out)
  )
)
`);
  });

  it('lists only the padstacks that an echoed or a routed via uses', () => {
    const board = wiredBoard();
    const padstacks = (text: string): string[] => [...text.matchAll(/\(padstack (.*)/g)].map(([, name = '']) => name);
    expect(board.vias.map(({ name }) => name)).toEqual(['Via[0-2]_600:300_um', 'Unused', 'Old']);
    expect(padstacks(writeSes(board, EMPTY_WIRING))).toEqual(['Old']);
    expect(padstacks(writeSes({ ...board, wiring: EMPTY_WIRING }, ROUTED))).toEqual(['"Via[0-2]_600:300_um"']);
    expect(padstacks(writeSes({ ...board, wiring: EMPTY_WIRING }, EMPTY_WIRING))).toEqual([]);
  });

  it('quotes a component and a net whose names start with a digit, and reads the net back', () => {
    const bare = boardWithNets(['4']);
    const board = { ...bare, components: wiredBoard().components.slice(0, 1).map((part) => ({ ...part, ref: '470' })) };
    const routed: Wiring = {
      wires: [{ net: 0, layer: 0, width: 1, points: points([0, 0], [1, 1]), origin: 'router' }],
      vias: [],
    };
    const text = writeSes(board, routed);
    expect(text).toContain('(place "470" ');
    expect(text).toContain('(net "4"\n');
    expect(parseSes(text, board)).toEqual({ content: { echoed: EMPTY_WIRING, routed }, diagnostics: [] });
  });

  it.each(['A"B', 'A\nB'])('rejects the name %j, which the dialect cannot hold', (name) => {
    const board = boardWithNets(['A']);
    expect(() => writeSes({ ...board, id: name }, EMPTY_WIRING)).toThrow(RangeError);
  });

  it('rejects copper that refers to something the board does not have', () => {
    const board = boardWithNets(['A']);
    const wire = { net: 0, layer: 0, width: 1, points: points([0, 0], [1, 1]), origin: 'router' } as const;
    const bad: Wiring[] = [
      { wires: [{ ...wire, net: 1 }], vias: [] },
      { wires: [{ ...wire, layer: 2 }], vias: [] },
      { wires: [], vias: [{ net: 0, at: { x: 0, y: 0 }, via: 1, origin: 'router' }] },
    ];
    for (const routed of bad) expect(() => writeSes(board, routed)).toThrow(RangeError);
  });
});
