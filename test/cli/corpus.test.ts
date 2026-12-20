import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openCorpusFile } from '../../src/cli/bench/corpus.js';

let dir: string;
let root: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'corpus-'));
  root = join(dir, 'root');
  mkdirSync(join(root, 'board'), { recursive: true });
  mkdirSync(join(dir, 'root-2'));
  for (const name of ['root/catalog.json', 'root/board/a.dsn', 'root/board/a.kicad_pcb', 'root/board/a.kicad_dru', 'root/board/a.kicad_pro', 'root/board/a.java', 'root/..a.dsn', 'root-2/b.dsn', 'outside.dsn']) {
    writeFileSync(join(dir, name), `text of ${name}`);
  }
  symlinkSync(join(root, 'board/a.java'), join(root, 'board/disguised.dsn'));
  symlinkSync(join(dir, 'outside.dsn'), join(root, 'board/escape.dsn'));
  symlinkSync(root, join(dir, 'link-to-root'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('openCorpusFile', () => {
  it.each(['root/catalog.json', 'root/board/a.dsn', 'root/board/a.kicad_pcb', 'root/board/a.kicad_dru', 'root/board/a.kicad_pro', 'root/..a.dsn', 'root-2/b.dsn'])('reads %s', (name) => {
    expect(openCorpusFile([root, join(dir, 'root-2')], join(dir, name))).toBe(`text of ${name}`);
  });

  it('accepts relative paths and a root that is a symbolic link', () => {
    expect(openCorpusFile([relative('.', root)], relative('.', join(root, 'catalog.json')))).toBe('text of root/catalog.json');
    expect(openCorpusFile([join(dir, 'link-to-root')], join(dir, 'link-to-root/board/a.dsn'))).toBe('text of root/board/a.dsn');
  });

  it.each(['root/board/a.java', 'root/board/disguised.dsn', 'root/board/missing.java', 'root/board'])('rejects %s, which is not a .dsn, .json, .kicad_pcb, .kicad_dru or .kicad_pro file', (name) => {
    expect(() => openCorpusFile([root], join(dir, name))).toThrow('is not a .dsn, .json, .kicad_pcb, .kicad_dru or .kicad_pro file');
  });

  it.each(['outside.dsn', 'root/../outside.dsn', 'root-2/b.dsn', 'root/board/escape.dsn'])('rejects %s, which is outside the roots', (name) => {
    expect(() => openCorpusFile([root], `${dir}/${name}`)).toThrow('is outside the corpus directories');
  });

  it('rejects everything without a root', () => {
    expect(() => openCorpusFile([], join(root, 'catalog.json'))).toThrow('is outside the corpus directories');
  });
});
