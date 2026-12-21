import type { Diagnostic, SourcePos } from '../dsn/diagnostics.js';
import type {
  Dec,
  KicadArc,
  KicadAt,
  KicadChamferCorner,
  KicadCopperGraphic,
  KicadCopperLayer,
  KicadDrill,
  KicadFootprint,
  KicadGraphic,
  KicadGraphicShape,
  KicadKeepout,
  KicadPad,
  KicadPadShape,
  KicadPadType,
  KicadPcb,
  KicadPt,
  KicadSegment,
  KicadText,
  KicadVia,
  KicadXY,
  KicadZone,
} from './document.js';
import { type KAtom, type KList, readKicadSExpr } from './sexpr.js';

// The optional parts do not overlap, so a long run of digits cannot make this backtrack.
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER = /^\d+$/;

/** The oldest board format accepted (KiCad 8) and the newest one verified (KiCad 10). */
const OLDEST_VERSION = 20240108;
const NEWEST_VERSION = 20260206;

const PAD_TYPES: readonly KicadPadType[] = ['thru_hole', 'smd', 'connect', 'np_thru_hole'];
const PAD_SHAPES: readonly KicadPadShape[] = ['circle', 'rect', 'oval', 'trapezoid', 'roundrect', 'custom'];
const CHAMFER_CORNERS: readonly KicadChamferCorner[] = ['top_left', 'top_right', 'bottom_left', 'bottom_right'];
const GRAPHIC_KINDS: readonly KicadGraphicShape['kind'][] = ['line', 'arc', 'rect', 'circle', 'poly', 'curve'];
const KEEPOUT_RULES: readonly (keyof KicadKeepout)[] = ['tracks', 'vias', 'pads', 'copperpour', 'footprints'];
const EDGE_CUTS = 'Edge.Cuts';
/** The lists with a copper `(layer …)` that are read as something other than a copper graphic. */
const NOT_GRAPHICS = new Set(['footprint', 'pad', 'segment', 'arc', 'via', 'zone']);

const includes = <T extends string>(values: readonly T[], value: string): value is T => (values as readonly string[]).includes(value);

const bySource = (a: { readonly pos?: SourcePos }, b: { readonly pos?: SourcePos }): number =>
  (a.pos?.line ?? 0) - (b.pos?.line ?? 0) || (a.pos?.column ?? 0) - (b.pos?.column ?? 0);

const atomsOf = (list: KList): readonly KAtom[] => list.items.filter((item) => item.kind === 'atom');
const listsOf = (list: KList, head: string): readonly KList[] =>
  list.items.filter((item): item is KList => item.kind === 'list' && item.head === head);
const listOf = (list: KList, head: string): KList | undefined => listsOf(list, head)[0];

/** `F.Cu` first, then `In1.Cu`, `In2.Cu`, …, then `B.Cu`; null for a name that is not a copper layer. */
function copperRank(name: string): number | null {
  if (name === 'F.Cu') return 0;
  if (name === 'B.Cu') return Number.MAX_SAFE_INTEGER;
  const inner = /^In(\d+)\.Cu$/.exec(name);
  return inner === null ? null : Number(inner[1]);
}

/**
 * Parses a `.kicad_pcb` of format 20240108 (KiCad 8) to 20260206 (KiCad 10). Never throws; `pcb` is
 * absent iff an error diagnostic is present. Diagnostics are in source order.
 */
export function parseKicadPcb(text: string): { pcb?: KicadPcb; diagnostics: Diagnostic[] } {
  const { lists, diagnostics } = readKicadSExpr(text);
  if (lists === undefined) return { diagnostics };
  const [root, extra] = lists;
  if (root === undefined) return { diagnostics: [error('not-a-kicad-pcb', 'the file is empty')] };
  if (root.head !== 'kicad_pcb') {
    return { diagnostics: [error('not-a-kicad-pcb', `expected "(kicad_pcb", found "(${root.head}"`, root.pos)] };
  }
  if (extra !== undefined) {
    return { diagnostics: [error('trailing-content', 'unexpected text after the closing parenthesis of the file', extra.pos)] };
  }

  const reader = new Reader();
  const version = reader.version(root);
  if (version === undefined) return { diagnostics: reader.diagnostics };
  const copperLayers = reader.copperLayers(root);
  reader.netTable(root);
  const footprints = listsOf(root, 'footprint').map((list) => reader.footprint(list, copperLayers));
  const edgeCuts = reader.edgeCuts(root, 'gr_');
  const copperGraphics = reader.copperGraphics(root, 'gr_');
  const segments = listsOf(root, 'segment').map((list) => reader.segment(list));
  const arcs = listsOf(root, 'arc').map((list) => reader.arc(list));
  const vias = listsOf(root, 'via').map((list) => reader.via(list));
  const zones = listsOf(root, 'zone').map((list) => reader.zone(list));
  reader.diagnostics.sort(bySource);
  if (reader.diagnostics.some(({ severity }) => severity === 'error')) return { diagnostics: reader.diagnostics };
  const pcb: KicadPcb = {
    version,
    netDialect: reader.codes === undefined ? 'names' : 'codes',
    nets: [...reader.netNames].sort(),
    netCodes: reader.netCodes,
    copperLayers,
    footprints,
    edgeCuts,
    copperGraphics,
    segments,
    arcs,
    vias,
    zones,
    rootEnd: root.end - 1,
  };
  return { pcb, diagnostics: reader.diagnostics };
}

/** Whether a text is hidden: by `hide` or `(hide yes)` in it or in its `(effects …)`, as versions write it. */
function isHidden(list: KList): boolean {
  const effects = listOf(list, 'effects');
  return [list, ...(effects === undefined ? [] : [effects])].some((holder) => {
    const hide = listOf(holder, 'hide');
    return atomsOf(holder).some(({ text, quoted }) => !quoted && text === 'hide') || (hide !== undefined && atomsOf(hide)[0]?.text !== 'no');
  });
}

function error(code: string, message: string, pos?: SourcePos): Diagnostic {
  return { severity: 'error', code, message, ...(pos === undefined ? {} : { pos }) };
}

/**
 * One parse: its diagnostics and the net table. A missing or malformed value is logged as an error
 * and read as a placeholder; callers need no check of their own, because an error discards the board.
 */
class Reader {
  readonly diagnostics: Diagnostic[] = [];
  /** Code to name, from the net table; undefined in the `names` dialect. */
  codes: Map<string, string> | undefined;
  readonly netCodes = new Map<string, Dec>();
  /** Every non-empty net name defined or referred to. */
  readonly netNames = new Set<string>();

  error(code: string, message: string, pos: SourcePos): void {
    this.diagnostics.push(error(code, message, pos));
  }

  /** The `(version …)`, or undefined after an error. */
  version(root: KList): Dec | undefined {
    const list = listOf(root, 'version');
    if (list === undefined) {
      this.error('kicad-version-missing', '"(kicad_pcb" has no "(version"', root.pos);
      return undefined;
    }
    const atom = this.atom(list, 0, 'version');
    if (atom === undefined) return undefined;
    if (atom.quoted || !INTEGER.test(atom.text)) {
      this.error('kicad-version-unsupported', `version "${atom.text}" is not a format date`, atom.pos);
      return undefined;
    }
    const value = Number(atom.text);
    if (value < OLDEST_VERSION) {
      this.error('kicad-version-unsupported', `format ${atom.text} is older than ${OLDEST_VERSION} (KiCad 8)`, atom.pos);
      return undefined;
    }
    if (value < NEWEST_VERSION) {
      this.diagnostics.push({
        severity: 'warning',
        code: 'kicad-legacy-version',
        message: `format ${atom.text} predates ${NEWEST_VERSION} (KiCad 10), the one verified`,
        pos: atom.pos,
      });
    } else if (value > NEWEST_VERSION) {
      this.diagnostics.push({
        severity: 'warning',
        code: 'kicad-version-untested',
        message: `format ${atom.text} is newer than ${NEWEST_VERSION} (KiCad 10), the newest verified`,
        pos: atom.pos,
      });
    }
    return atom.text;
  }

  copperLayers(root: KList): KicadCopperLayer[] {
    const table = this.required(root, 'layers');
    const layers: { layer: KicadCopperLayer; rank: number }[] = [];
    for (const item of table?.items ?? []) {
      if (item.kind === 'atom') continue;
      const name = this.text(item, 0, 'layer name');
      const rank = copperRank(name);
      if (rank === null) continue;
      if (layers.some(({ layer }) => layer.name === name)) this.error('kicad-layer-duplicate', `layer "${name}" is defined twice`, item.pos);
      const userName = atomsOf(item)[2]?.text;
      layers.push({ layer: { name, type: this.text(item, 1, 'layer type'), ...(userName === undefined ? {} : { userName }) }, rank });
    }
    return layers.sort((a, b) => a.rank - b.rank).map(({ layer }) => layer);
  }

  /** Reads the top-level `(net <code> <name>)` lists; their presence selects the `codes` dialect. */
  netTable(root: KList): void {
    const table = listsOf(root, 'net');
    if (table.length === 0) return;
    const codes = new Map<string, string>();
    for (const list of table) {
      const code = this.atom(list, 0, 'code');
      const name = this.text(list, 1, 'name');
      if (code === undefined) continue;
      if (code.quoted || !INTEGER.test(code.text)) {
        this.error('kicad-net-dialect', `net code "${code.text}" is not an unquoted integer`, code.pos);
      } else if (codes.has(code.text)) {
        this.error('kicad-net-duplicate', `net code ${code.text} is defined twice`, list.pos);
      } else if (name !== '' && this.netCodes.has(name)) {
        this.error('kicad-net-duplicate', `net "${name}" is defined twice`, list.pos);
      } else {
        codes.set(code.text, name);
        if (name !== '') {
          this.netCodes.set(name, code.text);
          this.netNames.add(name);
        }
      }
    }
    this.codes = codes;
  }

  /**
   * The net name an item's `(net …)` refers to: `(net <code>)` or `(net <code> <name>)` in the
   * `codes` dialect, `(net <name>)` in the `names` dialect. Undefined for no net or the empty one.
   */
  net(item: KList): string | undefined {
    const list = listOf(item, 'net');
    if (list === undefined) return undefined;
    const ref = this.atom(list, 0, 'net');
    if (ref === undefined) return undefined;
    let name = ref.text;
    if (this.codes === undefined) {
      if (!ref.quoted) {
        this.error('kicad-net-dialect', `net ${ref.text} is referred to by code, but the file has no net table`, ref.pos);
        return undefined;
      }
    } else {
      if (ref.quoted || !INTEGER.test(ref.text)) {
        this.error('kicad-net-dialect', `net "${ref.text}" is referred to by name, but the file has a net table`, ref.pos);
        return undefined;
      }
      const known = this.codes.get(ref.text);
      if (known === undefined) {
        this.error('kicad-net-unknown', `net code ${ref.text} is not in the net table`, ref.pos);
        return undefined;
      }
      name = known;
    }
    // A pad may repeat the name after the code, a zone in `(net_name …)`.
    const nameList = listOf(item, 'net_name');
    const written = atomsOf(list)[1] ?? (nameList === undefined ? undefined : atomsOf(nameList)[0]);
    if (written !== undefined && written.text !== name) {
      this.error('kicad-net-mismatch', `net ${ref.text} is "${name}", not "${written.text}"`, written.pos);
    }
    if (name === '') return undefined;
    this.netNames.add(name);
    return name;
  }

  footprint(list: KList, copperLayers: readonly KicadCopperLayer[]): KicadFootprint {
    const layer = this.textOf(this.required(list, 'layer'));
    let side: KicadFootprint['side'] = 'front';
    if (layer === 'B.Cu') side = 'back';
    else if (layer !== 'F.Cu') this.error('kicad-footprint-side', `footprint layer "${layer}" is neither F.Cu nor B.Cu`, list.pos);
    const property = listsOf(list, 'property').find((item) => atomsOf(item)[0]?.text === 'Reference');
    const fpText = listsOf(list, 'fp_text').find((item) => atomsOf(item)[0]?.text === 'reference');
    const reference = property ?? fpText;
    return {
      name: this.text(list, 0, 'name'),
      ref: reference === undefined ? '' : this.text(reference, 1, 'reference'),
      at: this.at(this.required(list, 'at')),
      side,
      pads: listsOf(list, 'pad').map((pad) => this.pad(pad, copperLayers)),
      edgeCuts: this.edgeCuts(list, 'fp_'),
      copperGraphics: this.copperGraphics(list, 'fp_'),
      zones: listsOf(list, 'zone').map((zone) => this.zone(zone)),
    };
  }

  pad(list: KList, copperLayers: readonly KicadCopperLayer[]): KicadPad {
    const number = this.text(list, 0, 'number');
    const type = this.atom(list, 1, 'type');
    const shape = this.atom(list, 2, 'shape');
    if (type !== undefined && !includes(PAD_TYPES, type.text)) this.error('kicad-pad-type', `unknown pad type "${type.text}"`, type.pos);
    if (shape !== undefined && !includes(PAD_SHAPES, shape.text)) this.error('kicad-pad-shape', `unknown pad shape "${shape.text}"`, shape.pos);
    const layersList = this.required(list, 'layers');
    const layers = layersList === undefined ? [] : atomsOf(layersList).map(({ text }) => text);
    const drill = listOf(list, 'drill');
    const net = this.net(list);
    const clearance = this.optionalDec(list, 'clearance');
    const roundrectRatio = this.optionalDec(list, 'roundrect_rratio');
    const chamferRatio = this.optionalDec(list, 'chamfer_ratio');
    const chamfer = listOf(list, 'chamfer');
    const rectDelta = listOf(list, 'rect_delta');
    const options = listOf(list, 'options');
    const anchor = options === undefined ? undefined : listOf(options, 'anchor');
    const primitives = listOf(list, 'primitives');
    return {
      number,
      type: type !== undefined && includes(PAD_TYPES, type.text) ? type.text : 'smd',
      shape: shape !== undefined && includes(PAD_SHAPES, shape.text) ? shape.text : 'rect',
      at: this.at(this.required(list, 'at')),
      size: this.xy(this.required(list, 'size')),
      layers,
      copper: this.copper(layers, copperLayers, layersList ?? list),
      ...(drill === undefined ? {} : { drill: this.drill(drill) }),
      ...(net === undefined ? {} : { net }),
      ...(clearance === undefined ? {} : { clearance }),
      ...(roundrectRatio === undefined ? {} : { roundrectRatio }),
      ...(chamferRatio === undefined ? {} : { chamferRatio }),
      ...(chamfer === undefined ? {} : { chamfer: this.chamfer(chamfer) }),
      ...(rectDelta === undefined ? {} : { rectDelta: this.xy(rectDelta) }),
      ...(anchor === undefined ? {} : { anchor: this.textOf(anchor) }),
      primitives: primitives === undefined ? [] : this.primitives(primitives),
    };
  }

  /** The board's copper layers that a layer list names: `*.Cu`, `F&B.Cu` or each by name. */
  copper(names: readonly string[], copperLayers: readonly KicadCopperLayer[], list: KList): string[] {
    const wanted = new Set<string>();
    for (const name of names) {
      if (name === '*.Cu') copperLayers.forEach((layer) => wanted.add(layer.name));
      else if (name === 'F&B.Cu') ['F.Cu', 'B.Cu'].forEach((layer) => wanted.add(layer));
      else if (copperRank(name) !== null) wanted.add(name);
    }
    for (const name of wanted) {
      if (!copperLayers.some((layer) => layer.name === name)) {
        this.error('kicad-layer-unknown', `copper layer "${name}" is not a layer of the board`, list.pos);
      }
    }
    return copperLayers.filter((layer) => wanted.has(layer.name)).map((layer) => layer.name);
  }

  drill(list: KList): KicadDrill {
    const atoms = atomsOf(list);
    const oval = atoms[0]?.text === 'oval';
    const sizes = oval ? atoms.slice(1) : atoms;
    const offset = listOf(list, 'offset');
    // `(drill (offset x y))` only moves the copper of a pad without a hole.
    if (sizes[0] === undefined && (oval || offset === undefined)) this.error('kicad-missing-value', '"(drill" has no size', list.pos);
    if (sizes.length > 2) this.error('kicad-unexpected-value', `unexpected "${sizes[2]?.text ?? ''}" in "(drill"`, list.pos);
    return {
      oval,
      width: sizes[0] === undefined ? '0' : this.dec(sizes[0], 'drill size'),
      ...(sizes[1] === undefined ? {} : { height: this.dec(sizes[1], 'drill size') }),
      ...(offset === undefined ? {} : { offset: this.xy(offset) }),
    };
  }

  chamfer(list: KList): KicadChamferCorner[] {
    return atomsOf(list).flatMap(({ text, pos }) => {
      if (includes(CHAMFER_CORNERS, text)) return [text];
      this.error('kicad-pad-chamfer', `unknown chamfer corner "${text}"`, pos);
      return [];
    });
  }

  primitives(list: KList): KicadGraphic[] {
    return list.items.flatMap((item) => {
      if (item.kind === 'atom') return [];
      const kind = item.head.startsWith('gr_') ? item.head.slice(3) : '';
      if (includes(GRAPHIC_KINDS, kind)) return [this.graphic(item, kind)];
      this.error('kicad-primitive-unsupported', `unknown custom pad primitive "(${item.head}"`, item.pos);
      return [];
    });
  }

  /** The graphics of `list` on Edge.Cuts: `gr_*` on the board, `fp_*` in a footprint. */
  edgeCuts(list: KList, prefix: 'gr_' | 'fp_'): KicadGraphic[] {
    return list.items.flatMap((item) => {
      if (item.kind === 'atom' || !item.head.startsWith(prefix)) return [];
      const kind = item.head.slice(prefix.length);
      if (!includes(GRAPHIC_KINDS, kind)) return [];
      const layer = listOf(item, 'layer');
      if (layer === undefined || atomsOf(layer)[0]?.text !== EDGE_CUTS) return [];
      return [this.graphic(item, kind)];
    });
  }

  /**
   * The graphics and texts of `list` on copper layers: `gr_*` on the board; `fp_*` and properties in a footprint.
   * Hidden texts are left out. Any other list on a copper layer is warned of, because it is not exported.
   */
  copperGraphics(list: KList, prefix: 'gr_' | 'fp_'): KicadCopperGraphic[] {
    return list.items.flatMap((item): KicadCopperGraphic[] => {
      if (item.kind === 'atom' || NOT_GRAPHICS.has(item.head)) return [];
      const layerList = listOf(item, 'layer');
      const layer = layerList === undefined ? undefined : atomsOf(layerList)[0]?.text;
      if (layer === undefined || copperRank(layer) === null) return [];
      const kind = item.head.startsWith(prefix) ? item.head.slice(prefix.length) : '';
      if (includes(GRAPHIC_KINDS, kind)) {
        const net = this.net(item);
        return [{ ...this.graphic(item, kind), layer, ...(net === undefined ? {} : { net }) }];
      }
      const isText = kind === 'text' || (prefix === 'fp_' && item.head === 'property');
      if (isText) {
        if (isHidden(item)) return [];
        const knockout = atomsOf(layerList ?? item).some(({ text, quoted }) => !quoted && text === 'knockout');
        return [{ ...this.copperText(item, item.head === 'gr_text' ? 0 : 1), layer, ...(knockout ? { knockout } : {}) }];
      }
      this.diagnostics.push({
        severity: 'warning',
        code: 'kicad-copper-item-unsupported',
        message: `"(${item.head}" on ${layer} is not exported, so tracks are not kept away from it`,
        pos: item.pos,
      });
      return [];
    });
  }

  /** A text whose string is the atom at `index`. */
  copperText(list: KList, index: number): KicadText {
    const effects = this.required(list, 'effects');
    const font = effects === undefined ? undefined : this.required(effects, 'font');
    const size = font === undefined ? undefined : this.required(font, 'size');
    const thickness = font === undefined ? undefined : this.optionalDec(font, 'thickness');
    const justify = effects === undefined ? undefined : listOf(effects, 'justify');
    return {
      kind: 'text',
      text: this.text(list, index, 'text'),
      at: this.at(this.required(list, 'at')),
      height: size === undefined ? '0' : this.dec(this.atom(size, 0, 'height'), 'height'),
      width: size === undefined ? '0' : this.dec(this.atom(size, 1, 'width'), 'width'),
      ...(thickness === undefined ? {} : { thickness }),
      justify: justify === undefined ? [] : atomsOf(justify).map(({ text }) => text),
    };
  }

  graphic(list: KList, kind: KicadGraphicShape['kind']): KicadGraphic {
    let shape: KicadGraphicShape;
    if (kind === 'line' || kind === 'rect') shape = { kind, start: this.xyOf(list, 'start'), end: this.xyOf(list, 'end') };
    else if (kind === 'arc') shape = { kind, start: this.xyOf(list, 'start'), mid: this.xyOf(list, 'mid'), end: this.xyOf(list, 'end') };
    else if (kind === 'circle') shape = { kind, center: this.xyOf(list, 'center'), end: this.xyOf(list, 'end') };
    else if (kind === 'poly') shape = { kind, points: this.pts(this.required(list, 'pts')) };
    else shape = { kind, points: this.xys(this.required(list, 'pts')) };
    const stroke = listOf(list, 'stroke');
    const widthList = listOf(stroke ?? list, 'width');
    const width = widthList === undefined ? undefined : this.dec(this.atom(widthList, 0, 'width'), 'width');
    const fillList = listOf(list, 'fill');
    // `(fill solid)` as written by most versions; `(fill (type solid))` is read the same.
    const fillAtom = fillList === undefined ? undefined : (atomsOf(fillList)[0] ?? atomsOf(listOf(fillList, 'type') ?? fillList)[0]);
    return {
      ...shape,
      ...(width === undefined ? {} : { width }),
      ...(fillAtom === undefined ? {} : { fill: fillAtom.text }),
    };
  }

  /** A `(pts …)` of vertices and arcs; empty when the list is absent. */
  pts(list: KList | undefined): KicadPt[] {
    return (list?.items ?? []).flatMap((item): KicadPt[] => {
      if (item.kind === 'list' && item.head === 'xy') return [{ kind: 'xy', ...this.xy(item) }];
      if (item.kind === 'list' && item.head === 'arc') {
        return [{ kind: 'arc', start: this.xyOf(item, 'start'), mid: this.xyOf(item, 'mid'), end: this.xyOf(item, 'end') }];
      }
      this.error('kicad-unexpected-value', '"(pts" may hold only "(xy" and "(arc"', item.pos);
      return [];
    });
  }

  /** A `(pts …)` of vertices only; empty when the list is absent. */
  xys(list: KList | undefined): KicadXY[] {
    return (list?.items ?? []).flatMap((item) => {
      if (item.kind === 'list' && item.head === 'xy') return [this.xy(item)];
      this.error('kicad-unexpected-value', '"(pts" of a curve may hold only "(xy"', item.pos);
      return [];
    });
  }

  segment(list: KList): KicadSegment {
    const net = this.net(list);
    return {
      start: this.xyOf(list, 'start'),
      end: this.xyOf(list, 'end'),
      width: this.decOf(list, 'width'),
      layer: this.textOf(this.required(list, 'layer')),
      ...(net === undefined ? {} : { net }),
    };
  }

  arc(list: KList): KicadArc {
    const net = this.net(list);
    return {
      start: this.xyOf(list, 'start'),
      mid: this.xyOf(list, 'mid'),
      end: this.xyOf(list, 'end'),
      width: this.decOf(list, 'width'),
      layer: this.textOf(this.required(list, 'layer')),
      ...(net === undefined ? {} : { net }),
    };
  }

  via(list: KList): KicadVia {
    const type = atomsOf(list).find(({ text }) => text === 'blind' || text === 'micro')?.text;
    const layers = this.required(list, 'layers');
    const net = this.net(list);
    return {
      ...(type === undefined ? {} : { type }),
      at: this.xy(this.required(list, 'at')),
      size: this.decOf(list, 'size'),
      drill: this.decOf(list, 'drill'),
      layers: layers === undefined ? [] : atomsOf(layers).map(({ text }) => text),
      ...(net === undefined ? {} : { net }),
    };
  }

  zone(list: KList): KicadZone {
    const net = this.net(list);
    const layers = listOf(list, 'layers') ?? listOf(list, 'layer');
    if (layers === undefined) this.error('kicad-missing-keyword', '"(zone" has no "(layer" or "(layers"', list.pos);
    const nameList = listOf(list, 'name');
    const priority = this.optionalDec(list, 'priority');
    const keepoutList = listOf(list, 'keepout');
    let keepout: KicadKeepout | undefined;
    if (keepoutList !== undefined) {
      const rules: { -readonly [Rule in keyof KicadKeepout]: string } = {};
      for (const rule of KEEPOUT_RULES) {
        const value = listOf(keepoutList, rule);
        if (value !== undefined) rules[rule] = this.textOf(value);
      }
      keepout = rules;
    }
    return {
      ...(net === undefined ? {} : { net }),
      layers: layers === undefined ? [] : atomsOf(layers).map(({ text }) => text),
      ...(nameList === undefined ? {} : { name: this.textOf(nameList) }),
      ...(priority === undefined ? {} : { priority }),
      ...(keepout === undefined ? {} : { keepout }),
      polygons: listsOf(list, 'polygon').map((polygon) => this.pts(this.required(polygon, 'pts'))),
    };
  }

  required(list: KList, head: string): KList | undefined {
    const found = listOf(list, head);
    if (found === undefined) this.error('kicad-missing-keyword', `"(${list.head}" has no "(${head}"`, list.pos);
    return found;
  }

  atom(list: KList, index: number, what: string): KAtom | undefined {
    const atom = atomsOf(list)[index];
    if (atom === undefined) this.error('kicad-missing-value', `"(${list.head}" has no ${what}`, list.pos);
    return atom;
  }

  text(list: KList, index: number, what: string): string {
    return this.atom(list, index, what)?.text ?? '';
  }

  dec(atom: KAtom | undefined, what: string): Dec {
    if (atom === undefined) return '0';
    if (atom.quoted || !DECIMAL.test(atom.text)) this.error('kicad-bad-number', `${what} "${atom.text}" is not a decimal number`, atom.pos);
    return atom.text;
  }

  /** The one value of a list such as `(layer "F.Cu")`; empty when the list is absent. */
  textOf(list: KList | undefined): string {
    return list === undefined ? '' : this.text(list, 0, 'value');
  }

  decOf(list: KList, head: string): Dec {
    const found = this.required(list, head);
    return found === undefined ? '0' : this.dec(this.atom(found, 0, head), head);
  }

  optionalDec(list: KList, head: string): Dec | undefined {
    const found = listOf(list, head);
    return found === undefined ? undefined : this.dec(this.atom(found, 0, head), head);
  }

  xy(list: KList | undefined): KicadXY {
    if (list === undefined) return { x: '0', y: '0' };
    return { x: this.dec(this.atom(list, 0, 'x'), 'x'), y: this.dec(this.atom(list, 1, 'y'), 'y') };
  }

  xyOf(list: KList, head: string): KicadXY {
    return this.xy(this.required(list, head));
  }

  at(list: KList | undefined): KicadAt {
    const angle = list === undefined ? undefined : atomsOf(list)[2];
    return { ...this.xy(list), ...(angle === undefined ? {} : { angle: this.dec(angle, 'angle') }) };
  }
}
