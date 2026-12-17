// Usage: node scripts/check-dist.mjs [distDir=dist]
// Checks that the emitted package is browser-safe outside cli/ and that every `exports` and `bin`
// target in the package.json next to distDir was emitted. One line per violation on stderr.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const distDir = resolve(process.argv[2] ?? 'dist');
const packageDir = dirname(distDir);

function importSpecifiers(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) {
      const { parent } = node;
      if (
        ts.isImportDeclaration(parent) ||
        ts.isExportDeclaration(parent) ||
        ts.isExternalModuleReference(parent) ||
        (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent) && parent.parent.argument === parent) ||
        (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node)
      ) {
        specifiers.push(node.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

const isInCli = (file) => relative(distDir, file).split(sep)[0] === 'cli';

function importViolations() {
  if (!existsSync(distDir)) return [`${distDir}: not found`];
  return readdirSync(distDir, { recursive: true })
    .filter((name) => /\.(js|d\.ts)$/.test(name))
    .map((name) => join(distDir, name))
    .filter((file) => !isInCli(file))
    .sort()
    .flatMap((file) =>
      importSpecifiers(file).flatMap((specifier) => {
        const where = relative(packageDir, file);
        if (!/^\.\.?(\/|$)/.test(specifier)) return [`${where}: non-relative import "${specifier}"`];
        if (isInCli(resolve(dirname(file), specifier))) return [`${where}: import "${specifier}" reaches into cli/`];
        return [];
      }),
    );
}

// `exports` and `bin` are a string or nested objects and arrays with string targets as leaves.
function targets(value) {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(targets) : [];
}

function packageViolations() {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  return ['exports', 'bin'].flatMap((field) => {
    const files = targets(manifest[field]).flatMap((target) => {
      const stem = target.replace(/\.(js|d\.ts)$/, '');
      return stem === target ? [target] : [`${stem}.js`, `${stem}.d.ts`];
    });
    return [...new Set(files)]
      .filter((file) => !existsSync(join(packageDir, file)))
      .map((file) => `package.json: ${field} needs ${file}, which was not emitted`);
  });
}

const violations = [...importViolations(), ...packageViolations()];
for (const violation of violations) console.error(violation);
process.exitCode = violations.length > 0 ? 1 : 0;
