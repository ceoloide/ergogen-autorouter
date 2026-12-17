import { loadBoard } from '../../../model/load.js';
import { resolveRules } from '../../../model/rules.js';
import { type AccessKind, buildAccess } from '../../../router/access.js';
import { buildLattice } from '../../../router/lattice.js';
import { buildProfiles } from '../../../router/profiles.js';
import { buildStaticMaps } from '../../../router/static-maps.js';
import { openCorpusFile } from '../corpus.js';
import type { BoardJob } from '../runner.js';

/** The access of one pad. */
export interface Terminal {
  /** The component and the pin, as in a pin reference. */
  readonly pad: string;
  readonly kind: AccessKind;
  /** The width of its widest entry segment in units. Null without one. */
  readonly width: number | null;
}

export interface AccessResult {
  /** The `k` of the lattice on which the terminals were counted. */
  readonly k: 4 | 8;
  /** The pads of kind `none` at k = 4, in pad order. With any, the board was measured again at k = 8. */
  readonly noneAtK4: readonly string[];
  /** The terminals of each kind. */
  readonly counts: Partial<Record<AccessKind, number>>;
  /** The terminals outside the planes of their net where no full-width wire can end at the pad centre, in pad order. */
  readonly restricted: readonly Terminal[];
}

/** The default node limit of ARCHITECTURE.md §3.4. */
const MAX_LATTICE_NODES = 24e6;

/**
 * Finds the access of every terminal of one DSN under the default rules. Argument: `root`, the corpus directory.
 * A route uses one pitch for the whole board, so the result is all from k = 4, or all from k = 8 if a terminal has
 * no access at k = 4.
 */
export function run({ dsnPath, args }: BoardJob): AccessResult {
  const { board } = loadBoard(openCorpusFile([String(args['root'])], dsnPath));
  const rules = resolveRules(board);
  const profiles = buildProfiles(board, rules);

  const measure = (k: 4 | 8): Pick<AccessResult, 'counts' | 'restricted'> => {
    const lattice = buildLattice(board, profiles, { k, maxLatticeNodes: MAX_LATTICE_NODES });
    const { entries, terminals } = buildAccess(board, rules, profiles, buildStaticMaps(board, rules, profiles, lattice));
    const widths = new Map<number, number>();
    for (const { pad, width } of entries) widths.set(pad, Math.max(width, widths.get(pad) ?? 0));
    const counts: Partial<Record<AccessKind, number>> = {};
    for (const { kind } of terminals) counts[kind] = (counts[kind] ?? 0) + 1;
    return {
      counts,
      restricted: terminals.flatMap(({ pad, kind }): Terminal[] =>
        kind === 'full-width-center' || kind === 'in-plane' ? [] : [{ pad: `${board.pads[pad]?.ref}-${board.pads[pad]?.pin}`, kind, width: widths.get(pad) ?? null }],
      ),
    };
  };

  const atK4 = measure(4);
  const noneAtK4 = atK4.restricted.filter(({ kind }) => kind === 'none').map(({ pad }) => pad);
  return noneAtK4.length === 0 ? { k: 4, noneAtK4, ...atK4 } : { k: 8, noneAtK4, ...measure(8) };
}
