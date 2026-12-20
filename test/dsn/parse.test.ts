import { describe, expect, it } from 'vitest';
import type { DsnDocument } from '../../src/dsn/document.js';
import { DsnParseError, parseDsn } from '../../src/index.js';
import { readFixture } from '../helpers/fixtures.js';

const dialect = readFixture('dsn/dialect.dsn');

/** Parses text that must have no diagnostics. */
function parseClean(text: string): DsnDocument {
  const { document, diagnostics } = parseDsn(text);
  expect(diagnostics).toEqual([]);
  if (document === undefined) throw new Error('no document');
  return document;
}

/** A minimal file with the given content in its sections. */
function dsn(sections: { structure?: string; placement?: string; library?: string; network?: string; wiring?: string } = {}): string {
  const { structure = '', placement = '', library = '', network = '', wiring = '' } = sections;
  return `(pcb test.dsn
(parser (string_quote "))
(resolution um 10)
(unit um)
(structure ${structure})
(placement ${placement})
(library ${library})
(network ${network})
(wiring ${wiring})
)`;
}

const place = (text: string): string => dsn({ placement: `(component R\n${text}\n)` });
const placed = (text: string) => parseClean(place(text)).placement[0]?.places;

describe('KiCad dialect (ARCHITECTURE §3.2)', () => {
  const document = parseClean(dialect);

  it('quoted (pcb "<path>" before the unbalanced (string_quote ")', () => {
    expect(document.id).toBe('C:\\boards\\two words (v1)\\dialect.dsn');
    expect(document.parser).toEqual({ hostCad: "KiCad's Pcbnew", hostVersion: '10.0.8' });
  });

  it('resolution and unit', () => {
    expect(document.resolution).toEqual({ unit: 'um', value: '10' });
    expect(document.unit).toBe('um');
  });

  it('arbitrary layer names', () => {
    expect(document.structure.layers).toStrictEqual([
      { name: 'Top-Side.Cu', type: 'signal', index: '0' },
      { name: 'Ground plane', type: 'power', index: '1' },
      { name: 'Неверх', type: 'jumper' },
    ]);
  });

  it('two boundary paths', () => {
    expect(document.structure.boundary).toMatchObject([
      { kind: 'path', layer: 'pcb', width: '0', points: { length: 5, 2: { x: '50000', y: '-40000' } } },
      { kind: 'path', layer: 'pcb', width: '0', points: { length: 4, 0: { x: '60000', y: '0' } } },
    ]);
  });

  it('planes and keepouts with windows', () => {
    const { planes, keepouts, viaKeepouts } = document.structure;
    expect(planes).toMatchObject([
      { id: 'GND', net: 'GND', shape: { kind: 'polygon', layer: 'Ground plane' }, windows: [{ points: { length: 4 } }, { points: { length: 4 } }] },
    ]);
    expect(keepouts).toMatchObject([
      { id: '', shape: { layer: 'signal' }, windows: [] },
      { id: '', shape: { layer: 'Top-Side.Cu' }, windows: [{ kind: 'polygon' }] },
    ]);
    expect(viaKeepouts).toMatchObject([{ id: '', shape: { layer: 'Неверх' }, windows: [] }]);
  });

  it('via list and default rule with a typed clearance', () => {
    expect(document.structure.vias).toEqual(['Via[0-2]_600:300_um', 'Via[0-2]_800:400_um']);
    expect(document.structure.rule).toStrictEqual({
      width: '200',
      clearances: [{ value: '0.10000000000000001' }, { value: '50', type: 'smd_smd' }],
    });
  });

  it('placement on both sides', () => {
    expect(document.placement).toStrictEqual([
      {
        image: 'lib:R_0603',
        places: [
          { ref: 'R1', x: '10000', y: '-10000', side: 'front', rotation: '0', pn: '4.7k' },
          { ref: 'Gnd-Via_84', x: '12000.5', y: '-10000', side: 'back', rotation: '15', pn: '"NodeMCU1.0(ESP-12E)"' },
        ],
      },
      { image: '', places: [{ ref: 'U7', x: '20000', y: '-20000', side: 'front', rotation: '270' }] },
    ]);
  });

  it('@n pad names and pin rotation', () => {
    expect(document.library.images[0]).toMatchObject({ id: 'lib:R_0603', outlines: [{ kind: 'path' }, { kind: 'polygon' }], keepouts: [] });
    expect(document.library.images[0]).not.toHaveProperty('viaKeepouts');
    expect(document.library.images[0]?.pins).toStrictEqual([
      { padstack: 'Rect[T]Pad_800x900_um', name: '1', x: '-800', y: '0' },
      { padstack: 'Rect[T]Pad_800x900_um', rotation: '90', name: '1@1', x: '800', y: '0' },
    ]);
    expect(document.network.nets[1]?.pins).toEqual([{ text: 'R1-1@1', segments: [{ text: 'R1-1@1', quoted: false }] }]);
  });

  it('image keepout circle without and with a centre', () => {
    expect(document.library.images[1]?.keepouts).toStrictEqual([
      { id: '', shape: { kind: 'circle', layer: 'Top-Side.Cu', diameter: '2200' }, windows: [] },
      { id: '', shape: { kind: 'circle', layer: 'Неверх', diameter: '2200', center: { x: '100', y: '-200' } }, windows: [] },
    ]);
  });

  it('image via_keepout with a window', () => {
    const corners = [['-500', '-500'], ['500', '-500'], ['500', '500'], ['-500', '500']].map(([x, y]) => ({ x, y }));
    expect(document.library.images[1]?.viaKeepouts).toStrictEqual([
      {
        id: '',
        shape: { kind: 'polygon', layer: 'Top-Side.Cu', width: '0', points: corners },
        windows: [{ kind: 'rect', layer: 'Top-Side.Cu', a: { x: '-100', y: '-100' }, b: { x: '100', y: '100' } }],
      },
    ]);
  });

  it('padstacks with each shape and the attach value as written', () => {
    expect(document.library.padstacks).toStrictEqual([
      {
        id: 'Rect[T]Pad_800x900_um',
        shapes: [{ kind: 'rect', layer: 'Top-Side.Cu', a: { x: '-400', y: '-450' }, b: { x: '400', y: '450' } }],
        attach: 'off',
      },
      {
        id: 'Oval[A]Pad_1000x1600_um',
        shapes: [
          { kind: 'path', layer: 'Top-Side.Cu', width: '1000', points: [{ x: '0', y: '-300' }, { x: '0', y: '300' }] },
          {
            kind: 'polygon',
            layer: 'Неверх',
            width: '0',
            points: [{ x: '-500', y: '-800' }, { x: '500', y: '-800' }, { x: '500', y: '800' }, { x: '-500', y: '-800' }],
          },
        ],
        attach: 'on',
      },
      { id: 'Via[0-2]_600:300_um', shapes: [{ kind: 'circle', layer: 'Top-Side.Cu', diameter: '600' }] },
    ]);
  });

  it('quoted ref and quoted pin name in pin references', () => {
    expect(document.network.nets[0]).toEqual({
      name: 'GND',
      pins: [
        { text: 'R1-1', segments: [{ text: 'R1-1', quoted: false }] },
        { text: 'Gnd-Via_84-1', segments: [{ text: 'Gnd-Via_84', quoted: true }, { text: '-1', quoted: false }] },
        { text: 'U7-T_-', segments: [{ text: 'U7-', quoted: false }, { text: 'T_-', quoted: true }] },
      ],
    });
    expect(document.network.nets[2]).toEqual({ name: 'NC', pins: [] });
  });

  it('net class with members, via and rule', () => {
    expect(document.network.classes).toStrictEqual([
      {
        name: 'kicad_default',
        nets: ['', 'GND', 'Net-(R1-Pad2)', 'NC'],
        useVia: ['Via[0-2]_600:300_um'],
        rule: { width: '250', clearances: [{ value: '150.1' }] },
      },
    ]);
  });

  it('pre-existing wires and vias', () => {
    expect(document.wiring).toStrictEqual({
      wires: [
        {
          shape: { kind: 'path', layer: 'Top-Side.Cu', width: '250', points: [{ x: '10000', y: '-10000' }, { x: '12000.5', y: '-10000' }] },
          net: 'GND',
          type: 'route',
        },
        { shape: { kind: 'path', layer: 'Неверх', width: '250', points: [{ x: '0', y: '0' }, { x: '10', y: '10' }] } },
      ],
      vias: [{ padstack: 'Via[0-2]_600:300_um', at: { x: '12000.5', y: '-10000' }, net: 'GND', type: 'protect' }],
    });
  });

  it('CRLF line ends give the same document as LF', () => {
    expect(parseClean(dialect.replaceAll('\n', '\r\n'))).toEqual(document);
  });

  it('declarations are not merged or resolved', () => {
    const { network, structure } = parseClean(
      dsn({
        structure: '(plane undeclared (polygon F 0 0 0 1 0 1 1)) (rule (width 6) (clearance 0))',
        network: '(net A (pins R1-1)) (net A (pins R1-2)) (class c missing)',
      }),
    );
    expect(network.nets.map(({ name }) => name)).toEqual(['A', 'A']);
    expect(network.classes).toStrictEqual([{ name: 'c', nets: ['missing'], useVia: [], rule: { clearances: [] } }]);
    expect(structure.planes[0]?.net).toBe('undeclared');
    expect(structure.rule).toStrictEqual({ width: '6', clearances: [{ value: '0' }] });
  });
});

describe('PN free text', () => {
  it('value with a nested )', () => {
    expect(placed('(place U1 1 2 back 180 (PN "NodeMCU1.0(ESP-12E)"))\n(place U2 3 4 front 0 (PN a)b)))')).toMatchObject([
      { ref: 'U1', pn: '"NodeMCU1.0(ESP-12E)"' },
      { ref: 'U2', pn: 'a)b)' },
    ]);
  });

  it('value with an unescaped "', () => {
    expect(placed('(place P6 1 2 front 90 (PN "2.3" Display Conn"))\n(place P7 3 4 front 0 (PN "x"))')).toMatchObject([
      { ref: 'P6', pn: '"2.3" Display Conn"' },
      { ref: 'P7', pn: '"x"' },
    ]);
  });

  it('place with no PN', () => {
    expect(placed('(place R1 1 2 front 0)')).toStrictEqual([{ ref: 'R1', x: '1', y: '2', side: 'front', rotation: '0' }]);
  });

  it.each(['(place R1 1 2 front 0 (PN 10k)\n)', '(place R1 1 2 front 0 (PN 10k', '(place R1 1 2 front 0 (PN\n10k))'])(
    'line that does not end in )) is pn-unterminated: %j',
    (text) => {
      const { document, diagnostics } = parseDsn(place(text));
      expect(document).toBeUndefined();
      expect(diagnostics).toMatchObject([{ severity: 'error', code: 'pn-unterminated', pos: { line: 7, column: 23 } }]);
    },
  );
});

describe('numbers', () => {
  it.each(['0.10000000000000001', '-1.13687e-13', '+5', '.5', '5.', '007', '123456789012345678901234567890'])(
    'stay as written: %s',
    (dec) => {
      expect(parseClean(dsn({ structure: `(rule (width ${dec}))` })).structure.rule.width).toBe(dec);
    },
  );

  it.each(['1,5', '1.2.3', '0x10', '1e', '-', '.', 'NaN', 'Infinity', '""', '"1 "'])('are rejected when malformed: %s', (dec) => {
    const { document, diagnostics } = parseDsn(dsn({ structure: `(rule (width ${dec}))` }));
    expect(document).toBeUndefined();
    expect(diagnostics).toMatchObject([
      { severity: 'error', code: 'bad-number', path: 'pcb/structure/rule/width', pos: { line: 5, column: 25 } },
    ]);
  });
});

describe('unknown keywords', () => {
  it('warn with their path, are recorded without descending, and keep the document', () => {
    const { document, diagnostics } = parseDsn(
      dsn({
        structure: '(control (off_grid on) (inner (deep)))\n(layer F (type signal) (cost 1))\n(constructor x)',
        wiring: '(wire (path F 1 0 0 1 1) (net A) (clearance_class c))',
      }),
    );
    const expected = [
      { path: 'pcb/structure/control', pos: { line: 5, column: 12 } },
      { path: 'pcb/structure/layer/cost', pos: { line: 6, column: 24 } },
      { path: 'pcb/structure/constructor', pos: { line: 7, column: 1 } },
      { path: 'pcb/wiring/wire/clearance_class', pos: { line: 11, column: 42 } },
    ];
    expect(document?.unknownKeywords).toEqual(expected);
    expect(diagnostics).toMatchObject(expected.map((entry) => ({ ...entry, severity: 'warning', code: 'unknown-keyword' })));
    expect(document?.structure.layers).toEqual([{ name: 'F', type: 'signal' }]);
    expect(document?.wiring.wires).toMatchObject([{ net: 'A' }]);
  });

  it('keep the document when they stand in place of a shape', () => {
    const { document, diagnostics } = parseDsn(
      dsn({ wiring: '(wire (qarc F 1 0 0 1 1 1 0) (net A)) (wire (path F 1 0 0 1 1) (net B))' }),
    );
    expect(diagnostics).toMatchObject([{ severity: 'warning', path: 'pcb/wiring/wire/qarc' }]);
    expect(document?.unknownKeywords).toHaveLength(1);
    expect(document?.wiring.wires).toMatchObject([{ net: 'B' }]);
  });

  it('are still reported next to an error, in source order', () => {
    const { document, diagnostics } = parseDsn(dsn({ structure: '(grid 1) (layer F) (flip)' }));
    expect(document).toBeUndefined();
    expect(diagnostics.map(({ code, path }) => [code, path])).toEqual([
      ['unknown-keyword', 'pcb/structure/grid'],
      ['missing-keyword', 'pcb/structure/layer'],
      ['unknown-keyword', 'pcb/structure/flip'],
    ]);
  });
});

describe('malformed input', () => {
  it.each([
    ['not-a-dsn', '(session x)'],
    ['missing-value', '(pcb)'],
    ['missing-keyword', '(pcb x (unit um) (structure))'],
    ['missing-keyword', '(pcb x (resolution um 10) (structure))'],
    ['missing-keyword', '(pcb x (resolution um 10) (unit um))'],
    ['duplicate-keyword', '(pcb x (resolution um 10) (unit um) (unit mm) (structure))'],
    ['missing-value', dsn({ structure: '(via)' })],
    ['unexpected-value', dsn({ structure: 'stray' })],
    ['unexpected-value', dsn({ structure: '(rule (width 1 2))' })],
    ['missing-keyword', dsn({ structure: '(keepout "")' })],
    ['missing-value', dsn({ structure: '(boundary (path pcb 0 1 2 3))' })],
    ['missing-value', dsn({ structure: '(boundary (path pcb 0))' })],
    ['unexpected-value', dsn({ structure: '(boundary (rect pcb 0 0 1 1 2))' })],
    ['bad-side', place('(place R1 1 2 left 0)')],
    ['missing-value', place('(place R1)')],
    ['missing-value', dsn({ library: '(image R (pin P 1 0))' })],
    ['missing-value', dsn({ library: '(padstack P (shape (circle F 5 1)))' })],
    ['duplicate-keyword', dsn({ library: '(padstack P (shape (circle F 5) (circle B 5)))' })],
    ['missing-value', dsn({ wiring: '(via V 1)' })],
    ['missing-keyword', dsn({ wiring: '(wire (net A))' })],
  ])('is %s: %j', (code, text) => {
    const { document, diagnostics } = parseDsn(text);
    expect(document).toBeUndefined();
    expect(diagnostics.filter(({ severity }) => severity === 'error').map((diagnostic) => diagnostic.code)).toContain(code);
  });

  it('every prefix of a file gives an error diagnostic and no document', () => {
    const complete = dialect.trimEnd();
    expect(parseDsn(complete).document).toBeDefined();
    for (let length = 0; length < complete.length; length += 1) {
      const { document, diagnostics } = parseDsn(complete.slice(0, length));
      if (document !== undefined || !diagnostics.some(({ severity }) => severity === 'error')) {
        expect.fail(`the first ${length} characters parsed`);
      }
    }
  });

  it('DsnParseError carries the diagnostics and names the first error', () => {
    const { diagnostics } = parseDsn(dsn({ structure: '(grid 1) (layer F)' }));
    const error = new DsnParseError(diagnostics);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('DsnParseError');
    expect(error.diagnostics).toBe(diagnostics);
    expect(error.message).toBe('5:21: "(layer" has no "(type"');
  });
});
