import type { Diagnostic, SourcePos } from '../dsn/diagnostics.js';

export type KExpr = KAtom | KList;

/** One token. `text` is unescaped; `quoted` tells `(net 1)` from `(net "1")`. */
export interface KAtom {
  readonly kind: 'atom';
  readonly text: string;
  readonly quoted: boolean;
  readonly pos: SourcePos;
}

export interface KList {
  readonly kind: 'list';
  /** The first token, which is never quoted. */
  readonly head: string;
  /** Everything after the head. */
  readonly items: readonly KExpr[];
  /** Offsets in the source text: `text.slice(start, end)` is the list, parentheses included. */
  readonly start: number;
  readonly end: number;
  /** The position of the opening parenthesis. */
  readonly pos: SourcePos;
}

interface OpenList {
  readonly start: number;
  readonly pos: SourcePos;
  readonly items: KExpr[];
  head?: string;
}

const isBlank = (char: string): boolean =>
  char === ' ' || char === '\t' || char === '\r' || char === '\f' || char === '\v';

/** `char` is empty at the end of the text. */
const endsBareToken = (char: string): boolean =>
  char === '' || char === '\n' || char === '(' || char === ')' || char === '"' || isBlank(char);

/** What `\<char>` stands for in a quoted string; any other escaped character stands for itself. */
const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t' };

/**
 * Reads the top-level lists of a KiCad S-expression file, such as the one `(kicad_pcb …)` of a board
 * or the `(version …)` and `(rule …)` lists of a `.kicad_dru`. A quoted string may span lines and
 * honours backslash escapes. With `lineComment`, a token that starts with it comments out the rest of
 * its line. It stops at the first error, and `lists` is absent iff there is one. Nesting is tracked on
 * an explicit stack, so no input overflows the call stack.
 */
export function readKicadSExpr(
  text: string,
  options: { readonly lineComment?: string } = {},
): { lists?: readonly KList[]; diagnostics: Diagnostic[] } {
  const { lineComment } = options;
  const open: OpenList[] = [];
  const lists: KList[] = [];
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
    if (lineComment !== undefined && lineComment !== '' && text.startsWith(lineComment, index)) {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline;
      continue;
    }

    const parent = open.at(-1);
    if (char === '(') {
      if (parent !== undefined && parent.head === undefined) return fail('missing-list-head', 'a list must start with a keyword');
      open.push({ start: index, pos: here(), items: [] });
      index += 1;
      continue;
    }
    if (char === ')') {
      if (parent === undefined) return fail('unexpected-close', '")" without a matching "("');
      const { head, items, start, pos } = parent;
      if (head === undefined) return fail('missing-list-head', 'a list must start with a keyword', pos);
      index += 1;
      const list: KList = { kind: 'list', head, items, start, end: index, pos };
      open.pop();
      const outer = open.at(-1);
      if (outer === undefined) lists.push(list);
      else outer.items.push(list);
      continue;
    }

    if (parent === undefined) return fail('top-level-atom', 'every token must be inside a list');
    const pos = here();
    let token: string;
    const quoted = char === '"';
    if (quoted) {
      const parts: string[] = [];
      let from = index + 1;
      let end = from;
      for (;;) {
        const next = text.charAt(end);
        if (next === '') return fail('unterminated-string', 'a quoted string is never closed', pos);
        if (next === '"') break;
        if (next === '\n') {
          line += 1;
          lineStart = end + 1;
        }
        if (next === '\\') {
          const escaped = text.charAt(end + 1);
          if (escaped === '') return fail('unterminated-string', 'a quoted string is never closed', pos);
          if (escaped === '\n') {
            line += 1;
            lineStart = end + 2;
          }
          parts.push(text.slice(from, end), ESCAPES[escaped] ?? escaped);
          end += 2;
          from = end;
          continue;
        }
        end += 1;
      }
      parts.push(text.slice(from, end));
      token = parts.join('');
      index = end + 1;
    } else {
      let end = index;
      while (!endsBareToken(text.charAt(end))) end += 1;
      token = text.slice(index, end);
      index = end;
    }
    if (parent.head !== undefined) parent.items.push({ kind: 'atom', text: token, quoted, pos });
    else if (quoted) return fail('missing-list-head', 'a list must start with a keyword, not a quoted string', pos);
    else parent.head = token;
  }

  const unclosed = open.at(-1);
  if (unclosed !== undefined) return fail('unterminated-list', `"(${unclosed.head ?? ''}" is never closed`, unclosed.pos);
  return { lists, diagnostics: [] };
}
