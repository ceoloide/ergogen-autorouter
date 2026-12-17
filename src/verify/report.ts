import type { Point } from '../geom/point.js';
import type { ItemOrigin, LayerId, NetConnectivity, NetId } from '../model/board.js';

export type ViolationKind =
  | 'clearance'
  | 'short'
  | 'edge'
  | 'hole'
  | 'rule-area'
  | 'width'
  | 'via-padstack'
  | 'layer'
  | 'off-grid'
  | 'dangling'
  | 'input-changed';

export interface ItemRef {
  readonly kind: 'pad' | 'wire' | 'via' | 'outline' | 'cutout' | 'hole' | 'rule-area';
  /** Into the arrays of the board, or into the routed wiring when the origin is `router`. */
  readonly index: number;
  readonly origin: ItemOrigin | 'board';
  readonly net: NetId | null;
}

export interface Violation {
  readonly kind: ViolationKind;
  readonly layer: LayerId | null;
  readonly at: Point;
  readonly a: ItemRef;
  readonly b?: ItemRef;
  /** In units, like `required`. */
  readonly gap?: number;
  readonly required?: number;
}

export interface VerifyReport {
  /** The connections that are missing, over all nets. */
  readonly unrouted: number;
  /** One entry per net, in net order. */
  readonly nets: readonly NetConnectivity[];
  /** The violations that involve at least one item of origin `router`, and `input-changed`. */
  readonly routerIntroduced: readonly Violation[];
  readonly preExisting: readonly Violation[];
}
