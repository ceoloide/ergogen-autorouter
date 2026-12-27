import { describe, expect, it } from 'vitest';
import {
  DRU_ITEM_KINDS,
  DruConditionError,
  type DruItemKind,
  evaluateDruCondition,
  parseDruCondition,
  type Truth,
} from '../../../src/kicad/dru-condition.js';

/** The truth of a condition on one item of each kind, in the order of `DRU_ITEM_KINDS`. */
const onEachKind = (text: string): Truth[] => {
  const condition = parseDruCondition(text);
  return DRU_ITEM_KINDS.map((kind) => evaluateDruCondition(condition, kind, null));
};

const onPair = (text: string, a: DruItemKind, b: DruItemKind): Truth => evaluateDruCondition(parseDruCondition(text), a, b);

/** The offset and message of the error a condition is rejected with. */
function rejection(text: string): { offset: number; message: string } {
  try {
    parseDruCondition(text);
  } catch (error) {
    if (error instanceof DruConditionError) return { offset: error.offset, message: error.message };
    throw error;
  }
  throw new Error(`"${text}" parsed`);
}

describe('parseDruCondition', () => {
  it('reads the understood terms either way round', () => {
    expect(parseDruCondition("A.Type == 'Pad'")).toEqual({ kind: 'match', item: 'A', property: 'Type', value: 'Pad', equal: true });
    expect(parseDruCondition('"SMD" != B.Pad_Type')).toEqual({ kind: 'match', item: 'B', property: 'Pad_Type', value: 'SMD', equal: false });
  });

  it('reads isPlated() of A and B', () => {
    expect(parseDruCondition('!A.isPlated() && B.isPlated()')).toEqual({
      kind: 'and',
      terms: [{ kind: 'not', operand: { kind: 'plated', item: 'A' } }, { kind: 'plated', item: 'B' }],
    });
  });

  it('binds ! tighter than comparisons, and && tighter than ||', () => {
    expect(parseDruCondition("A.Type == 'Via' || !(B.Type != 'Pad') && A.Type == 'Track'")).toEqual({
      kind: 'or',
      terms: [
        { kind: 'match', item: 'A', property: 'Type', value: 'Via', equal: true },
        {
          kind: 'and',
          terms: [
            { kind: 'not', operand: { kind: 'match', item: 'B', property: 'Type', value: 'Pad', equal: false } },
            { kind: 'match', item: 'A', property: 'Type', value: 'Track', equal: true },
          ],
        },
      ],
    });
    // `!A.Type` is a term of its own, so the comparison is not understood.
    expect(parseDruCondition("!A.Type == 'Pad'")).toEqual({ kind: 'unknown' });
  });

  it.each([
    "A.NetClass == 'Power'",
    "A.Type < 'Pad'",
    "A.Type == B.Type",
    "A.Type == 'Pad' == 'Pad'",
    "A.type == 'Pad'",
    "C.Type == 'Pad'",
    "A.Type.x == 'Pad'",
    "A.insideCourtyard('U1')",
    "A.existsOnLayer('F.Cu', 'B.Cu')",
    'A.Hole_Size > 0.3mm + 2 * 1mil',
    '-A.Width < -0.2mm',
    'isPlated()',
    'A.isPlated',
    "A.isPlated('x')",
    'A.isPlated() == 1',
    "'Pad'",
    'A.Type',
  ])('reads %s as one term that is not understood', (text) => {
    expect(parseDruCondition(text)).toEqual({ kind: 'unknown' });
  });

  it.each([
    ['', 0, 'the condition is empty'],
    ["A.Type == 'Pad", 10, 'a string is never closed'],
    ["A.Type == 'Pad' &&", 18, 'the condition ends too soon'],
    ["(A.Type == 'Pad'", 16, 'expected ")"'],
    ["A.Type == 'Pad')", 15, 'unexpected ")"'],
    ["A.Type = 'Pad'", 7, 'unexpected character "="'],
    ['A. == 1', 3, 'expected a property name after "."'],
    ['A.f(1,)', 6, 'unexpected ")"'],
    ["A.Type == 'Pad' 'Via'", 16, 'unexpected "Via"'],
  ])('rejects %j at offset %i', (text, offset, message) => {
    expect(rejection(text)).toEqual({ offset, message });
  });

  it('rejects nesting deeper than 100 levels without overflowing the stack', () => {
    expect(parseDruCondition(`${'('.repeat(100)}1${')'.repeat(100)}`)).toEqual({ kind: 'unknown' });
    expect(rejection(`${'('.repeat(101)}1${')'.repeat(101)}`)).toEqual({ offset: 101, message: 'the condition nests deeper than 100' });
    expect(rejection(`${'('.repeat(100_000)}1`).message).toBe('the condition nests deeper than 100');
    expect(rejection(`${'!'.repeat(100_000)}1`).message).toBe('the condition nests deeper than 100');
  });
});

describe('evaluateDruCondition', () => {
  it('gives the type of each kind; other items are no track, via or pad', () => {
    // track, via, pad-smd, pad-pth, pad-npth, other
    expect(onEachKind("A.Type == 'Track'")).toEqual(['yes', 'no', 'no', 'no', 'no', 'no']);
    expect(onEachKind("A.Type == 'Via'")).toEqual(['no', 'yes', 'no', 'no', 'no', 'no']);
    expect(onEachKind("A.Type == 'Pad'")).toEqual(['no', 'no', 'yes', 'yes', 'yes', 'no']);
    expect(onEachKind("A.Type != 'Pad'")).toEqual(['yes', 'yes', 'no', 'no', 'no', 'yes']);
    expect(onEachKind("A.Type == 'Zone'")).toEqual(['no', 'no', 'no', 'no', 'no', 'maybe']);
  });

  it('gives the pad type of each kind; SMD pads may be edge connectors, and items that are not pads have none', () => {
    expect(onEachKind("A.Pad_Type == 'SMD'")).toEqual(['no', 'no', 'maybe', 'no', 'no', 'no']);
    expect(onEachKind("A.Pad_Type == 'Through-hole'")).toEqual(['no', 'no', 'no', 'yes', 'no', 'no']);
    expect(onEachKind("A.Pad_Type == 'NPTH, mechanical'")).toEqual(['no', 'no', 'no', 'no', 'yes', 'no']);
    expect(onEachKind("A.Pad_Type != 'SMD'")).toEqual(['yes', 'yes', 'maybe', 'yes', 'yes', 'yes']);
    expect(onEachKind("A.Pad_Type == 'Edge connector'")).toEqual(['no', 'no', 'maybe', 'no', 'no', 'no']);
    expect(onEachKind("A.Pad_Type == 'Castellated'")).toEqual(['no', 'no', 'no', 'no', 'no', 'no']);
    expect(onEachKind("A.Pad_Type == ''")).toEqual(['maybe', 'maybe', 'no', 'no', 'no', 'maybe']);
  });

  it('cannot tell a name in other case, or one with a wildcard', () => {
    expect(onEachKind("A.Type == 'pad'")).toEqual(['no', 'no', 'maybe', 'maybe', 'maybe', 'no']);
    expect(onEachKind("A.Pad_Type == 'through-hole'")).toEqual(['no', 'no', 'no', 'maybe', 'no', 'no']);
    expect(onEachKind("A.Type == 'VIA'")).toEqual(['no', 'maybe', 'no', 'no', 'no', 'no']);
    expect(onEachKind("A.Pad_Type == 'smd'")).toEqual(['no', 'no', 'maybe', 'no', 'no', 'no']);
    expect(onEachKind("A.Type == 'T*'")).toEqual(DRU_ITEM_KINDS.map(() => 'maybe'));
    expect(onEachKind("A.Pad_Type != 'S?D'")).toEqual(DRU_ITEM_KINDS.map(() => 'maybe'));
  });

  it('takes vias and through-hole pads as plated, and items without a plated hole as not', () => {
    expect(onEachKind('A.isPlated()')).toEqual(['no', 'yes', 'no', 'yes', 'no', 'no']);
    expect(onEachKind('!A.isPlated()')).toEqual(['yes', 'no', 'yes', 'no', 'yes', 'yes']);
    expect(onPair("!A.isPlated() && B.Type == 'Track'", 'pad-npth', 'track')).toBe('yes');
    expect(onPair("!A.isPlated() && B.Type == 'Track'", 'via', 'track')).toBe('no');
    expect(onPair('B.isPlated()', 'track', 'via')).toBe('yes');
  });

  it('cannot tell a term on B for a constraint on one item', () => {
    expect(onEachKind("B.Type == 'Pad'")).toEqual(DRU_ITEM_KINDS.map(() => 'maybe'));
    expect(onEachKind('B.isPlated()')).toEqual(DRU_ITEM_KINDS.map(() => 'maybe'));
    expect(onEachKind("A.Type == 'Via' && B.Type == 'Pad'")).toEqual(['no', 'maybe', 'no', 'no', 'no', 'no']);
  });

  it('evaluates terms on A and B for a pair', () => {
    const text = "A.Type == 'Pad' && B.Type == 'Track'";
    expect(onPair(text, 'pad-smd', 'track')).toBe('yes');
    expect(onPair(text, 'track', 'pad-smd')).toBe('no');
    expect(onPair(text, 'other', 'track')).toBe('no');
    expect(onPair("A.Type == 'Zone' && B.Type == 'Track'", 'other', 'track')).toBe('maybe');
  });

  it('is three-valued under !, && and ||', () => {
    const unknown = "A.NetClass == 'Power'";
    expect(onEachKind(`!(${unknown})`)).toEqual(DRU_ITEM_KINDS.map(() => 'maybe'));
    expect(onEachKind(`A.Type == 'Track' && ${unknown}`)).toEqual(['maybe', 'no', 'no', 'no', 'no', 'no']);
    expect(onEachKind(`A.Type == 'Track' || ${unknown}`)).toEqual(['yes', 'maybe', 'maybe', 'maybe', 'maybe', 'maybe']);
    expect(onEachKind("A.Type == 'Track' || A.Type == 'Via'")).toEqual(['yes', 'yes', 'no', 'no', 'no', 'no']);
    expect(onEachKind("!(A.Type == 'Track' || A.Type == 'Via')")).toEqual(['no', 'no', 'yes', 'yes', 'yes', 'yes']);
  });
});
