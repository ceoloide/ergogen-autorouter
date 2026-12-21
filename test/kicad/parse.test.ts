import { describe, expect, it } from 'vitest';
import type { KicadPcb } from '../../src/kicad/document.js';
import { KicadPcbError } from '../../src/kicad/errors.js';
import { parseKicadPcb } from '../../src/kicad/parse.js';
import { readFixture } from '../helpers/fixtures.js';

const VERSIONS = ['20240108', '20241229', '20260206'] as const;
const twin = (version: string): string => readFixture(`kicad/reader/twin-${version}.kicad_pcb`);
const census = readFixture('kicad/reader/census.kicad_pcb');

/** Parses text whose only diagnostics may be warnings with the given codes. */
function parseClean(text: string, warnings: readonly string[] = []): KicadPcb {
  const { pcb, diagnostics } = parseKicadPcb(text);
  expect(diagnostics.map(({ code }) => code)).toEqual(warnings);
  if (pcb === undefined) throw new Error('no board');
  return pcb;
}

/** The error codes of a board that must not parse. */
function errorCodes(text: string): string[] {
  const { pcb, diagnostics } = parseKicadPcb(text);
  expect(pcb).toBeUndefined();
  return diagnostics.filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

/** A two-layer board of the given format with `body` after its layers; a net table iff `table`. */
function board(body: string, { version = '20260206', table = '' } = {}): string {
  return `(kicad_pcb (version ${version}) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  ${table}
  ${body}
)`;
}

/** The parts of a board that do not depend on its format version or net dialect; the twins of KiCad 9 and 10 name F.Cu and B.Cu. */
function content(pcb: KicadPcb): Omit<KicadPcb, 'version' | 'netDialect' | 'netCodes' | 'rootEnd'> {
  const { version: _version, netDialect: _netDialect, netCodes: _netCodes, rootEnd: _rootEnd, copperLayers, ...rest } = pcb;
  return { ...rest, copperLayers: copperLayers.map(({ name, type }) => ({ name, type })) };
}

describe('twin boards in both net dialects', () => {
  const [codes8, codes9, names10] = VERSIONS.map((version) =>
    parseClean(twin(version), version === '20260206' ? [] : ['kicad-legacy-version']),
  );
  if (codes8 === undefined || codes9 === undefined || names10 === undefined) throw new Error('missing twin');

  it('selects the dialect by the presence of a net table', () => {
    expect([codes8, codes9, names10].map(({ version, netDialect }) => [version, netDialect])).toEqual([
      ['20240108', 'codes'],
      ['20241229', 'codes'],
      ['20260206', 'names'],
    ]);
  });

  it.each(VERSIONS)('gives the same nets for the %s twin', (version) => {
    expect(parseClean(twin(version), version === '20260206' ? [] : ['kicad-legacy-version']).nets).toEqual([
      '1',
      'GND',
      'SIG"1',
      'VCC',
    ]);
  });

  it('keeps the net codes of the codes dialect only', () => {
    const table = new Map([['GND', '1'], ['VCC', '2'], ['SIG"1', '3'], ['1', '4']]);
    expect(codes8.netCodes).toEqual(table);
    expect(codes9.netCodes).toEqual(table);
    expect(names10.netCodes).toEqual(new Map());
  });

  it('gives the same footprints, graphics, tracks, vias and zones in every twin', () => {
    expect(content(codes9)).toStrictEqual(content(codes8));
    expect(content(names10)).toStrictEqual(content(codes8));
  });

  it('orders copper layers by name, never by ordinal', () => {
    // The 20241229 and 20260206 twins number B.Cu 2 and In1.Cu 4, and list B.Cu before In1.Cu.
    for (const pcb of [codes8, codes9, names10]) {
      expect(pcb.copperLayers.map(({ name, type }) => ({ name, type }))).toStrictEqual([
        { name: 'F.Cu', type: 'signal' },
        { name: 'In1.Cu', type: 'signal' },
        { name: 'In2.Cu', type: 'power' },
        { name: 'B.Cu', type: 'signal' },
      ]);
    }
    expect(codes8.copperLayers.map(({ userName }) => userName)).toEqual([undefined, undefined, undefined, undefined]);
    for (const pcb of [codes9, names10]) expect(pcb.copperLayers.map(({ userName }) => userName)).toEqual(['Top', undefined, undefined, 'Bottom']);
  });

  it('resolves (net <code>), (net <code> <name>) and (net <name>) to names; (net 4 "1") is net "1"', () => {
    for (const pcb of [codes8, names10]) {
      expect(pcb.footprints.flatMap(({ pads }) => pads.map(({ net }) => net))).toEqual(['GND', '1', 'VCC', 'SIG"1', undefined]);
      expect(pcb.segments.map(({ net }) => net)).toEqual(['GND', '1', undefined]);
      expect(pcb.vias.map(({ net }) => net)).toEqual(['VCC', undefined]);
    }
  });

  it('gives a segment or via without (net …) no net', () => {
    expect(names10.segments[2]).toStrictEqual({ start: { x: '95', y: '45' }, end: { x: '96', y: '45' }, width: '0.2', layer: 'B.Cu' });
    expect(names10.vias[1]).toStrictEqual({ at: { x: '120', y: '70' }, size: '0.8', drill: '0.4', layers: ['F.Cu', 'B.Cu'] });
  });

  it('types zones written as (net 1) (net_name "GND") (layers …) and as (net "GND") (layer …) alike', () => {
    expect(codes8.zones).toStrictEqual(names10.zones);
    expect(names10.zones).toStrictEqual([
      {
        net: 'GND',
        layers: ['In1.Cu'],
        name: 'ground',
        priority: '1',
        polygons: [
          [
            { kind: 'xy', x: '91', y: '41' },
            { kind: 'xy', x: '129', y: '41' },
            { kind: 'xy', x: '129', y: '79' },
            { kind: 'xy', x: '91', y: '79' },
          ],
        ],
      },
      {
        layers: ['F.Cu', 'B.Cu'],
        keepout: { tracks: 'not_allowed', vias: 'not_allowed', pads: 'allowed', copperpour: 'not_allowed', footprints: 'allowed' },
        polygons: [
          [
            { kind: 'xy', x: '120', y: '45' },
            { kind: 'xy', x: '125', y: '45' },
            { kind: 'xy', x: '125', y: '50' },
            { kind: 'xy', x: '120', y: '50' },
          ],
        ],
      },
    ]);
  });

  it('keys the dialect on tokens, not on the version', () => {
    const names8 = parseClean(twin('20260206').replace('(version 20260206)', '(version 20240108)'), ['kicad-legacy-version']);
    const codes10 = parseClean(twin('20240108').replace('(version 20240108)', '(version 20260206)'));
    expect(names8.netDialect).toBe('names');
    expect(codes10.netDialect).toBe('codes');
    expect(content(names8)).toStrictEqual(content(codes8));
    expect(content(codes10)).toStrictEqual(content(codes8));
  });

  it('gives rootEnd at the closing parenthesis of (kicad_pcb …)', () => {
    for (const version of VERSIONS) {
      const text = twin(version);
      const { rootEnd } = parseClean(text, version === '20260206' ? [] : ['kicad-legacy-version']);
      expect(text.charAt(rootEnd)).toBe(')');
      expect(text.slice(rootEnd + 1).trim()).toBe('');
      expect(text.slice(0, rootEnd).trimEnd().endsWith(')')).toBe(true);
    }
  });
});

describe('version policy (D1)', () => {
  it.each([
    ['20240108', ['kicad-legacy-version']],
    ['20241229', ['kicad-legacy-version']],
    ['20260205', ['kicad-legacy-version']],
    ['20260206', []],
    ['20260207', ['kicad-version-untested']],
    ['20270101', ['kicad-version-untested']],
  ])('accepts format %s with warnings %j', (version, warnings) => {
    const { pcb, diagnostics } = parseKicadPcb(board('', { version }));
    expect(pcb?.version).toBe(version);
    expect(diagnostics).toEqual(warnings.map((code) => ({ severity: 'warning', code, message: expect.any(String), pos: { line: 1, column: 21 } })));
  });

  it.each(['20240107', '20221018', '4', '"20240108"', '2024.0108'])('refuses format %s', (version) => {
    expect(errorCodes(board('', { version }))).toEqual(['kicad-version-unsupported']);
  });

  it('refuses a board without (version …)', () => {
    expect(errorCodes('(kicad_pcb (layers (0 "F.Cu" signal)))')).toEqual(['kicad-version-missing']);
  });

  it('reads the user name of a copper layer that has one', () => {
    const pcb = parseClean('(kicad_pcb (version 20260206) (layers (0 "F.Cu" signal "Front") (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen")))');
    expect(pcb.copperLayers).toStrictEqual([
      { name: 'F.Cu', type: 'signal', userName: 'Front' },
      { name: 'B.Cu', type: 'signal' },
    ]);
  });
});

describe('census B9 constructs', () => {
  const pcb = parseClean(census, ['kicad-legacy-version']);
  const [switchFp, mcu] = pcb.footprints;
  if (switchFp === undefined || mcu === undefined) throw new Error('missing footprint');
  const pad = (footprint: typeof mcu, number: string, index = 0) => footprint.pads.filter((p) => p.number === number)[index];

  it('two copper layers', () => {
    expect(pcb.copperLayers).toStrictEqual([
      { name: 'F.Cu', type: 'signal' },
      { name: 'B.Cu', type: 'signal' },
    ]);
    expect(pcb.nets).toEqual(['COL0', 'GND', 'ROW0']);
  });

  it('footprints: reference from fp_text or property, side, and (at …) with and without an angle', () => {
    expect(pcb.footprints.map(({ name, ref, side, at }) => ({ name, ref, side, at }))).toStrictEqual([
      { name: 'Keys:Choc_Hotswap', ref: 'S1', side: 'back', at: { x: '50', y: '60', angle: '-15' } },
      { name: 'MCU:Jumpers', ref: 'MCU1', side: 'front', at: { x: '80.5', y: '40.25' } },
    ]);
  });

  it('chamfered roundrect pad with roundrect_rratio, chamfer_ratio and chamfer corners', () => {
    expect(pad(switchFp, '1')).toStrictEqual({
      number: '1',
      type: 'smd',
      shape: 'roundrect',
      at: { x: '-3.275', y: '-5.95', angle: '-15' },
      size: { x: '2.6', y: '2.6' },
      layers: ['B.Cu', 'B.Paste', 'B.Mask'],
      copper: ['B.Cu'],
      net: 'ROW0',
      roundrectRatio: '0.1',
      chamferRatio: '0.2',
      chamfer: ['top_left', 'bottom_right'],
      primitives: [],
    });
  });

  it('rect pad on an explicit layer list', () => {
    expect(pad(switchFp, '2')).toMatchObject({ shape: 'rect', copper: ['B.Cu'], net: 'COL0' });
  });

  it('circle pad on *.Cu with a drill offset', () => {
    expect(pad(mcu, '2')).toStrictEqual({
      number: '2',
      type: 'thru_hole',
      shape: 'circle',
      at: { x: '2.54', y: '0' },
      size: { x: '1.6', y: '1.6' },
      layers: ['*.Cu', '*.Mask'],
      copper: ['F.Cu', 'B.Cu'],
      drill: { oval: false, width: '0.8', offset: { x: '0.1', y: '0' } },
      net: 'ROW0',
      primitives: [],
    });
  });

  it('oval pad on F&B.Cu with an oval drill', () => {
    expect(pad(mcu, '3')).toMatchObject({
      shape: 'oval',
      at: { x: '5.08', y: '0', angle: '90' },
      size: { x: '1.6', y: '2.4' },
      copper: ['F.Cu', 'B.Cu'],
      drill: { oval: true, width: '0.8', height: '1.6' },
    });
  });

  it('custom pad with a concave five-vertex gr_poly', () => {
    expect(pad(mcu, '1')).toStrictEqual({
      number: '1',
      type: 'smd',
      shape: 'custom',
      at: { x: '0', y: '0' },
      size: { x: '0.6', y: '0.6' },
      layers: ['F.Cu', 'F.Mask'],
      copper: ['F.Cu'],
      net: 'GND',
      anchor: 'rect',
      primitives: [
        {
          kind: 'poly',
          points: [
            { kind: 'xy', x: '-0.5', y: '-0.625' },
            { kind: 'xy', x: '0.5', y: '-0.625' },
            { kind: 'xy', x: '0.5', y: '0.625' },
            { kind: 'xy', x: '0', y: '0.25' },
            { kind: 'xy', x: '-0.5', y: '0.625' },
          ],
          width: '0',
          fill: 'yes',
        },
      ],
    });
  });

  it('trapezoid pad with rect_delta, and a paste-only pad with no copper', () => {
    expect(pad(mcu, '4')).toMatchObject({ shape: 'trapezoid', rectDelta: { x: '0', y: '0.2' }, copper: ['F.Cu'] });
    expect(pad(mcu, '5')).toMatchObject({ shape: 'circle', layers: ['F.Paste'], copper: [] });
  });

  it('NPTH circle, NPTH oval slot, and NPTH pad with copper beyond its drill', () => {
    const [circle, slot] = switchFp.pads.filter((p) => p.number === '');
    expect(circle).toStrictEqual({
      number: '',
      type: 'np_thru_hole',
      shape: 'circle',
      at: { x: '0', y: '0', angle: '-15' },
      size: { x: '3.429', y: '3.429' },
      layers: ['*.Cu', '*.Mask'],
      copper: ['F.Cu', 'B.Cu'],
      drill: { oval: false, width: '3.429' },
      primitives: [],
    });
    expect(slot).toMatchObject({ type: 'np_thru_hole', shape: 'oval', size: { x: '1', y: '2.2' }, drill: { oval: true, width: '1', height: '2.2' } });
    expect(pad(switchFp, 'MH')).toMatchObject({ type: 'np_thru_hole', size: { x: '5.1', y: '5.1' }, drill: { oval: false, width: '4.3' } });
    expect(pad(switchFp, 'MH')).not.toHaveProperty('net');
  });

  it('board Edge.Cuts: gr_line, gr_arc, gr_rect, gr_poly with an arc, and synthetic gr_circle and gr_curve; other layers skipped', () => {
    const stroke = { width: '0.05' };
    expect(pcb.edgeCuts).toStrictEqual([
      { kind: 'line', start: { x: '0', y: '0' }, end: { x: '150', y: '0' }, ...stroke },
      { kind: 'arc', start: { x: '150', y: '0' }, mid: { x: '160.6066', y: '4.3934' }, end: { x: '165', y: '15' }, ...stroke },
      { kind: 'rect', start: { x: '20', y: '20' }, end: { x: '30', y: '30' }, ...stroke, fill: 'none' },
      {
        kind: 'poly',
        points: [
          { kind: 'xy', x: '40', y: '20' },
          { kind: 'arc', start: { x: '40', y: '20' }, mid: { x: '45', y: '15' }, end: { x: '50', y: '20' } },
          { kind: 'xy', x: '50', y: '30' },
        ],
        ...stroke,
        fill: 'none',
      },
      { kind: 'circle', center: { x: '60', y: '25' }, end: { x: '63', y: '25' }, ...stroke, fill: 'none' },
      {
        kind: 'curve',
        points: [
          { x: '70', y: '20' },
          { x: '72', y: '18' },
          { x: '76', y: '18' },
          { x: '78', y: '20' },
        ],
        ...stroke,
      },
    ]);
  });

  it('footprint Edge.Cuts: fp_rect, fp_poly, fp_line, fp_arc, and synthetic fp_circle and fp_curve; other layers skipped', () => {
    expect(switchFp.edgeCuts.map(({ kind }) => kind)).toEqual(['rect', 'poly', 'line', 'arc', 'circle', 'curve']);
    expect(switchFp.edgeCuts[0]).toStrictEqual({ kind: 'rect', start: { x: '-2', y: '-2' }, end: { x: '2', y: '2' }, width: '0.05', fill: 'none' });
    expect(switchFp.edgeCuts[1]).toMatchObject({ kind: 'poly', points: { length: 3 }, fill: 'solid' });
    expect(switchFp.edgeCuts[4]).toStrictEqual({ kind: 'circle', center: { x: '0', y: '-6' }, end: { x: '0.5', y: '-6' }, width: '0.05', fill: 'none' });
    expect(switchFp.edgeCuts[5]).toMatchObject({ kind: 'curve', points: [{ x: '-3', y: '9' }, {}, {}, { x: '3', y: '9' }] });
    expect(mcu.edgeCuts).toEqual([]);
  });

  it('vias 0.6/0.3 and 0.8/0.4, a blind via, and (net 0) as no net', () => {
    expect(pcb.vias).toStrictEqual([
      { at: { x: '85', y: '42' }, size: '0.6', drill: '0.3', layers: ['F.Cu', 'B.Cu'], net: 'ROW0' },
      { at: { x: '90', y: '42' }, size: '0.8', drill: '0.4', layers: ['F.Cu', 'B.Cu'], net: 'GND' },
      { type: 'blind', at: { x: '95', y: '42' }, size: '0.6', drill: '0.3', layers: ['F.Cu', 'B.Cu'] },
    ]);
  });

  it('segments and track arcs', () => {
    expect(pcb.segments).toStrictEqual([
      { start: { x: '80.5', y: '40.25' }, end: { x: '83.04', y: '40.25' }, width: '0.25', layer: 'F.Cu', net: 'ROW0' },
    ]);
    expect(pcb.arcs).toStrictEqual([
      { start: { x: '83.04', y: '40.25' }, mid: { x: '84', y: '41' }, end: { x: '85', y: '42' }, width: '0.25', layer: 'B.Cu', net: 'ROW0' },
    ]);
  });

  it('a net zone with (layer …) and two polygons', () => {
    expect(pcb.zones).toStrictEqual([
      {
        net: 'GND',
        layers: ['B.Cu'],
        polygons: [
          [
            { kind: 'xy', x: '0', y: '0' },
            { kind: 'xy', x: '150', y: '0' },
            { kind: 'xy', x: '150', y: '100' },
            { kind: 'xy', x: '0', y: '100' },
          ],
          [
            { kind: 'xy', x: '10', y: '10' },
            { kind: 'xy', x: '20', y: '10' },
            { kind: 'xy', x: '20', y: '20' },
          ],
        ],
      },
    ]);
  });
});

describe('pad layer sets (B16)', () => {
  const fourLayers = `(kicad_pcb (version 20260206)
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal))
  (footprint "L:F" (layer "F.Cu") (at 0 0)
    (pad "1" thru_hole circle (at 0 0) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask"))
    (pad "2" thru_hole circle (at 0 0) (size 1 1) (drill 0.5) (layers "F&B.Cu" "*.Mask"))
    (pad "3" smd rect (at 0 0) (size 1 1) (layers "B.Cu" "In2.Cu" "F.Mask"))
    (pad "4" smd rect (at 0 0) (size 1 1) (layers "F.Paste"))))`;

  it('resolves *.Cu, F&B.Cu and explicit lists against the board copper layers, in board order', () => {
    const pads = parseClean(fourLayers).footprints[0]?.pads;
    expect(pads?.map(({ copper }) => copper)).toEqual([['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'], ['F.Cu', 'B.Cu'], ['In2.Cu', 'B.Cu'], []]);
  });

  it('refuses a copper layer the board does not have', () => {
    expect(errorCodes(board('(footprint "L:F" (layer "F.Cu") (at 0 0) (pad "1" smd rect (at 0 0) (size 1 1) (layers "In1.Cu")))'))).toEqual([
      'kicad-layer-unknown',
    ]);
  });
});

describe('copper graphics, texts and pad clearances', () => {
  const font = '(effects (font (size 1.5 1.2) (thickness 0.3)) (justify left mirror))';

  it('reads graphics on copper layers with their nets, and texts with their fonts and justification', () => {
    const pcb = parseClean(
      board(`(gr_line (start 1 2) (end 3 4) (stroke (width 0.2) (type solid)) (layer "B.Cu") (net "GND"))
  (gr_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu"))
  (gr_line (start 1 2) (end 3 4) (stroke (width 0.2) (type solid)) (layer "F.SilkS"))
  (gr_text "LOGO" (at 5 6 90) (layer "F.Cu") ${font})
  (gr_text "LOGO" (at 5 6) (layer "B.Cu" knockout) (effects (font (size 1 1))))
  (footprint "L:F" (layer "F.Cu") (at 10 10)
    (property "Reference" "U1" (at 0 -2 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))
    (fp_text user "note" (at 0 2) (layer "B.Cu") (effects (font (size 1 1))))
    (fp_circle (center 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Cu")))`),
    );
    expect(pcb.copperGraphics).toEqual([
      { kind: 'line', start: { x: '1', y: '2' }, end: { x: '3', y: '4' }, width: '0.2', layer: 'B.Cu', net: 'GND' },
      {
        kind: 'poly',
        points: [
          { kind: 'xy', x: '0', y: '0' },
          { kind: 'xy', x: '1', y: '0' },
          { kind: 'xy', x: '1', y: '1' },
        ],
        width: '0',
        fill: 'yes',
        layer: 'F.Cu',
      },
      { kind: 'text', text: 'LOGO', at: { x: '5', y: '6', angle: '90' }, height: '1.5', width: '1.2', thickness: '0.3', justify: ['left', 'mirror'], layer: 'F.Cu' },
      { kind: 'text', text: 'LOGO', at: { x: '5', y: '6' }, height: '1', width: '1', justify: [], layer: 'B.Cu', knockout: true },
    ]);
    expect(pcb.footprints[0]?.copperGraphics).toEqual([
      { kind: 'text', text: 'U1', at: { x: '0', y: '-2', angle: '0' }, height: '1', width: '1', thickness: '0.15', justify: [], layer: 'F.Cu' },
      { kind: 'text', text: 'note', at: { x: '0', y: '2' }, height: '1', width: '1', justify: [], layer: 'B.Cu' },
      { kind: 'circle', center: { x: '0', y: '0' }, end: { x: '1', y: '0' }, width: '0.1', fill: 'no', layer: 'F.Cu' },
    ]);
  });

  it.each([
    ['hide', '(fp_text user "x" (at 0 0) (layer "F.Cu") hide (effects (font (size 1 1))))'],
    ['(hide yes)', '(property "Value" "x" (at 0 0) (layer "F.Cu") (hide yes) (effects (font (size 1 1))))'],
    ['hide in effects', '(fp_text user "x" (at 0 0) (layer "F.Cu") (effects (font (size 1 1)) hide))'],
    ['(hide yes) in effects', '(fp_text user "x" (at 0 0) (layer "F.Cu") (effects (font (size 1 1)) (hide yes)))'],
  ])('skips a text hidden by %s', (_, text) => {
    expect(parseClean(board(`(footprint "L:F" (layer "F.Cu") (at 0 0) ${text})`)).footprints[0]?.copperGraphics).toEqual([]);
  });

  it('keeps a text whose string is "hide", or that is (hide no)', () => {
    const texts = parseClean(
      board(`(footprint "L:F" (layer "F.Cu") (at 0 0)
    (fp_text user "hide" (at 0 0) (layer "F.Cu") (effects (font (size 1 1))))
    (property "Value" "x" (at 0 0) (layer "F.Cu") (hide no) (effects (font (size 1 1)))))`),
    ).footprints[0]?.copperGraphics;
    expect(texts?.map((graphic) => (graphic.kind === 'text' ? graphic.text : graphic.kind))).toEqual(['hide', 'x']);
  });

  it('warns of another item on a copper layer, which it does not read', () => {
    const pcb = parseClean(board('(gr_text_box "x" (start 0 0) (end 1 1) (layer "F.Cu") (effects (font (size 1 1))))'), [
      'kicad-copper-item-unsupported',
    ]);
    expect(pcb.copperGraphics).toEqual([]);
  });

  it("reads a pad's own clearance", () => {
    const pcb = parseClean(board('(footprint "L:F" (layer "F.Cu") (at 0 0) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (clearance 0.3)))'));
    expect(pcb.footprints[0]?.pads[0]?.clearance).toBe('0.3');
  });
});

describe('drills', () => {
  const drill = (text: string): string => board(`(footprint "L:F" (layer "F.Cu") (at 0 0) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") ${text}))`);

  it('reads (drill (offset …)) without a size as an offset of the copper, with no hole', () => {
    expect(parseClean(drill('(drill (offset 0.5 -0.25))')).footprints[0]?.pads[0]?.drill).toEqual({ oval: false, width: '0', offset: { x: '0.5', y: '-0.25' } });
  });

  it.each(['(drill)', '(drill oval)', '(drill oval (offset 1 0))'])('refuses %s', (text) => {
    expect(errorCodes(drill(text))).toEqual(['kicad-missing-value']);
  });
});

describe('errors', () => {
  const table = '(net 0 "") (net 1 "GND")';

  it.each([
    ['not-a-kicad-pcb', ''],
    ['not-a-kicad-pcb', '(pcb x)'],
    ['trailing-content', `${board('')}\n(extra)`],
    ['unterminated-list', '(kicad_pcb (version 20260206)'],
    ['kicad-layer-duplicate', '(kicad_pcb (version 20260206) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (4 "F.Cu" signal)))'],
  ])('%s', (code, text) => {
    expect(errorCodes(text)).toEqual([code]);
  });

  it('a net by code in the names dialect, and by name in the codes dialect', () => {
    expect(errorCodes(board('(segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net 1))'))).toEqual(['kicad-net-dialect']);
    expect(errorCodes(board('(segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "GND"))', { table }))).toEqual([
      'kicad-net-dialect',
    ]);
    expect(errorCodes(board('', { table: '(net 0 "") (net "1" "GND")' }))).toEqual(['kicad-net-dialect']);
  });

  it('a net code missing from the table, a name that disagrees with it, and a duplicate entry', () => {
    expect(errorCodes(board('(via (at 0 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 7))', { table }))).toEqual(['kicad-net-unknown']);
    expect(
      errorCodes(board('(footprint "L:F" (layer "F.Cu") (at 0 0) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "VCC")))', { table })),
    ).toEqual(['kicad-net-mismatch']);
    expect(errorCodes(board('(zone (net 1) (net_name "VCC") (layer "F.Cu") (polygon (pts (xy 0 0))))', { table }))).toEqual(['kicad-net-mismatch']);
    expect(errorCodes(board('', { table: `${table} (net 1 "VCC")` }))).toEqual(['kicad-net-duplicate']);
    expect(errorCodes(board('', { table: `${table} (net 2 "GND")` }))).toEqual(['kicad-net-duplicate']);
  });

  it('a malformed item, with diagnostics in source order', () => {
    const text = board(`(segment (start 0 0) (end 1 x) (layer "F.Cu"))
  (footprint "L:F" (layer "F.SilkS") (at 0 0)
    (pad "1" smd hexagon (at 0 0) (size 1 1) (layers "F.Cu") (chamfer top))
    (pad "2" smd custom (at 0 0) (size 1 1) (layers "F.Cu") (primitives (gr_bbox (start 0 0) (end 1 1)))))`);
    const { pcb, diagnostics } = parseKicadPcb(text);
    expect(pcb).toBeUndefined();
    expect(diagnostics.map(({ code, pos }) => [code, pos?.line])).toEqual([
      ['kicad-missing-keyword', 4],
      ['kicad-bad-number', 4],
      ['kicad-footprint-side', 5],
      ['kicad-pad-shape', 6],
      ['kicad-pad-chamfer', 6],
      ['kicad-primitive-unsupported', 7],
    ]);
  });
});

describe('KicadPcbError', () => {
  it('carries the diagnostics and names the first error with its position', () => {
    const { diagnostics } = parseKicadPcb(board('', { version: '20221018' }));
    const error = new KicadPcbError(diagnostics);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('KicadPcbError');
    expect(error.message).toMatch(/^1:21: format 20221018 is older than 20240108/);
    expect(error.diagnostics).toBe(diagnostics);
    expect(new KicadPcbError([]).message).toBe('invalid KiCad board');
  });
});
