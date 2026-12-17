import { describe, expect, it } from 'vitest';
import { type SExpr, readSExpr } from '../../src/dsn/sexpr.js';

/** The list as nested arrays of token texts, head first. */
function shape(expr: SExpr): unknown {
  return expr.kind === 'atom' ? expr.text : [expr.head, ...expr.items.map(shape)];
}

function read(text: string): unknown {
  const { root, diagnostics } = readSExpr(text);
  expect(diagnostics).toEqual([]);
  return root && shape(root);
}

describe('readSExpr', () => {
  it('reads nested lists and tokens in order', () => {
    expect(read('(a b (c 1 2)(d)\n  e)\n')).toEqual(['a', 'b', ['c', '1', '2'], ['d'], 'e']);
  });

  it('reads `"` as the quote before any (string_quote ") and after it', () => {
    expect(read('(pcb "C:\\a b\\(1).dsn"\n  (parser\n    (string_quote ")\n    (host_cad "KiCad\'s Pcbnew")))')).toEqual([
      'pcb',
      'C:\\a b\\(1).dsn',
      ['parser', ['string_quote', '"'], ['host_cad', "KiCad's Pcbnew"]],
    ]);
  });

  it('uses the quote character that string_quote declares', () => {
    expect(read("(pcb (string_quote ') (a 'b c' 5\"))")).toEqual(['pcb', ['string_quote', "'"], ['a', 'b c', '5"']]);
  });

  it('concatenates adjacent quoted and bare segments into one token', () => {
    const { root } = readSExpr('(pins "Gnd-Via_84"-1 U7-"T_-" a"b c""d"e "")');
    expect(root?.items).toMatchObject([
      { text: 'Gnd-Via_84-1', segments: [{ text: 'Gnd-Via_84', quoted: true }, { text: '-1', quoted: false }] },
      { text: 'U7-T_-', segments: [{ text: 'U7-', quoted: false }, { text: 'T_-', quoted: true }] },
      {
        text: 'ab cde',
        segments: [
          { text: 'a', quoted: false },
          { text: 'b c', quoted: true },
          { text: 'd', quoted: true },
          { text: 'e', quoted: false },
        ],
      },
      { text: '', segments: [{ text: '', quoted: true }] },
    ]);
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('gives 1-based positions with %s line ends', (_name, eol) => {
    const { root } = readSExpr(['(a', '  (b', '    "c d" e))', ''].join(eol));
    expect(root).toMatchObject({
      pos: { line: 1, column: 1 },
      items: [{ head: 'b', pos: { line: 2, column: 3 }, items: [{ pos: { line: 3, column: 5 } }, { pos: { line: 3, column: 11 } }] }],
    });
  });

  it('treats PN as free text only directly inside place', () => {
    expect(readSExpr('(place R1 (PN a "b) c))').root?.items[1]).toMatchObject({ head: 'PN', items: [], raw: 'a "b) c' });
    expect(readSExpr('(a (PN b c) (PNX d))').root?.items).toMatchObject([
      { head: 'PN', items: [{ text: 'b' }, { text: 'c' }] },
      { head: 'PNX' },
    ]);
    expect(read('(place R1 (PNX d) e)')).toEqual(['place', 'R1', ['PNX', 'd'], 'e']);
  });

  it.each([
    ['missing-root-list', '', 1, 1],
    ['missing-root-list', ' \n pcb', 2, 2],
    ['unexpected-close', ')', 1, 1],
    ['missing-list-head', '(a ())', 1, 4],
    ['missing-list-head', '(a ((b) c))', 1, 5],
    ['unterminated-list', '(a\n (b c)\n (d', 3, 2],
    ['unterminated-string', '(a "b\n c")', 1, 4],
    ['unterminated-string', '(a (string_quote "', 1, 18],
    ['trailing-content', '(a)\n(b)', 2, 1],
    ['trailing-content', '(a))', 1, 4],
  ])('reports %s for %j', (code, text, line, column) => {
    const result = readSExpr(text);
    expect(result.diagnostics).toMatchObject([{ severity: 'error', code, pos: { line, column } }]);
    expect(result.root).toBeUndefined();
  });

  it('reads nesting far deeper than the call stack', () => {
    const depth = 200_000;
    expect(readSExpr('(a'.repeat(depth) + ')'.repeat(depth)).diagnostics).toEqual([]);
    expect(readSExpr('(a'.repeat(depth)).diagnostics).toMatchObject([{ code: 'unterminated-list' }]);
  });
});
