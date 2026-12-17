import { describe, expect, it } from 'vitest';
import { mirrorLayerIndex, placeImagePoint, type Side } from '../../src/geom/transform.js';
import { rotationFromDecimalDegrees } from '../../src/geom/trig.js';
import { decimalToFine } from '../../src/geom/units.js';

const SIDES: readonly Side[] = ['front', 'back'];

describe('placeImagePoint', () => {
  // The shape point (10, 4) turned by 90° is (-4, 10), so the image-space point is (96, 60), or (-96, 60)
  // mirrored. Mirroring only the pin position would give (-104, 60).
  it.each<[Side, string, number, number]>([
    ['front', '0', 1096, 2060],
    ['front', '90', 940, 2096],
    ['front', '15', 1077, 2083], // 1000 + 77.1997, 2000 + 82.8022
    ['back', '0', 904, 2060],
    ['back', '90', 940, 1904],
    ['back', '15', 892, 2033], // 1000 - 108.2580, 2000 + 33.1089
  ])('%s at %s°, offset shape point on a pin turned by 90°', (side, degrees, x, y) => {
    const placement = { at: { x: 1000, y: 2000 }, rotation: rotationFromDecimalDegrees(degrees), side };
    expect(placeImagePoint({ x: 10, y: 4 }, rotationFromDecimalDegrees('90'), { x: 100, y: 50 }, placement)).toStrictEqual({ x, y });
  });

  it('snaps the sum, not its terms, and rounds ties to even', () => {
    const turn = rotationFromDecimalDegrees('0');
    const place = (shape: number, pin: number, at: number): number =>
      placeImagePoint({ x: shape, y: 0 }, turn, { x: pin, y: 0 }, { at: { x: at, y: 0 }, rotation: turn, side: 'front' }).x;
    expect(place(0.4, 0.4, 0.4)).toBe(1);
    expect(place(0.25, 0.25, 2)).toBe(2);
    expect(place(0.25, 0.25, 3)).toBe(4);
  });

  it('is within half a unit of an exact rational reference', () => {
    // cos and sin times 10^30.
    const turns: readonly (readonly [string, bigint, bigint])[] = [
      ['0', 10n ** 30n, 0n],
      ['90', 0n, 10n ** 30n],
      ['180', -(10n ** 30n), 0n],
      ['-90', 0n, -(10n ** 30n)],
      ['15', 965925826289068286749743199729n, 258819045102520762348898837624n],
      ['-75', 258819045102520762348898837624n, -965925826289068286749743199729n],
    ];
    let state = 7;
    const randomMilliunits = (limit: number): number => {
      state = (state * 48271) % 2147483647;
      return (state % (2 * limit + 1)) - limit;
    };
    const fine = (milliunits: number): number => decimalToFine(`${milliunits}e-3`, 1);

    for (const [pinDegrees, pinCos, pinSin] of turns) {
      for (const [degrees, cos, sin] of turns) {
        for (const side of SIDES) {
          for (let round = 0; round < 50; round += 1) {
            const [sx, sy] = [randomMilliunits(50_000_000), randomMilliunits(50_000_000)];
            const [px, py] = [randomMilliunits(1_000_000_000), randomMilliunits(1_000_000_000)];
            const [tx, ty] = [randomMilliunits(1_000_000_000), randomMilliunits(1_000_000_000)];
            const actual = placeImagePoint(
              { x: fine(sx), y: fine(sy) },
              rotationFromDecimalDegrees(pinDegrees),
              { x: fine(px), y: fine(py) },
              { at: { x: fine(tx), y: fine(ty) }, rotation: rotationFromDecimalDegrees(degrees), side },
            );

            // Image-space point in milliunits times 10^30, world point in milliunits times 10^60.
            const one = 10n ** 30n;
            const qx = (BigInt(px) * one + pinCos * BigInt(sx) - pinSin * BigInt(sy)) * (side === 'back' ? -1n : 1n);
            const qy = BigInt(py) * one + pinSin * BigInt(sx) + pinCos * BigInt(sy);
            const halfUnit = 500n * one * one;
            for (const [snapped, exact] of [
              [actual.x, BigInt(tx) * one * one + cos * qx - sin * qy],
              [actual.y, BigInt(ty) * one * one + sin * qx + cos * qy],
            ] as const) {
              const error = BigInt(snapped) * 1000n * one * one - exact;
              expect(error <= halfUnit && error >= -halfUnit, `${side} ${pinDegrees} ${degrees} round ${round}`).toBe(true);
            }
          }
        }
      }
    }
  });
});

describe('mirrorLayerIndex', () => {
  it('reverses the layer order on the back only', () => {
    expect([0, 1, 2, 3].map((i) => mirrorLayerIndex(i, 4, 'back'))).toEqual([3, 2, 1, 0]);
    expect([0, 1, 2, 3].map((i) => mirrorLayerIndex(i, 4, 'front'))).toEqual([0, 1, 2, 3]);
    expect(mirrorLayerIndex(0, 1, 'back')).toBe(0);
  });
});
