/**
 * The `(condition "…")` of a `.kicad_dru` rule, read as a three-valued predicate over kinds of item. Only the type,
 * the pad type and `isPlated()` of `A` and `B` are understood; every other term may be true or false.
 */

/**
 * The kinds of item a condition is evaluated for. `track` is a straight track segment, the only track the model holds;
 * `pad-smd` is a pad with copper and no hole; `other` is every item that is not a track, via or pad, such as a zone.
 */
export type DruItemKind = 'track' | 'via' | 'pad-smd' | 'pad-pth' | 'pad-npth' | 'other';

export const DRU_ITEM_KINDS: readonly DruItemKind[] = ['track', 'via', 'pad-smd', 'pad-pth', 'pad-npth', 'other'];

/** Whether a condition holds for every item of a kind, for none, or either. */
export type Truth = 'yes' | 'no' | 'maybe';

export type DruCondition =
  | { readonly kind: 'and' | 'or'; readonly terms: readonly DruCondition[] }
  | { readonly kind: 'not'; readonly operand: DruCondition }
  /** `A.Type == 'Pad'`, `B.Pad_Type != 'SMD'`, either way round. */
  | { readonly kind: 'match'; readonly item: 'A' | 'B'; readonly property: 'Type' | 'Pad_Type'; readonly value: string; readonly equal: boolean }
  /** `A.isPlated()`. */
  | { readonly kind: 'plated'; readonly item: 'A' | 'B' }
  /** Any other term. */
  | { readonly kind: 'unknown' };

/** Thrown by `parseDruCondition`; `offset` counts UTF-16 code units into the condition. */
export class DruConditionError extends Error {
  override readonly name = 'DruConditionError';
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(message);
  }
}

interface Token {
  readonly kind: 'op' | 'ident' | 'string' | 'number';
  /** A string's text is without its quotes. */
  readonly text: string;
  readonly offset: number;
}

/** Longest first, so that `==` is not read as `=`. */
const OPERATORS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '(', ')', '.', ',', '+', '-', '*', '/'] as const;
const COMPARISONS: readonly string[] = ['==', '!=', '<', '<=', '>', '>='];
/** Deeper nesting is an error, so that no condition can overflow the call stack. */
const MAX_DEPTH = 100;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index);
    const blank = /^\s+/.exec(rest);
    if (blank !== null) {
      index += blank[0].length;
      continue;
    }
    const quote = rest.charAt(0);
    if (quote === "'" || quote === '"') {
      const end = text.indexOf(quote, index + 1);
      if (end === -1) throw new DruConditionError('a string is never closed', index);
      tokens.push({ kind: 'string', text: text.slice(index + 1, end), offset: index });
      index = end + 1;
      continue;
    }
    const word = /^(?:(\d+\.?\d*|\.\d+)[A-Za-z%µ]*|[A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    if (word !== null) {
      tokens.push({ kind: word[1] === undefined ? 'ident' : 'number', text: word[0], offset: index });
      index += word[0].length;
      continue;
    }
    const op = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (op === undefined) throw new DruConditionError(`unexpected character "${rest.charAt(0)}"`, index);
    tokens.push({ kind: 'op', text: op, offset: index });
    index += op.length;
  }
  return tokens;
}

/** What a sub-expression is while it is parsed: a condition, or an operand a comparison may understand. */
type Expr =
  | DruCondition
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'property'; readonly item: 'A' | 'B'; readonly name: string };

const UNKNOWN: DruCondition = { kind: 'unknown' };

/** An operand used as a condition is a term that is not understood. */
const asCondition = (expr: Expr): DruCondition => (expr.kind === 'string' || expr.kind === 'property' ? UNKNOWN : expr);

function comparison(op: string, left: Expr, right: Expr): DruCondition {
  if (op !== '==' && op !== '!=') return UNKNOWN;
  const [property, value] = left.kind === 'property' ? [left, right] : [right, left];
  if (property.kind !== 'property' || value.kind !== 'string') return UNKNOWN;
  if (property.name !== 'Type' && property.name !== 'Pad_Type') return UNKNOWN;
  return { kind: 'match', item: property.item, property: property.name, value: value.value, equal: op === '==' };
}

/**
 * Parses a condition such as `A.Type == 'Pad' && B.Pad_Type != 'SMD'`. Operators bind as in C: `!` and unary `-`,
 * then `*` `/`, `+` `-`, comparisons, `&&`, `||`. Throws `DruConditionError` for text that is not an expression.
 */
export function parseDruCondition(text: string): DruCondition {
  const tokens = tokenize(text);
  let next = 0;
  let depth = 0;

  const peek = (): Token | undefined => tokens[next];
  const isOp = (...ops: readonly string[]): boolean => {
    const token = peek();
    return token?.kind === 'op' && ops.includes(token.text);
  };
  const fail = (message: string): never => {
    throw new DruConditionError(message, peek()?.offset ?? text.length);
  };
  const expectOp = (op: string): void => {
    if (!isOp(op)) fail(`expected "${op}"`);
    next += 1;
  };
  const nested = <T>(read: () => T): T => {
    depth += 1;
    if (depth > MAX_DEPTH) fail(`the condition nests deeper than ${MAX_DEPTH}`);
    const result = read();
    depth -= 1;
    return result;
  };

  const chain = (kind: 'and' | 'or', op: string, operand: () => Expr): Expr => {
    const first = operand();
    if (!isOp(op)) return first;
    const terms = [asCondition(first)];
    while (isOp(op)) {
      next += 1;
      terms.push(asCondition(operand()));
    }
    return { kind, terms };
  };
  const or = (): Expr => chain('or', '||', and);
  const and = (): Expr => chain('and', '&&', compare);
  const compare = (): Expr => {
    let left = arithmetic();
    while (isOp(...COMPARISONS)) {
      const op = peek()?.text ?? '';
      next += 1;
      left = comparison(op, left, arithmetic());
    }
    return left;
  };
  const binary = (ops: readonly string[], operand: () => Expr): Expr => {
    let left = operand();
    while (isOp(...ops)) {
      next += 1;
      operand();
      left = UNKNOWN;
    }
    return left;
  };
  const arithmetic = (): Expr => binary(['+', '-'], product);
  const product = (): Expr => binary(['*', '/'], unary);
  const unary = (): Expr => {
    if (isOp('!')) {
      next += 1;
      return { kind: 'not', operand: asCondition(nested(unary)) };
    }
    if (isOp('-')) {
      next += 1;
      nested(unary);
      return UNKNOWN;
    }
    return postfix();
  };
  /** Reads the arguments of a call and gives their number. */
  const args = (): number => {
    let count = 0;
    expectOp('(');
    if (!isOp(')')) {
      nested(or);
      count += 1;
      while (isOp(',')) {
        next += 1;
        nested(or);
        count += 1;
      }
    }
    expectOp(')');
    return count;
  };
  const postfix = (): Expr => {
    const token = peek();
    if (token === undefined) return fail('the condition ends too soon');
    let expr: Expr;
    if (token.kind === 'op' && token.text === '(') {
      next += 1;
      expr = nested(or);
      expectOp(')');
    } else if (token.kind === 'string') {
      next += 1;
      expr = { kind: 'string', value: token.text };
    } else if (token.kind === 'number') {
      next += 1;
      expr = UNKNOWN;
    } else if (token.kind === 'ident') {
      next += 1;
      expr = UNKNOWN;
      if (isOp('(')) args();
      else if ((token.text === 'A' || token.text === 'B') && isOp('.')) {
        next += 1;
        const name = peek();
        if (name?.kind !== 'ident') return fail('expected a property name after "."');
        next += 1;
        if (!isOp('(')) expr = { kind: 'property', item: token.text, name: name.text };
        else if (args() === 0 && name.text === 'isPlated') expr = { kind: 'plated', item: token.text };
      }
    } else {
      return fail(`unexpected "${token.text}"`);
    }
    while (isOp('.')) {
      next += 1;
      if (peek()?.kind !== 'ident') fail('expected a name after "."');
      next += 1;
      if (isOp('(')) args();
      expr = UNKNOWN;
    }
    return expr;
  };

  if (tokens.length === 0) fail('the condition is empty');
  const condition = asCondition(or());
  if (next < tokens.length) fail(`unexpected "${peek()?.text ?? ''}"`);
  return condition;
}

const TYPES: Readonly<Record<Exclude<DruItemKind, 'other'>, string>> = {
  track: 'Track',
  via: 'Via',
  'pad-smd': 'Pad',
  'pad-pth': 'Pad',
  'pad-npth': 'Pad',
};
/** The pad types of a kind of pad. `pad-smd` is any pad with copper and no hole, edge connectors included. */
const PAD_TYPES: Readonly<Record<'pad-smd' | 'pad-pth' | 'pad-npth', readonly string[]>> = {
  'pad-smd': ['SMD', 'Edge connector'],
  'pad-pth': ['Through-hole'],
  'pad-npth': ['NPTH, mechanical'],
};

/**
 * Whether an item whose name is one of `names` has the name `value`: `maybe` for a name in other case, as KiCad may or
 * may not ignore it, and for a kind that has more than one name.
 */
function nameTruth(value: string, names: readonly string[]): Truth {
  const lower = value.toLowerCase();
  const matches = names.filter((name) => name.toLowerCase() === lower);
  if (matches.length === 0) return 'no';
  return names.length === 1 && matches[0] === value ? 'yes' : 'maybe';
}

/**
 * Whether `property == value` holds for an item of the kind. `other` is never a track, via or pad. An item that is not
 * a pad has no pad type, which is taken to equal no non-empty name.
 */
function matchTruth(property: 'Type' | 'Pad_Type', value: string, kind: DruItemKind): Truth {
  if (/[*?]/.test(value)) return 'maybe';
  if (property === 'Type') {
    if (kind !== 'other') return nameTruth(value, [TYPES[kind]]);
    return Object.values(TYPES).some((name) => name.toLowerCase() === value.toLowerCase()) ? 'no' : 'maybe';
  }
  if (kind === 'track' || kind === 'via' || kind === 'other') return value === '' ? 'maybe' : 'no';
  return nameTruth(value, PAD_TYPES[kind]);
}

const NOT: Readonly<Record<Truth, Truth>> = { yes: 'no', no: 'yes', maybe: 'maybe' };

/** The condition for items `a` and `b` of the given kinds; `b` is null for a constraint on one item, and every term on `B` is then unknown. */
export function evaluateDruCondition(condition: DruCondition, a: DruItemKind, b: DruItemKind | null): Truth {
  switch (condition.kind) {
    case 'and':
    case 'or': {
      const truths = condition.terms.map((term) => evaluateDruCondition(term, a, b));
      const [decisive, other] = condition.kind === 'and' ? (['no', 'yes'] as const) : (['yes', 'no'] as const);
      if (truths.includes(decisive)) return decisive;
      return truths.every((truth) => truth === other) ? other : 'maybe';
    }
    case 'not':
      return NOT[evaluateDruCondition(condition.operand, a, b)];
    case 'match': {
      const kind = condition.item === 'A' ? a : b;
      if (kind === null) return 'maybe';
      const truth = matchTruth(condition.property, condition.value, kind);
      return condition.equal ? truth : NOT[truth];
    }
    case 'plated': {
      const kind = condition.item === 'A' ? a : b;
      if (kind === null) return 'maybe';
      // KiCad: "true if the object is a plated hole (in a pad or via)".
      return kind === 'via' || kind === 'pad-pth' ? 'yes' : 'no';
    }
    case 'unknown':
      return 'maybe';
  }
}
