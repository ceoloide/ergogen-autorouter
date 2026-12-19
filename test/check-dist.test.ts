import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/check-dist.mjs', import.meta.url));

// Like the package's own: the root, and a subpath entry that imports the root's modules.
const MANIFEST = {
  exports: {
    '.': { types: './dist/index.d.ts', import: './dist/index.js' },
    './kicad': { types: './dist/kicad/index.d.ts', import: './dist/kicad/index.js' },
  },
  bin: { tool: './dist/cli/main.js' },
};

const CLEAN: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify(MANIFEST),
  'dist/index.js': "// import 'node:fs'\nexport { a } from './geom/a.js';\nexport const s = \"import 'fs'\";\n",
  'dist/index.d.ts': "export { a } from './geom/a.js';\n",
  'dist/geom/a.js': 'export const a = 1;\n',
  'dist/geom/a.d.ts': 'export declare const a = 1;\n',
  'dist/kicad/index.js': "export { a } from '../geom/a.js';\n",
  'dist/kicad/index.d.ts': "export { a } from '../geom/a.js';\n",
  'dist/cli/main.js': "import 'node:fs';\nimport '../index.js';\nimport './args.js';\n",
  'dist/cli/main.d.ts': 'export {};\n',
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-dist-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes the clean package with `changes` applied (`null` omits a file) and runs the script on it. */
function check(changes: Readonly<Record<string, string | null>> = {}, args = [join(root, 'dist')]) {
  for (const [name, text] of Object.entries({ ...CLEAN, ...changes })) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
  return { status, violations: stderr.split('\n').filter((line) => line !== '') };
}

describe('check-dist', () => {
  it('accepts a clean package, where cli/ may import anything', () => {
    expect(check()).toEqual({ status: 0, violations: [] });
  });

  it.each([
    ['type argument of an import type', 'dist/index.d.ts', "export declare const p: import('./geom/a.js').Tagged<'point'>;\n"],
    ['second argument of a dynamic import', 'dist/index.js', "export const p = import('./geom/a.js', 'point');\n"],
  ])('accepts a string that is not a module specifier: %s', (_form, file, text) => {
    expect(check({ [file]: text })).toEqual({ status: 0, violations: [] });
  });

  it('checks ./dist when no directory is given', () => {
    expect(check({}, [])).toEqual({ status: 0, violations: [] });
    expect(check({ 'dist/geom/a.js': "import 'fs';\n" }, []).status).toBe(1);
  });

  it.each([
    ['import', 'dist/geom/a.js', "import { readFileSync } from 'node:fs';\n", 'node:fs'],
    ['side-effect import', 'dist/geom/a.js', "import 'fs';\n", 'fs'],
    ['re-export', 'dist/geom/a.js', "export * from 'lodash';\n", 'lodash'],
    ['dynamic import', 'dist/geom/a.js', "export const a = import('lodash');\n", 'lodash'],
    ['absolute path', 'dist/geom/a.js', "import '/lib/a.js';\n", '/lib/a.js'],
    ['declaration import', 'dist/geom/a.d.ts', "import type { Stats } from 'node:fs';\n", 'node:fs'],
    ['declaration import type', 'dist/geom/a.d.ts', "export type S = import('node:fs').Stats;\n", 'node:fs'],
    ['import in a subpath entry', 'dist/kicad/index.js', "import { readFileSync } from 'node:fs';\n", 'node:fs'],
  ])('rejects a non-relative specifier outside cli/: %s', (_form, file, text, specifier) => {
    expect(check({ [file]: text })).toEqual({
      status: 1,
      violations: [`${file}: non-relative import "${specifier}"`],
    });
  });

  it.each([
    ['dist/index.js', './cli/main.js'],
    ['dist/geom/a.js', '../cli/main.js'],
    ['dist/geom/a.d.ts', './../cli/main.js'],
    ['dist/kicad/index.js', '../cli/main.js'],
  ])('rejects a relative import that reaches into cli/: %s', (file, specifier) => {
    expect(check({ [file]: `export * from '${specifier}';\n` })).toEqual({
      status: 1,
      violations: [`${file}: import "${specifier}" reaches into cli/`],
    });
  });

  it.each([
    ['exports', 'dist/index.js'],
    ['exports', 'dist/index.d.ts'],
    ['exports', 'dist/kicad/index.js'],
    ['exports', 'dist/kicad/index.d.ts'],
    ['bin', 'dist/cli/main.js'],
    ['bin', 'dist/cli/main.d.ts'],
  ])('rejects a missing %s target: %s', (field, file) => {
    expect(check({ [file]: null })).toEqual({
      status: 1,
      violations: [`package.json: ${field} needs ./${file}, which was not emitted`],
    });
  });

  it('reads string-valued exports and bin', () => {
    const manifest = JSON.stringify({ exports: './dist/a.js', bin: './dist/b.js' });
    expect(check({ 'package.json': manifest }).violations).toHaveLength(4);
  });

  it('reports every violation on its own line', () => {
    const { status, violations } = check({
      'dist/geom/a.js': "import 'fs';\nimport '../cli/main.js';\n",
      'dist/index.d.ts': null,
    });
    expect(status).toBe(1);
    expect(violations).toHaveLength(3);
  });

  it('rejects a missing dist directory', () => {
    expect(check({}, [join(root, 'nowhere')])).toEqual({
      status: 1,
      violations: [`${join(root, 'nowhere')}: not found`],
    });
  });
});
