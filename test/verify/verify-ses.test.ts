import { describe, expect, it } from 'vitest';
import { DsnParseError, UnsupportedBoardError, type VerifyReport, verifyDsn, verifySes } from '../../src/index.js';
import { type Board, EMPTY_WIRING, type Wiring } from '../../src/model/board.js';
import { loadBoard } from '../../src/model/load.js';
import { writeSes } from '../../src/ses/write.js';
import { verifyBoard } from '../../src/verify/verify.js';
import { readFixture } from '../helpers/fixtures.js';

const DSN = readFixture('verify/clearance/router.dsn');
const { board } = loadBoard(DSN);

/** Net A over two layers, and the open end of the input wiring of net B, with its via, to the last pad. */
const ROUTED: Wiring = {
  wires: [
    { net: 1, layer: 0, width: 2000, points: [{ x: 90000, y: -280000 }, { x: 150000, y: -250000 }], origin: 'router' },
    { net: 0, layer: 0, width: 2000, points: [{ x: 50000, y: -50000 }, { x: 150000, y: -50000 }], origin: 'router' },
    { net: 0, layer: 0, width: 2000, points: [{ x: 50000, y: -50000 }, { x: 100000, y: -100000 }], origin: 'router' },
    { net: 0, layer: 2, width: 2000, points: [{ x: 100000, y: -100000 }, { x: 50000, y: -150000 }], origin: 'router' },
    { net: 2, layer: 0, width: 2000, points: [{ x: 300000, y: -50000 }, { x: 300000, y: -150000 }], origin: 'router' },
  ],
  vias: [{ net: 0, at: { x: 100000, y: -100000 }, via: 0, origin: 'router' }],
};

/** Verifies the SES that echoes `echoed` instead of the wiring of the DSN. */
function verifyEchoing(echoed: Partial<Wiring>, routed: Wiring = ROUTED): VerifyReport {
  const changed: Board = { ...board, wiring: { ...board.wiring, ...echoed } };
  return verifySes(DSN, writeSes(changed, routed));
}

function thrownBy(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    return error;
  }
}

describe('verifySes', () => {
  it('finds nothing wrong with a complete and legal routing', () => {
    expect(verifyDsn(DSN).unrouted).toBe(4);
    const report = verifySes(DSN, writeSes(board, ROUTED));
    expect(report).toMatchObject({ unrouted: 0, routerIntroduced: [], preExisting: [] });
  });

  it('gives the report of the board with the routed wiring, whose nets are grouped', () => {
    const grouped: Wiring = { ...ROUTED, wires: [...ROUTED.wires].sort((a, b) => (a.net ?? 0) - (b.net ?? 0)) };
    expect(verifySes(DSN, writeSes(board, ROUTED))).toEqual(verifyBoard(board, grouped));
  });

  it('reports routed copper that breaks a rule, with the rules of the options', () => {
    const wire = { net: 0, layer: 0, width: 1500, points: [{ x: 50000, y: -50000 }, { x: 150000, y: -50000 }], origin: 'router' } as const;
    const ses = writeSes(board, { wires: [wire], vias: [] });
    expect(verifySes(DSN, ses).routerIntroduced).toEqual([]);
    expect(verifySes(DSN, ses, { minNeckWidth: 160 }).routerIntroduced).toMatchObject([{ kind: 'width', a: { kind: 'wire', index: 0, origin: 'router' } }]);
  });

  describe('input-changed', () => {
    const { wires, vias } = board.wiring;

    it('does not depend on the order of the protected items', () => {
      const shuffled = { wires: [...wires].reverse(), vias: [...vias].reverse() };
      expect(verifyEchoing(shuffled).routerIntroduced).toEqual([]);
      // The nets of these are out of order, so the writer groups them.
      const text = readFixture('ses/wired.dsn');
      const wired = loadBoard(text).board;
      const nets = wired.wiring.wires.map(({ net }) => net);
      expect(nets).not.toEqual([...nets].sort((a, b) => (a ?? Infinity) - (b ?? Infinity)));
      expect(verifySes(text, writeSes(wired, EMPTY_WIRING)).routerIntroduced).toEqual([]);
    });

    const first = wires[0];
    if (first === undefined) throw new Error('the fixture has wires');
    const others = wires.slice(1);
    const own = { kind: 'wire', index: 0, origin: 'input', net: 1 };

    it.each([
      ['net', { ...first, net: 0 }],
      ['layer', { ...first, layer: 2 }],
      ['width', { ...first, width: 2499 }],
      ['points', { ...first, points: [...first.points, { x: 90001, y: -250000 }] }],
    ])('reports a wire with another %s once', (_, changed) => {
      const { routerIntroduced } = verifyEchoing({ wires: [...others, changed] });
      expect(routerIntroduced).toHaveLength(1);
      expect(routerIntroduced).toMatchObject([{ kind: 'input-changed', layer: 0, at: { x: 50000, y: -250000 }, a: own, b: { kind: 'wire', origin: 'router' } }]);
    });

    it.each([
      ['net', { net: 0 }],
      ['position', { at: { x: 90000, y: -280001 } }],
      ['padstack', { via: 0 }],
    ])('reports a via with another %s once', (_, change) => {
      const { routerIntroduced } = verifyEchoing({ vias: vias.map((via) => ({ ...via, ...change })) });
      expect(routerIntroduced).toEqual([
        {
          kind: 'input-changed',
          layer: null,
          at: { x: 90000, y: -280000 },
          a: { kind: 'via', index: 0, origin: 'input', net: 1 },
          b: { kind: 'via', index: 0, origin: 'router', net: 'net' in change ? 0 : 1 },
        },
      ]);
    });

    it('reports missing, added and repeated items, and still checks the wiring of the DSN', () => {
      const missing = verifyEchoing({ wires: [], vias: [] });
      expect(missing.routerIntroduced).toEqual([{ kind: 'input-changed', layer: 0, at: { x: 50000, y: -250000 }, a: own }]);
      expect(missing.unrouted).toBe(0);
      expect(verifyEchoing({ wires: others }).routerIntroduced).toHaveLength(1);
      // The net-less wire is last in the SES.
      expect(verifyEchoing({ wires: [...wires, first] }).routerIntroduced).toEqual([
        { kind: 'input-changed', layer: 0, at: { x: 50000, y: -250000 }, a: { ...own, index: 2, origin: 'router' } },
      ]);
    });

    it('keeps apart a routed copy of an input wire', () => {
      const { routerIntroduced } = verifyEchoing({ wires: others }, { wires: [{ ...first, width: 2000, origin: 'router' }], vias: [] });
      expect(routerIntroduced.map(({ kind }) => kind)).toEqual(['input-changed']);
    });
  });

  it('throws DsnParseError for an SES that cannot be read', () => {
    for (const ses of ['', '(session broken', '(pcb x)', writeSes(board, ROUTED).replace('(net A', '(net Unknown')]) {
      const error = thrownBy(() => verifySes(DSN, ses));
      expect(error).toBeInstanceOf(DsnParseError);
      expect(error).toHaveProperty('diagnostics.0.severity', 'error');
    }
  });

  it('throws as verifyDsn does for a DSN that cannot be used', () => {
    const ses = writeSes(board, ROUTED);
    expect(thrownBy(() => verifySes('(pcb broken', ses))).toBeInstanceOf(DsnParseError);
    expect(thrownBy(() => verifySes(DSN.replace('(unit um)', '(unit mil)'), ses))).toBeInstanceOf(UnsupportedBoardError);
  });
});
