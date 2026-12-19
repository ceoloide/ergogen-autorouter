import type { Dec } from '../dsn/document.js';
import type { Point } from '../geom/point.js';
import type { Shape } from '../geom/shapes.js';
import type { Side } from '../geom/transform.js';

// All coordinates and lengths are integer units in world space.

/** Index into `Board.nets`. */
export type NetId = number;
/** Index into `Board.layers`: DSN order, 0 is the front. */
export type LayerId = number;
export type ItemOrigin = 'input' | 'router';

export interface Layer {
  readonly id: LayerId;
  readonly name: string;
  readonly type: 'signal' | 'power' | 'jumper';
  /** False only for a `power` layer that carries at least one plane. */
  readonly routable: boolean;
}

export interface NetClass {
  readonly name: string;
  readonly width: number;
  readonly clearance: number;
  /** Index into `Board.vias`: the primary via of the class, which is `vias[0]`. */
  readonly via: number;
  /** Indices into `Board.vias`: every via that the class may use, each once (length >= 1). */
  readonly vias: readonly number[];
}

/** A through, blind or buried via: one centred circle of this diameter on each of its layers. */
export interface ViaPadstack {
  readonly name: string;
  readonly diameter: number;
  /** The adjacent layers that the via spans, in ascending order: at least two, or the one layer of a one-layer board. */
  readonly layers: readonly LayerId[];
}

export interface Net {
  readonly id: NetId;
  readonly name: string;
  /** Index into `Board.classes`. */
  readonly classId: number;
  /** Indices into `Board.pads`. */
  readonly pads: readonly number[];
}

export interface Component {
  readonly ref: string;
  readonly image: string;
  readonly at: Point;
  readonly side: Side;
  readonly rotation: Dec;
}

export interface Pad {
  /** Index into `Board.pads`. */
  readonly id: number;
  readonly ref: string;
  readonly pin: string;
  readonly net: NetId | null;
  /** The pin position. The copper may be offset from it. */
  readonly center: Point;
  /** Whether the copper is on exactly one layer. */
  readonly smd: boolean;
  readonly copper: readonly { readonly layer: LayerId; readonly shape: Shape }[];
}

export interface Wire {
  readonly net: NetId | null;
  readonly layer: LayerId;
  readonly width: number;
  readonly points: readonly Point[];
  readonly origin: ItemOrigin;
}

export interface Via {
  readonly net: NetId | null;
  readonly at: Point;
  /** Index into `Board.vias`. */
  readonly via: number;
  readonly origin: ItemOrigin;
}

export interface Wiring {
  readonly wires: readonly Wire[];
  readonly vias: readonly Via[];
}

export const EMPTY_WIRING: Wiring = { wires: [], vias: [] };

export interface Outline {
  /** An inverted region: everything outside the board. */
  readonly shape: Shape;
  readonly enforced: boolean;
}

export interface Cutout {
  readonly shape: Shape;
  /** The net that this does not obstruct. */
  readonly exemptNet: NetId | null;
}

/** An unplated hole through every layer. */
export interface Hole {
  /** A circle. */
  readonly shape: Shape;
  /** The net that this does not obstruct. */
  readonly exemptNet: NetId | null;
}

export interface RuleArea {
  readonly layer: LayerId;
  readonly shape: Shape;
  readonly blocks: 'wires-and-vias' | 'vias';
  readonly enforced: boolean;
}

export interface Plane {
  readonly net: NetId;
  readonly layer: LayerId;
  /** The polygon minus its windows. */
  readonly shape: Shape;
}

export interface Board {
  readonly id: string;
  readonly host: { readonly cad?: string; readonly version?: string };
  readonly layers: readonly Layer[];
  readonly nets: readonly Net[];
  readonly classes: readonly NetClass[];
  readonly vias: readonly ViaPadstack[];
  readonly defaults: { readonly width: number; readonly clearance: number; readonly smdSmdClearance: number | null };
  readonly components: readonly Component[];
  readonly pads: readonly Pad[];
  readonly outline: Outline | null;
  readonly cutouts: readonly Cutout[];
  readonly holes: readonly Hole[];
  readonly ruleAreas: readonly RuleArea[];
  readonly planes: readonly Plane[];
  /** The wiring of the DSN. Every item has origin `input`. */
  readonly wiring: Wiring;
}

/** A connected part of a net. The numbers are indices into the arrays of the board and of the routed wiring. */
export interface NetComponent {
  readonly pads: readonly number[];
  readonly planes: readonly number[];
  readonly inputWires: readonly number[];
  readonly inputVias: readonly number[];
  readonly routedWires: readonly number[];
  readonly routedVias: readonly number[];
}

export interface NetConnectivity {
  readonly net: NetId;
  readonly components: readonly NetComponent[];
  readonly unrouted: number;
}
