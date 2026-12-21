import type { Diagnostic } from '../dsn/diagnostics.js';
import type { Dec, DsnArea, DsnDocument, DsnPin, DsnPinRef, DsnShape, DsnXY } from '../dsn/document.js';
import { writeDsn } from '../dsn/write.js';
import type { FinePoint } from '../geom/transform.js';
import { rotationFromDecimalDegrees } from '../geom/trig.js';
import { decimalToFine, decimalToUnits, umToUnits } from '../geom/units.js';
import { buildBoard } from '../model/build-board.js';
import type { RuleOptions } from '../model/rules.js';
import { viaPadstackName } from '../model/via-name.js';
import { type CopperKeepout, copperKeepouts, padKeepouts } from './copper.js';
import type { KicadCopperLayer, KicadFootprint, KicadPad, KicadPcb, KicadXY } from './document.js';
import { KicadPcbError } from './errors.js';
import { UNITS_PER_MM, boardOutline } from './outline.js';
import { type PadCopper, type PadHole, exportPad } from './pads.js';
import { parseKicadPcb } from './parse.js';
import { type KicadPro, parseKicadPro, resolveNetClass } from './pro.js';
import { trackNets } from './track-nets.js';
import { type ZoneArea, zoneAreas } from './zones.js';

/**
 * KiCad's board-level rules for a board without a project, in µm (B6): the first layer of rules for a board that
 * `kicadPcbToDsn` exports, because the DSN cannot carry them. Holes are exported at drill size.
 */
export const KICAD_DEFAULT_RULES: RuleOptions = { edgeClearance: 500, holeClearance: 250 };

/** KiCad's net class `Default` of a board without a project (B6), in µm. */
const CLASS = { width: 200, clearance: 200, viaDiameter: 600, viaDrill: 300 };
type ResolvedClass = ReturnType<typeof resolveNetClass>;
type ClassGroup = ResolvedClass & { nets: string[] };

export interface KicadConvertOptions {
  /** The text of the board's .kicad_pro file. */
  readonly project?: string;
}

export interface ConvertedBoard {
  readonly pcbText: string;
  readonly pcb: KicadPcb;
  readonly dsn: string;
  readonly boardRules?: RuleOptions;
}

/** Keep the parsed board and project rules for callers that will route or apply the SES. */
export function convertBoard(pcbText: string, options?: KicadConvertOptions): { board?: ConvertedBoard; diagnostics: Diagnostic[] } {
  const { pcb, diagnostics } = parseKicadPcb(pcbText);
  let project: KicadPro | undefined;
  if (options?.project !== undefined) {
    const parsed = parseKicadPro(options.project);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.project) return { diagnostics };
    project = parsed.project;
  }
  if (!pcb) return { diagnostics };
  const exported = exportKicadPcb(pcb, project);
  diagnostics.push(...exported.diagnostics);
  if (!exported.document) return { diagnostics };
  return { board: { pcbText, pcb, dsn: writeDsn(exported.document), ...(project === undefined ? {} : { boardRules: project.boardRules }) }, diagnostics };
}

const UNWRITABLE = /["\r\n]/;

/**
 * Converts a `.kicad_pcb` to Specctra DSN text. `dsn` is absent iff an error diagnostic is present. The diagnostics
 * are those of the KiCad reader and of `exportKicadPcb`.
 */
export function convertKicadPcb(pcbText: string, options?: KicadConvertOptions): { dsn?: string; diagnostics: Diagnostic[] } {
  const { board, diagnostics } = convertBoard(pcbText, options);
  return board ? { dsn: board.dsn, diagnostics } : { diagnostics };
}

/** Converts a `.kicad_pcb` to Specctra DSN text. Throws `KicadPcbError` with the diagnostics if it cannot. */
export function kicadPcbToDsn(pcbText: string, options?: KicadConvertOptions): string {
  const { dsn, diagnostics } = convertKicadPcb(pcbText, options);
  if (dsn === undefined) throw new KicadPcbError(diagnostics);
  return dsn;
}

/**
 * The DSN document of a board of 1 to 4 copper layers: what `loadBoard` must read as the board that KiCad's own DSN
 * export describes, except that holes keep their drill size (see `KICAD_DEFAULT_RULES`), zones map as `zoneAreas`
 * says, and keepouts hold tracks the net class's clearance away from copper graphics and texts, and a pad's own
 * clearance away from a pad without a net, as `copperKeepouts` and `padKeepouts` say. Never throws; `document` is
 * absent iff an error diagnostic is present. Every construct that it cannot export is an error.
 */
export function exportKicadPcb(pcb: KicadPcb, project?: KicadPro): { document?: DsnDocument; diagnostics: Diagnostic[] } {
  try {
    return new Exporter(pcb, project).run();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { diagnostics: [{ severity: 'error', code: 'kicad-number-out-of-bounds', message: error.message, path: 'kicad_pcb' }] };
  }
}

/** The name of a copper layer in the DSN: its user name, `Front` of `(0 "F.Cu" signal "Front")`, as KiCad writes it. */
export const dsnLayerName = ({ name, userName }: KicadCopperLayer): string => userName ?? name;

/** A pad that is exported as a pin, with its name: the pad number, made unique in the footprint as `<number>@<k>`. */
export interface ExportedPin {
  readonly pad: KicadPad;
  readonly name: string;
  readonly shapes: readonly PadCopper[];
  readonly curved: boolean;
}

/** How the pads of a footprint are exported: as pins, as holes, as both (an unplated pad with copper), or not at all. */
export function footprintPads(footprint: KicadFootprint): {
  pins: ExportedPin[];
  holes: { pad: KicadPad; circles: readonly PadHole[] }[];
  unsupported: { pad: KicadPad; reason: string }[];
} {
  const pins: ExportedPin[] = [];
  const holes: { pad: KicadPad; circles: readonly PadHole[] }[] = [];
  const unsupported: { pad: KicadPad; reason: string }[] = [];
  const names = new Set<string>();
  for (const pad of footprint.pads) {
    const exported = exportPad(pad);
    if (exported.kind === 'hole') holes.push({ pad, circles: exported.circles });
    else if (exported.kind === 'unsupported') unsupported.push({ pad, reason: exported.reason });
    else if (exported.kind === 'copper') {
      let name = pad.number;
      for (let k = 1; names.has(name); k++) name = `${pad.number}@${k}`;
      names.add(name);
      pins.push({ pad, name, shapes: exported.shapes, curved: exported.curved });
      if (exported.holes.length > 0) holes.push({ pad, circles: exported.holes });
    }
  }
  return { pins, holes, unsupported };
}

// Exact decimal arithmetic on the numbers as written, so that positions are moved, never rounded.

/** The value `digits` × 10^-`scale`. */
interface Decimal {
  readonly digits: bigint;
  readonly scale: number;
}

const DECIMAL_TEXT = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/;

function decimal(text: Dec): Decimal {
  const match = DECIMAL_TEXT.exec(text);
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match ?? [];
  if (match === null || whole + fraction === '') throw new RangeError(`malformed decimal number "${text}"`);
  const digits = BigInt(whole + fraction);
  return { digits: sign === '-' ? -digits : digits, scale: fraction.length - Number(exponent) };
}

/** The two values at one scale. */
function aligned(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale, 0);
  return [a.digits * 10n ** BigInt(scale - a.scale), b.digits * 10n ** BigInt(scale - b.scale), scale];
}

const minus = (a: Decimal, b: Decimal): Decimal => {
  const [x, y, scale] = aligned(a, b);
  return { digits: x - y, scale };
};

/** The angle in [0, 360). */
function normalAngle(angle: Decimal): Decimal {
  const [digits, full, scale] = aligned(angle, { digits: 360n, scale: 0 });
  const rest = digits % full;
  return { digits: rest < 0n ? rest + full : rest, scale };
}

/** The shortest plain decimal text of the value, without an exponent. */
function decimalText({ digits, scale }: Decimal): Dec {
  if (scale <= 0) return String(digits * 10n ** BigInt(-scale));
  const magnitude = (digits < 0n ? -digits : digits).toString().padStart(scale + 1, '0');
  const point = magnitude.length - scale;
  const fraction = magnitude.slice(point).replace(/0+$/, '');
  const text = fraction === '' ? magnitude.slice(0, point) : `${magnitude.slice(0, point)}.${fraction}`;
  return digits < 0n && /[1-9]/.test(text) ? `-${text}` : text;
}

/** Millimetres as written to µm, by moving the decimal point; negated if `negate`. */
function um(text: Dec, negate = false): Dec {
  const { digits, scale } = decimal(text);
  return decimalText({ digits: negate ? -digits : digits, scale: scale - 3 });
}

/** A length in units, which may be fractional, as µm. */
function unitsText(units: number): Dec {
  if (Number.isInteger(units)) return decimalText({ digits: BigInt(units), scale: 1 });
  const text = (units / 10).toFixed(4).replace(/\.?0+$/, '');
  return text === '-0' ? '0' : text;
}

const toUnits = (text: Dec): number => decimalToUnits(text, UNITS_PER_MM);

/** One export: its diagnostics and the names it has given out. */
class Exporter {
  readonly diagnostics: Diagnostic[] = [];
  /** The copper layers by their names in the file, which the items of the board refer to. */
  readonly layers: readonly string[];
  /** The DSN name of each copper layer, by its name in the file. */
  readonly dsnNames: ReadonlyMap<string, string>;
  readonly padstacks = new Map<string, DsnDocument['library']['padstacks'][number]>();
  readonly padstackIds = new Map<string, string>();
  readonly images = new Map<string, DsnDocument['library']['images'][number]>();
  readonly imageIds = new Map<string, string>();
  readonly zones: readonly ZoneArea[];
  readonly defaults: ResolvedClass;

  constructor(readonly pcb: KicadPcb, readonly project?: KicadPro) {
    this.defaults = resolveNetClass(project, undefined, CLASS);
    this.layers = pcb.copperLayers.map(({ name }) => name);
    this.dsnNames = new Map(pcb.copperLayers.map((layer) => [layer.name, dsnLayerName(layer)]));
    const { areas, diagnostics } = zoneAreas(pcb);
    this.zones = areas;
    this.diagnostics.push(...diagnostics);
  }

  error(code: string, path: string, message: string): void {
    this.diagnostics.push({ severity: 'error', code, message, path });
  }

  /** A name that the DSN must hold, which cannot have a quote or a line break. */
  writable(name: string, what: string, path: string): void {
    if (UNWRITABLE.test(name)) this.error('kicad-name-unwritable', path, `the ${what} ${JSON.stringify(name)} cannot be written to a DSN file`);
  }

  /** The DSN name of a layer of the file; another name, such as `signal`, as it is. */
  dsnLayer(name: string): string {
    return this.dsnNames.get(name) ?? name;
  }

  hasErrors(): boolean {
    return this.diagnostics.some(({ severity }) => severity === 'error');
  }

  run(): { document?: DsnDocument; diagnostics: Diagnostic[] } {
    this.checkBoard();
    const outline = boardOutline(this.pcb);
    this.diagnostics.push(...outline.diagnostics);
    const footprints = this.pcb.footprints.map((footprint) => this.footprint(footprint));
    const clearance = umToUnits(this.defaults.clearance);
    const keepouts = [copperKeepouts(this.pcb, clearance), ...this.pcb.footprints.map((footprint) => padKeepouts(footprint, this.layers, clearance))].flatMap(
      ({ keepouts: areas, diagnostics }) => {
        this.diagnostics.push(...diagnostics);
        return areas;
      },
    );
    if (this.hasErrors()) return { diagnostics: this.diagnostics };

    const viaOf = (size: Dec, drill: Dec): string => viaPadstackName(this.layers.length, toUnits(size), toUnits(drill));
    const point = ({ x, y }: KicadXY): DsnXY => ({ x: um(x), y: um(y, true) });
    const wires = this.pcb.segments.map(({ start, end, width, layer }) => ({
      shape: { kind: 'path', layer: this.dsnLayer(layer), width: um(width), points: [point(start), point(end)] } satisfies DsnShape,
      type: 'route',
    }));
    const viaItems = this.pcb.vias.map(({ at, size, drill }) => ({ padstack: viaOf(size, drill), at: point(at), type: 'route' }));
    const padNets = new Map(footprints.flatMap(({ ref, pins }) => pins.map(({ name, net }) => [`${ref}\u0000${name}`, net] as const)));

    const document = (wireNets: readonly (string | undefined)[], viaNets: readonly (string | undefined)[]): DsnDocument => {
      const withNet = <T extends object>(item: T, net: string | undefined): T => (net === undefined ? item : { ...item, net });
      const wiring = {
        wires: wires.map((wire, index) => withNet(wire, wireNets[index])),
        vias: viaItems.map((via, index) => withNet(via, viaNets[index])),
      };
      return this.document(outline, footprints, wiring, keepouts);
    };

    // The board as tagged gives the copper of every pad and track, from which the tracks take their nets.
    const tagged = document(
      this.pcb.segments.map(({ net }) => net),
      this.pcb.vias.map(({ net }) => net),
    );
    if (this.hasErrors()) return { diagnostics: this.diagnostics };
    const built = buildBoard(tagged);
    if (built.board === undefined) return { diagnostics: [...this.diagnostics, ...built.diagnostics.filter(({ severity }) => severity === 'error')] };
    const { board } = built;
    const nets = trackNets(board, (pad) => {
      const { ref, pin } = board.pads[pad] ?? { ref: '', pin: '' };
      return padNets.get(`${ref}\u0000${pin}`);
    });
    if (nets.changed > 0) {
      this.diagnostics.push({
        severity: 'warning',
        code: 'kicad-track-net-from-pad',
        message: `${nets.changed} tracks and vias take the net of the pads they touch, as KiCad gives it on load`,
        path: 'kicad_pcb/segment',
      });
    }
    const result = nets.changed === 0 ? tagged : document(nets.wires, nets.vias);
    return this.hasErrors() ? { diagnostics: this.diagnostics } : { document: result, diagnostics: this.diagnostics };
  }

  /** Reports what the board has that the export cannot hold. */
  checkBoard(): void {
    const { pcb } = this;
    if (this.layers.length === 0 || this.layers.length > 4) {
      this.error('kicad-layers-unsupported', 'kicad_pcb/layers', `the board has ${this.layers.length} copper layers: only 1 to 4 can be exported`);
    }
    const dsnNames = [...this.dsnNames.values()];
    for (const name of dsnNames) this.writable(name, 'layer name', 'kicad_pcb/layers');
    if (new Set(dsnNames).size < dsnNames.length) {
      this.error('kicad-layer-duplicate', 'kicad_pcb/layers', `two copper layers have one name in ${dsnNames.map((name) => JSON.stringify(name)).join(', ')}`);
    }
    for (const arc of pcb.arcs) {
      this.error('kicad-arc-track-unsupported', 'kicad_pcb/arc', `the arc track on ${arc.layer} at (${arc.start.x}, ${arc.start.y}) mm cannot be exported`);
    }
    const through = [this.layers[0], this.layers.at(-1)];
    for (const via of pcb.vias) {
      const isThrough = via.type === undefined && via.layers.length === 2 && through.every((layer) => via.layers.includes(layer ?? ''));
      if (!isThrough) this.error('kicad-via-unsupported', 'kicad_pcb/via', `the via at (${via.at.x}, ${via.at.y}) mm is not a through via`);
    }
    for (const segment of pcb.segments) {
      if (!this.layers.includes(segment.layer)) {
        this.error('kicad-layers-unsupported', 'kicad_pcb/segment', `the track at (${segment.start.x}, ${segment.start.y}) mm is on "${segment.layer}", which is not a copper layer`);
      }
    }
    const refs = new Set<string>();
    for (const { ref } of pcb.footprints) {
      if (refs.has(ref)) this.error('kicad-duplicate-reference', 'kicad_pcb/footprint', `the reference "${ref}" is on more than one footprint`);
      refs.add(ref);
      this.writable(ref, 'reference', 'kicad_pcb/footprint');
    }
    const used = new Set([...pcb.segments, ...pcb.vias, ...this.zones].flatMap(({ net }) => net ?? []));
    for (const { pads } of pcb.footprints) for (const { net } of pads) if (net !== undefined) used.add(net);
    for (const net of used) this.writable(net, 'net name', 'kicad_pcb/net');
  }

  /** The image and placement of a footprint, and the net of each of its pins. */
  footprint(footprint: KicadFootprint): { ref: string; image: string; place: DsnDocument['placement'][number]['places'][number]; pins: { name: string; net: string | undefined }[] } {
    const { ref, at, side, name } = footprint;
    const { pins, holes, unsupported } = footprintPads(footprint);
    for (const { pad, reason } of unsupported) {
      this.error('kicad-pad-unsupported', 'kicad_pcb/footprint/pad', `pad "${pad.number}" of "${ref}" is ${reason}`);
    }
    this.writable(name, 'footprint name', 'kicad_pcb/footprint');
    for (const pin of pins) this.writable(pin.name, 'pad number', 'kicad_pcb/footprint/pad');

    const angle = decimal(at.angle ?? '0');
    // On the back, the image is mirrored in x and turned by another 180°, so that its y is the file's y.
    const front = side === 'front';
    const padRotation = (pad: KicadPad): Decimal => {
      const local = minus(decimal(pad.at.angle ?? '0'), angle);
      return normalAngle(front ? local : { digits: -local.digits, scale: local.scale });
    };
    const imageLayer = (layer: string): string => this.dsnLayer(front ? layer : (this.layers[this.layers.length - 1 - this.layers.indexOf(layer)] ?? layer));
    const imagePoint = ({ x, y }: FinePoint): DsnXY => ({ x: unitsText(x), y: unitsText(front ? -y : y) });

    const dsnPins = pins.map(({ pad, name: pinName, shapes }): DsnPin => {
      const rotation = padRotation(pad);
      const padstack = this.padstack(
        pad.copper.flatMap((layer) => shapes.map((shape) => padShape(shape, imageLayer(layer), imagePoint))),
      );
      return {
        padstack,
        ...(rotation.digits === 0n ? {} : { rotation: decimalText(rotation) }),
        name: pinName,
        x: um(pad.at.x),
        y: um(pad.at.y, front),
      };
    });
    const keepouts = holes.flatMap(({ pad, circles }) => {
      const { cos, sin } = rotationFromDecimalDegrees(decimalText(padRotation(pad)));
      const fine = (text: Dec): number => decimalToFine(text, UNITS_PER_MM);
      const at = { x: fine(pad.at.x), y: front ? -fine(pad.at.y) : fine(pad.at.y) };
      return circles.flatMap(({ center, diameter }): DsnArea[] => {
        const offset = { x: center.x, y: front ? -center.y : center.y };
        const where = { x: unitsText(at.x + cos * offset.x - sin * offset.y), y: unitsText(at.y + sin * offset.x + cos * offset.y) };
        return this.layers.map((layer) => ({ id: '', shape: { kind: 'circle', layer: this.dsnLayer(layer), diameter: unitsText(diameter), center: where }, windows: [] }));
      });
    });

    const image = this.image(name, { id: '', outlines: [], pins: dsnPins, keepouts });
    const rotation = front ? angle : minus(angle, { digits: -180n, scale: 0 });
    return {
      ref,
      image,
      place: { ref, x: um(at.x), y: um(at.y, true), side, rotation: decimalText(normalAngle(rotation)) },
      pins: pins.map(({ pad, name: pinName }) => ({ name: pinName, net: pad.type === 'np_thru_hole' ? undefined : pad.net })),
    };
  }

  /** The id of the padstack with these shapes, which is added if it is new. */
  padstack(shapes: readonly DsnShape[]): string {
    const key = JSON.stringify(shapes);
    const known = this.padstackIds.get(key);
    if (known !== undefined) return known;
    const id = `Pad_${this.padstackIds.size + 1}`;
    this.padstackIds.set(key, id);
    this.padstacks.set(id, { id, shapes, attach: 'off' });
    return id;
  }

  /** The id of an image with this content: the footprint name, with `::<k>` if another image has it. */
  image(name: string, content: DsnDocument['library']['images'][number]): string {
    const key = JSON.stringify([content.pins, content.keepouts]);
    const known = this.imageIds.get(key);
    if (known !== undefined) return known;
    let id = name;
    for (let k = 1; this.images.has(id); k++) id = `${name}::${k}`;
    this.imageIds.set(key, id);
    this.images.set(id, { ...content, id });
    return id;
  }

  /** Group nets only after accounting for the net names on tracks and zones. */
  netClasses(nets: readonly string[]): ClassGroup[] {
    const groups = new Map<string, ClassGroup>();
    if (!nets.length) groups.set(this.defaults.name, { ...this.defaults, nets: [] });
    for (const net of nets) {
      const resolved = this.project ? resolveNetClass(this.project, net, CLASS) : this.defaults;
      const group = groups.get(resolved.name);
      if (group) {
        // A literal class name can coincide with a comma-joined composite or kicad_default.
        if (group.width !== resolved.width || group.clearance !== resolved.clearance || this.classVia(group) !== this.classVia(resolved)) {
          this.error('kicad-pro-class-conflict', 'net_settings/classes', `different rules resolve to the same DSN class "${resolved.name}"`);
        }
        group.nets.push(net);
      } else {
        this.writable(resolved.name, 'net class', 'net_settings/classes');
        groups.set(resolved.name, { ...resolved, nets: [net] });
      }
    }
    return [...groups.values()].sort(({ name: a }, { name: b }) => {
      if (a === b) return 0;
      if (a === this.defaults.name) return -1;
      if (b === this.defaults.name) return 1;
      return a < b ? -1 : 1;
    });
  }

  classVia({ viaDiameter, viaDrill }: ResolvedClass): string {
    return viaPadstackName(this.layers.length, umToUnits(viaDiameter), umToUnits(viaDrill));
  }

  /** Structure default first, then used classes and finally existing board vias. */
  viaPadstacks(classes: readonly ResolvedClass[]): DsnDocument['library']['padstacks'] {
    const byName = new Map<string, number>();
    for (const entry of [this.defaults, ...classes]) {
      const id = this.classVia(entry);
      if (byName.has(id)) continue;
      if (entry.viaDrill >= entry.viaDiameter) {
        this.error('kicad-pro-via-invalid', 'net_settings/classes', `class "${entry.name}": the resolved via drill must be below its diameter`);
      }
      byName.set(id, umToUnits(entry.viaDiameter));
    }
    for (const { size, drill } of this.pcb.vias) byName.set(viaPadstackName(this.layers.length, toUnits(size), toUnits(drill)), toUnits(size));
    return [...byName].map(([id, diameter]) => ({
      id,
      shapes: this.layers.map((layer): DsnShape => ({ kind: 'circle', layer: this.dsnLayer(layer), diameter: unitsText(diameter) })),
      attach: 'off',
    }));
  }

  document(
    outline: ReturnType<typeof boardOutline>,
    footprints: readonly ReturnType<Exporter['footprint']>[],
    wiring: DsnDocument['wiring'],
    keepouts: readonly CopperKeepout[],
  ): DsnDocument {
    const ringPoints = (ring: readonly { x: number; y: number }[]): DsnXY[] => ring.map(({ x, y }) => ({ x: unitsText(x), y: unitsText(y) }));
    // An outline and its holes as windows.
    const area = (layer: string, [outer = [], ...holes]: readonly (readonly { x: number; y: number }[])[]): DsnArea => {
      const polygon = (ring: readonly { x: number; y: number }[]): DsnShape => ({ kind: 'polygon', layer: this.dsnLayer(layer), width: '0', points: ringPoints(ring) });
      return { id: '', shape: polygon(outer), windows: holes.map(polygon) };
    };
    const placement = new Map<string, DsnDocument['placement'][number]['places'][number][]>();
    for (const { image, place } of footprints) placement.set(image, [...(placement.get(image) ?? []), place]);

    const pinsOfNet = new Map<string, DsnPinRef[]>();
    for (const { ref, pins } of footprints) {
      for (const { name, net } of pins) if (net !== undefined) pinsOfNet.set(net, [...(pinsOfNet.get(net) ?? []), pinRef(ref, name)]);
    }
    const copperNets = [...wiring.wires, ...wiring.vias, ...this.zones].flatMap(({ net }) => net ?? []);
    const nets = [...new Set([...pinsOfNet.keys(), ...copperNets])].sort();
    const classes = this.netClasses(nets);
    const { width, clearance } = this.defaults;

    return {
      id: 'board',
      parser: {},
      resolution: { unit: 'um', value: '10' },
      unit: 'um',
      structure: {
        layers: this.pcb.copperLayers.map((layer, index) => ({
          name: dsnLayerName(layer),
          type: layer.type === 'power' || layer.type === 'jumper' ? layer.type : 'signal',
          index: String(index),
        })),
        boundary: outline.rings.map((ring): DsnShape => {
          const points = ringPoints(ring);
          return { kind: 'path', layer: 'pcb', width: '0', points: [...points, ...points.slice(0, 1)] };
        }),
        planes: this.zones.flatMap(({ kind, net, layer, rings }) => (kind === 'plane' && net !== undefined ? [{ ...area(layer, rings), net }] : [])),
        keepouts: [
          ...outline.cutouts.map((cutout) => area('signal', [cutout])),
          ...this.zones.flatMap(({ kind, layer, rings }) => (kind === 'keepout' ? [area(layer, rings)] : [])),
          ...keepouts.map(({ layer, rings }) => area(layer, rings)),
        ],
        viaKeepouts: this.zones.flatMap(({ kind, layer, rings }) => (kind === 'via_keepout' ? [area(layer, rings)] : [])),
        vias: [this.classVia(this.defaults)],
        rule: { width: String(width), clearances: [{ value: String(clearance) }, { value: String(clearance / 4), type: 'smd_smd' }] },
      },
      placement: [...placement].map(([image, places]) => ({ image, places })),
      library: { images: [...this.images.values()], padstacks: [...this.padstacks.values(), ...this.viaPadstacks(classes)] },
      network: {
        nets: nets.map((name) => ({ name, pins: pinsOfNet.get(name) ?? [] })),
        classes: classes.map((group) => ({
          name: group.name, nets: group.nets, useVia: [this.classVia(group)],
          rule: { width: String(group.width), clearances: [{ value: String(group.clearance) }] },
        })),
      },
      wiring,
      unknownKeywords: [],
    };
  }
}

/** The shape of a padstack on an image layer. */
function padShape(shape: PadCopper, layer: string, point: (p: FinePoint) => DsnXY): DsnShape {
  switch (shape.kind) {
    case 'circle': {
      const center = point(shape.center);
      return { kind: 'circle', layer, diameter: unitsText(shape.diameter), ...(center.x === '0' && center.y === '0' ? {} : { center }) };
    }
    case 'capsule':
      return { kind: 'path', layer, width: unitsText(shape.width), points: [point(shape.a), point(shape.b)] };
    case 'polygon':
      return { kind: 'polygon', layer, width: '0', points: shape.points.map(point) };
  }
}

/** `<ref>-<pin>`, with both parts quoted if either has a `-` of its own, so that the `-` outside quotes splits it. */
function pinRef(ref: string, pin: string): DsnPinRef {
  const text = `${ref}-${pin}`;
  if (!ref.includes('-') && !pin.includes('-')) return { text, segments: [{ text, quoted: false }] };
  return { text, segments: [{ text: ref, quoted: true }, { text: '-', quoted: false }, { text: pin, quoted: true }] };
}
