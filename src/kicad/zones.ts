import type { Diagnostic } from '../dsn/diagnostics.js';
import { type Point, cross, orient } from '../geom/point.js';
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
 * each hole must lie within the outline, and no two holes may overlap.
 */
function shapeProblem(rings: readonly (readonly Point[])[]): string | undefined {
  const [outline, ...holes] = rings;
  if (outline === undefined) return 'has no outline';
  if (rings.some((points) => points.length < 3)) return 'has an outline or hole of fewer than 3 points';
  for (const [index, hole] of holes.entries()) {
    if (hole.some((p) => locate(p, outline) === 'outside') || crosses(hole, outline)) return 'has a hole that is not within its outline';
    const other = holes.slice(index + 1).find((next) => hole.some((p) => locate(p, next) === 'inside') || next.some((p) => locate(p, hole) === 'inside') || crosses(hole, next));
    if (other !== undefined) return 'has holes that overlap';
  }
  return undefined;
}

/** Whether an edge of one ring crosses an edge of the other at a point inside both edges. */
function crosses(a: readonly Point[], b: readonly Point[]): boolean {
  return edges(a).some(([p, q]) => edges(b).some(([r, s]) => orient(p, q, r) * orient(p, q, s) < 0 && orient(r, s, p) * orient(r, s, q) < 0));
}

const edges = (points: readonly Point[]): [Point, Point][] => points.map((p, index) => [p, points[(index + 1) % points.length] ?? p]);

/** Where `p` is relative to the ring, exactly: all numbers are integers. */
function locate(p: Point, points: readonly Point[]): 'inside' | 'on' | 'outside' {
  let inside = false;
  for (const [a, b] of edges(points)) {
    if (cross(a, b, p) === 0 && Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y)) return 'on';
    if ((a.y > p.y) !== (b.y > p.y) && (cross(a, b, p) > 0) === (b.y > a.y)) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}
