import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DsnDocument } from '../../src/dsn/document.js';
import { parseDsn } from '../../src/dsn/parse.js';
import { writeDsn } from '../../src/dsn/write.js';
import { readFixture } from '../helpers/fixtures.js';
import { dsn, parse } from '../model/build/dsn.js';

/** Every synthetic DSN fixture, relative to `test/fixtures/`. */
const FIXTURES = readdirSync(new URL('../fixtures/', import.meta.url), { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.dsn'))
  .map((path) => path.replaceAll('\\', '/'))
  .sort();

const withoutUnknown = ({ unknownKeywords: _, ...rest }: DsnDocument): Omit<DsnDocument, 'unknownKeywords'> => rest;

/** Writes `document`, checks that the text parses back to it, and returns the text. */
function roundTrip(document: DsnDocument): string {
  const text = writeDsn(document);
  const { document: reparsed, diagnostics } = parseDsn(text);
  expect(diagnostics).toEqual([]);
  if (reparsed === undefined) throw new Error('no document');
  expect(withoutUnknown(reparsed)).toStrictEqual(withoutUnknown(document));
  return text;
}

const lines = (text: string): string[] => text.split('\n').map((line) => line.trim());

/** A board with one part U1 of one pin 1, and the given net. */
const withNet = (network: string, units?: string): string =>
  dsn({
    ...(units === undefined ? {} : { units }),
    placement: '(component I (place U1 0 0 front 0))',
    library: '(image I (pin V 1 0 0))',
    network,
  });

describe('writeDsn', () => {
  it('finds the fixtures', () => {
    expect(FIXTURES).toContain('dsn/dialect.dsn');
  });

  it.each(FIXTURES)('writes %s as text that parses to the same document', (path) => {
    const document = parse(readFixture(path));
    const text = roundTrip(document);
    expect(writeDsn(parse(text))).toBe(text);
    expect(text).toMatch(/[^\n]\n$/);
  });

  it('declares (string_quote ") and quotes names with it', () => {
    const document = parse(readFixture('dsn/dialect.dsn'));
    const text = roundTrip(document);
    expect(text.split('\n').slice(0, 3)).toEqual(['(pcb "C:\\boards\\two words (v1)\\dialect.dsn"', '  (parser', '    (string_quote ")']);
    expect(lines(text)).toContain(`(host_cad "KiCad's Pcbnew")`);
  });

  it('writes a document read with another string_quote', () => {
    const document = parse(withNet("(net 'a net' (pins 'U1'-1))", "(parser (string_quote ')) (resolution um 10) (unit um)"));
    expect(lines(roundTrip(document))).toContain('(net "a net"');
  });

  it.each([
    ['a parenthesis', 'NodeMCU1.0(ESP-12E)'],
    ['a quoted parenthesis', '"NodeMCU1.0(ESP-12E)"'],
    ['a quote', '"2.3" Display Conn"'],
    ['parentheses that close early', 'a)) b)'],
  ])('writes a (PN …) value with %s as written', (_case, pn) => {
    const document = parse(dsn({ placement: `(component I\n(place U1 0 0 front 0 (PN ${pn}))\n)` }));
    expect(document.placement[0]?.places[0]?.pn).toBe(pn);
    expect(lines(roundTrip(document))).toContain(`(place U1 0 0 front 0 (PN ${pn}))`);
  });

  it('keeps the quotes of a partially quoted pin reference', () => {
    const document = parse(
      dsn({
        placement: '(component I (place "Gnd-Via_84" 0 0 front 0) (place U7 0 0 front 0))',
        library: '(image I (pin V 1 0 0) (pin V "T_-" 0 0))',
        network: '(net GND (pins "Gnd-Via_84"-1 U7-"T_-" "U7"-"T_-"))',
      }),
    );
    expect(lines(roundTrip(document))).toContain('(pins "Gnd-Via_84"-1 U7-"T_-" "U7"-"T_-")');
  });

  it('leaves bare a pin reference with a space that the lexer does not split on', () => {
    const document = parse(dsn({ network: '(net N (pins U\u00a01-1))' }));
    expect(document.network.nets[0]?.pins[0]?.segments).toEqual([{ text: 'U\u00a01-1', quoted: false }]);
    roundTrip(document);
  });

  it('writes an empty net name', () => {
    const document = parse(withNet('(net "" (pins U1-1))'));
    expect(document.network.nets[0]?.name).toBe('');
    expect(lines(roundTrip(document))).toContain('(net ""');
  });

  it('quotes a name with a space', () => {
    const document = parse(dsn({ layers: '(layer "Top side" (type signal)) (layer B (type signal))' }));
    expect(lines(roundTrip(document))).toContain('(layer "Top side"');
  });

  it('writes a structure without a boundary', () => {
    const document = parse(dsn());
    expect(document.structure.boundary).toEqual([]);
    expect(roundTrip(document)).not.toContain('(boundary');
  });

  it('writes a boundary of two paths', () => {
    const document = parse(dsn({ structure: '(boundary (path pcb 0 0 0 10 0 10 10 0 0) (path pcb 0 20 0 30 0 30 10 20 0))' }));
    expect(document.structure.boundary).toHaveLength(2);
    roundTrip(document);
  });

  it('writes a wire without a net', () => {
    const document = parse(dsn({ wiring: '(wire (path F 250 0 0 10 10) (type route))' }));
    expect(document.wiring.wires).toStrictEqual([
      { shape: { kind: 'path', layer: 'F', width: '250', points: [{ x: '0', y: '0' }, { x: '10', y: '10' }] }, type: 'route' },
    ]);
    expect(lines(roundTrip(document))).toContain('(wire (path F 250 0 0 10 10) (type route))');
  });

  it('leaves out unknown keywords', () => {
    const document = parse(dsn({ structure: '(control (off_grid on))' }));
    expect(document.unknownKeywords).toHaveLength(1);
    expect(roundTrip(document)).not.toContain('control');
  });

  const document = parse(withNet('(net N (pins U1-1))'));
  const net = (name: string): DsnDocument => ({ ...document, network: { ...document.network, nets: [{ name, pins: [] }] } });
  it.each<[string, DsnDocument]>([
    ['a net name with a quote', parse(withNet('(net a"b)', "(parser (string_quote ')) (resolution um 10) (unit um)"))],
    ['a net name with a line feed', net('a\nb')],
    ['a net name with a carriage return', parse(withNet('(net "a\rb")'))],
    ['a layer name with a quote', { ...document, structure: { ...document.structure, layers: [{ name: 'F"', type: 'signal' }] } }],
    [
      'a quoted part of a pin reference with a quote',
      { ...document, network: { ...document.network, nets: [{ name: 'N', pins: [{ text: 'U"1-1', segments: [{ text: 'U"1', quoted: true }, { text: '-1', quoted: false }] }] }] } },
    ],
    [
      'a part number with a line break',
      { ...document, placement: [{ image: 'I', places: [{ ref: 'U1', x: '0', y: '0', side: 'front', rotation: '0', pn: 'a\nb' }] }] },
    ],
  ])('throws RangeError for %s', (_case, invalid) => {
    expect(() => writeDsn(invalid)).toThrow(RangeError);
  });
});
