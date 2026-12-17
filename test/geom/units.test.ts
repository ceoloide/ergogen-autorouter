import { describe, expect, it } from 'vitest';
import { EPS, MAX_COORD, atLeast, decimalToFine, decimalToUnits, roundHalfEven, umToUnits } from '../../src/geom/units.js';

const MALFORMED = [
  '', ' ', '.', '-', '+', '-.', '1.2.3', '--1', '1-', ' 1', '1 ', '1\n', '1,5', '1_000', '0x10', 'abc', 'NaN', 'Infinity',
  'e5', '.e5', '1e', '1e+', '1e1.5', '1e1000000000', '1n', '١',
];

describe('roundHalfEven', () => {
  it.each([
    [0.5, 0], [1.5, 2], [2.5, 2], [3.5, 4],
    [-0.5, 0], [-1.5, -2], [-2.5, -2], [-3.5, -4],
    [0.49999999999999994, 0], [0.5000000000000001, 1],
    [-0.49999999999999994, 0], [-0.5000000000000001, -1],
    [7, 7], [-7, -7], [2.4, 2], [2.6, 3], [-2.4, -2], [-2.6, -3],
    [33554430.5, 33554430], [33554431.5, 33554432],
    [-0, 0], [-0.2, 0],
  ])('%d -> %d', (x, expected) => {
    expect(roundHalfEven(x)).toBe(expected); // toBe tells -0 from 0
  });
});

describe('decimalToUnits', () => {
  it.each([
    ['0.05', 0], ['0.15', 2], ['0.25', 2], ['0.35', 4],
    ['-0.05', 0], ['-0.15', -2], ['-0.25', -2], ['-0.35', -4],
    ['0.0500000000000000000000000001', 1], ['0.1499999999999999999999999999', 1],
    ['-0.0500000000000000000000000001', -1], ['-0.1499999999999999999999999999', -1],
    ['0', 0], ['-0', 0], ['-0.0', 0], ['007', 70], ['100', 1000], ['-53340.7', -533407],
    ['.5', 5], ['5.', 50], ['+5', 50],
  ])('rounds %s half-even at 10 units per one', (text, expected) => {
    expect(decimalToUnits(text, 10)).toBe(expected);
  });

  // KiCad writes the float residue of a zero coordinate into padstack shapes.
  it.each([
    ['1.13687e-13', 0], ['-2.84217e-14', 0], ['1.5e2', 1500], ['1.5E+2', 1500], ['25e-2', 2], ['1e-999', 0], ['0e999', 0],
  ])('reads the exponent of %s', (text, expected) => {
    expect(decimalToUnits(text, 10)).toBe(expected);
  });

  it('applies the scale before it rounds', () => {
    expect(decimalToUnits('0.00015', 10_000)).toBe(2);
    expect(decimalToUnits('1.25', 1)).toBe(1);
  });

  it('accepts exactly the results below MAX_COORD', () => {
    expect(decimalToUnits('33554431', 1)).toBe(MAX_COORD - 1);
    expect(decimalToUnits('-3355443.1', 10)).toBe(1 - MAX_COORD);
    expect(decimalToUnits('33554431.4999', 1)).toBe(MAX_COORD - 1);
    // 33554431.5 is a tie that rounds to the even 2^25.
    for (const text of ['33554431.5', '33554432', '-33554432', '3.3554432e7', '9'.repeat(400), '1e999', '-1e999']) {
      expect(() => decimalToUnits(text, 1), text).toThrow(RangeError);
    }
  });

  it.each(MALFORMED)('rejects %j', (text) => {
    expect(() => decimalToUnits(text, 10)).toThrow(RangeError);
  });
});

describe('decimalToFine', () => {
  it.each([
    ['0.05', 0.5], ['74.93', 749.3], ['-0.123456', -1.23456], ['0.1', 1], ['-0', 0], ['3355443.15', 33554431.5],
    ['1.13687e-13', 1.13687e-12], ['0.' + '3'.repeat(400), 10 / 3], ['1e-999', 0],
  ])('%s is the float64 nearest to the exact value', (text, expected) => {
    expect(decimalToFine(text, 10)).toBe(expected);
  });

  it('rejects out-of-bounds values', () => {
    for (const text of ['33554432', '-33554432', '1e999']) {
      expect(() => decimalToFine(text, 1), text).toThrow(RangeError);
    }
  });

  it.each(MALFORMED)('rejects %j', (text) => {
    expect(() => decimalToFine(text, 10)).toThrow(RangeError);
  });
});

describe('umToUnits', () => {
  it.each([[0, 0], [1, 10], [250, 2500], [0.1, 1], [0.05, 0], [0.15, 2], [0.25, 2], [-0.25, -2]])('%d µm -> %d units', (um, units) => {
    expect(umToUnits(um)).toBe(units);
  });
});

describe('atLeast', () => {
  it('tolerates a shortfall of EPS and no more', () => {
    expect(atLeast(2500, 2500)).toBe(true);
    expect(atLeast(2501, 2500)).toBe(true);
    expect(atLeast(2500 - EPS / 2, 2500)).toBe(true);
    expect(atLeast(2500 - EPS * 2, 2500)).toBe(false);
  });
});
