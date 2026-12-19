import { describe, expect, it } from 'vitest';
import { convertKicadPcb } from '../../../src/kicad/export.js';
import type { Board } from '../../../src/model/board.js';
import { EMPTY_WIRING } from '../../../src/model/board.js';
import { verifyBoard } from '../../../src/verify/verify.js';
import { readFixture } from '../../helpers/fixtures.js';
import { errorCodes, exported, kicadBoard } from '../export/helpers.js';

const OUTLINE = '(gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))';
const board = (body: string, layers?: string): string => kicadBoard(`${OUTLINE} ${body}`, layers);
const SQUARE = '(polygon (pts (xy 1 1) (xy 20 1) (xy 20 20) (xy 1 20)))';

/** The rings of an area of the board, as [x, y] pairs in units. */
const rings = ({ skeleton }: Board['planes'][number]['shape']): number[][][] =>
  skeleton.kind === 'region' ? skeleton.rings.map(({ points }) => points.map(({ x, y }) => [x, y])) : [];

const messages = (text: string): string[] => convertKicadPcb(text).diagnostics.map(({ code, message }) => `${code}: ${message}`);

describe('exportKicadPcb: zones with a net', () => {
  const { dsn, board: built, diagnostics } = exported(readFixture('kicad/zones/planes.kicad_pcb'));
  const layerName = (layer: number): string => built.layers[layer]?.name ?? '';
  const netName = (net: number): string => built.nets[net]?.name ?? '';

  it('exports without a diagnostic, leaving out the zone without a net on F.Mask', () => {
    expect(diagnostics).toEqual([]);
  });

  it('makes a plane on each copper layer of the zone, its holes windows, and a footprint zone a plane too', () => {
    expect(built.planes.map(({ net, layer }) => `${netName(net)} on ${layerName(layer)}`)).toEqual([
      'GND on F.Cu',
      'GND on B.Cu',
      'VCC on In1.Cu',
      'SHIELD on In2.Cu',
      'GND on B.Cu',
    ]);
    expect(dsn).toContain(
      [
        '    (plane GND (polygon F.Cu 0 1000 -1000 49000 -1000 49000 -39000 1000 -39000)',
        '      (window (polygon F.Cu 0 10000 -10000 15000 -10000 15000 -15000 10000 -15000))',
        '      (window (polygon F.Cu 0 35000 -25000 40000 -25000 40000 -30000 35000 -30000))',
        '    )',
      ].join('\n'),
    );
    const [front] = built.planes;
    expect(front === undefined ? [] : rings(front.shape)).toEqual([
      [[10_000, -10_000], [490_000, -10_000], [490_000, -390_000], [10_000, -390_000]],
      [[100_000, -100_000], [150_000, -100_000], [150_000, -150_000], [100_000, -150_000]],
      [[350_000, -250_000], [400_000, -250_000], [400_000, -300_000], [350_000, -300_000]],
    ]);
    // A footprint's zone is written in board coordinates.
    expect(dsn).toContain('(plane GND (polygon B.Cu 0 20000 -22000 30000 -22000 30000 -25000 20000 -25000))');
  });

  it('types a power layer as power, which its plane takes out of routing', () => {
    expect(built.layers.map(({ name, type, routable }) => `${name} ${type} ${routable}`)).toEqual([
      'F.Cu signal true',
      'In1.Cu power false',
      'In2.Cu signal true',
      'B.Cu signal true',
    ]);
  });

  it('declares the net of a plane without pads, and connects pads through their plane', () => {
    expect(dsn).toContain('(class kicad_default GND SHIELD SIG VCC');
    expect(built.nets.find(({ name }) => name === 'SHIELD')?.pads).toEqual([]);
    expect(verifyBoard(built, EMPTY_WIRING).unrouted).toBe(0);
  });
});

describe('exportKicadPcb: rule areas', () => {
  const { dsn, board: built, diagnostics } = exported(readFixture('kicad/zones/rule-areas.kicad_pcb'));

  it('exports without a diagnostic', () => {
    expect(diagnostics).toEqual([]);
  });

  it('makes a keepout of a rule area without tracks, a via keepout of one without vias only, and nothing of the rest', () => {
    expect(built.ruleAreas.map(({ layer, blocks }) => `${blocks} on ${built.layers[layer]?.name ?? ''}`)).toEqual([
      'wires-and-vias on F.Cu',
      'wires-and-vias on B.Cu',
      'wires-and-vias on F.Cu',
      'wires-and-vias on F.Cu',
      'wires-and-vias on B.Cu',
      'vias on B.Cu',
    ]);
    expect(dsn).toContain('(keepout "" (polygon F.Cu 0 30000 -5000 35000 -5000 35000 -10000 30000 -10000))');
    expect(dsn).toContain('(via_keepout "" (polygon B.Cu 0 40000 -5000 45000 -5000 45000 -10000 40000 -10000))');
    expect(built.cutouts).toEqual([]);
  });

  it('makes the hole of a rule area a window, and places a footprint rule area in board coordinates', () => {
    expect(dsn).toContain(
      [
        '    (keepout "" (polygon F.Cu 0 15000 -25000 30000 -25000 30000 -38000 15000 -38000)',
        '      (window (polygon F.Cu 0 18000 -28000 20000 -28000 20000 -30000 18000 -30000))',
        '    )',
      ].join('\n'),
    );
    expect(dsn).toContain('(keepout "" (polygon B.Cu 0 24000 -19000 24000 -17000 22000 -17000 22000 -19000))');
  });
});

describe('exportKicadPcb: zones that cannot be exported', () => {
  it('reports kicad-zone-unsupported for a copper zone without a net, of the board or of a footprint', () => {
    const zone = `(zone (layer "F.Cu") ${SQUARE})`;
    const part = `(footprint "Test:Part" (layer "F.Cu") (at 10 10) (property "Reference" "U1" (at 0 0) (layer "F.SilkS")) ${zone})`;
    expect(messages(board(`${zone} ${part}`))).toEqual([
      'kicad-zone-unsupported: the zone on F.Cu of the board has no net and cannot be exported',
      'kicad-zone-unsupported: the zone on F.Cu of "U1" has no net and cannot be exported',
    ]);
  });

  it('reports kicad-zone-unsupported for a hole that the DSN cannot hold as a window', () => {
    const zone = (holes: string): string => board(`(zone (net "A") (layer "F.Cu") ${SQUARE} ${holes})`);
    const hole = (x0: number, y0: number, x1: number, y1: number): string => `(polygon (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1})))`;
    expect(messages(zone(hole(15, 15, 25, 18)))).toEqual([
      'kicad-zone-unsupported: the zone of net "A" on F.Cu of the board has a hole that is not within its outline and cannot be exported',
    ]);
    expect(messages(zone(`${hole(5, 5, 10, 10)} ${hole(8, 8, 12, 12)}`))).toEqual([
      'kicad-zone-unsupported: the zone of net "A" on F.Cu of the board has holes that overlap and cannot be exported',
    ]);
    // Crossing like a plus sign, with no corner of one inside the other.
    expect(errorCodes(zone(`${hole(5, 8, 15, 10)} ${hole(9, 4, 11, 14)}`))).toEqual(['kicad-zone-unsupported']);
    expect(errorCodes(zone(hole(5, 5, 6, 5)))).toEqual(['kicad-zone-unsupported']);
    expect(errorCodes(board('(zone (net "A") (layer "F.Cu"))'))).toEqual(['kicad-zone-unsupported']);
  });

  it('reports kicad-zone-unsupported for holes that overlap or leave the outline through shared corners and edges', () => {
    const zone = (outline: string, holes: string): string[] => messages(board(`(zone (net "A") (layer "F.Cu") ${outline} ${holes})`));
    const ring = (...points: number[][]): string => `(polygon (pts ${points.map(([x, y]) => `(xy ${x} ${y})`).join(' ')}))`;
    const hole = (x0: number, y0: number, x1: number, y1: number): string => ring([x0, y0], [x1, y0], [x1, y1], [x0, y1]);
    const overlap = ['kicad-zone-unsupported: the zone of net "A" on F.Cu of the board has holes that overlap and cannot be exported'];
    // One hole is half of the other: they share three edges.
    expect(zone(SQUARE, `${hole(5, 5, 15, 15)} ${hole(5, 5, 15, 10)}`)).toEqual(overlap);
    expect(zone(SQUARE, `${hole(5, 5, 15, 15)} ${hole(5, 5, 15, 15)}`)).toEqual(overlap);
    // A diamond whose corners are on the edges of a square hole.
    expect(zone(SQUARE, `${hole(4, 4, 12, 12)} ${ring([8, 4], [12, 8], [8, 12], [4, 8])}`)).toEqual(overlap);
    // A hole that fills the bay of a U-shaped outline: each of its corners is a corner of the outline.
    const bay = ring([1, 1], [20, 1], [20, 20], [15, 20], [15, 5], [5, 5], [5, 20], [1, 20]);
    expect(zone(bay, hole(5, 5, 15, 20))).toEqual([
      'kicad-zone-unsupported: the zone of net "A" on F.Cu of the board has a hole that is not within its outline and cannot be exported',
    ]);
    expect(zone(ring([1, 1], [10, 1], [20, 1]), '')).toEqual([
      'kicad-zone-unsupported: the zone of net "A" on F.Cu of the board has an outline or hole that encloses no area and cannot be exported',
    ]);
  });

  it('accepts holes that touch each other or the outline', () => {
    const touching = '(polygon (pts (xy 1 5) (xy 5 5) (xy 5 10) (xy 1 10))) (polygon (pts (xy 5 5) (xy 10 5) (xy 10 10) (xy 5 10)))';
    expect(exported(board(`(zone (net "A") (layer "F.Cu") ${SQUARE} ${touching})`)).board.planes).toHaveLength(1);
    // Within the U-shaped outline, a hole along its bottom whose top edge runs through both inner corners of the bay.
    const bay = '(polygon (pts (xy 1 1) (xy 20 1) (xy 20 20) (xy 15 20) (xy 15 5) (xy 5 5) (xy 5 20) (xy 1 20)))';
    const below = '(polygon (pts (xy 3 2) (xy 17 2) (xy 17 5) (xy 3 5)))';
    expect(exported(board(`(zone (net "A") (layer "F.Cu") ${bay} ${below})`)).diagnostics).toEqual([]);
  });

  it('reports kicad-layers-unsupported for a zone on a copper layer that the board does not have', () => {
    expect(messages(board(`(zone (net "A") (layers "F.Cu" "In1.Cu") ${SQUARE})`))).toEqual([
      'kicad-layers-unsupported: the zone of net "A" on F.Cu, In1.Cu of the board is on "In1.Cu", which is not a copper layer of the board',
    ]);
  });

  it('reports kicad-name-unwritable for a plane net that a DSN cannot hold', () => {
    expect(errorCodes(board(`(zone (net "A\\"B") (layer "F.Cu") ${SQUARE})`))).toEqual(['kicad-name-unwritable']);
  });
});

describe('exportKicadPcb: copper layers', () => {
  const layers = (count: number): string =>
    ['(0 "F.Cu" signal)', ...Array.from({ length: count - 2 }, (_, index) => `(${4 + 2 * index} "In${index + 1}.Cu" signal)`), '(2 "B.Cu" signal)'].join(' ');

  it('exports a board of four copper layers, and a through via spans them', () => {
    const { dsn, board: built } = exported(board('(via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))', layers(4)));
    expect(built.layers.map(({ name }) => name)).toEqual(['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu']);
    expect(dsn).toContain('(shape (circle In1.Cu 600))');
    expect(built.wiring.vias).toHaveLength(1);
  });

  it('reports kicad-layers-unsupported for more than four copper layers', () => {
    expect(messages(board('', layers(6)))).toEqual(['kicad-layers-unsupported: the board has 6 copper layers: only 1 to 4 can be exported']);
  });
});
