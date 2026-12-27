import type { Dec } from '../dsn/document.js';
import { contains } from '../geom/distance.js';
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
  /** Whether the DSN gives the pad no net, and `net` is that of copper that it overlaps. Then `withoutAdoption` applies. */
  readonly adopted?: true;
  /** The pin position. The copper may be offset from it. */
  readonly center: Point;
  /** Whether the copper is on exactly one layer. */
  readonly smd: boolean;
  readonly copper: readonly PadCopper[];
}

export interface PadCopper {
  readonly layer: LayerId;
  readonly shape: Shape;
  /**
   * Where a wire may end in `shape`, if not anywhere: the anchor of a KiCad custom pad. The DSN has the convex hull of
   * such a pad, which also covers what lies between its anchor and its other shapes. It need not lie in `shape`, so a
   * wire may end only in both (`canLandIn`).
   */
  readonly landing?: Shape;
}

/** Whether a wire may end at p in a piece of copper: in its shape, and in its landing if it has one. */
export const canLandIn = ({ shape, landing }: Pick<PadCopper, 'shape' | 'landing'>, p: Point): boolean =>
  contains(shape, p) && (landing === undefined || contains(landing, p));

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

/**
 * Whether routing must join the component to the rest of its net: it has a pad, or a via of the input wiring, which is
 * there to be connected. Input wires alone are not enough: on a routed board, they can be pieces that a plane joined,
 * where the DSN no longer has the plane.
 */
export const needsConnection = ({ pads, inputVias }: NetComponent): boolean => pads.length > 0 || inputVias.length > 0;

export interface NetConnectivity {
  readonly net: NetId;
  readonly components: readonly NetComponent[];
  readonly unrouted: number;
}
