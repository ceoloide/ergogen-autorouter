import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type KExpr, type KList, readKicadSExpr } from '../../src/kicad/sexpr.js';
import { readFixture } from '../helpers/fixtures.js';

/** The list as nested arrays of token texts, head first; a quoted token is wrapped in `"`. */
function shape(expr: KExpr): unknown {
  if (expr.kind === 'atom') return expr.quoted ? `"${expr.text}"` : expr.text;
  return [expr.head, ...expr.items.map(shape)];
}

function read(text: string, options?: { lineComment?: string }): unknown[] {
  const { lists, diagnostics } = readKicadSExpr(text, options);
  expect(diagnostics).toEqual([]);
  return (lists ?? []).map(shape);
}

function* allLists(lists: readonly KList[]): Generator<KList> {
  const stack = [...lists];
  for (let list = stack.pop(); list !== undefined; list = stack.pop()) {
    yield list;
    for (const item of list.items) if (item.kind === 'list') stack.push(item);
  }
}

describe('readKicadSExpr', () => {
  it('reads nested lists and tokens in order', () => {
    expect(read('(a b (c 1 -2.5)(d)\n\t"e f")\n')).toEqual([['a', 'b', ['c', '1', '-2.5'], ['d'], '"e f"']]);
  });

  it('records whether a token was quoted, so (net 1) and (net "1") differ', () => {
    const { lists } = readKicadSExpr('(x (net 1) (net "1"))');
    expect(lists?.[0]?.items).toMatchObject([
      { head: 'net', items: [{ kind: 'atom', text: '1', quoted: false }] },
      { head: 'net', items: [{ kind: 'atom', text: '1', quoted: true }] },
    ]);
  });

  it('honours backslash escapes in quoted strings', () => {
    expect(read(String.raw`(s "a\"b" "c:\\dir\\" "l1\nl2" "t\tr\r" "\q" "" "(not a list)")`)).toEqual([
      ['s', '"a"b"', '"c:\\dir\\"', '"l1\nl2"', '"t\tr\r"', '"q"', '""', '"(not a list)"'],
    ]);
  });

  it('ends a bare token at a quote, a parenthesis or white space', () => {
    expect(read('(a F&B.Cu"x"y(z)\fw)')).toEqual([['a', 'F&B.Cu', '"x"', 'y', ['z'], 'w']]);
  });

  it('reads a quoted string that spans lines and keeps counting lines after it', () => {
    const { lists } = readKicadSExpr('(a "one\ntwo\\\nthree"\n  (b))');
    expect(lists?.[0]?.items).toMatchObject([
      { text: 'one\ntwo\nthree', pos: { line: 1, column: 4 } },
      { head: 'b', pos: { line: 4, column: 3 } },
    ]);
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('gives 1-based positions with %s line ends', (_name, eol) => {
    const { lists } = readKicadSExpr(['(a', '  (b', '    "c d" e))', ''].join(eol));
    expect(lists?.[0]).toMatchObject({
      pos: { line: 1, column: 1 },
      items: [{ head: 'b', pos: { line: 2, column: 3 }, items: [{ pos: { line: 3, column: 5 } }, { pos: { line: 3, column: 11 } }] }],
    });
  });

  it('reads several top-level lists, and an empty text as none', () => {
    expect(read('(version 1)\n(rule a (constraint clearance (min 0.2mm)))\n')).toEqual([
      ['version', '1'],
      ['rule', 'a', ['constraint', 'clearance', ['min', '0.2mm']]],
    ]);
    expect(read(' \n\t')).toEqual([]);
  });

  it('skips line comments only when asked, and never inside a quoted string', () => {
    const text = '# header (\n(version 1) # trailing )\n(rule "# not a comment" #x\n  (layer outer))';
    expect(read(text, { lineComment: '#' })).toEqual([['version', '1'], ['rule', '"# not a comment"', ['layer', 'outer']]]);
    expect(readKicadSExpr(text).diagnostics).toMatchObject([{ code: 'top-level-atom', pos: { line: 1, column: 1 } }]);
    expect(read('(a b#c)', { lineComment: '#' })).toEqual([['a', 'b#c']]);
  });

  it('gives offsets such that text.slice(start, end) reproduces every list', () => {
    const text = '(a (b "c ) d" (e))\r\n\t(f\n"g\\")"))  (h)';
    const { lists } = readKicadSExpr(text);
    const slices = [...allLists(lists ?? [])].map(({ start, end }) => text.slice(start, end)).sort();
    expect(slices).toEqual(['(a (b "c ) d" (e))\r\n\t(f\n"g\\")"))', '(b "c ) d" (e))', '(e)', '(f\n"g\\")")', '(h)']);
  });

  it.each(readdirSync(new URL('../fixtures/kicad/reader/', import.meta.url)))(
    'reproduces every list of %s from its offsets',
    (name) => {
      const text = readFixture(`kicad/reader/${name}`);
      const { lists, diagnostics } = readKicadSExpr(text);
      expect(diagnostics).toEqual([]);
      for (const list of allLists(lists ?? [])) {
        const slice = text.slice(list.start, list.end);
        const reread = readKicadSExpr(slice).lists;
        expect(reread?.map(shape)).toEqual([shape(list)]);
        expect(reread?.[0]?.end).toBe(slice.length);
      }
    },
  );

  it('reads nesting far deeper than the call stack allows', () => {
    const depth = 200_000;
    const { lists, diagnostics } = readKicadSExpr(`${'(a '.repeat(depth)}x${')'.repeat(depth)}`);
    expect(diagnostics).toEqual([]);
    let count = 0;
    for (let list: KExpr | undefined = lists?.[0]; list?.kind === 'list'; list = list.items[0]) count += 1;
    expect(count).toBe(depth);
  });

  it.each([
    ['unterminated-string', '(a "b)', { line: 1, column: 4 }],
    ['unterminated-string', '(a "b\\', { line: 1, column: 4 }],
    ['unterminated-list', '(a (b c)', { line: 1, column: 1 }],
    ['unexpected-close', '(a))', { line: 1, column: 4 }],
    ['missing-list-head', '(a ())', { line: 1, column: 4 }],
    ['missing-list-head', '(a (("b")))', { line: 1, column: 5 }],
    ['missing-list-head', '("a" b)', { line: 1, column: 2 }],
    ['top-level-atom', '(a) b', { line: 1, column: 5 }],
  ])('reports %s for %j and returns no lists', (code, text, pos) => {
    const { lists, diagnostics } = readKicadSExpr(text);
    expect(lists).toBeUndefined();
    expect(diagnostics).toEqual([{ severity: 'error', code, message: expect.any(String), pos }]);
  });
});
