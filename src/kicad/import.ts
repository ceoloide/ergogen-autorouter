import { type Diagnostic, DsnParseError } from '../dsn/diagnostics.js';
import type { Point } from '../geom/point.js';
import type { Board, NetId, Wiring } from '../model/board.js';
import { loadBoard } from '../model/load.js';
import type { RuleOptions } from '../model/rules.js';
import { viaDrill } from '../model/via-name.js';
import { parseSes } from '../ses/parse.js';
import type { KicadPcb } from './document.js';
import { KicadPcbError } from './errors.js';
import { type ConvertedBoard, type KicadConvertOptions, convertBoard, dsnLayerName } from './export.js';
import { UNITS_PER_MM } from './outline.js';

/**
 * Adds the router's wires and vias of an SES to the `.kicad_pcb` text it was routed from, and changes nothing else:
 * the result is `pcbText` with one block of `(segment …)` and `(via …)` lists inserted before the closing parenthesis
 * of `(kicad_pcb …)`. The SES is read against the board of `loadBoard(kicadPcbToDsn(pcbText, kicadOptions), options)`; its items with
 * `(type protect)` must be that board's wiring, and are not written.
 *
 * Throws `KicadPcbError` for a board that cannot be exported, an SES that is not for this board (`ses-not-for-board`),
 * a router net the file does not have (`kicad-net-unknown`) or a via whose drill is not known
 * (`kicad-via-drill-unknown`); `DsnParseError` for an SES that cannot be read; `UnsupportedBoardError`; or `RangeError`
 * for options that cannot apply.
 */
export function applySesToKicadPcb(pcbText: string, sesText: string, options?: RuleOptions, kicadOptions?: KicadConvertOptions): string {
  const { board, diagnostics } = convertBoard(pcbText, kicadOptions);
  if (!board) throw new KicadPcbError(diagnostics);
  return applySesToBoard(board, sesText, options);
}

/** Reuse the exact DSN that was routed when the caller already converted the board. */
export function applySesToBoard({ pcbText, pcb, dsn }: ConvertedBoard, sesText: string, options?: RuleOptions): string {
  const { board } = loadBoard(dsn, options);

  const ses = parseSes(sesText, board);
  if (ses.content === undefined) throw new DsnParseError(ses.diagnostics);
  const { echoed, routed } = ses.content;
  checkEchoed(board, echoed);

  const items = trackLists(pcb, board, routed);
  if (items.length === 0) return pcbText;
  const k = pcb.rootEnd;
  const eol = lineEnding(pcbText);
  const before = pcbText.slice(0, k);
  const block = `${before.endsWith('\n') ? '' : eol}${items.map((item) => `\t${item}${eol}`).join('')}`;
  return before + block + pcbText.slice(k);
}

const fail = (code: string, message: string): KicadPcbError => new KicadPcbError([{ severity: 'error', code, message } satisfies Diagnostic]);

/** The line ending of the first line: `\r\n` or `\n`. */
function lineEnding(text: string): string {
  const newline = text.indexOf('\n');
  return newline > 0 && text.charAt(newline - 1) === '\r' ? '\r\n' : '\n';
}

/** The `(segment …)` and `(via …)` lists of the router's items, in SES order. */
function trackLists(pcb: KicadPcb, board: Board, routed: Wiring): string[] {
  const netOf = netReference(pcb, board);
  const xy = ({ x, y }: Point): string => `${mm(x)} ${mm(-y)}`;
  // The board names its layers as the DSN does; the file by their names in it.
  const fileNames = new Map(pcb.copperLayers.map((layer) => [dsnLayerName(layer), layer.name]));
  const layerName = (layer: number): string => {
    const name = board.layers[layer]?.name ?? '';
    return quoted(fileNames.get(name) ?? name);
  };
  const segments = routed.wires.flatMap(({ net, layer, width, points }) =>
    points.slice(1).map((end, index) => {
      const start = points[index] ?? end;
      return `(segment (start ${xy(start)}) (end ${xy(end)}) (width ${mm(width)}) (layer ${layerName(layer)})${netOf(net)})`;
    }),
  );
  const first = pcb.copperLayers[0]?.name ?? '';
  const last = pcb.copperLayers.at(-1)?.name ?? '';
  const vias = routed.vias.map(({ net, at, via }) => {
    const padstack = board.vias[via];
    const drill = padstack === undefined ? null : viaDrill(padstack);
    if (padstack === undefined || drill === null) {
      throw fail('kicad-via-drill-unknown', `the drill of the via "${padstack?.name ?? via}" at (${mm(at.x)}, ${mm(-at.y)}) mm is not known`);
    }
    return `(via (at ${xy(at)}) (size ${mm(padstack.diameter)}) (drill ${mm(drill)}) (layers ${quoted(first)} ${quoted(last)})${netOf(net)})`;
  });
  return [...segments, ...vias];
}

/** The ` (net …)` of an item in the file's own dialect; empty for copper without a net. */
function netReference(pcb: KicadPcb, board: Board): (net: NetId | null) => string {
  const known = new Set(pcb.nets);
  return (net) => {
    if (net === null) return '';
    const name = board.nets[net]?.name ?? '';
    const code = pcb.netCodes.get(name);
    if (pcb.netDialect === 'codes' ? code === undefined : !known.has(name)) {
      throw fail('kicad-net-unknown', `the SES routes net "${name}", which the board file does not have`);
    }
    return pcb.netDialect === 'codes' ? ` (net ${code ?? ''})` : ` (net ${quoted(name)})`;
  };
}

/** A KiCad string, with its backslashes, quotes and line breaks escaped. */
const quoted = (text: string): string => `"${text.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;

/** Units, which are integers, as exact decimal millimetres. */
function mm(units: number): string {
  const magnitude = Math.abs(units);
  const whole = Math.floor(magnitude / UNITS_PER_MM);
  const fraction = String(magnitude % UNITS_PER_MM)
    .padStart(String(UNITS_PER_MM).length - 1, '0')
    .replace(/0+$/, '');
  const text = fraction === '' ? String(whole) : `${whole}.${fraction}`;
  return units < 0 ? `-${text}` : text;
}

/**
 * Checks that the protected items of the SES are the copper of the board's wiring, compared as multisets of undirected
 * two-point segments (net, layer, width, ends) and of vias (net, position, diameter), so that a polyline may chain
 * the board's segments in either direction.
 */
function checkEchoed(board: Board, echoed: Wiring): void {
  const segmentKeys = ({ wires }: Wiring): string[] =>
    wires.flatMap(({ net, layer, width, points }) =>
      points.slice(1).map((end, index) => {
        const ends = [points[index] ?? end, end].map(({ x, y }) => `${x},${y}`).sort();
        return `${net}|${layer}|${width}|${ends.join('|')}`;
      }),
    );
  const viaKeys = ({ vias }: Wiring): string[] => vias.map(({ net, at, via }) => `${net}|${at.x},${at.y}|${board.vias[via]?.diameter}`);
  const segments = difference(segmentKeys(board.wiring), segmentKeys(echoed));
  const vias = difference(viaKeys(board.wiring), viaKeys(echoed));
  if (segments.missing + segments.added + vias.missing + vias.added === 0) return;
  throw fail(
    'ses-not-for-board',
    `the protected items of the SES are not the tracks of the board: ${segments.missing} of its segments and ${vias.missing} of its vias are missing, ` +
      `${segments.added} other segments and ${vias.added} other vias are protected`,
  );
}

/** How many of `expected` are not in `actual`, and how many of `actual` are not in `expected`, counted as multisets. */
function difference(expected: readonly string[], actual: readonly string[]): { missing: number; added: number } {
  const counts = new Map<string, number>();
  for (const key of expected) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of actual) counts.set(key, (counts.get(key) ?? 0) - 1);
  let missing = 0;
  let added = 0;
  for (const count of counts.values()) {
    if (count > 0) missing += count;
    else added -= count;
  }
  return { missing, added };
}
