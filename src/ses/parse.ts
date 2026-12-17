import type { Diagnostic } from '../dsn/diagnostics.js';
import { type Log, Node, textOf } from '../dsn/node.js';
import { readSExpr } from '../dsn/sexpr.js';
import type { Point } from '../geom/point.js';
import { MAX_COORD } from '../geom/units.js';
import type { Board, ItemOrigin, NetId, Via, Wire, Wiring } from '../model/board.js';
import { UNITS_PER_UM } from '../model/unsupported.js';

export interface SesContent {
  /** The items with `(type protect)`. Their origin is `input`. */
  readonly echoed: Wiring;
  /** All other items. Their origin is `router`. */
  readonly routed: Wiring;
}

/**
 * Reads the wiring of an SES file that belongs to `board`. Never throws; `content` is absent iff an error
 * diagnostic is present. Diagnostics are in source order, as are the wires and the vias. Placement and
 * padstack definitions are not read, because the board has them.
 */
export function parseSes(text: string, board: Board): { content?: SesContent; diagnostics: Diagnostic[] } {
  const { root, diagnostics } = readSExpr(text);
  if (root === undefined) return { diagnostics };
  const log: Log = { diagnostics: [], unknownKeywords: [] };
  const session = new Node(root, root.head, log);
  if (root.head !== 'session') {
    session.error('not-an-ses', `expected "(session", found "(${root.head}"`);
    return { diagnostics: log.diagnostics };
  }
  const { wires, vias } = parseSession(session, board);
  log.diagnostics.sort((a, b) => a.pos.line - b.pos.line || a.pos.column - b.pos.column);
  if (log.diagnostics.some(({ severity }) => severity === 'error')) return { diagnostics: log.diagnostics };
  const only = (wanted: ItemOrigin): Wiring => ({
    wires: wires.filter(({ origin }) => origin === wanted),
    vias: vias.filter(({ origin }) => origin === wanted),
  });
  return { content: { echoed: only('input'), routed: only('router') }, diagnostics: log.diagnostics };
}

function parseSession(session: Node, board: Board): Wiring {
  session.text('id');
  const routes = session
    .children(['base_design', 'placement', 'was_is', 'routes'], [])
    .required('routes')
    ?.children(['resolution', 'parser', 'library_out', 'network_out'], []);
  checkResolution(routes?.required('resolution'));

  const netIds = new Map<string, NetId | null>([['', null]]);
  for (const { name, id } of board.nets) netIds.set(name, id);
  const layerIds = new Map(board.layers.map(({ name, id }) => [name, id]));
  const viaIds = new Map(board.vias.map(({ name }, id) => [name, id]));

  const wires: Wire[] = [];
  const vias: Via[] = [];
  for (const list of routes?.required('network_out')?.children([], ['net']).all('net') ?? []) {
    const net = list.hasMore() ? (lookUp(list, 'net', netIds) ?? null) : null;
    const items = list.children([], ['wire', 'via']);
    for (const wire of items.all('wire')) {
      const parts = wire.children(['path', 'type'], []);
      const origin = originOf(parts.one('type'));
      const path = parts.required('path');
      if (path !== undefined) wires.push({ net, ...parsePath(path, layerIds), origin });
    }
    for (const item of items.all('via')) {
      const via = lookUp(item, 'padstack', viaIds) ?? 0;
      const at = parsePoint(item);
      vias.push({ net, at, via, origin: originOf(item.children(['type'], []).one('type')) });
    }
  }
  return { wires, vias };
}

function checkResolution(node: Node | undefined): void {
  if (node === undefined) return;
  const unit = node.text('unit');
  const value = node.dec('value');
  node.end();
  if (unit !== 'um' || Number(value) !== UNITS_PER_UM) {
    node.error('unsupported-unit', `the resolution must be "um ${UNITS_PER_UM}", not "${unit} ${value}"`);
  }
}

function parsePath(node: Node, layerIds: ReadonlyMap<string, number>): Pick<Wire, 'layer' | 'width' | 'points'> {
  const layer = lookUp(node, 'layer', layerIds) ?? 0;
  const width = parseUnits(node, 'width');
  if (width < 0) node.error('negative-length', `width "${width}" must not be negative`);
  const points = [parsePoint(node), parsePoint(node)];
  while (node.hasMore()) points.push(parsePoint(node));
  node.end();
  return { layer, width, points };
}

function parsePoint(node: Node): Point {
  return { x: parseUnits(node, 'x'), y: parseUnits(node, 'y') };
}

/** Unlike the coordinates of a DSN, those of an SES are on the unit grid, so one that is not is an error. */
function parseUnits(node: Node, what: string): number {
  const text = node.dec(what);
  const units = Number(text);
  // NaN means that `dec` has already reported the text.
  if (!Number.isNaN(units) && !(Number.isInteger(units) && Math.abs(units) < MAX_COORD)) {
    node.error('bad-number', `${what} "${text}" is not an integer with a magnitude below ${MAX_COORD}`);
  }
  return units + 0; // -0 + 0 is 0
}

/** Resolves the next token of `node`, which names something of the board. */
function lookUp<T>(node: Node, what: 'net' | 'layer' | 'padstack', ids: ReadonlyMap<string, T>): T | undefined {
  const name = node.text(what);
  const id = ids.get(name);
  if (id === undefined) node.error(`unknown-${what}`, `the board has no ${what} "${name}"`);
  return id;
}

function originOf(type: Node | undefined): ItemOrigin {
  return textOf(type) === 'protect' ? 'input' : 'router';
}
