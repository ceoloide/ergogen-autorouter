import { umToUnits } from '../geom/units.js';
import type { Board, NetClass, NetId } from './board.js';

/** Overrides in µm. */
export interface RuleOptions {
  /** To the outline and to cutouts. Default: the clearance of the net's class. */
  edgeClearance?: number;
  /** To unplated holes. Default: the clearance of the net's class. */
  holeClearance?: number;
  /** The narrowest wire that may leave a pad. Default: 100 µm, or the width of the net's class if that is less. */
  minNeckWidth?: number;
}

export type ClearanceItem =
  | { readonly kind: 'pad'; readonly net: NetId | null; readonly smd: boolean }
  | { readonly kind: 'wire' | 'via'; readonly net: NetId | null };

/** The rules of a board. Every result is in units; the net `null` takes the structure defaults. */
export interface Rules {
  /** The clearance between two items of different nets. */
  required(a: ClearanceItem, b: ClearanceItem): number;
  edgeClearance(net: NetId | null): number;
  holeClearance(net: NetId | null): number;
  minNeckWidth(net: NetId): number;
  wireWidth(net: NetId): number;
  viaDiameter(net: NetId): number;
}

const DEFAULT_MIN_NECK_WIDTH_UM = 100;

const isSmdPad = (item: ClearanceItem): boolean => item.kind === 'pad' && item.smd;

/** The one lookup of clearances and widths, for router and verifier alike. */
export function resolveRules(board: Board, options: RuleOptions = {}): Rules {
  const { clearance: defaultClearance, smdSmdClearance } = board.defaults;
  const classOf = (net: NetId): NetClass => {
    const found = board.classes[board.nets[net]?.classId ?? -1];
    if (found === undefined) throw new RangeError(`the board has no net ${net}, or the net has no class`);
    return found;
  };
  const clearanceOf = (net: NetId | null): number => (net === null ? defaultClearance : classOf(net).clearance);
  const override = (um: number | undefined): number | undefined => (um === undefined ? undefined : umToUnits(um));
  const edge = override(options.edgeClearance);
  const hole = override(options.holeClearance);
  const neck = override(options.minNeckWidth);

  return {
    required: (a, b) =>
      smdSmdClearance !== null && isSmdPad(a) && isSmdPad(b)
        ? smdSmdClearance
        : Math.max(clearanceOf(a.net), clearanceOf(b.net)),
    edgeClearance: (net) => edge ?? clearanceOf(net),
    holeClearance: (net) => hole ?? clearanceOf(net),
    minNeckWidth: (net) => neck ?? Math.min(umToUnits(DEFAULT_MIN_NECK_WIDTH_UM), classOf(net).width),
    wireWidth: (net) => classOf(net).width,
    viaDiameter: (net) => {
      const via = board.vias[classOf(net).via];
      if (via === undefined) throw new RangeError(`the class of net ${net} has no via`);
      return via.diameter;
    },
  };
}
