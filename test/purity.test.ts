import { readFileSync, readdirSync } from 'node:fs';
import { posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const CLOCK_FILE = 'src/router/clock.ts';
const CLOCK_GLOBALS: readonly string[] = ['performance', 'setTimeout', 'setInterval'];

// Results of these may differ between engines, except `random`, which differs between runs.
const BANNED_MATH: readonly string[] = [
  'random',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh',
  'exp', 'expm1', 'log', 'log2', 'log10', 'log1p', 'pow', 'cbrt', 'hypot',
];

/** Modules that each `src/<module>/` may import besides itself; `index` is the files directly in `src/`. */
const MAY_IMPORT: Readonly<Record<string, readonly string[]>> = {
  geom: [],
  dsn: [],
  model: ['geom', 'dsn'],
  ses: ['geom', 'dsn', 'model'],
  verify: ['geom', 'dsn', 'model'],
  router: ['geom', 'dsn', 'model'],
  index: ['geom', 'dsn', 'model', 'ses', 'verify', 'router', 'worker'],
  worker: ['index'],
  kicad: ['geom', 'dsn', 'model', 'ses'],
};

/** `src/geom/point.ts` is in `geom`, `src/api.ts` in `index`; null outside `src/`. */
function moduleOf(path: string): string | null {
  const [top, first, ...rest] = path.split('/');
  if (top !== 'src' || first === undefined) return null;
  return rest.length === 0 && /\.\w+$/.test(first) ? 'index' : first;
}

function importViolation(path: string, specifier: string): string | null {
  if (!/^\.\.?(\/|$)/.test(specifier)) return `import "${specifier}" is a Node built-in or a package`;
  const from = moduleOf(path);
  const to = moduleOf(posix.join(posix.dirname(path), specifier));
  if (from !== null && to !== null && (from === to || MAY_IMPORT[from]?.includes(to))) return null;
  return `import "${specifier}": ${from} may not import ${to ?? 'files outside src/'}`;
}

function isImportSpecifier(node: ts.StringLiteralLike): boolean {
  const { parent } = node;
  return (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isExternalModuleReference(parent) ||
    (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent) && parent.parent.argument === parent) ||
    (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node)
  );
}

/** The name in `object.name` or `object['name']`, or null when it is computed or `object` is not accessed. */
function accessedMember(object: ts.Node): string | null {
  const { parent } = object;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === object) return parent.name.text;
  if (ts.isElementAccessExpression(parent) && parent.expression === object && ts.isStringLiteralLike(parent.argumentExpression)) {
    return parent.argumentExpression.text;
  }
  return null;
}

/**
 * Names are banned wherever they occur as an identifier or as `x['name']`, so `globalThis.Date` and
 * destructuring are caught too. `Math` is only allowed as `Math.member`, so it cannot be aliased.
 */
function nameViolation(path: string, node: ts.Identifier | ts.StringLiteralLike): string | null {
  const name = node.text;
  if (name === 'Date') return 'Date';
  if (CLOCK_GLOBALS.includes(name) && path !== CLOCK_FILE) return `${name} outside ${CLOCK_FILE}`;
  if (name === 'Math') {
    const { parent } = node;
    // In `globalThis.Math.sin` and `globalThis['Math'].sin` the accessed object is the parent.
    const isMember =
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isElementAccessExpression(parent) && parent.argumentExpression === node);
    const member = accessedMember(isMember ? parent : node);
    if (member === null) return 'Math without a literal member name';
    if (BANNED_MATH.includes(member)) return `Math.${member}`;
  }
  return null;
}

/** Violations of the core rules in one file; `path` is relative to the repository root, with `/`. */
function scanSource(path: string, text: string): string[] {
  if (path.startsWith('src/cli/')) return [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  // `/// <reference types="node" />` would bring the Node globals back into the core project.
  const found = source.typeReferenceDirectives.map(({ fileName }) => importViolation(path, fileName));
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && isImportSpecifier(node)) {
      found.push(importViolation(path, node.text));
    } else if (
      ts.isIdentifier(node) ||
      (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node)
    ) {
      found.push(nameViolation(path, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.filter((violation) => violation !== null);
}

describe('purity scanner', () => {
  it('passes a clean file', () => {
    const text = `
      // Date, Math.random() and import 'node:fs' are fine in a comment
      import { dist } from './distance.js';
      export const label = 'Date, performance, Math.sin';
      export const r = Math.round(Math.sqrt(dist(1, 2))) + Math['abs'](-1);
    `;
    expect(scanSource('src/geom/a.ts', text)).toEqual([]);
  });

  it.each([
    "export type P = import('./distance.js').Tagged<'point'>;",
    "export const p = import('./distance.js', 'point');",
    "export const d = 'Date'[0];",
  ])('ignores a string that is neither a module specifier nor a member name: %s', (text) => {
    expect(scanSource('src/geom/a.ts', text)).toEqual([]);
  });

  it.each([
    "import { readFileSync } from 'node:fs';",
    "import fs from 'fs';",
    "import type { Stats } from 'fs';",
    "import 'fs/promises';",
    "export * from 'path';",
    "import fs = require('fs');",
    "const fs = await import('node:fs');",
    "type S = import('node:fs').Stats;",
    '/// <reference types="node" />',
  ])('rejects a Node import: %s', (text) => {
    for (const path of ['src/index.ts', 'src/geom/a.ts', 'src/worker/a.ts', CLOCK_FILE]) {
      expect(scanSource(path, text), path).toHaveLength(1);
    }
  });

  it.each(BANNED_MATH)('rejects Math.%s', (name) => {
    expect(scanSource('src/geom/a.ts', `const x = Math.${name}(1);`)).toEqual([`Math.${name}`]);
    expect(scanSource(CLOCK_FILE, `const x = Math.${name}(1);`)).toEqual([`Math.${name}`]);
  });

  it.each([
    "const x = Math['sin'](1);",
    'const x = globalThis.Math.sin(1);',
    "const x = globalThis['Math'].sin(1);",
    'const { sin } = Math;',
    'const m = Math;',
    'const x = Math[name](1);',
  ])('rejects an indirect use of a banned Math member: %s', (text) => {
    expect(scanSource('src/geom/a.ts', text)).toHaveLength(1);
  });

  it.each([
    'const t = Date.now();',
    'const t = new Date();',
    'const t = globalThis.Date.now();',
    "const t = globalThis['Date'].now();",
    'let t: Date;',
  ])('rejects Date: %s', (text) => {
    expect(scanSource('src/geom/a.ts', text)).toEqual(['Date']);
    expect(scanSource(CLOCK_FILE, text)).toEqual(['Date']);
  });

  it.each([
    ['performance', 'const t = performance.now();'],
    ['setTimeout', 'setTimeout(f, 0);'],
    ['setInterval', 'globalThis.setInterval(f, 0);'],
  ])('allows %s only in the clock file', (name, text) => {
    for (const path of ['src/index.ts', 'src/router/route.ts', 'src/worker/clock.ts']) {
      expect(scanSource(path, text)).toEqual([`${name} outside ${CLOCK_FILE}`]);
    }
    expect(scanSource(CLOCK_FILE, text)).toEqual([]);
  });

  // Rows import columns, in the order of `modules`; `x` is allowed. Restates MAY_IMPORT on purpose.
  const modules = ['geom', 'dsn', 'model', 'ses', 'verify', 'router', 'index', 'worker', 'kicad', 'cli'];
  const matrix: Readonly<Record<string, string>> = {
    geom: 'x.........',
    dsn: '.x........',
    model: 'xxx.......',
    ses: 'xxxx......',
    verify: 'xxx.x.....',
    router: 'xxx..x....',
    index: 'xxxxxxxx..',
    worker: '......xx..',
    kicad: 'xxxx....x.',
    cli: 'xxxxxxxxxx',
  };
  const cases = modules.flatMap((from) =>
    modules.map((to, column) => ({ from, to, allowed: matrix[from]?.[column] === 'x' })),
  );

  it.each(cases)('layering: $from -> $to, allowed: $allowed', ({ from, to, allowed }) => {
    const path = from === 'index' ? 'src/a.ts' : `src/${from}/a.ts`;
    const target = to === 'index' ? 'src/b.js' : `src/${to}/b.js`;
    const relative = posix.relative(posix.dirname(path), target);
    const specifier = relative.startsWith('.') ? relative : `./${relative}`;
    expect(scanSource(path, `import { b } from '${specifier}';`)).toEqual(
      allowed ? [] : [`import "${specifier}": ${from} may not import ${to}`],
    );
  });

  it('rejects an import that leaves src/, and a module that has no layering rule', () => {
    expect(scanSource('src/geom/a.ts', "import '../../test/a.js';")).toHaveLength(1);
    expect(scanSource('src/extra/a.ts', "import '../geom/a.js';")).toHaveLength(1);
  });
});

describe('src/ outside src/cli/', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = readdirSync(`${root}/src`, { recursive: true, encoding: 'utf8' })
    .map((name) => `src/${name.split(sep).join('/')}`)
    .filter((path) => /\.[cm]?tsx?$/.test(path));

  it('follows the core rules', () => {
    expect(files).toContain('src/index.ts');
    const violations = files.flatMap((path) =>
      scanSource(path, readFileSync(`${root}/${path}`, 'utf8')).map((violation) => `${path}: ${violation}`),
    );
    expect(violations).toEqual([]);
  });
});
