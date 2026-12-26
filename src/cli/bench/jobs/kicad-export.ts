import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeDsn } from '../../../dsn/write.js';
import { contains, pointSkeletonDistance } from '../../../geom/distance.js';
import { buildGridIndex } from '../../../geom/grid-index.js';
import { type Point, cross } from '../../../geom/point.js';
import { type BBox, type Shape, bbox } from '../../../geom/shapes.js';
import { umToUnits } from '../../../geom/units.js';
import { UNITS_PER_MM, boardTransform } from '../../../kicad/outline.js';
import { KICAD_DEFAULT_RULES, exportKicadPcb, footprintPads } from '../../../kicad/export.js';
import { parseKicadPcb } from '../../../kicad/parse.js';
import { type Board, EMPTY_WIRING, type Pad } from '../../../model/board.js';
import { loadBoard } from '../../../model/load.js';
import type { RuleOptions } from '../../../model/rules.js';
import { viaPadstackName } from '../../../model/via-name.js';
import { verifyBoard } from '../../../verify/verify.js';
import { openCorpusFile } from '../corpus.js';
import { listAt, numberAt, objectAt, stringAt } from '../json.js';
import { declaredFile } from '../route.js';
import type { BoardJob } from '../runner.js';

export interface KicadExportResult {
  /** The error diagnostics of the export, as `<code>: <message>`. The comparison ran iff there is none. */
  readonly errors: readonly string[];
  /** How often each warning of the reader and the export occurs, by code. */
  readonly warnings: Readonly<Record<string, number>>;
  /** Where our board differs from the reference beyond the tolerances. */
  readonly mismatches: readonly string[];
  /** What was compared, by kind of item. */
  readonly compared: Readonly<Record<string, number>>;
  /** Of `verifyDsn` on both sides. */
  readonly unrouted?: { readonly ours: number; readonly reference: number };
  /** Counts by kind; ours with `holeClearance` raised by the enlargement of the reference's holes. */
  readonly preExisting?: { readonly ours: Readonly<Record<string, number>>; readonly reference: Readonly<Record<string, number>> };
}

/** 1 µm, for points that are moved and not computed: wiring, centres of pins, vias and holes. */
const EXACT = 10;
/** For copper with straight edges only. A little over one unit for the float error of the distances. */
const STRAIGHT = 1.001;
/** 10 µm, for anything curved: KiCad and the export approximate a curve by different chords. */
const CURVED = 100;
/** Distance between points sampled along a boundary: 1 µm. */
const STEP = 10;
/**
 * KiCad 10 writes the radius of an unplated hole larger by the board's hole clearance (B12): that of the project file
 * if the board has one, KiCad's default otherwise.
 */
const HOLE_ENLARGEMENT = umToUnits(KICAD_DEFAULT_RULES.holeClearance ?? 0);
/** What the `compared` of a board counts when the reference's net classes are those of the project file. */
export const PROJECT_RULES = 'rules of the project file';
/** At most this many messages per kind of mismatch; the rest are counted. */
const MESSAGES = 5;

/** The values of a net class of a project file, in units; absent where the class leaves them to `Default`. */
interface ProjectClass {
  readonly width?: number;
  readonly clearance?: number;
  readonly viaDiameter?: number;
  readonly viaDrill?: number;
}

/**
 * What KiCad reads from a board's project file, `unrouted.kicad_pro` next to it, and writes into its DSN: the hole
 * clearance in units, and the net classes. A `.kicad_pcb` has neither, so the export writes KiCad's defaults instead.
 */
interface Project {
  readonly holeClearance: number;
  /** By name, `Default` included. */
  readonly classes: ReadonlyMap<string, ProjectClass>;
  /** The net classes that nets are assigned to by name or by pattern, whether the file defines them or not. */
  readonly assigned: ReadonlySet<string>;
}

function readProject(root: string, pcbPath: string): Project | undefined {
  const dir = dirname(pcbPath);
  const boardJsonPath = join(dir, 'board.json');
  const declared = existsSync(boardJsonPath) ? declaredFile(JSON.parse(openCorpusFile([root], boardJsonPath)), 'project') : undefined;
  const path = join(dir, declared ?? 'unrouted.kicad_pro');
  if (declared === undefined && !existsSync(path)) return undefined;
  const project: unknown = JSON.parse(openCorpusFile([root], path));
  const has = (value: unknown, key: string): boolean => typeof value === 'object' && value !== null && (Object.getOwnPropertyDescriptor(value, key)?.value ?? null) !== null;
  const units = (value: unknown, key: string): number | undefined => (has(value, key) ? umToUnits(numberAt(value, key) * 1000) : undefined);
  const settings = objectAt(project, 'net_settings');
  const classes = new Map(
    listAt(settings, 'classes').map((entry) => {
      const values = { width: units(entry, 'track_width'), clearance: units(entry, 'clearance'), viaDiameter: units(entry, 'via_diameter'), viaDrill: units(entry, 'via_drill') };
      return [stringAt(entry, 'name'), Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))] as const;
    }),
  );
  const byName = has(settings, 'netclass_assignments') ? Object.values(objectAt(settings, 'netclass_assignments')) : [];
  const byPattern = has(settings, 'netclass_patterns') ? listAt(settings, 'netclass_patterns').map((entry) => stringAt(entry, 'netclass')) : [];
  const assigned = new Set([...byName.flatMap((names: unknown) => (Array.isArray(names) ? names.filter((name) => typeof name === 'string') : [])), ...byPattern]);
  return {
    holeClearance: umToUnits(numberAt(objectAt(objectAt(objectAt(project, 'board'), 'design_settings'), 'rules'), 'min_hole_clearance') * 1000),
    classes,
    assigned,
  };
}

/**
 * Whether the rules of the board are those that KiCad writes from the project file. The defaults are those of the
 * class `Default`, with the smd_smd clearance a quarter of its clearance. A net class of the board is written for each
 * class that has nets, and only for those: one class, or `Default` as `kicad_default`, or classes joined by commas,
 * such as `Power,Default`, where each value is that of the first class that sets it. A class that nets are assigned
 * to but that the file does not define sets nothing.
 */
function rulesOfProject(project: Project, board: Board): boolean {
  const resolve = (names: readonly string[]): Required<ProjectClass> | undefined => {
    const classes = names.map((name) => project.classes.get(name) ?? (project.assigned.has(name) ? {} : undefined));
    if (classes.some((entry) => entry === undefined)) return undefined;
    const value = (key: keyof ProjectClass): number => classes.find((entry) => entry?.[key] !== undefined)?.[key] ?? NaN;
    return { width: value('width'), clearance: value('clearance'), viaDiameter: value('viaDiameter'), viaDrill: value('viaDrill') };
  };
  const fallback = resolve(['Default']);
  const { defaults } = board;
  if (fallback === undefined || defaults.width !== fallback.width || defaults.clearance !== fallback.clearance || defaults.smdSmdClearance !== fallback.clearance / 4) return false;
  return board.classes.every(({ name, width, clearance, via }) => {
    const expected = resolve(name === 'kicad_default' ? ['Default'] : name.split(','));
    const padstack = expected === undefined ? undefined : viaPadstackName(board.layers.length, expected.viaDiameter, expected.viaDrill);
    return expected !== undefined && width === expected.width && clearance === expected.clearance && board.vias[via]?.name === padstack;
  });
}

/**
 * Exports one `.kicad_pcb` and compares the board that `loadBoard` reads from our DSN with the one it reads from
 * KiCad's `unrouted.dsn`. Arguments: `root`, the corpus directory, and `pcbPath`; `dsnPath` is the reference.
 */
export function run({ dsnPath, args }: BoardJob): KicadExportResult {
  const root = String(args['root']);
  const pcbPath = String(args['pcbPath']);
  const parsed = parseKicadPcb(openCorpusFile([root], pcbPath));
  const exported = parsed.pcb === undefined ? undefined : exportKicadPcb(parsed.pcb);
  const diagnostics = [...parsed.diagnostics, ...(exported?.diagnostics ?? [])];
  const warnings: Record<string, number> = {};
  for (const { severity, code } of diagnostics) if (severity === 'warning') warnings[code] = (warnings[code] ?? 0) + 1;
  const errors = diagnostics.filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`);
  if (parsed.pcb === undefined || exported?.document === undefined) return { errors, warnings, mismatches: [], compared: {} };

  const ours = loadBoard(writeDsn(exported.document)).board;
  const reference = loadBoard(openCorpusFile([root], dsnPath)).board;
  const exportedPads = parsed.pcb.footprints.map((footprint) => ({ ref: footprint.ref, ...footprintPads(footprint) }));
  const curved = new Set(exportedPads.flatMap(({ ref, pins }) => pins.filter((pin) => pin.curved).map(({ name }) => `${ref}\u0000${name}`)));
  // The pins of unplated pads with copper beyond their drill, which the export drills and the reference does not.
  const drilled = new Set(exportedPads.flatMap(({ ref, pins, holes }) => pins.filter(({ pad }) => holes.some((hole) => hole.pad === pad)).map(({ name }) => `${ref}\u0000${name}`)));
  // KiCad writes a round pad without copper or drill as a hole of drill 0, which the export leaves out: it holds nothing.
  const undrilled = parsed.pcb.footprints.flatMap(({ at, pads }) =>
    pads.filter((pad) => pad.shape === 'circle' && pad.copper.length === 0 && pad.drill === undefined).map((pad) => boardTransform(at)(pad.at)),
  );
  const project = readProject(root, pcbPath);
  const enlargement = Number.parseInt(reference.host.version ?? '0', 10) >= 10 ? (project?.holeClearance ?? HOLE_ENLARGEMENT) : 0;
  const compare = new Comparison(ours, reference, (pad) => curved.has(`${pad.ref}\u0000${pad.pin}`), (pad) => drilled.has(`${pad.ref}\u0000${pad.pin}`), undrilled, enlargement, project);
  compare.all(warnings['kicad-outline-missing'] !== undefined);

  const ourRules: RuleOptions = enlargement === 0 ? {} : { holeClearance: (ours.defaults.clearance + enlargement) / 10 };
  const ourReport = verifyBoard(ours, EMPTY_WIRING, ourRules);
  const referenceReport = verifyBoard(reference, EMPTY_WIRING);
  const kinds = (violations: readonly { kind: string }[]): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const { kind } of violations) counts[kind] = (counts[kind] ?? 0) + 1;
    return counts;
  };
  if (ourReport.unrouted !== referenceReport.unrouted) compare.mismatch('unrouted', `unrouted is ${ourReport.unrouted}, the reference has ${referenceReport.unrouted}`);
  return {
    errors,
    warnings,
    mismatches: compare.messages(),
    compared: compare.compared,
    unrouted: { ours: ourReport.unrouted, reference: referenceReport.unrouted },
    preExisting: { ours: kinds(ourReport.preExisting), reference: kinds(referenceReport.preExisting) },
  };
}

/** The points of a shape's boundary, `STEP` apart along straight parts and at most that along round ones. */
function boundary({ skeleton, radius }: Shape): Point[] {
  const along = (a: Point, b: Point): Point[] => {
    const count = Math.max(1, Math.ceil(Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2) / STEP));
    return Array.from({ length: count }, (_, index) => ({ x: a.x + ((b.x - a.x) * index) / count, y: a.y + ((b.y - a.y) * index) / count }));
  };
  const around = (center: Point, from: number, to: number): Point[] => {
    const count = Math.max(8, Math.ceil(((to - from) * radius) / STEP));
    return Array.from({ length: count + 1 }, (_, index) => {
      const angle = from + ((to - from) * index) / count;
      return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
    });
  };
  switch (skeleton.kind) {
    case 'point':
      return around(skeleton.at, 0, 2 * Math.PI);
    case 'segment': {
      const { a, b } = skeleton;
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const normal = { x: -Math.sin(angle) * radius, y: Math.cos(angle) * radius };
      const shift = (p: Point, sign: number): Point => ({ x: p.x + sign * normal.x, y: p.y + sign * normal.y });
      return [
        ...along(shift(a, 1), shift(b, 1)),
        ...around(b, angle - Math.PI / 2, angle + Math.PI / 2),
        ...along(shift(b, -1), shift(a, -1)),
        ...around(a, angle + Math.PI / 2, angle + (3 * Math.PI) / 2),
      ];
    }
    case 'region':
      return skeleton.rings.flatMap(({ points }) => points.flatMap((point, index) => along(point, points[(index + 1) % points.length] ?? point)));
  }
}

/** The distance from p to the union of the shapes: 0 inside one. */
const distanceTo = (p: Point, shapes: readonly Shape[]): number =>
  Math.min(...shapes.map(({ skeleton, radius }) => Math.max(0, pointSkeletonDistance(p, skeleton) - radius)));

/** Whether the two unions of shapes are the same point set within `tolerance`, judged by their boundaries. */
function sameCopper(a: readonly Shape[], b: readonly Shape[], tolerance: number): boolean {
  return a.flatMap(boundary).every((p) => distanceTo(p, b) <= tolerance) && b.flatMap(boundary).every((p) => distanceTo(p, a) <= tolerance);
}

/**
 * Whether two regions are the same point set within `tolerance`: each point of the boundary of one is within it of
 * both the other and the other's complement. A part of a ring with the region on both sides or on neither, such as the
 * bridge of a hole written into its outline, is not on the boundary.
 */
function sameRegion(a: Shape, b: Shape, tolerance: number): boolean {
  return onBoundaryOf(a, b, tolerance) && onBoundaryOf(b, a, tolerance);
}

/** Whether each point of the boundary of the first region is within `tolerance` of both the second and its complement. */
function onBoundaryOf({ skeleton }: Shape, { skeleton: other }: Shape, tolerance: number): boolean {
  if (skeleton.kind !== 'region' || other.kind !== 'region') return false;
  const complement = { ...other, inverted: !other.inverted };
  const covered = (p: Point): boolean => pointSkeletonDistance(p, skeleton) === 0;
  return skeleton.rings.every(({ points }) =>
    points.every((a, index) => {
      const b = points[(index + 1) % points.length] ?? a;
      const length = Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
      if (length === 0) return true;
      const count = Math.ceil(length / STEP);
      // Half a unit to either side of the middle of each step along the edge.
      const side = { x: (a.y - b.y) / length / 2, y: (b.x - a.x) / length / 2 };
      return Array.from({ length: count }, (_, step) => (step + 0.5) / count).every((t) => {
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        const boundary = covered({ x: p.x + side.x, y: p.y + side.y }) !== covered({ x: p.x - side.x, y: p.y - side.y });
        return !boundary || (pointSkeletonDistance(p, other) <= tolerance && pointSkeletonDistance(p, complement) <= tolerance);
      });
    }),
  );
}

/** The convex hull of the points, counter-clockwise. */
function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((p, q) => p.x - q.x || p.y - q.y);
  const half = (list: readonly Point[]): Point[] => {
    const hull: Point[] = [];
    for (const p of list) {
      while (hull.length >= 2 && cross(hull[hull.length - 2] ?? p, hull[hull.length - 1] ?? p, p) <= 0) hull.pop();
      hull.push(p);
    }
    return hull.slice(0, -1);
  };
  return [...half(sorted), ...half([...sorted].reverse())];
}

function isConvexRegion(shapes: readonly Shape[]): boolean {
  const [only, ...more] = shapes;
  if (only === undefined || more.length > 0 || only.skeleton.kind !== 'region' || only.skeleton.rings.length !== 1) return false;
  const points = only.skeleton.rings[0]?.points ?? [];
  const turns = points.map((p, index) => Math.sign(cross(p, points[(index + 1) % points.length] ?? p, points[(index + 2) % points.length] ?? p)));
  return !(turns.includes(1) && turns.includes(-1));
}

/** Whether every sampled point of the rings is within `tolerance` of an edge of the other rings, both ways. */
function sameRings(a: readonly (readonly Point[])[], b: readonly (readonly Point[])[], tolerance: number): boolean {
  return ringsNear(a, b, tolerance) && ringsNear(b, a, tolerance);
}

function ringsNear(from: readonly (readonly Point[])[], to: readonly (readonly Point[])[], tolerance: number): boolean {
  const edges = to.flatMap((ring) => ring.map((a, index) => ({ a, b: ring[(index + 1) % ring.length] ?? a })));
  const index = buildGridIndex(edges.map(({ a, b }) => grow(bbox({ skeleton: { kind: 'segment', a, b }, radius: 0 }), tolerance)), 100 * STEP);
  return from.every((ring) =>
    boundary({ skeleton: { kind: 'region', rings: [{ points: ring }], inverted: false }, radius: 0 }).every((p) => {
      let near = false;
      index.query({ minX: p.x, minY: p.y, maxX: p.x, maxY: p.y }, (edge) => {
        const { a, b } = edges[edge] ?? { a: p, b: p };
        near ||= pointSkeletonDistance(p, { kind: 'segment', a, b }) <= tolerance;
      });
      return near;
    }),
  );
}

const grow = (box: BBox, by: number): BBox => ({ minX: box.minX - by, minY: box.minY - by, maxX: box.maxX + by, maxY: box.maxY + by });
const near = (a: Point, b: Point, tolerance: number): boolean => Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance;
const mm = ({ x, y }: Point): string => `(${x / UNITS_PER_MM}, ${-y / UNITS_PER_MM}) mm`;

/** Pairs the items of our board with those of the reference, collecting what differs. */
class Comparison {
  readonly compared: Record<string, number> = {};
  private readonly found = new Map<string, string[]>();

  constructor(
    private readonly ours: Board,
    private readonly reference: Board,
    private readonly isCurved: (pad: Pad) => boolean,
    /** Whether our pad is an unplated pad with copper beyond its drill, which only our board has a hole for. */
    private readonly isDrilled: (pad: Pad) => boolean,
    /** The centres of the round pads without copper or drill. */
    private readonly undrilled: readonly Point[],
    /** How much larger the reference writes the radius of an unplated hole. */
    private readonly enlargement: number,
    private readonly project: Project | undefined,
  ) {}

  mismatch(kind: string, message: string): void {
    this.found.set(kind, [...(this.found.get(kind) ?? []), message]);
  }

  count(kind: string, by = 1): void {
    this.compared[kind] = (this.compared[kind] ?? 0) + by;
  }

  messages(): string[] {
    return [...this.found].flatMap(([kind, messages]) => [
      ...messages.slice(0, MESSAGES).map((message) => `${kind}: ${message}`),
      ...(messages.length > MESSAGES ? [`${kind}: and ${messages.length - MESSAGES} more`] : []),
    ]);
  }

  all(withoutOutline: boolean): void {
    this.rules();
    const slotHoles = this.pads();
    this.holes(slotHoles);
    this.wiring();
    this.planes();
    this.outline(withoutOutline);
  }

  private netName(board: Board, net: number | null): string | null {
    return net === null ? null : (board.nets[net]?.name ?? null);
  }

  private rules(): void {
    const { ours, reference } = this;
    const layers = (board: Board): string => JSON.stringify(board.layers.map(({ name, type, routable }) => [name, type, routable]));
    if (layers(ours) !== layers(reference)) this.mismatch('layers', `${layers(ours)}, the reference has ${layers(reference)}`);
    const classes = (board: Board): string =>
      JSON.stringify({ defaults: board.defaults, classes: board.classes.map(({ name, width, clearance, via }) => [name, width, clearance, board.vias[via]?.name]) });
    // The reference has the net classes of the project file; the export cannot read them.
    if (classes(ours) !== classes(reference)) {
      if (this.project !== undefined && rulesOfProject(this.project, reference)) this.count(PROJECT_RULES);
      else this.mismatch('rules', `${classes(ours)}, the reference has ${classes(reference)}`);
    }
    const used = (board: Board): string[] => {
      const copper = new Set([...board.wiring.wires, ...board.wiring.vias].flatMap(({ net }) => (net === null ? [] : [net])));
      return board.nets.filter(({ id, pads }) => pads.length > 0 || copper.has(id)).map(({ name }) => name).sort();
    };
    const [ourNets, referenceNets] = [used(ours), used(reference)];
    this.count('nets', ourNets.length);
    const missing = referenceNets.filter((name) => !ourNets.includes(name));
    const extra = ourNets.filter((name) => !referenceNets.includes(name));
    if (missing.length + extra.length > 0) this.mismatch('nets', `missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)}`);
  }

  /** Pads one to one by reference, net and copper. Returns the holes that stand in for the reference's slot pins. */
  private pads(): Set<number> {
    const { ours, reference } = this;
    const layerName = (board: Board, layer: number): string => board.layers[layer]?.name ?? '';
    const copperOf = (board: Board, pad: Pad): Map<string, Shape[]> => {
      const byLayer = new Map<string, Shape[]>();
      for (const { layer, shape } of pad.copper) byLayer.set(layerName(board, layer), [...(byLayer.get(layerName(board, layer)) ?? []), shape]);
      return byLayer;
    };
    const unmatched = new Set(reference.pads.map(({ id }) => id));
    let hulled = 0;
    for (const pad of ours.pads) {
      const mine = copperOf(ours, pad);
      const tolerance = this.isCurved(pad) ? CURVED : STRAIGHT;
      const net = this.netName(ours, pad.net);
      let usedHull = false;
      const match = reference.pads.find((other) => {
        if (!unmatched.has(other.id) || other.ref !== pad.ref || this.netName(reference, other.net) !== net || !near(other.center, pad.center, EXACT)) return false;
        const theirs = copperOf(reference, other);
        if (theirs.size !== mine.size) return false;
        let hull = false;
        const same = [...mine].every(([layer, shapes]) => {
          const target = theirs.get(layer) ?? [];
          if (sameCopper(shapes, target, tolerance)) return true;
          // KiCad exports a concave custom pad as its convex hull.
          if (!isConvexRegion(target) || isConvexRegion(shapes)) return false;
          hull = true;
          return sameCopper([{ skeleton: { kind: 'region', rings: [{ points: convexHull(shapes.flatMap(boundary)) }], inverted: false }, radius: 0 }], target, CURVED);
        });
        usedHull = same && hull;
        return same;
      });
      if (match === undefined) {
        this.mismatch('pads', `pad "${pad.pin}" of "${pad.ref}" at ${mm(pad.center)} has no counterpart of the same net and copper`);
        continue;
      }
      unmatched.delete(match.id);
      if (usedHull) hulled++;
    }
    this.count('pads', ours.pads.length);
    this.count('custom pads compared as a convex hull', hulled);

    // The reference writes an unplated slot as a pin without a net; the export covers it by hole circles (B14).
    const slotHoles = new Set<number>();
    for (const id of unmatched) {
      const pad = reference.pads[id];
      if (pad === undefined) continue;
      const [first] = pad.copper;
      const isSlot = pad.net === null && first !== undefined && first.shape.radius > 0 && pad.copper.every(({ shape }) => JSON.stringify(shape) === JSON.stringify(first.shape));
      // The circles that lie within the slot; another footprint's hole may overlap it.
      const within = ({ skeleton, radius }: Shape): boolean =>
        first !== undefined && skeleton.kind === 'point' && pointSkeletonDistance(skeleton.at, first.shape.skeleton) + radius <= first.shape.radius + CURVED;
      const holes = isSlot ? ours.holes.flatMap(({ shape }, index) => (within(shape) ? [index] : [])) : [];
      if (first !== undefined && holes.length > 0 && sameCopper(holes.map((index) => ours.holes[index]?.shape ?? first.shape), [first.shape], CURVED)) {
        for (const hole of holes) slotHoles.add(hole);
        this.count('slots');
        continue;
      }
      this.mismatch('pads', `the reference's pad "${pad.pin}" of "${pad.ref}" at ${mm(pad.center)} has no counterpart`);
    }
    return slotHoles;
  }

  /**
   * Same centres; the reference's radius is ours plus the enlargement of KiCad 10 (B12). The reference writes an unplated
   * pad with copper beyond its drill as that copper alone, so our hole without a counterpart centred in the copper of such
   * a pad is its drill. It writes an unplated slot that is not a pin as the circle around it, which our circles of the
   * slot reach to within 10 µm, and a round pad without copper or drill as a hole of drill 0.
   */
  private holes(slotHoles: ReadonlySet<number>): void {
    const { ours, reference, enlargement } = this;
    const centre = (shape: Shape): Point => (shape.skeleton.kind === 'point' ? shape.skeleton.at : { x: NaN, y: NaN });
    const unmatched = new Set(reference.holes.map((_, index) => index));
    const extra = new Set<number>();
    let drills = 0;
    ours.holes.forEach(({ shape }, index) => {
      if (slotHoles.has(index)) return;
      const match = [...unmatched].find((other) => {
        const theirs = reference.holes[other]?.shape;
        return theirs !== undefined && near(centre(theirs), centre(shape), EXACT) && Math.abs(theirs.radius - shape.radius - enlargement) <= 1;
      });
      if (match !== undefined) unmatched.delete(match);
      else if (ours.pads.some((pad) => this.isDrilled(pad) && pad.copper.some((copper) => contains(copper.shape, centre(shape))))) drills++;
      else extra.add(index);
    });
    const missing: string[] = [];
    let circles = 0;
    let slots = 0;
    let undrilled = 0;
    for (const index of unmatched) {
      const theirs = reference.holes[index]?.shape;
      if (theirs === undefined) continue;
      const radius = theirs.radius - enlargement;
      // How far one of our holes reaches from the centre of the reference's.
      const reach = (hole: number): number => {
        const shape = ours.holes[hole]?.shape;
        return shape === undefined ? Infinity : pointSkeletonDistance(centre(theirs), shape.skeleton) + shape.radius;
      };
      const within = [...extra].filter((hole) => reach(hole) <= radius + CURVED);
      if (Math.abs(radius) <= 1 && this.undrilled.some((at) => near(at, centre(theirs), EXACT))) undrilled++;
      else if (within.length > 1 && Math.max(...within.map(reach)) >= radius - CURVED) {
        for (const hole of within) extra.delete(hole);
        circles += within.length;
        slots++;
      } else missing.push(`the reference's hole of radius ${theirs.radius / 10} µm at ${mm(centre(theirs))} has no counterpart`);
    }
    for (const index of extra) {
      const shape = ours.holes[index]?.shape;
      if (shape !== undefined) this.mismatch('holes', `the hole of radius ${shape.radius / 10} µm at ${mm(centre(shape))} has no counterpart`);
    }
    for (const message of missing) this.mismatch('holes', message);
    this.count('holes', ours.holes.length - slotHoles.size - drills - circles);
    this.count('drills of unplated pads with copper', drills);
    this.count('slots written as the circle around them', slots);
    this.count('round pads without copper written as holes of drill 0', undrilled);
  }

  /** Two-point segments and vias one to one, by net, layer, and width or padstack, with ends within 1 µm (B20). */
  private wiring(): void {
    const { ours, reference } = this;
    const segments = (board: Board) =>
      board.wiring.wires.flatMap(({ net, layer, width, points }) =>
        points.slice(1).map((b, index) => ({ net: this.netName(board, net), layer: board.layers[layer]?.name, width, a: points[index] ?? b, b })),
      );
    const theirs = segments(reference);
    const unmatched = new Set(theirs.map((_, index) => index));
    const mine = segments(ours);
    for (const segment of mine) {
      const match = [...unmatched].find((index) => {
        const other = theirs[index];
        if (other === undefined || other.net !== segment.net || other.layer !== segment.layer || other.width !== segment.width) return false;
        return (near(other.a, segment.a, EXACT) && near(other.b, segment.b, EXACT)) || (near(other.a, segment.b, EXACT) && near(other.b, segment.a, EXACT));
      });
      if (match === undefined) this.mismatch('wiring', `the segment of net ${segment.net} on ${segment.layer} from ${mm(segment.a)} to ${mm(segment.b)} has no counterpart`);
      else unmatched.delete(match);
    }
    for (const index of unmatched) {
      const other = theirs[index];
      if (other !== undefined) this.mismatch('wiring', `the reference's segment of net ${other.net} from ${mm(other.a)} has no counterpart`);
    }
    this.count('segments', mine.length);

    const vias = (board: Board) => board.wiring.vias.map(({ net, at, via }) => ({ net: this.netName(board, net), at, padstack: board.vias[via]?.name }));
    const theirVias = vias(reference);
    const free = new Set(theirVias.map((_, index) => index));
    for (const via of vias(ours)) {
      const match = [...free].find((index) => {
        const other = theirVias[index];
        return other !== undefined && other.net === via.net && other.padstack === via.padstack && near(other.at, via.at, EXACT);
      });
      if (match === undefined) this.mismatch('wiring', `the via ${via.padstack} of net ${via.net} at ${mm(via.at)} has no counterpart`);
      else free.delete(match);
    }
    for (const index of free) this.mismatch('wiring', `the reference's via at ${mm(theirVias[index]?.at ?? { x: 0, y: 0 })} has no counterpart`);
    this.count('vias', ours.wiring.vias.length);
  }

  /** Planes one to one by net and layer, each the same area within 10 µm, holes included. */
  private planes(): void {
    const { ours, reference } = this;
    const planes = (board: Board) => board.planes.map(({ net, layer, shape }) => ({ net: this.netName(board, net), layer: board.layers[layer]?.name, shape }));
    const theirs = planes(reference);
    const unmatched = new Set(theirs.map((_, index) => index));
    for (const plane of planes(ours)) {
      const match = [...unmatched].find((index) => {
        const other = theirs[index];
        return other !== undefined && other.net === plane.net && other.layer === plane.layer && sameRegion(plane.shape, other.shape, CURVED);
      });
      if (match === undefined) this.mismatch('planes', `the plane of net ${plane.net} on ${plane.layer} has no counterpart of the same area`);
      else unmatched.delete(match);
    }
    for (const index of unmatched) {
      const other = theirs[index];
      if (other !== undefined) this.mismatch('planes', `the reference's plane of net ${other.net} on ${other.layer} has no counterpart`);
    }
    this.count('planes', ours.planes.length);
  }

  /** Rings one to one within 10 µm; cutouts as one region (B17). Without Edge.Cuts, the reference's box is not compared. */
  private outline(withoutOutline: boolean): void {
    const { ours, reference } = this;
    const rings = (board: Board): (readonly Point[])[] => {
      const skeleton = board.outline?.shape.skeleton;
      return skeleton?.kind === 'region' ? skeleton.rings.map(({ points }) => points) : [];
    };
    if (withoutOutline) {
      if (ours.outline !== null) this.mismatch('outline', 'the board has no Edge.Cuts but an outline');
    } else {
      const theirs = rings(reference);
      const unmatched = new Set(theirs.map((_, index) => index));
      const mine = rings(ours);
      if (mine.length !== theirs.length) this.mismatch('outline', `${mine.length} rings, the reference has ${theirs.length}`);
      for (const ring of mine) {
        const match = [...unmatched].find((index) => sameRings([ring], [theirs[index] ?? []], CURVED));
        if (match === undefined) this.mismatch('outline', `the ring through ${mm(ring[0] ?? { x: 0, y: 0 })} has no counterpart`);
        else unmatched.delete(match);
      }
      this.count('rings', mine.length);
    }

    const near = (from: readonly Shape[], to: readonly Shape[]): boolean => {
      const index = buildGridIndex(to.map((shape) => grow(bbox(shape), CURVED)), 100 * STEP);
      return from.flatMap(boundary).every((p) => {
        let within = false;
        index.query({ minX: p.x, minY: p.y, maxX: p.x, maxY: p.y }, (item) => {
          const shape = to[item];
          within ||= shape !== undefined && distanceTo(p, [shape]) <= CURVED;
        });
        return within;
      });
    };
    const mine = ours.cutouts.map(({ shape }) => shape);
    const theirs = reference.cutouts.map(({ shape }) => shape);
    if (!near(mine, theirs) || !near(theirs, mine)) this.mismatch('outline', `the ${mine.length} cutouts are not within 10 µm of the reference's ${theirs.length} as one region`);
    this.count('cutouts', mine.length);
  }
}
