import type { Diagnostic } from '../dsn/diagnostics.js';
import { type Point, cross, dot, orient } from '../geom/point.js';
import { roundHalfEven } from '../geom/units.js';
import type { KicadPcb, KicadZone } from './document.js';
import { CHORD_TOLERANCE, boardTransform, ptsPoints } from './outline.js';

/** What a zone or rule area is to the router (ARCHITECTURE §3.2), on one copper layer. */
export interface ZoneArea {
  /** `plane` for a zone with a net; `keepout` for a rule area without tracks; `via_keepout` for one without vias only. */
  readonly kind: 'plane' | 'keepout' | 'via_keepout';
  /** The net of a plane. */
  readonly net?: string;
  readonly layer: string;
  /** On the unit grid, y up, without a repeated closing point: the outline, then its holes. */
  readonly rings: readonly (readonly Point[])[];
}

/**
 * The areas of the zones of the board and of its footprints, whose points KiCad writes in board coordinates. A zone
 * with a net is a plane on each of its copper layers. A rule area that forbids tracks is a keepout on each, and one
 * that forbids vias but not tracks is a via keepout; one that forbids neither means nothing to the router and is left
 * out, as KiCad's own export does. Every other zone is an error, as is a hole the DSN cannot hold as a window.
 */
export function zoneAreas(pcb: KicadPcb): { areas: ZoneArea[]; diagnostics: Diagnostic[] } {
  const areas: ZoneArea[] = [];
  const diagnostics: Diagnostic[] = [];
  const error = (code: string, message: string): void => {
    diagnostics.push({ severity: 'error', code, message, path: 'kicad_pcb/zone' });
  };
  const board = pcb.copperLayers.map(({ name }) => name);
  const owned = [
    ...pcb.zones.map((zone) => ({ zone, owner: 'the board' })),
    ...pcb.footprints.flatMap(({ ref, zones }) => zones.map((zone) => ({ zone, owner: `"${ref}"` }))),
  ];
  for (const { zone, owner } of owned) {
    const what = `${zone.keepout === undefined ? `the zone${zone.net === undefined ? '' : ` of net "${zone.net}"`}` : 'the rule area'} on ${zone.layers.join(', ')} of ${owner}`;
    const { layers, unknown } = copperOf(zone.layers, board);
    for (const name of unknown) error('kicad-layers-unsupported', `${what} is on "${name}", which is not a copper layer of the board`);
    const kind = kindOf(zone);
    if (layers.length === 0 || kind === null) continue;
    if (kind === 'unsupported') {
      error('kicad-zone-unsupported', `${what} has no net and cannot be exported`);
      continue;
    }
    const rings = zone.polygons.map((pts) => ring(ptsPoints(pts, boardTransform(), CHORD_TOLERANCE)));
    const problem = shapeProblem(rings);
    if (problem !== undefined) {
      error('kicad-zone-unsupported', `${what} ${problem} and cannot be exported`);
      continue;
    }
    for (const layer of layers) areas.push({ kind, ...(kind === 'plane' && zone.net !== undefined ? { net: zone.net } : {}), layer, rings });
  }
  return { areas, diagnostics };
}

/** The board's copper layers that a layer list names, in board order, and the copper names that are not on the board. */
function copperOf(names: readonly string[], board: readonly string[]): { layers: string[]; unknown: string[] } {
  const wanted = new Set<string>();
  const unknown: string[] = [];
  for (const name of names) {
    if (name === '*.Cu') board.forEach((layer) => wanted.add(layer));
    else if (name === 'F&B.Cu') ['F.Cu', 'B.Cu'].forEach((layer) => wanted.add(layer));
    else if (board.includes(name)) wanted.add(name);
    else if (name.endsWith('.Cu')) unknown.push(name);
  }
  return { layers: board.filter((layer) => wanted.has(layer)), unknown };
}

/** The kind of area of a zone; null for a rule area that forbids neither tracks nor vias. */
function kindOf({ keepout, net }: KicadZone): ZoneArea['kind'] | 'unsupported' | null {
  if (keepout === undefined) return net === undefined ? 'unsupported' : 'plane';
  if (keepout.tracks === 'not_allowed') return 'keepout';
  return keepout.vias === 'not_allowed' ? 'via_keepout' : null;
}

/** The points on the unit grid, without consecutive repeats or a repeated closing point. */
function ring(points: readonly Point[]): Point[] {
  const snapped = points.map(({ x, y }) => ({ x: roundHalfEven(x), y: roundHalfEven(y) }));
  const kept = snapped.filter((p, index) => index === 0 || !same(p, snapped[index - 1] ?? p));
  while (kept.length > 1 && same(kept[0] ?? { x: 0, y: 0 }, kept.at(-1) ?? { x: 1, y: 1 })) kept.pop();
  return kept;
}

const same = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;

/**
 * Why the rings are not an outline with holes that a DSN area with windows holds, which it reads by even-odd fill:
 * every ring must enclose an area, each hole must lie within the outline, and no two holes may overlap; they may touch.
 */
function shapeProblem(rings: readonly (readonly Point[])[]): string | undefined {
  const [outline, ...holes] = rings;
  if (outline === undefined) return 'has no outline';
  if (rings.some((points) => points.length < 3 || doubleArea(points) === 0)) return 'has an outline or hole that encloses no area';
  for (const [index, hole] of holes.entries()) {
    if (places(hole, outline).has('outside')) return 'has a hole that is not within its outline';
    for (const next of holes.slice(index + 1)) {
      // A hole without a part outside the other lies within it, which an equal one does too.
      const there = places(hole, next);
      if (there.has('inside') || !there.has('outside') || places(next, hole).has('inside')) return 'has holes that overlap';
    }
  }
  return undefined;
}

/** Twice the signed area of a ring. */
function doubleArea(points: readonly Point[]): number {
  return edges(points).reduce((sum, [a, b]) => sum + a.x * b.y - b.x * a.y, 0);
}

/**
 * Where the boundary of ring `a` runs relative to ring `b`. The vertices of `b` on an edge of `a` cut it into parts
 * that are each inside, on or outside `b` as a whole, as their midpoints are, unless the edge crosses an edge of `b`:
 * then it is both inside and outside.
 */
function places(a: readonly Point[], b: readonly Point[]): Set<'inside' | 'on' | 'outside'> {
  const found = new Set<'inside' | 'on' | 'outside'>();
  for (const [p, q] of edges(a)) {
    const cuts = b.filter((v) => cross(p, q, v) === 0 && dot(p, q, v) > 0 && dot(p, q, v) < dot(p, q, q)).sort((u, v) => dot(p, q, u) - dot(p, q, v));
    const stops = [p, ...cuts, q];
    stops.slice(1).forEach((end, index) => {
      const start = stops[index] ?? end;
      found.add(locate({ x: start.x + end.x, y: start.y + end.y }, b));
    });
  }
  if (crosses(a, b)) found.add('inside').add('outside');
  return found;
}

/** Whether an edge of one ring crosses an edge of the other at a point inside both edges. */
function crosses(a: readonly Point[], b: readonly Point[]): boolean {
  return edges(a).some(([p, q]) => edges(b).some(([r, s]) => orient(p, q, r) * orient(p, q, s) < 0 && orient(r, s, p) * orient(r, s, q) < 0));
}

const edges = (points: readonly Point[]): [Point, Point][] => points.map((p, index) => [p, points[(index + 1) % points.length] ?? p]);

/**
 * Where the point `twice / 2` is relative to the ring, exactly: each product is an integer below 2^53, and the
 * difference of two keeps its sign.
 */
function locate(twice: Point, points: readonly Point[]): 'inside' | 'on' | 'outside' {
  let inside = false;
  for (const [a, b] of edges(points)) {
    const side = (b.x - a.x) * (twice.y - 2 * a.y) - (b.y - a.y) * (twice.x - 2 * a.x);
    const within = 2 * Math.min(a.x, b.x) <= twice.x && twice.x <= 2 * Math.max(a.x, b.x) && 2 * Math.min(a.y, b.y) <= twice.y && twice.y <= 2 * Math.max(a.y, b.y);
    if (side === 0 && within) return 'on';
    if ((2 * a.y > twice.y) !== (2 * b.y > twice.y) && (side > 0) === (b.y > a.y)) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}
