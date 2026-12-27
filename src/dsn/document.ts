import type { SourcePos } from './diagnostics.js';
import type { Segment } from './sexpr.js';

/** A decimal number exactly as written in the file, such as `0.10000000000000001` or `-1.13687e-13`. */
export type Dec = string;

export interface DsnXY {
  readonly x: Dec;
  readonly y: Dec;
}

export type DsnShape =
  | { readonly kind: 'circle'; readonly layer: string; readonly diameter: Dec; readonly center?: DsnXY }
  | { readonly kind: 'rect'; readonly layer: string; readonly a: DsnXY; readonly b: DsnXY }
  | { readonly kind: 'path'; readonly layer: string; readonly width: Dec; readonly points: readonly DsnXY[] }
  | { readonly kind: 'polygon'; readonly layer: string; readonly width: Dec; readonly points: readonly DsnXY[] };

export interface DsnRule {
  readonly width?: Dec;
  readonly clearances: readonly { readonly value: Dec; readonly type?: string }[];
}

export interface DsnLayer {
  readonly name: string;
  readonly type: string;
  readonly index?: Dec;
}

export interface DsnArea {
  readonly id: string;
  readonly shape: DsnShape;
  readonly windows: readonly DsnShape[];
}

export interface DsnPlace {
  readonly ref: string;
  readonly x: Dec;
  readonly y: Dec;
  readonly side: 'front' | 'back';
  readonly rotation: Dec;
  /** The free text of `(PN …)` as written, including any quotes. */
  readonly pn?: string;
}

export interface DsnPin {
  readonly padstack: string;
  readonly rotation?: Dec;
  readonly name: string;
  readonly x: Dec;
  readonly y: Dec;
}

/** An unresolved `<ref>-<pin>`. Either part may contain `-`; `segments` tells which characters were quoted. */
export interface DsnPinRef {
  readonly text: string;
  readonly segments: readonly Segment[];
}

/** The content of a DSN file as written: source order, file units, nothing resolved or merged. */
export interface DsnDocument {
  readonly id: string;
  readonly parser: { readonly hostCad?: string; readonly hostVersion?: string };
  readonly resolution: { readonly unit: string; readonly value: Dec };
  readonly unit: string;
  readonly structure: {
    readonly layers: readonly DsnLayer[];
    readonly boundary: readonly DsnShape[];
    readonly planes: readonly (DsnArea & { readonly net: string })[];
    readonly keepouts: readonly DsnArea[];
    readonly viaKeepouts: readonly DsnArea[];
    /** Absent when the structure has none. */
    readonly wireKeepouts?: readonly DsnArea[];
    readonly vias: readonly string[];
    readonly rule: DsnRule;
  };
  readonly placement: readonly { readonly image: string; readonly places: readonly DsnPlace[] }[];
  readonly library: {
    readonly images: readonly {
      readonly id: string;
      readonly outlines: readonly DsnShape[];
      readonly pins: readonly DsnPin[];
      readonly keepouts: readonly DsnArea[];
      /** Absent when the image has none. */
      readonly viaKeepouts?: readonly DsnArea[];
      /** Absent when the image has none. */
      readonly wireKeepouts?: readonly DsnArea[];
    }[];
    readonly padstacks: readonly {
      readonly id: string;
      readonly shapes: readonly DsnShape[];
      /** The `(attach …)` value as written; absent when not given. */
      readonly attach?: string;
    }[];
  };
  readonly network: {
    readonly nets: readonly { readonly name: string; readonly pins: readonly DsnPinRef[] }[];
    readonly classes: readonly {
      readonly name: string;
      readonly nets: readonly string[];
      readonly useVia: readonly string[];
      readonly rule: DsnRule;
    }[];
  };
  readonly wiring: {
    readonly wires: readonly { readonly shape: DsnShape; readonly net?: string; readonly type?: string }[];
    readonly vias: readonly { readonly padstack: string; readonly at: DsnXY; readonly net?: string; readonly type?: string }[];
  };
  /** One entry per `unknown-keyword` warning, in source order. */
  readonly unknownKeywords: readonly { readonly path: string; readonly pos: SourcePos }[];
}
