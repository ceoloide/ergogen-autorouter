import type { Board, NetId, Via, Wire, Wiring } from '../model/board.js';
import { UNITS_PER_UM } from '../model/unsupported.js';

/** KiCad cannot read every name bare: one that starts with a digit, such as `470`, has to be quoted. */
const BARE_TOKEN = /^[A-Za-z_][\w.]*$/;

/** A name as one token. The dialect has no escapes, so a quote or a line break cannot be written. */
function token(name: string): string {
  if (/["\n]/.test(name)) throw new RangeError(`the name ${JSON.stringify(name)} cannot be written to an SES file`);
  return BARE_TOKEN.test(name) ? name : `"${name}"`;
}

/** The token of the item that an index of the board refers to. */
function nameAt(items: readonly { readonly name: string }[], index: number): string {
  const item = items[index];
  if (item === undefined) throw new RangeError(`the wiring refers to index ${index}, which the board does not have`);
  return token(item.name);
}

/** The lines of a list whose nested lists are on lines of their own. */
function block(start: string, body: readonly string[]): string[] {
  return body.length === 0 ? [`(${start})`] : [`(${start}`, ...body.map((line) => `  ${line}`), ')'];
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}

/**
 * Writes a Specctra SES file: the wiring of the board, each item with `(type protect)`, and `routed`, which
 * holds router items only. Copper without a net is in a last `(net "")`.
 * Throws `RangeError` if a name contains a quote or if `routed` refers to something that the board does not have.
 */
export function writeSes(board: Board, routed: Wiring): string {
  const wires = [...board.wiring.wires, ...routed.wires];
  const vias = [...board.wiring.vias, ...routed.vias];
  const resolution = `(resolution um ${UNITS_PER_UM})`;
  const { cad, version } = board.host;
  const lines = block(`session ${token(board.id)}`, [
    `(base_design ${token(board.id)})`,
    ...block('placement', [resolution, ...componentLines(board)]),
    '(was_is)',
    ...block('routes', [
      resolution,
      ...block('parser', [
        ...(cad === undefined ? [] : [`(host_cad ${token(cad)})`]),
        ...(version === undefined ? [] : [`(host_version ${token(version)})`]),
      ]),
      ...block('library_out', padstackLines(board, vias)),
      ...block('network_out', netLines(board, wires, vias)),
    ]),
  ]);
  return `${lines.join('\n')}\n`;
}

function componentLines({ components }: Board): string[] {
  return [...groupBy(components, ({ image }) => image)].flatMap(([image, places]) =>
    block(
      `component ${token(image)}`,
      places.map(({ ref, at, side, rotation }) => `(place ${token(ref)} ${at.x} ${at.y} ${side} ${rotation})`),
    ),
  );
}

/** The padstacks that `vias` use, in board order, each with a circle on each of its layers. */
function padstackLines({ vias: padstacks, layers }: Board, vias: readonly Via[]): string[] {
  const used = new Set(vias.map(({ via }) => via));
  return padstacks
    .filter((_, id) => used.has(id))
    .flatMap(({ name, diameter, layers: span }) =>
      block(`padstack ${token(name)}`, [
        ...span.map((layer) => `(shape (circle ${nameAt(layers, layer)} ${diameter} 0 0))`),
        '(attach off)',
      ]),
    );
}

/** The nets that have copper, in board order. */
function netLines({ nets, layers, vias: padstacks }: Board, wires: readonly Wire[], vias: readonly Via[]): string[] {
  // `(net "")` would be ambiguous on a board whose own net has the empty name, so the name is left out there.
  const withoutNet = nets.some(({ name }) => name === '') ? 'net' : 'net ""';
  const protection = ({ origin }: Wire | Via): string => (origin === 'input' ? ' (type protect)' : '');
  const wiresOf = groupBy(wires, ({ net }) => net);
  const viasOf = groupBy(vias, ({ net }) => net);
  const position = (net: NetId | null): number => net ?? nets.length;
  return [...new Set([...wiresOf.keys(), ...viasOf.keys()])]
    .sort((a, b) => position(a) - position(b))
    .flatMap((net) =>
      block(net === null ? withoutNet : `net ${nameAt(nets, net)}`, [
        ...(wiresOf.get(net) ?? []).map((wire) => {
          const points = wire.points.map(({ x, y }) => `${x} ${y}`).join(' ');
          return `(wire (path ${nameAt(layers, wire.layer)} ${wire.width} ${points})${protection(wire)})`;
        }),
        ...(viasOf.get(net) ?? []).map((via) => `(via ${nameAt(padstacks, via.via)} ${via.at.x} ${via.at.y}${protection(via)})`),
      ]),
    );
}
