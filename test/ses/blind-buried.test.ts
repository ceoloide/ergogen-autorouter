import { describe, expect, it } from 'vitest';
import { parseSes } from '../../src/ses/parse.js';
import { writeSes } from '../../src/ses/write.js';
import { STACKED, fixtureBoard } from '../fixtures/blind-buried/board.js';
import { readFixture } from '../helpers/fixtures.js';

describe('the SES of blind and buried vias', () => {
  const board = fixtureBoard();
  const text = writeSes(board, STACKED);

  it('defines each padstack that is used with a circle on each of its layers only', () => {
    expect(text).toBe(readFixture('blind-buried/stacked.ses'));
  });

  it('reads back as the wiring that was written', () => {
    const { content, diagnostics } = parseSes(text, board);
    expect(diagnostics).toEqual([]);
    expect(content).toEqual({ echoed: board.wiring, routed: STACKED });
    expect(content && writeSes(board, content.routed)).toBe(text);
  });
});
