import { describe, expect, it } from 'vitest';
import { KICAD_DEFAULT_RULES, convertKicadPcb, exportKicadPcb, kicadPcbToDsn } from '../../../src/kicad/export.js';
import { KicadPcbError } from '../../../src/kicad/errors.js';
import { parseKicadPcb } from '../../../src/kicad/parse.js';
import { errorCodes, exported, footprint, kicadBoard, padOf } from './helpers.js';

const OUTLINE = '(gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))';
const PAD = '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "A"))';
const board = (body: string, layers?: string): string => kicadBoard(`${OUTLINE} ${body}`, layers);

describe('exportKicadPcb: errors', () => {
  it('reports kicad-arc-track-unsupported for an arc track', () => {
    expect(errorCodes(board('(arc (start 1 1) (mid 2 2) (end 3 1) (width 0.2) (layer "F.Cu") (net "A"))'))).toEqual(['kicad-arc-track-unsupported']);
  });

  it('reports kicad-via-unsupported for a blind or micro via and for a via that does not span the board', () => {
    expect(errorCodes(board('(via blind (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu"))'))).toEqual(['kicad-via-unsupported']);
    expect(errorCodes(board('(via micro (at 1 1) (size 0.3) (drill 0.1) (layers "F.Cu" "B.Cu"))'))).toEqual(['kicad-via-unsupported']);
    expect(errorCodes(board('(via (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu"))'))).toEqual(['kicad-via-unsupported']);
  });

  it('reports kicad-layers-unsupported for more than four copper layers and for a track off copper', () => {
    const six = '(0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (8 "In3.Cu" signal) (10 "In4.Cu" signal) (2 "B.Cu" signal)';
    expect(errorCodes(board('', six))).toEqual(['kicad-layers-unsupported']);
    expect(errorCodes(board('(segment (start 1 1) (end 2 1) (width 0.2) (layer "F.Paste"))'))).toEqual(['kicad-layers-unsupported']);
  });

  it('reports kicad-layer-duplicate for two copper layers that the DSN would name alike', () => {
    expect(errorCodes(board(footprint('U1', '10 10', PAD), '(0 "F.Cu" signal "B.Cu") (2 "B.Cu" signal)'))).toEqual(['kicad-layer-duplicate']);
  });

  it('reports kicad-duplicate-reference for two footprints with one reference', () => {
    expect(errorCodes(board(`${footprint('U1', '10 10', PAD)} ${footprint('U1', '20 10', PAD)}`))).toEqual(['kicad-duplicate-reference']);
  });

  it('reports kicad-name-unwritable for a quote or a line break in a name', () => {
    const quoted = '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "A\\"B"))';
    expect(convertKicadPcb(board(footprint('U1', '10 10', quoted))).diagnostics.map(({ code, message }) => `${code}: ${message}`)).toEqual([
      'kicad-name-unwritable: the net name "A\\"B" cannot be written to a DSN file',
    ]);
    expect(errorCodes(board(footprint('U\\n1', '10 10', PAD)))).toEqual(['kicad-name-unwritable']);
  });

  it('reports kicad-number-out-of-bounds for a coordinate beyond the unit range', () => {
    expect(errorCodes(board(footprint('U1', '1e300 10', PAD)))).toEqual(['kicad-number-out-of-bounds']);
  });

  it('gives no DSN with an error from convertKicadPcb, and throws KicadPcbError from kicadPcbToDsn', () => {
    const text = board('(arc (start 1 1) (mid 2 2) (end 3 1) (width 0.2) (layer "F.Cu"))');
    expect(convertKicadPcb(text).dsn).toBeUndefined();
    expect(() => kicadPcbToDsn(text)).toThrow(KicadPcbError);
    expect(() => kicadPcbToDsn('(kicad_pcb')).toThrow(KicadPcbError);
    const { pcb } = parseKicadPcb(text);
    expect(pcb === undefined ? undefined : exportKicadPcb(pcb).document).toBeUndefined();
  });
});

describe('exportKicadPcb: the mapping', () => {
  it('has KiCad\'s board rules of a board without a project as KICAD_DEFAULT_RULES', () => {
    expect(KICAD_DEFAULT_RULES).toEqual({ edgeClearance: 500, holeClearance: 250 });
  });

  it('moves the decimal point of positions instead of rounding them', () => {
    const { dsn, board: built } = exported(
      board(`${footprint('U1', '12.3456789 7.00001', PAD)} (segment (start 1.23456 2) (end 3 4.5) (width 0.2) (layer "F.Cu") (net "A"))`),
    );
    expect(dsn).toContain('(place U1 12345.6789 -7000.01 front 0)');
    expect(dsn).toContain('(wire (path F.Cu 200 1234.56 -2000 3000 -4500) (net A) (type route))');
    expect(padOf(built, 'U1', '1').center).toEqual({ x: 123_457, y: -70_000 });
  });

  it('writes the default via first, then each other via size once, and gives vias their padstack', () => {
    const vias = '(via (at 5 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu")) (via (at 6 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")) (via (at 7 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu"))';
    const { board: built, dsn } = exported(board(vias));
    expect(built.vias).toEqual([
      { name: 'Via[0-1]_600:300_um', diameter: 6000, layers: [0, 1] },
      { name: 'Via[0-1]_800:400_um', diameter: 8000, layers: [0, 1] },
    ]);
    expect(built.wiring.vias.map(({ via }) => via)).toEqual([1, 0, 1]);
    expect(dsn).toContain('(use_via Via[0-1]_600:300_um)');
  });

  it('names every net with a pad or copper, without pads of unplated holes, in one class', () => {
    const pads = `${PAD} (pad "2" np_thru_hole circle (at 3 0) (size 1 1) (drill 1) (layers "*.Cu") (net "N"))`;
    const { board: built } = exported(board(`${footprint('U1', '10 10', pads)} (segment (start 1 1) (end 2 1) (width 0.2) (layer "B.Cu") (net "T"))`));
    expect(built.nets.map(({ name, pads: of }) => [name, of.length])).toEqual([
      ['A', 1],
      ['T', 0],
    ]);
    expect(built.classes.map(({ name }) => name)).toEqual(['kicad_default']);
  });

  it('writes pin references that split back into their reference and pin, whatever they hold', () => {
    const pads = ['A-2', '1 2', '(3)', ''].map((number, index) => `(pad "${number}" smd rect (at ${index * 2} 0) (size 1 1) (layers "F.Cu") (net "N${index}"))`);
    const { board: built, diagnostics } = exported(board(`${footprint('SW-1', '10 10', pads.join(' '))} ${footprint('U 2', '10 20', PAD)}`));
    expect(diagnostics).toEqual([]);
    expect(built.pads.map(({ ref, pin, net }) => [ref, pin, net === null ? null : built.nets[net]?.name])).toEqual([
      ['SW-1', 'A-2', 'N0'],
      ['SW-1', '1 2', 'N1'],
      ['SW-1', '(3)', 'N2'],
      ['SW-1', '', 'N3'],
      ['U 2', '1', 'A'],
    ]);
  });

  it('names the copper layers by their user names, as KiCad does, wherever the DSN names a layer', () => {
    const pads = `${PAD} (pad "2" thru_hole circle (at 3 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu") (net "A")) (pad "" np_thru_hole circle (at 6 0) (size 1 1) (drill 1) (layers "*.Cu"))`;
    const tracks = '(segment (start 1 1) (end 2 1) (width 0.2) (layer "B.Cu") (net "A")) (via (at 2 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))';
    const zone = '(zone (net "A") (layer "F.Cu") (polygon (pts (xy 30 30) (xy 35 30) (xy 35 35))))';
    const body = `${footprint('U1', '10 10', pads)} ${footprint('U2', '20 10', PAD.replace('"F.Cu"', '"B.Cu"'), 'B')} ${tracks} ${zone}`;
    const { dsn, board: built } = exported(board(body, '(0 "F.Cu" signal "Front") (2 "B.Cu" signal "Back")'));
    expect(dsn).not.toMatch(/[FB]\.Cu/);
    expect(built.layers.map(({ name }) => name)).toEqual(['Front', 'Back']);
    expect(padOf(built, 'U1', '2').copper.map(({ layer }) => layer)).toEqual([0, 1]);
    expect(padOf(built, 'U2', '1').copper.map(({ layer }) => layer)).toEqual([1]);
    expect(built.wiring.wires.map(({ layer }) => layer)).toEqual([1]);
    expect(built.planes.map(({ layer }) => layer)).toEqual([0]);
    expect(built.holes).toHaveLength(1);
  });

  it('exports a one-layer board', () => {
    const { board: built } = exported(board(footprint('U1', '10 10', PAD), '(0 "F.Cu" signal)'));
    expect(built.layers.map(({ name }) => name)).toEqual(['F.Cu']);
    expect(built.vias).toEqual([{ name: 'Via[0-0]_600:300_um', diameter: 6000, layers: [0] }]);
  });
});
