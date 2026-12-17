/** One unit is 100 nm. Every stored coordinate is an integer number of units. */
export const UNIT_NM = 100;
/** Every stored coordinate `c` satisfies `|c| < MAX_COORD`. */
export const MAX_COORD = 2 ** 25;
/** Tolerance of distance comparisons, in units. */
export const EPS = 1e-3;
/** Guard band the router keeps on top of the required clearance, in units. */
export const GUARD = 2;

// The exponent is for float residue such as `1.13687e-13`, which KiCad writes into padstack shapes.
// Its length is capped so that a short text cannot ask for an enormous integer.
const DECIMAL = /^([+-]?)(?:(\d+)\.?(\d*)|\.(\d+))(?:[eE]([+-]?\d{1,3}))?$/;

/** The value of a decimal text times `unitsPerOne`, as an exact fraction with a positive denominator. */
function parseScaled(text: string, unitsPerOne: number): { readonly num: bigint; readonly den: bigint } {
  const match = DECIMAL.exec(text);
  if (match === null) throw new RangeError(`malformed decimal number "${text}"`);
  const [, sign, whole = '', fraction = '', bareFraction = '', exponent = '0'] = match;
  const digits = fraction + bareFraction;
  const magnitude = BigInt(whole + digits) * BigInt(unitsPerOne);
  const power = Number(exponent) - digits.length;
  return {
    num: (sign === '-' ? -magnitude : magnitude) * 10n ** BigInt(Math.max(power, 0)),
    den: 10n ** BigInt(Math.max(-power, 0)),
  };
}

function outOfBounds(text: string): RangeError {
  return new RangeError(`decimal number "${text}" is out of bounds: its magnitude must be below ${MAX_COORD} units`);
}

/** Rounds to the nearest integer, ties to the even one. Never returns -0. */
export function roundHalfEven(x: number): number {
  const floor = Math.floor(x);
  const rest = x - floor;
  const up = rest > 0.5 || (rest === 0.5 && floor % 2 !== 0);
  return up ? floor + 1 : floor + 0; // -0 + 0 is 0
}

/**
 * Converts a decimal text to units, rounding the exact value half-even. `unitsPerOne` is a positive integer.
 * Throws `RangeError` if the text is malformed or the result is not a valid stored coordinate.
 */
export function decimalToUnits(text: string, unitsPerOne: number): number {
  const { num, den } = parseScaled(text, unitsPerOne);
  const truncated = num / den;
  const twiceRest = 2n * (num % den);
  const twiceRestSize = twiceRest < 0n ? -twiceRest : twiceRest;
  const away = twiceRestSize > den || (twiceRestSize === den && truncated % 2n !== 0n);
  const units = Number(away ? truncated + (num < 0n ? -1n : 1n) : truncated);
  if (Math.abs(units) >= MAX_COORD) throw outOfBounds(text);
  return units;
}

/**
 * Converts a decimal text to units without snapping. Only for values that a transform snaps later.
 * Throws `RangeError` if the text is malformed or the magnitude is not below `MAX_COORD`.
 */
export function decimalToFine(text: string, unitsPerOne: number): number {
  const { num, den } = parseScaled(text, unitsPerOne);
  // The division keeps 128 fraction bits, so the conversion to float64 is the only rounding that matters.
  const units = Number((num << 128n) / den) / 2 ** 128;
  if (Math.abs(units) >= MAX_COORD) throw outOfBounds(text);
  return units;
}

/** Converts a public option in µm to units, rounding half-even. */
export function umToUnits(um: number): number {
  return roundHalfEven(um * (1000 / UNIT_NM));
}

/** `value >= bound` within `EPS`. Every comparison of a distance with a limit goes through this. */
export function atLeast(value: number, bound: number): boolean {
  return value >= bound - EPS;
}
