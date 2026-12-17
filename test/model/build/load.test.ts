import { describe, expect, it } from 'vitest';
import { DsnParseError } from '../../../src/dsn/diagnostics.js';
import { UnsupportedBoardError } from '../../../src/model/build-board.js';
import { loadBoard } from '../../../src/model/load.js';
import { readFixture } from '../../helpers/fixtures.js';
import { dsn } from './dsn.js';

/** What `loadBoard` throws. */
function thrown(text: string): unknown {
  try {
    loadBoard(text);
  } catch (error) {
    return error;
  }
  throw new Error('nothing was thrown');
}

describe('loadBoard', () => {
  it('returns the board with the warnings of the parser and of the builder', () => {
    const { board, diagnostics } = loadBoard(dsn({ structure: '(flip_style mirror_first)', network: '(net N) (net N)' }));
    expect(board.nets).toHaveLength(1);
    expect(diagnostics.map(({ severity, code }) => `${severity} ${code}`)).toEqual(['warning unknown-keyword', 'warning duplicate-net-merged']);
  });

  it('throws DsnParseError for text that is not a DSN', () => {
    const error = thrown('(pcb x');
    expect(error).toBeInstanceOf(DsnParseError);
    expect(error).toMatchObject({ diagnostics: [{ severity: 'error', code: 'unterminated-list' }] });
  });

  it('throws UnsupportedBoardError with all diagnostics, and the first error as its message', () => {
    const error = thrown(dsn({ structure: '(wire_keepout "" (circle F 100))', library: '(padstack P (attach on))' }));
    expect(error).toBeInstanceOf(UnsupportedBoardError);
    expect(error).toMatchObject({
      name: 'UnsupportedBoardError',
      message: '"(wire_keepout" is not supported: the obstacle would be missing',
      diagnostics: [{ code: 'unknown-keyword' }, { code: 'unsupported-wire-keepout' }, { code: 'unsupported-attach' }],
    });
  });

  it('loads the dialect fixture of the parser up to its incomplete via padstacks', () => {
    expect(thrown(readFixture('dsn/dialect.dsn'))).toMatchObject({ diagnostics: [{ code: 'unsupported-via-padstack' }, { code: 'unsupported-attach' }] });
  });
});
