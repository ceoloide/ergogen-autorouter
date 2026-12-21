import { describe, expect, it } from 'vitest';
import { verifySes } from '../../../src/api.js';
import { autoroute } from '../../../src/autoroute.js';
import { gap } from '../../../src/geom/distance.js';
import type { Point } from '../../../src/geom/point.js';
import { type Shape, capsule, circle, region } from '../../../src/geom/shapes.js';
import { KICAD_DEFAULT_RULES, kicadPcbToDsn } from '../../../src/kicad/export.js';
import { applySesToKicadPcb } from '../../../src/kicad/import.js';
import { parseKicadPcb } from '../../../src/kicad/parse.js';
import type { Board } from '../../../src/model/board.js';
import { loadBoard } from '../../../src/model/load.js';
import { boundaryOf, distanceTo, errorCodes, exported, footprint, kicadBoard, warningCodes } from './helpers.js';

const outline = (x = 30, y = 20): string => `(gr_rect (start 0 0) (end ${x} ${y}) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts"))`;
const mm = (x: number, y: number): Point => ({ x: Math.round(x * 10_000), y: Math.round(-y * 10_000) });
const box = (x0: number, y0: number, x1: number, y1: number): Shape => region([{ points: [mm(x0, y0), mm(x1, y0), mm(x1, y1), mm(x0, y1)] }]);
/** The net class's clearance, which the export keeps tracks from copper of no net: 0.2 mm. */
const CLEARANCE = 2000;

/** The keepouts of a layer, as shapes. */
function keptOut(board: Board, layer: string): Shape[] {
  return board.ruleAreas.filter(({ layer: id, blocks }) => board.layers[id]?.name === layer && blocks === 'wires-and-vias').map(({ shape }) => shape);
}

/** Every 20th point of the boundary of a shape: 10 µm apart. */
const sampled = (shape: Shape): Point[] => boundaryOf(shape).filter((_, index) => index % 20 === 0);

/** Every point within `by` of the copper is kept out, and no keepout reaches more than 20 µm beyond that. */
function expectKeptOut(areas: readonly Shape[], copper: readonly Shape[], by: number): void {
  expect(areas.length).toBeGreaterThan(0);
  const grown = copper.map((shape) => ({ ...shape, radius: shape.radius + by }));
  expect(Math.max(...grown.flatMap(sampled).map((point) => distanceTo(point, areas)))).toBe(0);
  expect(Math.max(...areas.flatMap(sampled).map((point) => distanceTo(point, grown)))).toBeLessThanOrEqual(200);
}

describe('exportKicadPcb: copper graphics and texts', () => {
  it('uses the project Default clearance for graphics and the threshold for pad keepouts', () => {
    const graphic = '(gr_line (start 5 5) (end 10 5) (stroke (width 0.2) (type solid)) (layer "F.Cu"))';
    const pad = footprint('H1', '15 10', '(pad "" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") (clearance 0.3))');
    const project = JSON.stringify({ net_settings: { classes: [{ name: 'Default', clearance: 0.4 }] } });
    const { board } = loadBoard(kicadPcbToDsn(kicadBoard(`${outline()} ${graphic} ${pad}`), { project }));
    expectKeptOut(keptOut(board, 'F.Cu'), [capsule(mm(5, 5), mm(10, 5), 1000)], 4000);
    expect(keptOut(board, 'B.Cu')).toEqual([]);
  });

  it('keeps tracks the clearance away from a filled polygon, a line and an arc', () => {
    const { board, diagnostics } = exported(
      kicadBoard(
        `${outline()} (gr_poly (pts (xy 10 5) (xy 14 5) (xy 14 9) (xy 12 7) (xy 10 9)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu"))` +
          ' (gr_line (start 5 15) (end 10 15) (stroke (width 0.3) (type solid)) (layer "B.Cu"))' +
          ' (gr_arc (start 20 15) (mid 22 13) (end 24 15) (stroke (width 0.2) (type solid)) (layer "B.Cu"))',
      ),
    );
    expect(diagnostics).toEqual([]);
    const concave = region([{ points: [mm(10, 5), mm(14, 5), mm(14, 9), mm(12, 7), mm(10, 9)] }]);
    expectKeptOut(keptOut(board, 'F.Cu'), [concave], CLEARANCE);
    // The arc is a half circle of 2 mm around (22, 15), sampled along its middle.
    const arc = Array.from({ length: 33 }, (_, index) => {
      const angle = (Math.PI * index) / 32;
      return mm(22 + 2 * Math.cos(angle), 15 - 2 * Math.sin(angle));
    });
    const strokes = [capsule(mm(5, 15), mm(10, 15), 1500), ...arc.slice(1).map((b, index) => capsule(arc[index] ?? b, b, 1000))];
    // The chords of the samples lie within 0.04 mm of the arc, so the band is checked 0.04 mm short of the clearance.
    const areas = keptOut(board, 'B.Cu');
    const band = strokes.map((shape) => ({ ...shape, radius: shape.radius + CLEARANCE - 400 }));
    expect(Math.max(...band.flatMap(sampled).map((point) => distanceTo(point, areas)))).toBe(0);
    expect(distanceTo(mm(22, 15), areas)).toBeGreaterThan(0);
  });

  it('keeps tracks off the band of an outlined circle, but not its inside', () => {
    const { board } = exported(kicadBoard(`${outline()} (gr_circle (center 20 10) (end 22 10) (stroke (width 0.2) (type solid)) (fill no) (layer "F.Cu"))`));
    const areas = keptOut(board, 'F.Cu');
    for (const radius of [1.7, 2.3]) {
      for (let step = 0; step < 64; step++) {
        const angle = (2 * Math.PI * step) / 64;
        expect(distanceTo(mm(20 + radius * Math.cos(angle), 10 + radius * Math.sin(angle)), areas)).toBe(0);
      }
    }
    expect(distanceTo(mm(20, 10), areas)).toBeGreaterThan(0);
    expect(distanceTo(mm(21.65, 10), areas)).toBeGreaterThan(0);
  });

  it('reads a rectangle or circle without (fill …) as filled only if it has no stroke, as KiCad 10 does', () => {
    // KiCad 10.0.9 loads the stroked ones, in a footprint too, as outlines, and the others as filled.
    const stroked = (width: string): string => `(stroke (width ${width}) (type solid))`;
    const { board } = exported(
      kicadBoard(
        `${outline(40, 30)} (gr_rect (start 2 2) (end 8 8) ${stroked('0.2')} (layer "F.Cu"))` +
          ` (gr_circle (center 15 5) (end 18 5) ${stroked('0.2')} (layer "F.Cu"))` +
          ` ${footprint('L1', '30 5', `(fp_rect (start -3 -3) (end 3 3) ${stroked('0.2')} (layer "F.Cu"))`)}` +
          ` (gr_rect (start 2 12) (end 8 18) ${stroked('0')} (layer "B.Cu"))` +
          ` (gr_circle (center 15 15) (end 18 15) ${stroked('0')} (layer "B.Cu"))`,
      ),
    );
    const front = keptOut(board, 'F.Cu');
    for (const [x, y] of [[2, 5], [18, 5], [27, 5]] as const) expect(distanceTo(mm(x, y), front)).toBe(0);
    for (const [x, y] of [[5, 5], [15, 5], [30, 5]] as const) expect(distanceTo(mm(x, y), front)).toBeGreaterThan(0);
    const back = keptOut(board, 'B.Cu');
    for (const [x, y] of [[5, 15], [15, 15]] as const) expect(distanceTo(mm(x, y), back)).toBe(0);
  });

  it('keeps nothing out for a circle with neither a fill nor a stroke', () => {
    const none = (end: string): string => `(gr_circle (center 15 10) (end ${end}) (stroke (width 0) (type solid)) (fill no) (layer "F.Cu"))`;
    const { board, diagnostics } = exported(kicadBoard(`${outline()} ${none('15 10')} ${none('17 10')}`));
    expect(diagnostics).toEqual([]);
    expect(keptOut(board, 'F.Cu')).toEqual([]);
  });

  it('keeps out the stroke of a Bézier curve, and reports one of other than 4 points', () => {
    const curve = (points: string): string => `(gr_curve (pts ${points}) (stroke (width 0.2) (type solid)) (layer "F.Cu"))`;
    const { board, diagnostics } = exported(kicadBoard(`${outline()} ${curve('(xy 5 10) (xy 7 6) (xy 13 6) (xy 15 10)')}`));
    expect(diagnostics).toEqual([]);
    const areas = keptOut(board, 'F.Cu');
    // Its ends and its middle, at (10, 7) mm, but not the point 3 mm below that.
    for (const [x, y] of [[5, 10], [10, 7], [15, 10]] as const) expect(distanceTo(mm(x, y), areas)).toBe(0);
    expect(distanceTo(mm(10, 10), areas)).toBeGreaterThan(0);
    expect(errorCodes(kicadBoard(`${outline()} ${curve('(xy 5 5) (xy 6 6) (xy 7 5)')} ${curve('(xy 5 10) (xy 6 11) (xy 7 11) (xy 8 10) (xy 9 10)')}`))).toEqual([
      'kicad-copper-graphic-unsupported',
      'kicad-copper-graphic-unsupported',
    ]);
  });

  it("keeps a text's box out, as KiCad 10 draws the text, mirrored or not, and no more than its characters' advances", () => {
    // KiCad 10.0.9 draws the copper of these texts from (116.5355, 96.7109) and (116.5455, 96.7109) to (126.9069, 101.4258)
    // and (126.9169, 101.4258): the texts of split-chocofi.
    const text = (layer: string, x: string, justify: string): string =>
      `(gr_text "chocofi\\n@pashutk" (at ${x} 98.89 0) (layer "${layer}") (effects (font (size 1.5 1.5) (thickness 0.3)) (justify ${justify})))`;
    const { board } = exported(kicadBoard(`${outline(150, 120)} ${text('F.Cu', '127.24', 'right')} ${text('B.Cu', '127.25', 'left mirror')}`));
    expectWithin(keptOut(board, 'F.Cu'), box(116.5355, 96.7109, 126.9069, 101.4258));
    expectWithin(keptOut(board, 'B.Cu'), box(116.5455, 96.7109, 126.9169, 101.4258));
    // The advances of "@pashutk" and the margins of the ink reach 11.22 mm to the left, then the clearance.
    for (const layer of ['F.Cu', 'B.Cu']) expect(distanceTo(mm(115.6, 98.89), keptOut(board, layer))).toBeGreaterThan(0);
  });

  it('keeps out no centre of a pad beside a text that the copper of the text does not reach', () => {
    // As SW15 of split-chocofi: the pad's centre is 4.35 mm left of the copper of the text.
    const pad = footprint('SW15', '112.185 96.15', '(pad "2" smd circle (at 0 0) (size 2.6 2.6) (layers "F.Cu") (net "A"))');
    const other = footprint('SW16', '140 110', '(pad "2" smd circle (at 0 0) (size 2.6 2.6) (layers "F.Cu") (net "A"))');
    const text = '(gr_text "chocofi\\n@pashutk" (at 127.24 98.89 0) (layer "F.Cu") (effects (font (size 1.5 1.5) (thickness 0.3)) (justify right)))';
    const { dsn } = exported(kicadBoard(`${outline(150, 120)} ${pad} ${other} ${text}`));
    expect(loadBoard(dsn).diagnostics.map(({ code }) => code)).not.toContain('rule-area-not-enforced');
  });

  it('keeps out a line of the widest character of the font, as KiCad 10 measures it', () => {
    // KiCad 10.0.9: 13.4333 by 1.521 mm, from the position to the right, centred on it.
    const { board } = exported(kicadBoard(`${outline()} (gr_text "mmmmmmmmmm" (at 3 10 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.1)) (justify left)))`));
    expectWithin(keptOut(board, 'F.Cu'), box(3, 10 - 1.521 / 2, 3 + 13.4333, 10 + 1.521 / 2));
  });

  it('keeps out a text without a stroke width, or with one of 0, by the stroke KiCad 10 draws for it', () => {
    const text = (y: number, font: string): string => `(gr_text "_" (at 10 ${y} 0) (layer "F.Cu") (effects (font (size 2 2)${font}) (justify left)))`;
    const { board } = exported(kicadBoard(`${outline()} ${text(5, ' (bold yes)')} ${text(15, ' (thickness 0) (bold yes)')} ${text(25, ' (thickness 0)')}`));
    // The extents of their copper in KiCad 10.0.9, which strokes them a fifth of the font width wide if bold, an eighth if not.
    expectWithin(keptOut(board, 'F.Cu'), box(10.0632, 5.8949, 11.987, 6.2949));
    expectWithin(keptOut(board, 'F.Cu'), box(10.0632, 15.8949, 11.987, 16.2949));
    expectWithin(keptOut(board, 'F.Cu'), box(10.0396, 25.9777, 11.8133, 26.2277));
  });

  it('keeps out a text with an overbar, and the box of copper around a knockout text, as KiCad 10 draws them', () => {
    const text = (at: string, layer: string, lines: number, justify: string): string =>
      `(gr_text "${Array.from({ length: lines }, () => '~{ÁyÁgÅ}').join('\\n')}" (at ${at} 0) (layer ${layer}) (effects (font (size 1 1) (thickness 0.1)) (justify ${justify})))`;
    const { board } = exported(
      kicadBoard(`${outline(30, 40)} ${text('10 10', '"F.Cu"', 1, 'left')} ${text('10 20', '"B.Cu" knockout', 1, 'left')} ${text('10 30', '"B.Cu" knockout', 3, 'left top')}`),
    );
    // The extents of their copper in KiCad 10.0.9.
    expectWithin(keptOut(board, 'F.Cu'), box(10.1114, 9.0274, 14.2583, 10.8408));
    expectWithin(keptOut(board, 'B.Cu'), box(10.0003, 18.9163, 14.3694, 20.9519));
    expectWithin(keptOut(board, 'B.Cu'), box(10.0003, 29.5013, 14.3694, 34.7568));
  });

  it('keeps out the visible texts of a footprint on copper, and neither hidden ones nor those on other layers', () => {
    const texts =
      '(property "Value" "LOGO" (at 0 0 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))' +
      ' (property "Footprint" "X" (at 0 3 0) (layer "F.Cu") (hide yes) (effects (font (size 1 1) (thickness 0.15))))' +
      ' (fp_text user "old" (at 0 -3 0) (layer "B.Cu") hide (effects (font (size 1 1) (thickness 0.15))))' +
      ' (fp_text user "silk" (at 0 -3 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))';
    const { board } = exported(kicadBoard(`${outline()} ${footprint('L1', '15 10', texts)}`));
    expect(keptOut(board, 'B.Cu')).toEqual([]);
    const areas = keptOut(board, 'F.Cu');
    expect(distanceTo(mm(15, 10), areas)).toBe(0);
    expect(distanceTo(mm(15, 13), areas)).toBeGreaterThan(0);
  });

  it("places a footprint's text by the footprint, but turns it by its own angle, as KiCad 10 does", () => {
    const texts =
      '(fp_text user "MMMMMMMM" (at 0 -3 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))' +
      ' (fp_text user "MMMMMMMM" (at 0 3 90) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))';
    const { board } = exported(kicadBoard(`${outline(40, 40)} ${footprint('L1', '20 20 90', texts)}`));
    // The extents of their copper in KiCad 10.0.9: one across, one along the footprint's axis.
    const areas = keptOut(board, 'F.Cu');
    expectWithin(areas, box(12.592, 19.38, 21.408, 20.529));
    expectWithin(areas, box(22.38, 15.592, 23.529, 24.408));
  });

  it('warns of a graphic with a net, which it keeps out anyway, and of a copper item it does not export', () => {
    const graphic = '(gr_line (start 5 5) (end 10 5) (stroke (width 0.2) (type solid)) (layer "F.Cu") (net "A"))';
    const textBox = '(gr_text_box "note" (start 3 3) (end 9 6) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))';
    expect(warningCodes(kicadBoard(`${outline()} ${graphic} ${textBox}`))).toEqual(['kicad-copper-item-unsupported', 'kicad-copper-graphic-net']);
    expect(keptOut(exported(kicadBoard(`${outline()} ${graphic}`)).board, 'F.Cu').length).toBeGreaterThan(0);
  });

  it('warns of a copper text whose width it cannot bound: with a text variable, a tab or a character other than printable ASCII', () => {
    const text = (content: string): string => `(gr_text "${content}" (at 15 10 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))`;
    expect(warningCodes(kicadBoard(`${outline()} ${text('REV ~{A}')}`))).toEqual([]);
    for (const content of ['${REVISION}', 'a\tb', '日本', 'µA']) {
      expect(warningCodes(kicadBoard(`${outline()} ${text(content)}`))).toEqual(['kicad-copper-text-unmeasured']);
    }
    // Such a text is still kept out: a character not measured takes more room than any that is.
    const { board } = exported(kicadBoard(`${outline()} (gr_text "日本" (at 5 10 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.1)) (justify left)))`));
    // KiCad 10.0.9 draws its copper from (5.111, 9.265) to (7.925, 10.507).
    expectWithin(keptOut(board, 'F.Cu'), box(5.111, 9.265, 7.925, 10.507));
  });

  it('reports a graphic on a copper layer that the board does not have', () => {
    expect(errorCodes(kicadBoard(`${outline()} (gr_line (start 5 5) (end 10 5) (stroke (width 0.2) (type solid)) (layer "In1.Cu"))`))).toEqual([
      'kicad-layers-unsupported',
    ]);
  });
});

describe("exportKicadPcb: a pad's own clearance", () => {
  const pads = (body: string): string => kicadBoard(`${outline()} ${footprint('H1', '15 10', body)}`);

  it('keeps tracks the clearance of a plated pad without a net away from its copper on each of its layers', () => {
    const { board } = exported(pads('(pad "" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") (clearance 0.3))'));
    for (const layer of ['F.Cu', 'B.Cu']) expectKeptOut(keptOut(board, layer), [circle(mm(15, 10), 10_000)], 3000);
  });

  it('keeps the moved copper of a turned pad out, and the hole of an unplated pad on every layer', () => {
    const { board } = exported(
      pads(
        '(pad "1" smd rect (at -5 0 90) (size 2 1) (drill (offset 0.5 0)) (layers "F.Cu") (clearance 0.4))' +
          ' (pad "" np_thru_hole circle (at 5 0) (size 2 2) (drill 2) (layers "*.Cu" "*.Mask") (clearance 0.3))',
      ),
    );
    // Turned by 90°, the 2 by 1 mm rectangle is 1 mm wide and 2 mm high, 0.5 mm above (10, 10) mm.
    const front = keptOut(board, 'F.Cu');
    expectKeptOut(front.slice(0, 5), [box(9.5, 8.5, 10.5, 10.5)], 4000);
    expectKeptOut(front.slice(5), [circle(mm(20, 10), 10_000)], 3000);
    expectKeptOut(keptOut(board, 'B.Cu'), [circle(mm(20, 10), 10_000)], 3000);
  });

  it('keeps out nothing for a clearance no larger than the net class, and warns of one of a pad with a net', () => {
    expect(exported(pads('(pad "" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") (clearance 0.2))')).board.ruleAreas).toEqual([]);
    const withNet = pads('(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") (net "A") (clearance 0.3))');
    expect(warningCodes(withNet)).toEqual(['kicad-pad-clearance-unsupported']);
    expect(exported(withNet).board.ruleAreas).toEqual([]);
  });
});

describe('a board routed around copper of no net', () => {
  // Net A from J1-1 at (5, 10) to J2-1 at (25, 10) mm, both on F.Cu, with copper of no net across the way.
  const pcb = (between: string): string =>
    kicadBoard(
      `${outline()}` +
        footprint('J1', '5 10', '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "A"))') +
        footprint('J2', '25 10', '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "A"))') +
        between,
    );

  /** Routes the board, checks it, and returns the gap of every routed track on F.Cu and every via to the copper. */
  async function routedGaps(text: string, copper: Shape): Promise<number[]> {
    const dsn = kicadPcbToDsn(text);
    const { ses, status } = await autoroute(dsn, KICAD_DEFAULT_RULES);
    expect(status).toBe('complete');
    const { unrouted, routerIntroduced } = verifySes(dsn, ses, KICAD_DEFAULT_RULES);
    expect({ unrouted, routerIntroduced }).toEqual({ unrouted: 0, routerIntroduced: [] });
    const routed = parseKicadPcb(applySesToKicadPcb(text, ses, KICAD_DEFAULT_RULES)).pcb;
    const units = (text: string): number => Math.round(Number(text) * 10_000);
    const tracks = (routed?.segments ?? [])
      .filter(({ layer }) => layer === 'F.Cu')
      .map(({ start, end, width }) => capsule(mm(Number(start.x), Number(start.y)), mm(Number(end.x), Number(end.y)), units(width) / 2));
    const vias = (routed?.vias ?? []).map(({ at, size }) => circle(mm(Number(at.x), Number(at.y)), units(size) / 2));
    expect(tracks.length + vias.length).toBeGreaterThan(0);
    return [...tracks, ...vias].map((shape) => gap(shape, copper));
  }

  it('keeps every track and via the clearance away from a copper polygon in its way', async () => {
    const logo = '(gr_poly (pts (xy 12 3) (xy 18 3) (xy 18 17) (xy 12 17)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu"))';
    for (const found of await routedGaps(pcb(logo), box(12, 3, 18, 17))) expect(found).toBeGreaterThanOrEqual(CLEARANCE - 1e-6);
  });

  it("keeps every track and via a pad's own clearance away from a pad without a net in its way", async () => {
    const pad = footprint('H1', '15 10', '(pad "" thru_hole circle (at 0 0) (size 3 3) (drill 1.5) (layers "*.Cu") (clearance 0.6))');
    for (const found of await routedGaps(pcb(pad), circle(mm(15, 10), 15_000))) expect(found).toBeGreaterThanOrEqual(6000 - 1e-6);
  });
});

/** The keepouts hold every point within the clearance of the box. */
function expectWithin(areas: readonly Shape[], text: Shape): void {
  expect(areas.length).toBeGreaterThan(0);
  expect(Math.max(...sampled({ ...text, radius: CLEARANCE }).map((point) => distanceTo(point, areas)))).toBe(0);
}
