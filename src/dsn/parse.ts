import type { Diagnostic, SourcePos } from './diagnostics.js';
import type { DsnArea, DsnDocument, DsnLayer, DsnPin, DsnPlace, DsnRule, DsnShape, DsnXY } from './document.js';
import { type Children, type Log, Node, decOf, textOf } from './node.js';
import { readSExpr } from './sexpr.js';

type ShapeHead = DsnShape['kind'];
const SHAPES: readonly ShapeHead[] = ['circle', 'rect', 'path', 'polygon'];

const bySource = (a: { readonly pos: SourcePos }, b: { readonly pos: SourcePos }): number =>
  a.pos.line - b.pos.line || a.pos.column - b.pos.column;

/**
 * Parses a Specctra DSN file as KiCad writes it. Never throws; `document` is absent iff an error
 * diagnostic is present. Diagnostics are in source order.
 */
export function parseDsn(text: string): { document?: DsnDocument; diagnostics: Diagnostic[] } {
  const { root, diagnostics } = readSExpr(text);
  if (root === undefined) return { diagnostics };
  const log: Log = { diagnostics: [], unknownKeywords: [] };
  const node = new Node(root, root.head, log);
  if (root.head !== 'pcb') {
    node.error('not-a-dsn', `expected "(pcb", found "(${root.head}"`);
    return { diagnostics: log.diagnostics };
  }
  const content = parsePcb(node);
  log.diagnostics.sort(bySource);
  log.unknownKeywords.sort(bySource);
  if (log.diagnostics.some(({ severity }) => severity === 'error')) return { diagnostics: log.diagnostics };
  return { document: { ...content, unknownKeywords: log.unknownKeywords }, diagnostics: log.diagnostics };
}

function parsePcb(node: Node): Omit<DsnDocument, 'unknownKeywords'> {
  const id = node.text('id');
  const lists = node.children(
    ['parser', 'resolution', 'unit', 'structure', 'placement', 'library', 'network', 'wiring'],
    [],
  );
  return {
    id,
    parser: parseParser(lists.one('parser')),
    resolution: parseResolution(lists.required('resolution')),
    unit: textOf(lists.required('unit')) ?? '',
    structure: parseStructure(lists.required('structure')),
    placement: parsePlacement(lists.one('placement')),
    library: parseLibrary(lists.one('library')),
    network: parseNetwork(lists.one('network')),
    wiring: parseWiring(lists.one('wiring')),
  };
}

function parseParser(node: Node | undefined): DsnDocument['parser'] {
  // The first two are lexical: `readSExpr` applies `string_quote`, and always allows spaces in quotes.
  const lists = node?.children(['string_quote', 'space_in_quoted_tokens', 'host_cad', 'host_version'], []);
  const hostCad = textOf(lists?.one('host_cad'));
  const hostVersion = textOf(lists?.one('host_version'));
  return {
    ...(hostCad === undefined ? {} : { hostCad }),
    ...(hostVersion === undefined ? {} : { hostVersion }),
  };
}

function parseResolution(node: Node | undefined): DsnDocument['resolution'] {
  if (node === undefined) return { unit: '', value: '0' };
  const resolution = { unit: node.text('unit'), value: node.dec('value') };
  node.end();
  return resolution;
}

function parseStructure(node: Node | undefined): DsnDocument['structure'] {
  const lists = node?.children(['boundary', 'rule'], ['layer', 'plane', 'keepout', 'via_keepout', 'wire_keepout', 'via']);
  const wireKeepouts = parseKeepouts(lists?.all('wire_keepout'));
  return {
    layers: lists?.all('layer').map(parseLayer) ?? [],
    boundary: lists?.one('boundary')?.children([], SHAPES).all(...SHAPES).map(parseShape) ?? [],
    planes: lists?.all('plane').flatMap((plane) => parseArea(plane, 'net').map((area) => ({ ...area, net: area.id }))) ?? [],
    keepouts: parseKeepouts(lists?.all('keepout')),
    viaKeepouts: parseKeepouts(lists?.all('via_keepout')),
    ...(wireKeepouts.length === 0 ? {} : { wireKeepouts }),
    vias: lists?.all('via').flatMap(parseNames) ?? [],
    rule: parseRule(lists?.one('rule')),
  };
}

function parseLayer(node: Node): DsnLayer {
  const name = node.text('name');
  const lists = node.children(['type', 'property'], []);
  const type = textOf(lists.required('type')) ?? '';
  const index = decOf(lists.one('property')?.children(['index'], []).one('index'));
  return { name, type, ...(index === undefined ? {} : { index }) };
}

/** A list that holds names only, such as `(via A B)`. At least one is needed. */
function parseNames(node: Node): string[] {
  const names = [node.text('name'), ...node.rest().map((atom) => atom.text)];
  node.end();
  return names;
}

function parseRule(node: Node | undefined): DsnRule {
  const lists = node?.children(['width'], ['clearance']);
  const width = decOf(lists?.one('width'));
  const clearances = (lists?.all('clearance') ?? []).map((clearance) => {
    const value = clearance.dec('value');
    const type = textOf(clearance.children(['type'], []).one('type'));
    return { value, ...(type === undefined ? {} : { type }) };
  });
  return { ...(width === undefined ? {} : { width }), clearances };
}

/** `node` is one of `SHAPES`. */
function parseShape(node: Node): DsnShape {
  const { head } = node.list;
  const layer = node.text('layer');
  let shape: DsnShape;
  if (head === 'circle') {
    const diameter = node.dec('diameter');
    shape = { kind: 'circle', layer, diameter, ...(node.hasMore() ? { center: node.xy() } : {}) };
  } else if (head === 'rect') {
    shape = { kind: 'rect', layer, a: node.xy(), b: node.xy() };
  } else {
    const width = node.dec('width');
    const points: DsnXY[] = [node.xy()];
    while (node.hasMore()) points.push(node.xy());
    shape = { kind: head === 'path' ? 'path' : 'polygon', layer, width, points };
  }
  node.end();
  return shape;
}

/**
 * The one shape in `node`. The result is empty if there is none: that is an error, unless `node` holds
 * an unknown keyword, which may be a shape this parser does not know and has its own warning.
 */
function parseOnlyShape(node: Node, lists: Children<ShapeHead>): DsnShape[] {
  const [first, second] = lists.all(...SHAPES);
  if (second !== undefined) second.error('duplicate-keyword', `"(${node.list.head}" may hold only one shape`);
  if (first !== undefined) return [parseShape(first)];
  if (!lists.hasUnknown) node.error('missing-keyword', `"(${node.list.head}" has no shape`);
  return [];
}

/** A list that only wraps a shape, such as `(outline (path …))`. */
function parseWrappedShape(node: Node): DsnShape[] {
  return parseOnlyShape(node, node.children([], SHAPES));
}

function parseArea(node: Node, idLabel: string): DsnArea[] {
  const id = node.text(idLabel);
  const lists = node.children<ShapeHead | 'window'>([], [...SHAPES, 'window']);
  const windows = lists.all('window').flatMap(parseWrappedShape);
  return parseOnlyShape(node, lists).map((shape) => ({ id, shape, windows }));
}

function parseKeepouts(nodes: readonly Node[] | undefined): DsnArea[] {
  return nodes?.flatMap((node) => parseArea(node, 'id')) ?? [];
}

function parsePlacement(node: Node | undefined): DsnDocument['placement'] {
  return (node?.children([], ['component']).all('component') ?? []).map((component) => ({
    image: component.text('image'),
    places: component.children([], ['place']).all('place').map(parsePlace),
  }));
}

function parsePlace(node: Node): DsnPlace {
  const ref = node.text('reference');
  const { x, y } = node.xy();
  const side = node.text('side');
  if (side !== 'front' && side !== 'back') node.error('bad-side', `side must be "front" or "back", not "${side}"`);
  const rotation = node.dec('rotation');
  const partNumber = node.children(['PN'], []).one('PN');
  partNumber?.end();
  const pn = partNumber?.list.raw;
  return { ref, x, y, side: side === 'back' ? 'back' : 'front', rotation, ...(pn === undefined ? {} : { pn }) };
}

function parseLibrary(node: Node | undefined): DsnDocument['library'] {
  const lists = node?.children([], ['image', 'padstack']);
  const images = (lists?.all('image') ?? []).map((image) => {
    const id = image.text('id');
    const parts = image.children([], ['outline', 'pin', 'keepout', 'via_keepout', 'wire_keepout']);
    const viaKeepouts = parseKeepouts(parts.all('via_keepout'));
    const wireKeepouts = parseKeepouts(parts.all('wire_keepout'));
    return {
      id,
      outlines: parts.all('outline').flatMap(parseWrappedShape),
      pins: parts.all('pin').map(parsePin),
      keepouts: parseKeepouts(parts.all('keepout')),
      ...(viaKeepouts.length === 0 ? {} : { viaKeepouts }),
      ...(wireKeepouts.length === 0 ? {} : { wireKeepouts }),
    };
  });
  const padstacks = (lists?.all('padstack') ?? []).map((padstack) => {
    const id = padstack.text('id');
    const parts = padstack.children(['attach'], ['shape']);
    const attach = textOf(parts.one('attach'));
    return { id, shapes: parts.all('shape').flatMap(parseWrappedShape), ...(attach === undefined ? {} : { attach }) };
  });
  return { images, padstacks };
}

function parsePin(node: Node): DsnPin {
  const padstack = node.text('padstack');
  const name = node.text('name');
  const { x, y } = node.xy();
  const rotation = decOf(node.children(['rotate'], []).one('rotate'));
  return { padstack, ...(rotation === undefined ? {} : { rotation }), name, x, y };
}

function parseNetwork(node: Node | undefined): DsnDocument['network'] {
  const lists = node?.children([], ['net', 'class']);
  const nets = (lists?.all('net') ?? []).map((net) => {
    const name = net.text('name');
    const pins = net.children([], ['pins']).all('pins').flatMap((list) => {
      const refs = list.rest().map(({ text, segments }) => ({ text, segments }));
      list.end();
      return refs;
    });
    return { name, pins };
  });
  const classes = (lists?.all('class') ?? []).map((netClass) => {
    const name = netClass.text('name');
    const members = netClass.rest().map((atom) => atom.text);
    const parts = netClass.children(['rule'], ['circuit']);
    const useVia = parts.all('circuit').flatMap((circuit) => circuit.children([], ['use_via']).all('use_via').flatMap(parseNames));
    return { name, nets: members, useVia, rule: parseRule(parts.one('rule')) };
  });
  return { nets, classes };
}

function parseWiring(node: Node | undefined): DsnDocument['wiring'] {
  const lists = node?.children([], ['wire', 'via']);
  const wires = (lists?.all('wire') ?? []).flatMap((wire) => {
    const parts = wire.children<ShapeHead | 'net' | 'type'>(['net', 'type'], SHAPES);
    const tags = parseTags(parts);
    return parseOnlyShape(wire, parts).map((shape) => ({ shape, ...tags }));
  });
  const vias = (lists?.all('via') ?? []).map((via) => {
    const padstack = via.text('padstack');
    const at = via.xy();
    return { padstack, at, ...parseTags(via.children(['net', 'type'], [])) };
  });
  return { wires, vias };
}

/** The `(net …)` and `(type …)` of a wire or via. */
function parseTags(lists: Children<'net' | 'type'>): { net?: string; type?: string } {
  const net = textOf(lists.one('net'));
  const type = textOf(lists.one('type'));
  return { ...(net === undefined ? {} : { net }), ...(type === undefined ? {} : { type }) };
}
