import type { Diagnostic, SourcePos } from './diagnostics.js';
import type { Dec, DsnXY } from './document.js';
import type { SAtom, SList } from './sexpr.js';

// The optional parts do not overlap, so a long run of digits cannot make this backtrack.
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** What one parse has reported so far. Entries are in visiting order, not in source order. */
export interface Log {
  readonly diagnostics: (Diagnostic & { readonly pos: SourcePos })[];
  readonly unknownKeywords: { readonly path: string; readonly pos: SourcePos }[];
}

/**
 * A list being parsed: its tokens are read in order, then `children` or `end` finishes it.
 *
 * A missing or malformed token is logged as an error and read as a placeholder. Callers need no
 * check of their own, because an error means that the document is discarded.
 */
export class Node {
  private readonly atoms: readonly SAtom[];
  private taken = 0;

  constructor(
    readonly list: SList,
    readonly path: string,
    private readonly log: Log,
  ) {
    this.atoms = list.items.filter((item) => item.kind === 'atom');
  }

  error(code: string, message: string, pos = this.list.pos): void {
    this.log.diagnostics.push({ severity: 'error', code, message, path: this.path, pos });
  }

  hasMore(): boolean {
    return this.taken < this.atoms.length;
  }

  text(what: string): string {
    return this.take(what)?.text ?? '';
  }

  dec(what: string): Dec {
    const atom = this.take(what);
    if (atom === undefined) return '0';
    if (!DECIMAL.test(atom.text)) this.error('bad-number', `${what} "${atom.text}" is not a decimal number`, atom.pos);
    return atom.text;
  }

  xy(): DsnXY {
    return { x: this.dec('x'), y: this.dec('y') };
  }

  /** All remaining tokens. */
  rest(): readonly SAtom[] {
    const atoms = this.atoms.slice(this.taken);
    this.taken = this.atoms.length;
    return atoms;
  }

  /**
   * Finishes this list: every token must have been read, and its nested lists must be in `once` or
   * `many`. Any other nested list is logged as an unknown keyword and not descended into.
   */
  children<Head extends string>(once: readonly Head[], many: readonly Head[]): Children<Head> {
    const extra = this.atoms[this.taken];
    if (extra !== undefined) this.error('unexpected-value', `unexpected "${extra.text}" in "(${this.list.head}"`, extra.pos);
    const known: readonly string[] = [...once, ...many];
    const single: ReadonlySet<string> = new Set(once);
    const seen = new Set<string>();
    const nodes: Node[] = [];
    let hasUnknown = false;
    for (const item of this.list.items) {
      if (item.kind === 'atom') continue;
      const { head, pos } = item;
      const path = `${this.path}/${head}`;
      if (!known.includes(head)) {
        hasUnknown = true;
        this.log.diagnostics.push({ severity: 'warning', code: 'unknown-keyword', message: `unknown keyword "${head}"`, path, pos });
        this.log.unknownKeywords.push({ path, pos });
        continue;
      }
      const node = new Node(item, path, this.log);
      if (single.has(head) && seen.has(head)) node.error('duplicate-keyword', `"${head}" may occur only once here`);
      seen.add(head);
      nodes.push(node);
    }
    return new Children(this, nodes, hasUnknown);
  }

  /** Finishes a list that has no nested lists. */
  end(): void {
    this.children([], []);
  }

  private take(what: string): SAtom | undefined {
    const atom = this.atoms[this.taken];
    if (atom === undefined) this.error('missing-value', `"(${this.list.head}" has no ${what}`);
    else this.taken += 1;
    return atom;
  }
}

/** The known nested lists of a `Node`. */
export class Children<Head extends string> {
  constructor(
    private readonly parent: Node,
    private readonly nodes: readonly Node[],
    /** Whether the parent also holds a nested list that was logged as an unknown keyword. */
    readonly hasUnknown: boolean,
  ) {}

  /** The nested lists with one of these heads, in source order. */
  all(...heads: readonly Head[]): readonly Node[] {
    const wanted: readonly string[] = heads;
    return this.nodes.filter((node) => wanted.includes(node.list.head));
  }

  one(head: Head): Node | undefined {
    return this.all(head)[0];
  }

  required(head: Head): Node | undefined {
    const node = this.one(head);
    if (node === undefined) this.parent.error('missing-keyword', `"(${this.parent.list.head}" has no "(${head}"`);
    return node;
  }
}

/** The value of a list that holds one token, such as `(type signal)`. */
export function textOf(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  const text = node.text('value');
  node.end();
  return text;
}

/** The value of a list that holds one number, such as `(width 200)`. */
export function decOf(node: Node | undefined): Dec | undefined {
  if (node === undefined) return undefined;
  const dec = node.dec('value');
  node.end();
  return dec;
}
