import { readFixture } from '../../helpers/fixtures.js';

export type Dialect = 'codes' | 'names';

/**
 * A two-layer board, 30 × 20 mm, with nets A, B and C between J1 at x = 5 and J2 at x = 25 mm. A runs from J1-1 (5, 5)
 * on F.Cu to J2-1 (25, 5) on B.Cu; B from J1-2 (5, 15) to J2-2 (25, 15) on F.Cu, with two chained tracks from J1-2 to
 * (15, 15); C from J1-3 (5, 10) on F.Cu to the plated hole J2-3 (25, 10), with a track from J1-3 to a 0.6/0.3 via at
 * (15, 10). `codes` is a KiCad 9 file with a net table, `names` a KiCad 10 file without.
 */
export const board = (dialect: Dialect): string => readFixture(`kicad/import/board-${dialect}.kicad_pcb`);

/** Millimetres to SES units, y negated: `[x, y]` as `x y`. */
export const at = (x: number, y: number): string => `${Math.round(x * 10_000)} ${Math.round(-y * 10_000)}`;

/** An SES that holds `body` as its `(network_out …)`. */
export const ses = (body: string): string => `(session board (routes (resolution um 10) (network_out ${body})))\n`;

/** The board's own tracks as the router echoes them: each as one protected two-point wire. */
export const PROTECTED: { readonly B: readonly string[]; readonly C: readonly string[] } = {
  B: [
    `(wire (path F.Cu 2500 ${at(5, 15)} ${at(10, 15)}) (type protect))`,
    `(wire (path F.Cu 2500 ${at(10, 15)} ${at(15, 15)}) (type protect))`,
  ],
  C: [`(wire (path F.Cu 2500 ${at(5, 10)} ${at(15, 10)}) (type protect))`, `(via Via[0-1]_600:300_um ${at(15, 10)} (type protect))`],
};

/** An SES with the board's tracks protected and `routed` added to each net. */
export function sesWith(routed: { A?: readonly string[]; B?: readonly string[]; C?: readonly string[] } = {}, protectedItems = PROTECTED): string {
  const net = (name: string, items: readonly string[]): string => (items.length === 0 ? '' : `(net ${name} ${items.join(' ')})`);
  return ses(
    [net('A', routed.A ?? []), net('B', [...protectedItems.B, ...(routed.B ?? [])]), net('C', [...protectedItems.C, ...(routed.C ?? [])])].join(' '),
  );
}
