import { describe, expect, it } from 'vitest';
import { resolvePinRef } from '../../../src/model/pin-refs.js';
import { buildClean, dsn, outcome, parse } from './dsn.js';

/** Resolves a pin reference as written in a DSN against `<ref> <pin>` pairs; the result is such a pair. */
function resolve(written: string, pins: readonly string[]): string | undefined {
  const pinRef = parse(dsn({ network: `(net N (pins ${written}))` })).network.nets[0]?.pins[0];
  if (pinRef === undefined) throw new Error('no pin reference');
  return resolvePinRef(pinRef, (ref, pin) => pins.find((known) => known === `${ref} ${pin}`));
}

describe('resolvePinRef', () => {
  it.each([
    ['R1-1', 'R1 1'],
    ['Gnd-Via_84-1', 'Gnd-Via_84 1'],
    ['"Gnd-Via_84"-1', 'Gnd-Via_84 1'],
    ['"Gnd-Via_84-1"', 'Gnd-Via_84 1'],
    ['U7-T_-', 'U7 T_-'],
    ['U7-"T_-"', 'U7 T_-'],
    ['A-B-C-D', 'A-B C-D'],
    ['R1-1@2', 'R1 1@2'],
    ['-1', ' 1'],
    ['R1-', 'R1 '],
  ])('%s is pin "%s"', (written, expected) => {
    expect(resolve(written, [expected])).toBe(expected);
  });

  it.each([
    ['"A-B"-1', 'A-B 1', 'A B-1'],
    ['A-"B-1"', 'A B-1', 'A-B 1'],
  ])('prefers the - outside quotes in %s', (written, expected, other) => {
    expect(resolve(written, [expected, other])).toBe(expected);
    expect(resolve(written, [other, expected])).toBe(expected);
    expect(resolve(written, [other])).toBe(other);
  });

  it.each(['A-B-1', '"A-B-1"'])('takes the leftmost of two equal splits in %s', (written) => {
    expect(resolve(written, ['A-B 1', 'A B-1'])).toBe('A B-1');
  });

  it.each(['R1', 'R1-2', 'R2-1', '"R1"1'])('has no valid split for %s', (written) => {
    expect(resolve(written, ['R1 1'])).toBeUndefined();
  });
});

describe('pin references of a board', () => {
  const library = '(image I (pin V 1 0 0)) (image J (pin V 2 0 0))';

  it('looks a pin up in the image of its own component', () => {
    const placement = '(component I (place A 0 0 front 0)) (component J (place A-1 900 0 front 0))';
    const board = buildClean(dsn({ library, placement, network: '(net N (pins A-1-2 A-1))' }));
    expect(board.nets[0]?.pads).toEqual([1, 0]);
    expect(outcome(dsn({ library, placement, network: '(net N (pins A-2))' }))).toEqual(['error pin-ref-unresolved']);
  });

  it('is an error for an image that is in the library but not placed', () => {
    expect(outcome(dsn({ library, network: '(net N (pins A-1 B-2))' }))).toEqual(['error pin-ref-unresolved', 'error pin-ref-unresolved']);
  });
});
