import { readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, sep } from 'node:path';

const ALLOWED: readonly string[] = ['.dsn', '.json', '.kicad_pcb', '.kicad_dru', '.kicad_pro'];

/**
 * The text of a corpus file. Every corpus read goes through here, because the corpora lie next to files that
 * this repository must not read. Throws unless the file is a `.dsn`, `.json`, `.kicad_pcb`, `.kicad_dru` or `.kicad_pro` inside one of `roots`;
 * symbolic links are resolved first, so they cannot lead out of a root.
 */
export function openCorpusFile(roots: readonly string[], path: string): string {
  assertAllowedType(path);
  const file = realpathSync(path);
  assertAllowedType(file);
  if (!roots.some((root) => isInside(realpathSync(root), file))) throw new Error(`"${path}" is outside the corpus directories`);
  return readFileSync(file, 'utf8');
}

function assertAllowedType(path: string): void {
  if (!ALLOWED.includes(extname(path))) throw new Error(`"${path}" is not a .dsn, .json, .kicad_pcb, .kicad_dru or .kicad_pro file`);
}

function isInside(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
