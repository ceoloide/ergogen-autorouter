import { decimalToFine, roundHalfEven } from './units.js';

/** A counter-clockwise rotation (y up). */
export interface Rotation {
  readonly cos: number;
  readonly sin: number;
}

/** 1 - z/(2·3) + z²/(2·3·4·5) - … for an odd `degree`, 1 - z/(1·2) + … for an even one. */
function alternatingSeries(z: number, degree: number): number {
  let sum = 1;
  for (let k = degree; k > 1; k -= 2) sum = 1 - (z / (k * (k - 1))) * sum;
  return sum;
}

/**
 * Parses an angle in degrees. Exact for multiples of 90°. Other angles use the Taylor polynomials of
 * sine and cosine, because `Math.sin` and `Math.cos` differ between JavaScript engines.
 * Throws `RangeError` if the text is malformed.
 */
export function rotationFromDecimalDegrees(text: string): Rotation {
  const degrees = decimalToFine(text, 1) % 360;
  const quarterTurns = roundHalfEven(degrees / 90);
  // In [-π/4, π/4], where the first omitted term is below 1e-18. It is 0 for a multiple of 90°.
  const x = (degrees - 90 * quarterTurns) * (Math.PI / 180);
  const sin = x * alternatingSeries(x * x, 17);
  const cos = alternatingSeries(x * x, 18);
  // Subtracting from 0 and adding 0 keep -0 out of the result.
  switch (quarterTurns & 3) {
    case 0:
      return { cos, sin: sin + 0 };
    case 1:
      return { cos: 0 - sin, sin: cos };
    case 2:
      return { cos: -cos, sin: 0 - sin };
    default:
      return { cos: sin + 0, sin: -cos };
  }
}
