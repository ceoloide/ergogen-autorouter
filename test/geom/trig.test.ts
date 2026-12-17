import { describe, expect, it } from 'vitest';
import { rotationFromDecimalDegrees } from '../../src/geom/trig.js';

describe('rotationFromDecimalDegrees', () => {
  it.each([
    ['0', 1, 0], ['90', 0, 1], ['180', -1, 0], ['270', 0, -1], ['360', 1, 0],
    ['-0', 1, 0], ['-90', 0, -1], ['-180', -1, 0], ['-270', 0, 1], ['-360', 1, 0],
    ['90.000000', 0, 1], ['9e1', 0, 1], ['450', 0, 1], ['-810', 0, -1],
  ])('is exact at %s°', (text, cos, sin) => {
    expect(rotationFromDecimalDegrees(text)).toStrictEqual({ cos, sin }); // tells -0 from 0
  });

  // Computed outside the repository with 70-digit decimal arithmetic.
  it.each([
    ['15', 0.965925826289068287, 0.258819045102520762],
    ['-15', 0.965925826289068287, -0.258819045102520762],
    ['30', 0.866025403784438647, 0.5],
    ['45', 0.707106781186547524, 0.707106781186547524],
    ['60', 0.5, 0.866025403784438647],
    ['7.5', 0.991444861373810411, 0.130526192220051592],
    ['89.999', 0.000017453292519057, 0.99999999984769129],
    ['90.001', -0.000017453292519057, 0.99999999984769129],
    ['123.456', -0.551296444285582434, 0.834309433314806589],
    ['135', -0.707106781186547524, 0.707106781186547524],
    ['195', -0.965925826289068287, -0.258819045102520762],
    ['-75', 0.258819045102520762, -0.965925826289068287],
    ['284.25', 0.246153293028993039, -0.969230909706754393],
    ['359.5', 0.999961923064171289, -0.008726535498373935],
    ['725', 0.996194698091745532, 0.087155742747658174],
    ['0.000001', 0.999999999999999848, 0.00000001745329252],
  ])('matches the golden constants at %s°', (text, cos, sin) => {
    const rotation = rotationFromDecimalDegrees(text);
    expect(Math.abs(rotation.cos - cos)).toBeLessThan(1e-12);
    expect(Math.abs(rotation.sin - sin)).toBeLessThan(1e-12);
  });

  it('agrees with the engine over the full turn', () => {
    for (let tenths = -3600; tenths <= 3600; tenths += 1) {
      const rotation = rotationFromDecimalDegrees(`${tenths / 10}`);
      const radians = (tenths / 1800) * Math.PI;
      expect(Math.abs(rotation.cos - Math.cos(radians)), `${tenths}`).toBeLessThan(1e-12);
      expect(Math.abs(rotation.sin - Math.sin(radians)), `${tenths}`).toBeLessThan(1e-12);
    }
  });

  it.each(['', 'north', '1.2.3', '90deg', '33554432'])('rejects %j', (text) => {
    expect(() => rotationFromDecimalDegrees(text)).toThrow(RangeError);
  });
});
