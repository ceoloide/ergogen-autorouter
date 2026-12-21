import type { Dec } from '../dsn/document.js';

export type { Dec };

/** Millimetres as written; y grows downwards, as in the file. */
export interface KicadXY {
  readonly x: Dec;
  readonly y: Dec;
}

/** An `(at x y angle)`; `angle` is in degrees and absent when not written. */
export interface KicadAt extends KicadXY {
  readonly angle?: Dec;
}

/** One entry of a `(pts …)`: a vertex, or an arc through `mid` from the previous vertex's place. */
export type KicadPt =
  | { readonly kind: 'xy'; readonly x: Dec; readonly y: Dec }
  | { readonly kind: 'arc'; readonly start: KicadXY; readonly mid: KicadXY; readonly end: KicadXY };

export type KicadGraphicShape =
  | { readonly kind: 'line'; readonly start: KicadXY; readonly end: KicadXY }
  | { readonly kind: 'arc'; readonly start: KicadXY; readonly mid: KicadXY; readonly end: KicadXY }
  | { readonly kind: 'rect'; readonly start: KicadXY; readonly end: KicadXY }
  /** `end` is a point on the circle. */
  | { readonly kind: 'circle'; readonly center: KicadXY; readonly end: KicadXY }
  | { readonly kind: 'poly'; readonly points: readonly KicadPt[] }
  /** A cubic Bézier: start, two control points, end. */
  | { readonly kind: 'curve'; readonly points: readonly KicadXY[] };

/**
 * A `gr_*` or `fp_*` graphic, or a primitive of a custom pad. `width` is the stroke width, from
 * `(stroke (width …))` or a bare `(width …)`; `fill` is the `(fill …)` value as written.
 */
export type KicadGraphic = KicadGraphicShape & { readonly width?: Dec; readonly fill?: string };

/**
 * A `gr_text`, `fp_text` or footprint `property` that shows on a copper layer. `at` is in board coordinates for
 * `gr_text`; in a footprint, its position is footprint-local and its angle board-absolute, as for pads.
 */
export interface KicadText {
  readonly kind: 'text';
  /** The text as written: lines are separated by `\n`. */
  readonly text: string;
  readonly at: KicadAt;
  /** From `(font (size <height> <width>))`. */
  readonly height: Dec;
  readonly width: Dec;
  /** The stroke width of `(font (thickness …))`. */
  readonly thickness?: Dec;
  /** The words of `(justify …)`, such as `left` and `mirror`. */
  readonly justify: readonly string[];
  /** Written `(layer "F.Cu" knockout)`: the copper is a box around the text, with the characters cut out. */
  readonly knockout?: boolean;
}

/** A graphic or a text on a copper layer: copper that belongs to no pad or track. */
export type KicadCopperGraphic = (KicadGraphic | KicadText) & {
  readonly layer: string;
  /** The net of a graphic that names one. */
  readonly net?: string;
};

export type KicadPadType = 'thru_hole' | 'smd' | 'connect' | 'np_thru_hole';
export type KicadPadShape = 'circle' | 'rect' | 'oval' | 'trapezoid' | 'roundrect' | 'custom';
export type KicadChamferCorner = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';

/**
 * `(drill 0.8)`, `(drill oval 1 2)`, optionally with `(offset x y)`, or `(drill (offset x y))` alone, whose `width`
 * is 0. The offset moves the pad's copper away from its position, which is that of the hole.
 */
export interface KicadDrill {
  readonly oval: boolean;
  readonly width: Dec;
  /** Absent when only one size is written. */
  readonly height?: Dec;
  readonly offset?: KicadXY;
}

export interface KicadPad {
  /** The pad number as written; may be empty. */
  readonly number: string;
  readonly type: KicadPadType;
  readonly shape: KicadPadShape;
  /** Board-absolute angle, footprint-local position, as KiCad writes them. */
  readonly at: KicadAt;
  readonly size: KicadXY;
  /** The `(layers …)` as written, wildcards included. */
  readonly layers: readonly string[];
  /** The board's copper layers that `layers` names, in board order. */
  readonly copper: readonly string[];
  readonly drill?: KicadDrill;
  /** The net name; absent when the pad has none. */
  readonly net?: string;
  /** The pad's own `(clearance …)`, which KiCad uses where it is larger than the net's. */
  readonly clearance?: Dec;
  readonly roundrectRatio?: Dec;
  readonly chamferRatio?: Dec;
  /** The corners of `(chamfer …)`, as written. */
  readonly chamfer?: readonly KicadChamferCorner[];
  /** The `(rect_delta …)` of a trapezoid. */
  readonly rectDelta?: KicadXY;
  /** The `(anchor …)` of a custom pad's `(options …)`. */
  readonly anchor?: string;
  /** The `(primitives …)` of a custom pad, in footprint-local coordinates relative to the pad. */
  readonly primitives: readonly KicadGraphic[];
}

/** The rules of a keepout zone (a rule area), each value as written, such as `not_allowed`. */
export interface KicadKeepout {
  readonly tracks?: string;
  readonly vias?: string;
  readonly pads?: string;
  readonly copperpour?: string;
  readonly footprints?: string;
}

export interface KicadZone {
  readonly net?: string;
  /** From `(layer …)` or `(layers …)`, as written. */
  readonly layers: readonly string[];
  readonly name?: string;
  readonly priority?: Dec;
  readonly keepout?: KicadKeepout;
  /** The `(polygon (pts …))` outlines in source order; fills are not read. */
  readonly polygons: readonly (readonly KicadPt[])[];
}

export interface KicadFootprint {
  /** The library identifier, such as `Lib:Name`. */
  readonly name: string;
  /** From `(property "Reference" …)` or `(fp_text reference …)`; empty when there is neither. */
  readonly ref: string;
  readonly at: KicadAt;
  readonly side: 'front' | 'back';
  readonly pads: readonly KicadPad[];
  /** Edge.Cuts graphics in footprint-local coordinates. */
  readonly edgeCuts: readonly KicadGraphic[];
  /** Graphics and texts on copper layers, in footprint-local coordinates. */
  readonly copperGraphics: readonly KicadCopperGraphic[];
  readonly zones: readonly KicadZone[];
}

export interface KicadSegment {
  readonly start: KicadXY;
  readonly end: KicadXY;
  readonly width: Dec;
  readonly layer: string;
  readonly net?: string;
}

export interface KicadArc {
  readonly start: KicadXY;
  readonly mid: KicadXY;
  readonly end: KicadXY;
  readonly width: Dec;
  readonly layer: string;
  readonly net?: string;
}

export interface KicadVia {
  /** `blind` or `micro` when written before the via's lists; absent for a through via. */
  readonly type?: string;
  readonly at: KicadXY;
  readonly size: Dec;
  readonly drill: Dec;
  /** The `(layers …)` as written, normally the first and last copper layer. */
  readonly layers: readonly string[];
  readonly net?: string;
}

export interface KicadCopperLayer {
  readonly name: string;
  /** As written, such as `signal`, `power`, `mixed` or `jumper`. */
  readonly type: string;
  /** The name that the user gave the layer, `Front` of `(0 "F.Cu" signal "Front")`; absent if none. */
  readonly userName?: string;
}

/**
 * The parts of a `.kicad_pcb` that routing needs, as written: decimal strings in millimetres, source
 * order. Items name their net, whichever dialect the file uses.
 */
export interface KicadPcb {
  readonly version: Dec;
  /** `codes` when the file has a net table and items refer to nets by code; `names` otherwise. */
  readonly netDialect: 'codes' | 'names';
  /** Every net name the file defines or refers to, except the empty one, sorted by code unit. */
  readonly nets: readonly string[];
  /** Name to code, from the net table; empty in the `names` dialect. */
  readonly netCodes: ReadonlyMap<string, Dec>;
  /** Ordered by name: `F.Cu`, `In1.Cu`, `In2.Cu`, …, `B.Cu`. */
  readonly copperLayers: readonly KicadCopperLayer[];
  readonly footprints: readonly KicadFootprint[];
  readonly edgeCuts: readonly KicadGraphic[];
  /** Graphics and texts on copper layers. */
  readonly copperGraphics: readonly KicadCopperGraphic[];
  readonly segments: readonly KicadSegment[];
  readonly arcs: readonly KicadArc[];
  readonly vias: readonly KicadVia[];
  readonly zones: readonly KicadZone[];
  /** The offset of the closing parenthesis of `(kicad_pcb …)`. */
  readonly rootEnd: number;
}
