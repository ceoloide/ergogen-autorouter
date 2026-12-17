import type { Diagnostic, SourcePos } from './diagnostics.js';

export interface Segment {
  readonly text: string;
  readonly quoted: boolean;
}

export type SExpr = SAtom | SList;

/** One token. Quotes are lexical only: `text` is the concatenation of the adjacent quoted and bare `segments`. */
export interface SAtom {
  readonly kind: 'atom';
  readonly text: string;
  readonly segments: readonly Segment[];
  readonly pos: SourcePos;
}

export interface SList {
  readonly kind: 'list';
  readonly head: string;
  /** Everything after the head. */
  readonly items: readonly SExpr[];
  /** The position of the opening parenthesis. */
  readonly pos: SourcePos;
  /** The free text of the `(PN …)` of a `place`, as written; `items` is empty then. */
  readonly raw?: string;
}

interface OpenList {
  readonly pos: SourcePos;
  readonly items: SExpr[];
  head?: string;
}

const isBlank = (char: string): boolean =>
  char === ' ' || char === '\t' || char === '\r' || char === '\f' || char === '\v';

/** `char` is empty at the end of the text. */
const endsToken = (char: string): boolean =>
  char === '' || char === '\n' || char === '(' || char === ')' || isBlank(char);

/**
 * Reads the single list that makes up a Specctra file. It stops at the first error, and `root` is
 * absent iff there is one. Nesting is tracked on an explicit stack, so no input overflows the call stack.
 */
export function readSExpr(text: string): { root?: SList; diagnostics: Diagnostic[] } {
  const open: OpenList[] = [];
  let root: SList | undefined;
  let quote = '"';
  let index = 0;
  let line = 1;
  let lineStart = 0;

  const here = (): SourcePos => ({ line, column: index - lineStart + 1 });
  const fail = (code: string, message: string, pos = here()): { diagnostics: Diagnostic[] } => ({
    diagnostics: [{ severity: 'error', code, message, pos }],
  });

  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '\n') {
      index += 1;
      line += 1;
      lineStart = index;
      continue;
    }
    if (isBlank(char)) {
      index += 1;
      continue;
    }
    if (root !== undefined) return fail('trailing-content', 'unexpected text after the closing parenthesis of the file');

    const parent = open.at(-1);
    if (char === '(') {
      if (parent !== undefined && parent.head === undefined) return fail('missing-list-head', 'a list must start with a keyword');
      if (parent?.head === 'place' && text.startsWith('PN', index + 1) && endsToken(text.charAt(index + 3))) {
        // A part number is written unescaped and may contain quotes and parentheses, so only the end
        // of the line delimits it: the last two parentheses there close `PN` and `place`.
        const newline = text.indexOf('\n', index);
        let end = newline === -1 ? text.length : newline;
        if (text.charAt(end - 1) === '\r') end -= 1;
        const rest = text.slice(index + 3, end);
        if (!rest.endsWith('))')) return fail('pn-unterminated', 'a line with "(PN" must end in "))"');
        parent.items.push({ kind: 'list', head: 'PN', items: [], pos: here(), raw: rest.slice(0, -2).replace(/^[ \t]/, '') });
        index = end - 1;
        continue;
      }
      open.push({ pos: here(), items: [] });
      index += 1;
      continue;
    }
    if (char === ')') {
      if (parent === undefined) return fail('unexpected-close', '")" without a matching "("');
      const { head, items, pos } = parent;
      if (head === undefined) return fail('missing-list-head', 'a list must start with a keyword', pos);
      const list: SList = { kind: 'list', head, items, pos };
      open.pop();
      const outer = open.at(-1);
      if (outer === undefined) root = list;
      else outer.items.push(list);
      index += 1;
      continue;
    }

    if (parent === undefined) return fail('missing-root-list', 'the file must start with "("');
    const pos = here();
    const segments: Segment[] = [];
    if (parent.head === 'string_quote' && text.charAt(index + 1) === ')' && !/\w/.test(char)) {
      // `(string_quote ")` declares the quote character with a single, unbalanced one.
      quote = char;
      segments.push({ text: char, quoted: false });
      index += 1;
    }
    while (!endsToken(text.charAt(index))) {
      const quoted = text.charAt(index) === quote;
      const start = quoted ? index + 1 : index;
      let end = start;
      if (quoted) {
        while (end < text.length && text.charAt(end) !== quote && text.charAt(end) !== '\n') end += 1;
        if (text.charAt(end) !== quote) return fail('unterminated-string', 'a quoted string must end on the line it starts on');
      } else {
        while (!endsToken(text.charAt(end)) && text.charAt(end) !== quote) end += 1;
      }
      segments.push({ text: text.slice(start, end), quoted });
      index = quoted ? end + 1 : end;
    }
    const token = segments.map((segment) => segment.text).join('');
    if (parent.head === undefined) parent.head = token;
    else parent.items.push({ kind: 'atom', text: token, segments, pos });
  }

  const unclosed = open.at(-1);
  if (unclosed !== undefined) return fail('unterminated-list', `"(${unclosed.head ?? ''}" is never closed`, unclosed.pos);
  if (root === undefined) return fail('missing-root-list', 'the file is empty');
  return { root, diagnostics: [] };
}
