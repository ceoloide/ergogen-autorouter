import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

/** The files of `dist/`, as names and contents. */
const DIST = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => {
    const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 };
    const { outputText } = ts.transpileModule(readFileSync(join(SRC, name), 'utf8'), { compilerOptions });
    return [name.replace(/\.ts$/, '.js'), outputText] as const;
  });

/**
 * The package compiled into a temporary directory. The runner starts child processes, which cannot load
 * TypeScript, and the tests run before the build. The copy has its own `bench/` and may be changed.
 */
export class CompiledPackage {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), 'ergogen-autorouter-')));

  constructor() {
    this.write('package.json', '{ "type": "module" }');
    for (const [name, text] of DIST) this.write(join('dist', name), text);
    mkdirSync(join(this.root, 'bench'));
  }

  /** Writes a file, with its directories, and returns its absolute path. */
  write(name: string, content: string): string {
    const path = join(this.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  read(name: string): string {
    return readFileSync(join(this.root, name), 'utf8');
  }

  /** A module of the compiled package; `name` is relative to `src/`, without the extension. */
  async load(name: string): Promise<unknown> {
    return import(pathToFileURL(join(this.root, 'dist', `${name}.js`)).href);
  }

  /** Runs the command line tool in the package directory, with only `env` as its environment. */
  run(args: readonly string[], env: Readonly<Record<string, string>> = {}): { status: number | null; stdout: string; stderr: string } {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join('dist', 'cli', 'main.js'), ...args], { cwd: this.root, env, encoding: 'utf8' });
    return { status, stdout, stderr };
  }

  remove(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}
