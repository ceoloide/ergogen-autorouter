import type { Diagnostic } from '../dsn/diagnostics.js';
import type { Dec, DsnArea, DsnDocument, DsnRule, DsnShape, DsnXY } from '../dsn/document.js';
import { contains } from '../geom/distance.js';
import type { Point } from '../geom/point.js';
import { type Ring, type Shape, capsule, circle, region } from '../geom/shapes.js';
import { type FinePoint, type Placement, mirrorLayerIndex, placeImagePoint } from '../geom/transform.js';
import { type Rotation, rotationFromDecimalDegrees } from '../geom/trig.js';
import { MAX_COORD, decimalToFine, decimalToUnits } from '../geom/units.js';
import type { Board, Component, Cutout, Hole, Layer, LayerId, Net, NetClass, NetId, Pad, PadCopper, Plane, RuleArea, ViaPadstack, Wiring } from './board.js';
import { normaliseBoard } from './normalise.js';
import { resolvePinRef } from './pin-refs.js';
import { UNITS_PER_UM, findUnsupported, layerType, regionCorners, viaPadstackNames, viaSpan } from './unsupported.js';

/** Thrown by the functions that cannot return diagnostics. `buildBoard` returns them instead. */
export class UnsupportedBoardError extends Error {
  override readonly name = 'UnsupportedBoardError';
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[]) {
    super(diagnostics.find(isError)?.message ?? 'unsupported board');
    this.diagnostics = diagnostics;
  }
}

const isError = ({ severity }: Diagnostic): boolean => severity === 'error';

/** Builds the normalised board that a DSN describes. Never throws; `board` is absent iff an error diagnostic is present. */
export function buildBoard(document: DsnDocument): { board?: Board; diagnostics: Diagnostic[] } {
  const unsupported = findUnsupported(document);
  if (unsupported.some(isError)) return { diagnostics: unsupported };
  const log = new Log();
  const raw = assemble(document, log);
  const diagnostics = [...unsupported, ...log.diagnostics];
  if (diagnostics.some(isError)) return { diagnostics };
  const normalised = normaliseBoard(raw);
  return { board: normalised.board, diagnostics: [...diagnostics, ...normalised.diagnostics] };
}

/**
 * Collects diagnostics and converts numbers. Like the DSN parser, it reads a bad value as a placeholder
 * after it has logged the error: the board is then discarded, so callers need no check of their own.
 */
class Log {
  readonly diagnostics: Diagnostic[] = [];

  error(code: string, path: string, message: string): void {
    this.diagnostics.push({ severity: 'error', code, message, path });
  }

  warning(code: string, path: string, message: string): void {
    this.diagnostics.push({ severity: 'warning', code, message, path });
  }

  /** Maps each name to its item. */
  index<T>(items: readonly T[], nameOf: (item: T) => string, what: string, path: string): Map<string, T> {
    const byName = new Map<string, T>();
    for (const item of items) {
      const name = nameOf(item);
      if (byName.has(name)) this.error(`duplicate-${what}`, path, `${what} "${name}" is defined twice`);
      byName.set(name, item);
    }
    return byName;
  }

  units(text: Dec, path: string): number {
    return this.convert(() => decimalToUnits(text, UNITS_PER_UM), 0, path);
  }

  /** A width, diameter or clearance in units. */
  length(text: Dec, path: string): number {
    const units = this.units(text, path);
    if (units < 0) this.error('negative-length', path, `"${text}" must not be negative`);
    return units;
  }

  point({ x, y }: DsnXY, path: string): Point {
    return { x: this.units(x, path), y: this.units(y, path) };
  }

  finePoint({ x, y }: DsnXY, path: string): FinePoint {
    const fine = (text: Dec): number => this.convert(() => decimalToFine(text, UNITS_PER_UM), 0, path);
    return { x: fine(x), y: fine(y) };
  }

  rotation(text: Dec, path: string): Rotation {
    return this.convert(() => rotationFromDecimalDegrees(text), { cos: 1, sin: 0 }, path);
  }

  /** `placeImagePoint`, whose result can be out of bounds although its arguments are not. */
  placed(point: FinePoint, pin: PinPosition, placement: Placement, path: string): Point {
    const world = placeImagePoint(point, pin.rotation, pin.at, placement);
    if (Math.abs(world.x) >= MAX_COORD || Math.abs(world.y) >= MAX_COORD) {
      this.error('number-out-of-bounds', path, `the placed point (${world.x}, ${world.y}) is out of bounds: its coordinates must be below ${MAX_COORD} units`);
    }
    return world;
  }

  private convert<T>(conversion: () => T, placeholder: T, path: string): T {
    try {
      return conversion();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.error('number-out-of-bounds', path, error.message);
      return placeholder;
    }
  }
}

/** Unwraps what the table of unsupported constructs guarantees, so that a gap in it cannot pass unnoticed. */
function supported<T>(value: T | null): T {
  if (value === null) throw new Error('internal error: an unsupported construct was not reported');
  return value;
}

interface PinPosition {
  readonly at: FinePoint;
  readonly rotation: Rotation;
}

/** A shape in padstack space: a spine with a radius, or a ring. */
type PadOutline = { readonly a: FinePoint; readonly b: FinePoint; readonly radius: number } | { readonly ring: readonly FinePoint[] };

/** Padstack copper on one layer, and where a wire may end in it if not anywhere (`PadCopper.landing`). */
type PadShape = { readonly layer: LayerId; readonly landing?: PadOutline } & PadOutline;

/** The name that KiCad gives the padstack of a custom pad, with the size of its anchor in µm: `Cust[T]Pad_700x1500_…`. */
const CUSTOM_PAD = /^Cust\[[^\]]*\]Pad_(\d{1,6}(?:\.\d{1,6})?)x(\d{1,6}(?:\.\d{1,6})?)_/;

/** The shape of an outline, whose points `place` puts where they belong. */
const shapeOf = (outline: PadOutline, place: (point: FinePoint) => Point): Shape =>
  'ring' in outline ? region([{ points: outline.ring.map(place) }]) : capsule(place(outline.a), place(outline.b), outline.radius);

/**
 * The anchor of a custom pad with this copper, centred on the pin, or null for any other padstack, or one without a size.
 * It is a circle if it is as wide as it is high, and else a rectangle, unless a corner of that lies outside the copper.
 * Then the size is that of a round anchor, whose height and width differ, and the anchor is the circle that fits in both.
 */
function customPadAnchor(padstack: string, copper: readonly PadOutline[], log: Log, path: string): PadOutline | null {
  const match = CUSTOM_PAD.exec(padstack);
  if (match === null) return null;
  const [, width = '0', height = '0'] = match;
  const [w, h] = [log.length(width, path), log.length(height, path)];
  if (!(w > 0 && h > 0)) return null;
  const center = { x: 0, y: 0 };
  const round = { a: center, b: center, radius: Math.min(w, h) / 2 };
  if (w === h) return round;
  const { x, y } = log.finePoint({ x: width, y: height }, path);
  const ring = [{ x: -x / 2, y: -y / 2 }, { x: x / 2, y: -y / 2 }, { x: x / 2, y: y / 2 }, { x: -x / 2, y: y / 2 }];
  const shapes = copper.map((outline) => shapeOf(outline, (p) => p));
  return shapes.every((shape) => ring.every((corner) => contains(shape, corner))) ? { ring } : round;
}

interface ImagePin extends PinPosition {
  readonly name: string;
  readonly copper: readonly PadShape[];
}

/** A keepout, via_keepout or wire_keepout of an image that is not the circle of a hole. */
interface ImageArea {
  /** The image layer whose copper it restricts; null for a keepout on `signal`, which is an opening in the board. */
  readonly layer: LayerId | null;
  readonly blocks: RuleArea['blocks'];
  /** A circle, or rings: the outline, then its windows. */
  readonly outline: { readonly at: FinePoint; readonly radius: number } | { readonly rings: readonly (readonly FinePoint[])[] };
}

interface Image {
  readonly pins: readonly ImagePin[];
  readonly holes: readonly { readonly at: FinePoint; readonly radius: number }[];
  readonly areas: readonly ImageArea[];
}

type Padstacks = ReadonlyMap<string, DsnDocument['library']['padstacks'][number]>;

/** Looks up layers by name. */
type LayerOf = (name: string, path: string) => LayerId;

function assemble(document: DsnDocument, log: Log): Board {
  const { structure, network, parser } = document;

  const layers = buildLayers(structure);
  const layersByName = log.index(layers, ({ name }) => name, 'layer', 'pcb/structure/layer');
  const layerOf: LayerOf = (name, path) => {
    const layer = layersByName.get(name);
    if (layer === undefined) log.error('unknown-layer', path, `there is no layer "${name}"`);
    return layer?.id ?? 0;
  };
  const padstacks = log.index(document.library.padstacks, ({ id }) => id, 'padstack', 'pcb/library/padstack');
  const vias = buildVias(document, padstacks, log);
  const viaIds = new Map(vias.map(({ name }, id) => [name, id]));

  // Nets are declared by `net`. Copper may name others, which then have no pads.
  const netIds = new Map<string, NetId>();
  const netOf = (name: string): NetId => {
    const id = netIds.get(name) ?? netIds.size;
    netIds.set(name, id);
    return id;
  };
  for (const { name } of network.nets) {
    if (netIds.has(name)) log.warning('duplicate-net-merged', 'pcb/network/net', `net "${name}" is declared twice: its pins are merged`);
    netOf(name);
  }
  const areaShape = ({ shape, windows }: DsnArea, path: string): Shape => region([shape, ...windows].map((ring) => readRing(ring, path, log)));
  const planes = structure.planes.map((plane): Plane => {
    const path = 'pcb/structure/plane';
    return { net: netOf(plane.net), layer: layerOf(plane.shape.layer, path), shape: areaShape(plane, path) };
  });
  const wiring = buildWiring(document.wiring, { layerOf, netOf, viaIds }, log);

  const defaults = buildDefaults(structure.rule, log);
  const { classes, classIds } = buildClasses(document, [...netIds.keys()], defaults, viaIds, log);

  const images = buildImages(document, padstacks, layerOf, log);
  const { components, unconnectedPads, padIds, holes, ...imageAreas } = placeComponents(document, images, layers.length, log);
  const { padNets, netPads } = connectPads(network, padIds, netOf, log);

  // A keepout on `signal` is an opening in the board; on a layer of the board it only forbids copper. A wire_keepout forbids
  // vias too: a rule area has no kind for wires alone.
  const isCutout = ({ shape }: DsnArea): boolean => shape.layer === 'signal';
  const cutouts = [
    ...structure.keepouts.filter(isCutout).map((area): Cutout => ({ shape: areaShape(area, 'pcb/structure/keepout'), exemptNet: null })),
    ...imageAreas.cutouts,
  ];
  const ruleArea = (blocks: RuleArea['blocks'], path: string) => (area: DsnArea): RuleArea => ({
    layer: layerOf(area.shape.layer, path),
    shape: areaShape(area, path),
    blocks,
    enforced: true,
  });

  return {
    id: document.id,
    host: {
      ...(parser.hostCad === undefined ? {} : { cad: parser.hostCad }),
      ...(parser.hostVersion === undefined ? {} : { version: parser.hostVersion }),
    },
    layers,
    nets: [...netIds].map(([name, id]): Net => ({ id, name, classId: classIds[id] ?? 0, pads: netPads.get(id) ?? [] })),
    classes,
    vias,
    defaults,
    components,
    pads: unconnectedPads.map((pad) => ({ ...pad, net: padNets.get(pad.id) ?? null })),
    outline:
      structure.boundary.length === 0
        ? null
        : { shape: region(structure.boundary.map((ring) => readRing(ring, 'pcb/structure/boundary', log)), true), enforced: true },
    cutouts,
    holes,
    ruleAreas: [
      ...structure.keepouts.filter((area) => !isCutout(area)).map(ruleArea('wires-and-vias', 'pcb/structure/keepout')),
      ...structure.viaKeepouts.map(ruleArea('vias', 'pcb/structure/via_keepout')),
      ...(structure.wireKeepouts ?? []).map(ruleArea('wires-and-vias', 'pcb/structure/wire_keepout')),
      ...imageAreas.ruleAreas,
    ],
    planes,
    wiring,
  };
}

function buildLayers({ layers, planes }: DsnDocument['structure']): Layer[] {
  const withPlane = new Set(planes.map(({ shape }) => shape.layer));
  return layers.map(({ name, type }, id) => ({
    id,
    name,
    type: supported(layerType(type)),
    routable: !(type === 'power' && withPlane.has(name)),
  }));
}

function buildVias(document: DsnDocument, padstacks: Padstacks, log: Log): ViaPadstack[] {
  return viaPadstackNames(document).map((name) => {
    const padstack = padstacks.get(name);
    if (padstack !== undefined) return { name, ...supported(viaSpan(padstack, document.structure.layers)) };
    log.error('unknown-padstack', 'pcb/library/padstack', `via padstack "${name}" is not in the library`);
    return { name, diameter: 0, layers: [] };
  });
}

function readRing(shape: DsnShape, path: string, log: Log): Ring {
  return { points: supported(regionCorners(shape)).map((corner) => log.point(corner, path)) };
}

function buildWiring(
  { wires, vias }: DsnDocument['wiring'],
  { layerOf, netOf, viaIds }: { layerOf: LayerOf; netOf: (name: string) => NetId; viaIds: ReadonlyMap<string, number> },
  log: Log,
): Wiring {
  return {
    wires: wires.map(({ shape, net }) => {
      const path = 'pcb/wiring/wire';
      const line = supported(shape.kind === 'path' ? shape : null);
      return {
        net: net === undefined ? null : netOf(net),
        layer: layerOf(line.layer, path),
        width: log.length(line.width, path),
        points: line.points.map((point) => log.point(point, path)),
        origin: 'input',
      };
    }),
    vias: vias.map(({ padstack, at, net }) => ({
      net: net === undefined ? null : netOf(net),
      at: log.point(at, 'pcb/wiring/via'),
      via: viaIds.get(padstack) ?? 0,
      origin: 'input',
    })),
  };
}

const untyped = (rule: DsnRule): Dec | undefined => rule.clearances.find(({ type }) => type === undefined)?.value;

function buildDefaults(rule: DsnRule, log: Log): Board['defaults'] {
  const path = 'pcb/structure/rule';
  const clearance = untyped(rule);
  const smdSmd = rule.clearances.find(({ type }) => type === 'smd_smd')?.value;
  if (rule.width === undefined || clearance === undefined) {
    log.error('missing-default-rule', path, 'the structure must have a rule with a width and a clearance');
  }
  return {
    width: log.length(rule.width ?? '0', path),
    clearance: log.length(clearance ?? '0', path),
    smdSmdClearance: smdSmd === undefined ? null : log.length(smdSmd, path),
  };
}

/** The classes of the board, and the class of each net by net id. */
function buildClasses(
  { structure, network }: DsnDocument,
  netNames: readonly string[],
  defaults: Board['defaults'],
  viaIds: ReadonlyMap<string, number>,
  log: Log,
): { classes: NetClass[]; classIds: number[] } {
  const path = 'pcb/network/class';
  const buildClass = (name: string, useVia: readonly string[], rule: DsnRule): NetClass => {
    const vias = [...new Set((useVia.length === 0 ? structure.vias.slice(0, 1) : useVia).flatMap((via) => viaIds.get(via) ?? []))];
    const [via] = vias;
    if (via === undefined) log.error('no-via', path, `class "${name}" has no via, and neither has the structure`);
    const clearance = untyped(rule);
    return {
      name,
      width: rule.width === undefined ? defaults.width : log.length(rule.width, path),
      clearance: clearance === undefined ? defaults.clearance : log.length(clearance, path),
      via: via ?? 0,
      vias: via === undefined ? [0] : vias,
    };
  };
  const classes = network.classes.map(({ name, useVia, rule }) => buildClass(name, useVia, rule));

  const classOfNet = new Map<string, number>();
  const declared = new Set(netNames);
  network.classes.forEach(({ name, nets }, classId) => {
    for (const net of nets) {
      if (!declared.has(net)) continue;
      const first = classOfNet.get(net) ?? classId;
      if (first !== classId) log.warning('net-in-two-classes', path, `net "${net}" is already in another class than "${name}" and stays there`);
      classOfNet.set(net, first);
    }
  });

  const synthetic = classes.length;
  const classIds = netNames.map((net) => classOfNet.get(net) ?? synthetic);
  if (classIds.includes(synthetic)) classes.push(buildClass('structure-default', [], { clearances: [] }));
  return { classes, classIds };
}

function buildImages({ library }: DsnDocument, padstacks: Padstacks, layerOf: LayerOf, log: Log): Map<string, Image> {
  const origin: DsnXY = { x: '0', y: '0' };
  const copperOf = new Map(
    [...padstacks].map(([id, { shapes }]) => {
      const path = 'pcb/library/padstack/shape';
      const copper = shapes.map((shape): PadShape => {
        const layer = layerOf(shape.layer, path);
        if (shape.kind === 'circle') {
          const center = log.finePoint(shape.center ?? origin, path);
          return { layer, a: center, b: center, radius: log.length(shape.diameter, path) / 2 };
        }
        if (shape.kind === 'path') {
          const [a, b] = shape.points.map((point) => log.finePoint(point, path));
          return { layer, a: supported(a ?? null), b: supported(b ?? null), radius: log.length(shape.width, path) / 2 };
        }
        return { layer, ring: supported(regionCorners(shape)).map((corner) => log.finePoint(corner, path)) };
      });
      const landing = customPadAnchor(id, copper, log, 'pcb/library/padstack');
      return [id, landing === null ? copper : copper.map((piece) => ({ ...piece, landing }))];
    }),
  );
  const images = log.index(library.images, ({ id }) => id, 'image', 'pcb/library/image');
  return new Map(
    [...images].map(([id, { pins, keepouts, viaKeepouts = [], wireKeepouts = [] }]) => {
      const path = 'pcb/library/image/pin';
      // A keepout on `signal` is an opening, like one of the structure. A keepout circle is a hole, wherever it is.
      const area = (blocks: RuleArea['blocks'], areaPath: string, signalIsOpening = false) => ({ shape, windows }: DsnArea): ImageArea => ({
        layer: signalIsOpening && shape.layer === 'signal' ? null : layerOf(shape.layer, areaPath),
        blocks,
        outline:
          shape.kind === 'circle'
            ? { at: log.finePoint(shape.center ?? origin, areaPath), radius: log.length(shape.diameter, areaPath) / 2 }
            : { rings: [shape, ...windows].map((ring) => supported(regionCorners(ring)).map((corner) => log.finePoint(corner, areaPath))) },
      });
      log.index(pins, ({ name }) => name, 'pin', path);
      return [
        id,
        {
          pins: pins.map((pin) => {
            const copper = copperOf.get(pin.padstack);
            if (copper === undefined) log.error('unknown-padstack', path, `padstack "${pin.padstack}" of image "${id}" is not in the library`);
            return { name: pin.name, at: log.finePoint(pin, path), rotation: log.rotation(pin.rotation ?? '0', path), copper: copper ?? [] };
          }),
          holes: keepouts.flatMap(({ shape }) => {
            if (shape.kind !== 'circle') return [];
            const holePath = 'pcb/library/image/keepout';
            return [{ at: log.finePoint(shape.center ?? origin, holePath), radius: log.length(shape.diameter, holePath) / 2 }];
          }),
          areas: [
            ...keepouts.filter(({ shape }) => shape.kind !== 'circle').map(area('wires-and-vias', 'pcb/library/image/keepout', true)),
            ...viaKeepouts.map(area('vias', 'pcb/library/image/via_keepout')),
            ...wireKeepouts.map(area('wires-and-vias', 'pcb/library/image/wire_keepout')),
          ],
        },
      ];
    }),
  );
}

/** Ids of the pads by the reference of their component and then by pin name. */
type PadIds = ReadonlyMap<string, ReadonlyMap<string, number>>;

function placeComponents(
  { placement }: DsnDocument,
  images: ReadonlyMap<string, Image>,
  layerCount: number,
  log: Log,
): { components: Component[]; unconnectedPads: Omit<Pad, 'net'>[]; padIds: PadIds; holes: Hole[]; cutouts: Cutout[]; ruleAreas: RuleArea[] } {
  const path = 'pcb/placement/component/place';
  const padstackOrigin: FinePoint = { x: 0, y: 0 };
  /** Where a point of the image itself, not of a pin, is placed from. */
  const imageOrigin: PinPosition = { at: padstackOrigin, rotation: { cos: 1, sin: 0 } };
  const components: Component[] = [];
  const pads: Omit<Pad, 'net'>[] = [];
  const padIds = new Map<string, Map<string, number>>();
  // An image has one keepout circle per layer for each hole, so holes are keyed by position.
  const holes = new Map<string, { readonly at: Point; readonly radius: number }>();
  const cutouts: Cutout[] = [];
  const ruleAreas: RuleArea[] = [];

  for (const { image: imageId, places } of placement) {
    const image = images.get(imageId);
    if (image === undefined) log.error('unknown-image', 'pcb/placement/component', `image "${imageId}" is not in the library`);
    for (const place of places) {
      const { ref, side, rotation } = place;
      if (padIds.has(ref)) log.error('duplicate-component', path, `component "${ref}" is placed twice`);
      const idsOfComponent = new Map<string, number>();
      padIds.set(ref, idsOfComponent);
      components.push({ ref, image: imageId, at: log.point(place, path), side, rotation });

      const placed: Placement = { at: log.finePoint(place, path), rotation: log.rotation(rotation, path), side };
      for (const pin of image?.pins ?? []) {
        const toWorld = (point: FinePoint): Point => log.placed(point, pin, placed, path);
        const copper = pin.copper.map(({ layer, landing, ...outline }): PadCopper => ({
          layer: mirrorLayerIndex(layer, layerCount, side),
          shape: shapeOf(outline, toWorld),
          ...(landing === undefined ? {} : { landing: shapeOf(landing, toWorld) }),
        }));
        idsOfComponent.set(pin.name, pads.length);
        pads.push({
          id: pads.length,
          ref,
          pin: pin.name,
          center: toWorld(padstackOrigin),
          smd: new Set(copper.map(({ layer }) => layer)).size === 1,
          copper,
        });
      }
      const toWorld = (point: FinePoint): Point => log.placed(point, imageOrigin, placed, path);
      for (const hole of image?.holes ?? []) {
        const world = toWorld(hole.at);
        const key = `${world.x},${world.y}`;
        // Concentric circles cover what the largest one covers.
        holes.set(key, { at: world, radius: Math.max(hole.radius, holes.get(key)?.radius ?? 0) });
      }
      for (const { layer, blocks, outline } of image?.areas ?? []) {
        const shape =
          'rings' in outline ? region(outline.rings.map((ring) => ({ points: ring.map(toWorld) }))) : circle(toWorld(outline.at), outline.radius);
        if (layer === null) cutouts.push({ shape, exemptNet: null });
        else ruleAreas.push({ layer: mirrorLayerIndex(layer, layerCount, side), shape, blocks, enforced: true });
      }
    }
  }
  return {
    components,
    unconnectedPads: pads,
    padIds,
    holes: [...holes.values()].map(({ at, radius }) => ({ shape: circle(at, radius), exemptNet: null })),
    cutouts,
    ruleAreas,
  };
}

/** Assigns pads to nets through the pin references, in the order in which they are listed. */
function connectPads(
  { nets }: DsnDocument['network'],
  padIds: PadIds,
  netOf: (name: string) => NetId,
  log: Log,
): { padNets: ReadonlyMap<number, NetId>; netPads: ReadonlyMap<NetId, readonly number[]> } {
  const path = 'pcb/network/net/pins';
  const padNets = new Map<number, NetId>();
  const netPads = new Map<NetId, number[]>();
  for (const { name, pins } of nets) {
    const net = netOf(name);
    const pads = netPads.get(net) ?? [];
    netPads.set(net, pads);
    for (const pinRef of pins) {
      const pad = resolvePinRef(pinRef, (ref, pin) => padIds.get(ref)?.get(pin));
      if (pad === undefined) {
        log.error('pin-ref-unresolved', path, `"${pinRef.text}" of net "${name}" is not a pin of a placed component`);
        continue;
      }
      const known = padNets.get(pad);
      if (known === undefined) {
        padNets.set(pad, net);
        pads.push(pad);
      } else if (known !== net) {
        log.error('pin-in-two-nets', path, `"${pinRef.text}" is in net "${name}" and in another net`);
      }
    }
  }
  return { padNets, netPads };
}
