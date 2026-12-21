import { describe, expect, it } from 'vitest';
import { DsnParseError } from '../../../src/dsn/diagnostics.js';
import { writeDsn } from '../../../src/dsn/write.js';
import { KicadPcbError } from '../../../src/kicad/errors.js';
import { exportKicadPcb } from '../../../src/kicad/export.js';
import { applySesToKicadPcb } from '../../../src/kicad/import.js';
import { parseKicadPcb } from '../../../src/kicad/parse.js';
import { loadBoard } from '../../../src/model/load.js';
import { viaDrill } from '../../../src/model/via-name.js';
import { createPrng } from '../../../src/router/prng.js';
import { PROTECTED, at, board, ses, sesWith, type Dialect } from './helpers.js';

const DIALECTS: readonly Dialect[] = ['codes', 'names'];
const NET_A = { codes: '(net 1)', names: '(net "A")' } as const;

/** The offset of the closing parenthesis of `(kicad_pcb …)`. */
function rootEnd(text: string): number {
  const { pcb, diagnostics } = parseKicadPcb(text);
  if (pcb === undefined) throw new Error(diagnostics.map(({ message }) => message).join('; '));
  return pcb.rootEnd;
}

/** The codes of the `KicadPcbError` that `apply` throws. */
function errorCodes(apply: () => unknown): string[] {
  try {
    apply();
  } catch (error) {
    if (error instanceof KicadPcbError) return error.diagnostics.map(({ code }) => code);
    throw error;
  }
  throw new Error('did not throw');
}

/** A router wire of net A on F.Cu, 0.25 mm wide, through the given points in mm. */
const wireA = (...points: readonly [number, number][]): string => `(wire (path F.Cu 2500 ${points.map(([x, y]) => at(x, y)).join(' ')}))`;

describe('applySesToKicadPcb: the splice', () => {
  for (const dialect of DIALECTS) {
    it(`writes one segment per wire segment and one via per via in SES order, in exact mm with y negated (${dialect})`, () => {
      const pcb = board(dialect);
      const text = sesWith({ A: [wireA([5, 5], [12.3457, 5], [12.3457, 7.5]), `(via Via[0-1]_600:300_um ${at(12.3457, 7.5)})`, wireA([0.0001, 0.05], [5, 5])] });
      const net = NET_A[dialect];
      const block = [
        `\t(segment (start 5 5) (end 12.3457 5) (width 0.25) (layer "F.Cu") ${net})\n`,
        `\t(segment (start 12.3457 5) (end 12.3457 7.5) (width 0.25) (layer "F.Cu") ${net})\n`,
        `\t(segment (start 0.0001 0.05) (end 5 5) (width 0.25) (layer "F.Cu") ${net})\n`,
        `\t(via (at 12.3457 7.5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") ${net})\n`,
      ].join('');
      const k = rootEnd(pcb);
      expect(applySesToKicadPcb(pcb, text)).toBe(pcb.slice(0, k) + block + pcb.slice(k));
    });
  }

  it('writes the tracks of an SES that names the layers by their user names on the layers of the file', () => {
    const pcb = board('names').replace('(0 "F.Cu" signal)', '(0 "F.Cu" signal "Front")').replace('(2 "B.Cu" signal)', '(2 "B.Cu" signal "Back")');
    const text = sesWith({ A: [wireA([5, 5], [6, 5]), `(via Via[0-1]_600:300_um ${at(6, 5)})`, `(wire (path B.Cu 2500 ${at(6, 5)} ${at(7, 5)}))`] });
    const block = [
      '\t(segment (start 5 5) (end 6 5) (width 0.25) (layer "F.Cu") (net "A"))\n',
      '\t(segment (start 6 5) (end 7 5) (width 0.25) (layer "B.Cu") (net "A"))\n',
      '\t(via (at 6 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))\n',
    ].join('');
    const k = rootEnd(pcb);
    expect(applySesToKicadPcb(pcb, text.replaceAll('F.Cu', 'Front').replaceAll('B.Cu', 'Back'))).toBe(pcb.slice(0, k) + block + pcb.slice(k));
  });

  it('keeps the line ending of a CRLF file', () => {
    const pcb = board('names').replace(/\n/g, '\r\n');
    const out = applySesToKicadPcb(pcb, sesWith({ A: [wireA([5, 5], [6, 5])] }));
    const k = rootEnd(pcb);
    expect(out).toBe(`${pcb.slice(0, k)}\t(segment (start 5 5) (end 6 5) (width 0.25) (layer "F.Cu") (net "A"))\r\n${pcb.slice(k)}`);
  });

  it('starts the block on a line of its own when the closing parenthesis is not at the start of a line', () => {
    const pcb = board('names').replace(/\t\)\n\)\n$/, '\t))\n');
    const out = applySesToKicadPcb(pcb, sesWith({ A: [wireA([5, 5], [6, 5])] }));
    const k = rootEnd(pcb);
    expect(out).toBe(`${pcb.slice(0, k)}\n\t(segment (start 5 5) (end 6 5) (width 0.25) (layer "F.Cu") (net "A"))\n${pcb.slice(k)}`);
  });

  it('returns the text unchanged for an SES without router items', () => {
    for (const dialect of DIALECTS) expect(applySesToKicadPcb(board(dialect), sesWith())).toBe(board(dialect));
  });

  it('only inserts before the closing parenthesis, and the tracks read back at the routed coordinates (property)', () => {
    const random = createPrng(12345);
    const point = (): [number, number] => [random(300_000) / 10_000, random(200_000) / 10_000];
    const seen = { segments: 0, vias: 0, names: 0, crlf: 0 };
    for (let run = 0; run < 40; run++) {
      const dialect = DIALECTS[random(2)] ?? 'codes';
      let pcb = board(dialect);
      if (random(2) === 1) {
        pcb = pcb.replace(/\n/g, '\r\n');
        seen.crlf++;
      }
      if (dialect === 'names') seen.names++;
      const nets = { A: [] as string[], B: [] as string[], C: [] as string[] };
      // The SES lists the nets as A, B, C, and the file gets their segments in that order.
      const expected = { A: [] as string[], B: [] as string[], C: [] as string[] };
      let vias = 0;
      for (let count = 1 + random(6); count > 0; count--) {
        const net = (['A', 'B', 'C'] as const)[random(3)] ?? 'A';
        const layer = random(2) === 0 ? 'F.Cu' : 'B.Cu';
        const width = 1000 + random(4000);
        if (random(4) === 0) {
          const [x, y] = point();
          nets[net].push(`(via Via[0-1]_600:300_um ${at(x, y)})`);
          vias++;
        } else {
          const points = Array.from({ length: 2 + random(3) }, point);
          nets[net].push(`(wire (path ${layer} ${width} ${points.map(([x, y]) => at(x, y)).join(' ')}))`);
          for (let index = 1; index < points.length; index++) {
            const [[x0, y0], [x1, y1]] = [points[index - 1] ?? [0, 0], points[index] ?? [0, 0]];
            // In the file's own units, y downwards.
            expected[net].push(`${net} ${layer} ${width} ${at(x0, -y0)} ${at(x1, -y1)}`);
          }
        }
      }
      const out = applySesToKicadPcb(pcb, sesWith(nets));
      const k = rootEnd(pcb);
      expect(out.slice(0, k)).toBe(pcb.slice(0, k));
      expect(out.slice(out.length - (pcb.length - k))).toBe(pcb.slice(k));
      const read = parseKicadPcb(out).pcb;
      const units = (mm: string): number => Math.round(Number(mm) * 10_000);
      const written = (read?.segments ?? []).slice(3).map(({ net, layer, width, start, end }) => `${net} ${layer} ${units(width)} ${[start, end].map(({ x, y }) => `${units(x)} ${units(y)}`).join(' ')}`);
      expect(written).toEqual([...expected.A, ...expected.B, ...expected.C]);
      expect(read?.vias.length).toBe(1 + vias);
      seen.segments += written.length;
      seen.vias += vias;
    }
    // The cases cover both dialects, both line endings, segments and vias.
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0);
  });
});

describe('applySesToKicadPcb: nets and vias', () => {
  it('refuses an SES that routes a net the file does not have, without adding the net', () => {
    expect(() => applySesToKicadPcb(board('names'), ses(`(net D ${wireA([5, 5], [6, 5])})`))).toThrow(DsnParseError);
  });

  it('gives every via padstack that exportKicadPcb writes the drill of its PCB via', () => {
    const extra = '\t(via (at 10 18) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 2))\n\t(via (at 20 18) (size 0.45) (drill 0.2) (layers "F.Cu" "B.Cu"))\n)\n';
    const { pcb } = parseKicadPcb(board('codes').replace(/\)\n$/, extra));
    const document = pcb === undefined ? undefined : exportKicadPcb(pcb).document;
    if (pcb === undefined || document === undefined) throw new Error('the board does not export');
    const exported = loadBoard(writeDsn(document)).board;
    expect(pcb.vias).toHaveLength(3);
    pcb.vias.forEach(({ size, drill }, index) => {
      const padstack = exported.vias[exported.wiring.vias[index]?.via ?? -1];
      expect(padstack && [padstack.diameter, viaDrill(padstack)]).toEqual([Math.round(Number(size) * 10_000), Math.round(Number(drill) * 10_000)]);
    });
    expect(exported.vias.map(viaDrill)).not.toContain(null);
  });

  it('writes a 0.8/0.4 override via with that size and drill', () => {
    const options = { allNetClasses: { via: { diameter: 800, drill: 400 } } };
    const text = sesWith({ A: [`(via Via[0-1]_800:400_um ${at(20, 5)})`] });
    const out = applySesToKicadPcb(board('codes'), text, options);
    expect(out.slice(rootEnd(board('codes')), -2)).toBe('\t(via (at 20 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))\n');
    // Without the options, the board has no such padstack.
    expect(() => applySesToKicadPcb(board('codes'), text)).toThrow(DsnParseError);
  });

  it('refuses a via whose drill its padstack name does not carry, with kicad-via-drill-unknown', () => {
    // A 1 m via is named `Via[0-1]_1000000:300_um`, which has too many digits for the drill to be read back.
    const pcb = board('names').replace(/\)\n$/, '\t(via (at 15 18) (size 1000) (drill 0.3) (layers "F.Cu" "B.Cu"))\n)\n');
    const big = 'Via[0-1]_1000000:300_um';
    const text = ses(
      `(net A (via ${big} ${at(20, 5)})) (net B ${PROTECTED.B.join(' ')}) (net C ${PROTECTED.C.join(' ')}) (net "" (via ${big} ${at(15, 18)} (type protect)))`,
    );
    expect(errorCodes(() => applySesToKicadPcb(pcb, text))).toEqual(['kicad-via-drill-unknown']);
  });
});

describe('applySesToKicadPcb: the protected items', () => {
  const routed = { A: [wireA([5, 5], [6, 5])] };
  const [b1 = '', b2 = ''] = PROTECTED.B;

  it('accepts the board tracks chained into one wire and reversed', () => {
    for (const dialect of DIALECTS) {
      const chained = { ...PROTECTED, B: [`(wire (path F.Cu 2500 ${at(15, 15)} ${at(10, 15)} ${at(5, 15)}) (type protect))`] };
      expect(applySesToKicadPcb(board(dialect), sesWith(routed, chained))).toBe(applySesToKicadPcb(board(dialect), sesWith(routed)));
    }
  });

  it('refuses a missing, an added and a moved segment with ses-not-for-board', () => {
    const moved = b2.replace(at(15, 15), at(15, 15.1));
    for (const B of [[b1], [b1, b2, b2], [b1, moved]]) {
      expect(errorCodes(() => applySesToKicadPcb(board('codes'), sesWith(routed, { ...PROTECTED, B })))).toEqual(['ses-not-for-board']);
    }
  });

  it('refuses a missing and a moved via with ses-not-for-board', () => {
    const [track = '', via = ''] = PROTECTED.C;
    for (const C of [[track], [track, via.replace(at(15, 10), at(15, 11))]]) {
      expect(errorCodes(() => applySesToKicadPcb(board('names'), sesWith(routed, { ...PROTECTED, C })))).toEqual(['ses-not-for-board']);
    }
  });

  it('refuses to apply an SES to its own output', () => {
    const out = applySesToKicadPcb(board('names'), sesWith(routed));
    expect(errorCodes(() => applySesToKicadPcb(out, sesWith(routed)))).toEqual(['ses-not-for-board']);
  });

  it('accepts a board whose input track has no net tag, and keeps that track as written', () => {
    for (const dialect of DIALECTS) {
      const untagged = board(dialect).replace(dialect === 'codes' ? /\n\t\t\(net 2\)\n/g : /\n\t\t\(net "B"\)\n/g, '\n');
      expect(parseKicadPcb(untagged).pcb?.segments.map(({ net }) => net)).toEqual([undefined, undefined, 'C']);
      const out = applySesToKicadPcb(untagged, sesWith(routed));
      const k = rootEnd(untagged);
      expect(out).toBe(`${untagged.slice(0, k)}\t(segment (start 5 5) (end 6 5) (width 0.25) (layer "F.Cu") ${NET_A[dialect]})\n${untagged.slice(k)}`);
    }
  });
});

describe('applySesToKicadPcb: errors', () => {
  it('throws KicadPcbError for a board that cannot be read or exported', () => {
    expect(() => applySesToKicadPcb('(kicad_pcb', sesWith())).toThrow(KicadPcbError);
    const arc = board('names').replace(/\)\n$/, '\t(arc (start 1 1) (mid 2 2) (end 3 1) (width 0.2) (layer "F.Cu"))\n)\n');
    expect(errorCodes(() => applySesToKicadPcb(arc, sesWith()))).toEqual(['kicad-arc-track-unsupported']);
  });

  it('throws DsnParseError for an SES that cannot be read', () => {
    expect(() => applySesToKicadPcb(board('names'), '(session')).toThrow(DsnParseError);
    expect(() => applySesToKicadPcb(board('names'), '(pcb board)')).toThrow(DsnParseError);
  });

  it('throws RangeError for options that cannot apply', () => {
    expect(() => applySesToKicadPcb(board('names'), sesWith(), { minimums: { viaDrill: 700 } })).toThrow(RangeError);
  });
});
