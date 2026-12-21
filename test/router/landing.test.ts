import { describe, expect, it } from 'vitest';
import type { Board } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { resolveRules } from '../../src/model/rules.js';
import { withoutCrowdedLandings } from '../../src/router/landing.js';
import { readFixture } from '../helpers/fixtures.js';

// The anchor of J1-a1 is a circle of 50 µm around its pin, 75 µm from J1-b1 of net B, which its hull overlaps. The class
// has wires of 250 µm, necks of 100 µm and a clearance of 200 µm.
const crowded = readFixture('router/access/crowded-landing.dsn');

const loaded = (dsn: string): { board: Board; landed: Board } => {
  const { board, diagnostics } = loadBoard(dsn);
  expect(diagnostics).toEqual([]);
  return { board, landed: withoutCrowdedLandings(board, resolveRules(board)) };
};

/** For each pad, whether each of its pieces of copper has a landing. */
const landings = ({ pads }: Board): string[] => pads.map(({ ref, pin, copper }) => `${ref}-${pin} ${copper.map(({ landing }) => landing !== undefined)}`);

describe('the landing of a piece of pad copper', () => {
  it('is left out where a pad of another net that the hull overlaps is too close to it for the end of a wire', () => {
    const { board, landed } = loaded(crowded);
    expect(landings(board)).toEqual(['J1-a1 true', 'J1-b1 false', 'U2-1 false', 'U3-1 false']);
    expect(landings(landed)).toEqual(['J1-a1 false', 'J1-b1 false', 'U2-1 false', 'U3-1 false']);
    // Nothing else changes.
    const shapes = ({ pads }: Board) => pads.map(({ copper }) => copper.map(({ layer, shape }) => ({ layer, shape })));
    expect(shapes(landed)).toEqual(shapes(board));
    expect({ ...landed, pads: board.pads }).toEqual(board);
  });

  it('is kept where that pad is of the same net', () => {
    const { board, landed } = loaded(crowded.replace('(net A (pins J1-a1 U2-1))', '(net A (pins J1-a1 J1-b1 U2-1))').replace('(net B (pins J1-b1 U3-1))', '(net B (pins U3-1))'));
    expect(landed).toBe(board);
  });

  it('is kept where the hull keeps the clearance to that pad, though the end of a wire would not', () => {
    // A hull 10 µm to the right of the anchor, 200 µm from the pad of B: the anchor is 210 µm from it, where a wire needs 250.
    const { board, landed } = loaded(
      crowded.replace('-1000 400  100 400  400 0  100 -400  -1000 -400  -1000 400', '-1000 400  60 400  60 -400  -1000 -400  -1000 400').replace('(pin Notched b1 700 0)', '(pin Notched b1 835 0)'),
    );
    expect(landed).toBe(board);
  });

  it('is kept where that pad leaves the clearance and half a neck to all of it', () => {
    // The pad of B 130 µm further away: the anchor is 205 µm from it, still less than 250. Another 70 µm, and it is 275.
    const near = loaded(crowded.replace('(pin Notched b1 700 0)', '(pin Notched b1 830 0)'));
    expect(landings(near.landed)[0]).toBe('J1-a1 false');
    const { board, landed } = loaded(crowded.replace('(pin Notched b1 700 0)', '(pin Notched b1 900 0)'));
    expect(landed).toBe(board);
  });

  it.each(['custom-pad', 'round-anchor'])('is kept in %s, whose custom pad conflicts with no other pad', (name) => {
    const { board, landed } = loaded(readFixture(`router/access/${name}.dsn`));
    expect(landed).toBe(board);
  });
});
