import type { DsnArea, DsnDocument, DsnPinRef, DsnPlace, DsnRule, DsnShape, DsnXY } from './document.js';

/** A token the lexer reads back unchanged without quotes: no blank, parenthesis or quote. */
const BARE_TOKEN = /^[^ \t\r\n\f\v()"]+$/;

const QUOTE_OR_LINE_BREAK = /["\r\n]/;
const LINE_BREAK = /[\r\n]/;

/** The dialect has no escapes: a quote ends a quoted name, and a line break ends a quoted name or a `(PN …)`. */
function checkWritable(text: string, what: string, forbidden: RegExp): string {
  if (forbidden.test(text)) throw new RangeError(`the ${what} ${JSON.stringify(text)} cannot be written to a DSN file`);
  return text;
}

/** A name as one token. */
function token(name: string): string {
  checkWritable(name, 'name', QUOTE_OR_LINE_BREAK);
  return BARE_TOKEN.test(name) ? name : `"${name}"`;
}

/** The lines of a list whose nested lists are on lines of their own. */
function block(start: string, body: readonly string[]): string[] {
  return body.length === 0 ? [`(${start})`] : [`(${start}`, ...body.map((line) => `  ${line}`), ')'];
}

const xy = ({ x, y }: DsnXY): string => `${x} ${y}`;

function shape(item: DsnShape): string {
  const layer = token(item.layer);
  switch (item.kind) {
    case 'circle':
      return `(circle ${layer} ${item.diameter}${item.center === undefined ? '' : ` ${xy(item.center)}`})`;
    case 'rect':
      return `(rect ${layer} ${xy(item.a)} ${xy(item.b)})`;
    case 'path':
    case 'polygon':
      return `(${item.kind} ${layer} ${item.width} ${item.points.map(xy).join(' ')})`;
  }
}

function area(keyword: string, { id, shape: outer, windows }: DsnArea): string[] {
  return block(`${keyword} ${token(id)} ${shape(outer)}`, windows.map((window) => `(window ${shape(window)})`));
}

function rule({ width, clearances }: DsnRule): string[] {
  const lines = [
    ...(width === undefined ? [] : [`(width ${width})`]),
    ...clearances.map(({ value, type }) => `(clearance ${value}${type === undefined ? '' : ` (type ${token(type)})`})`),
  ];
  return lines.length === 0 ? [] : block('rule', lines);
}

/** A `(PN …)` is free text up to the end of its line, so it must close `place` there. */
function place({ ref, x, y, side, rotation, pn }: DsnPlace): string {
  const partNumber = pn === undefined ? '' : ` (PN ${checkWritable(pn, 'part number', LINE_BREAK)})`;
  return `(place ${token(ref)} ${x} ${y} ${side} ${rotation}${partNumber})`;
}

/** Quotes stay where they were, because they decide how the reference splits into part and pin. */
function pinRef({ text, segments }: DsnPinRef): string {
  if (segments.length === 0) return token(text);
  return segments.map((segment) => (segment.quoted ? `"${checkWritable(segment.text, 'name', QUOTE_OR_LINE_BREAK)}"` : token(segment.text))).join('');
}

function tags({ net, type }: { readonly net?: string; readonly type?: string }): string {
  return `${net === undefined ? '' : ` (net ${token(net)})`}${type === undefined ? '' : ` (type ${token(type)})`}`;
}

/**
 * Writes a `DsnDocument` as Specctra DSN text in the dialect of ARCHITECTURE §3.2, such that `parseDsn`
 * gives back the same document except for `unknownKeywords`. The output is deterministic and ends in one newline.
 * Throws `RangeError` if a name contains a quote or a line break, or a part number a line break.
 */
export function writeDsn(document: DsnDocument): string {
  const { parser, resolution, structure, library, network, wiring } = document;
  const lines = block(`pcb ${token(document.id)}`, [
    ...block('parser', [
      '(string_quote ")',
      '(space_in_quoted_tokens on)',
      ...(parser.hostCad === undefined ? [] : [`(host_cad ${token(parser.hostCad)})`]),
      ...(parser.hostVersion === undefined ? [] : [`(host_version ${token(parser.hostVersion)})`]),
    ]),
    `(resolution ${token(resolution.unit)} ${resolution.value})`,
    `(unit ${token(document.unit)})`,
    ...block('structure', [
      ...structure.layers.flatMap(({ name, type, index }) =>
        block(`layer ${token(name)}`, [`(type ${token(type)})`, ...(index === undefined ? [] : [`(property (index ${index}))`])]),
      ),
      ...(structure.boundary.length === 0 ? [] : block('boundary', structure.boundary.map(shape))),
      ...structure.planes.flatMap((plane) => area('plane', { ...plane, id: plane.net })),
      ...structure.keepouts.flatMap((keepout) => area('keepout', keepout)),
      ...structure.viaKeepouts.flatMap((keepout) => area('via_keepout', keepout)),
      ...(structure.wireKeepouts ?? []).flatMap((keepout) => area('wire_keepout', keepout)),
      ...(structure.vias.length === 0 ? [] : [`(via ${structure.vias.map(token).join(' ')})`]),
      ...rule(structure.rule),
    ]),
    ...block(
      'placement',
      document.placement.flatMap(({ image, places }) => block(`component ${token(image)}`, places.map(place))),
    ),
    ...block('library', [
      ...library.images.flatMap(({ id, outlines, pins, keepouts, viaKeepouts = [], wireKeepouts = [] }) =>
        block(`image ${token(id)}`, [
          ...outlines.map((outline) => `(outline ${shape(outline)})`),
          ...pins.map(({ padstack, rotation, name, x, y }) => {
            const rotate = rotation === undefined ? '' : ` (rotate ${rotation})`;
            return `(pin ${token(padstack)}${rotate} ${token(name)} ${x} ${y})`;
          }),
          ...keepouts.flatMap((keepout) => area('keepout', keepout)),
          ...viaKeepouts.flatMap((keepout) => area('via_keepout', keepout)),
          ...wireKeepouts.flatMap((keepout) => area('wire_keepout', keepout)),
        ]),
      ),
      ...library.padstacks.flatMap(({ id, shapes, attach }) =>
        block(`padstack ${token(id)}`, [
          ...shapes.map((item) => `(shape ${shape(item)})`),
          ...(attach === undefined ? [] : [`(attach ${token(attach)})`]),
        ]),
      ),
    ]),
    ...block('network', [
      ...network.nets.flatMap(({ name, pins }) =>
        block(`net ${token(name)}`, pins.length === 0 ? [] : [`(pins ${pins.map(pinRef).join(' ')})`]),
      ),
      ...network.classes.flatMap(({ name, nets, useVia, rule: classRule }) =>
        block(`class ${[name, ...nets].map(token).join(' ')}`, [
          ...(useVia.length === 0 ? [] : [`(circuit (use_via ${useVia.map(token).join(' ')}))`]),
          ...rule(classRule),
        ]),
      ),
    ]),
    ...block('wiring', [
      ...wiring.wires.map((wire) => `(wire ${shape(wire.shape)}${tags(wire)})`),
      ...wiring.vias.map((via) => `(via ${token(via.padstack)} ${xy(via.at)}${tags(via)})`),
    ]),
  ]);
  return `${lines.join('\n')}\n`;
}
