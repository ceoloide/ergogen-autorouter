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
  | 'input-changed'
  // Of the advanced rules: below the creepage distance over the surface, and coupled wires closer than their gap.
  | 'creepage'
  | 'diff-pair-gap';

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

/** A routed length or skew that misses its target. Not a violation: nothing is ripped up for it. */
export type ConstraintKind = 'length-min' | 'length-max' | 'length-match' | 'diff-pair-skew' | 'diff-pair-uncoupled';

export interface ConstraintIssue {
  readonly kind: ConstraintKind;
  readonly nets: readonly NetId[];
  readonly actualUm: number;
  /** The bound that `actualUm` misses, or the length that a match group aims at. */
  readonly targetUm: number;
  /** For `length-match`: how far from the target a length may be. */
  readonly toleranceUm?: number;
  /** The match group, or the named differential pair. */
  readonly group?: string;
}

/** A report with the constraints of the advanced rules. Internal until they join `VerifyReport`. */
export type VerifyResult = VerifyReport & { readonly constraints: readonly ConstraintIssue[] };
