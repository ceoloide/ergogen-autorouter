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
  /** The terminals of each kind. */
  readonly counts: Partial<Record<AccessKind, number>>;
  /** The terminals where no full-width wire can end at the pad centre, in pad order. */
  readonly restricted: readonly Terminal[];
}

/** The default node limit of ARCHITECTURE.md §3.4. */
const MAX_LATTICE_NODES = 24e6;

/** Finds the access of every terminal of one DSN under the default rules. Argument: `root`, the corpus directory. */
export function run({ dsnPath, args }: BoardJob): AccessResult {
  const { board } = loadBoard(openCorpusFile([String(args['root'])], dsnPath));
  const rules = resolveRules(board);
  const profiles = buildProfiles(board, rules);
  const lattice = buildLattice(board, profiles, { k: 4, maxLatticeNodes: MAX_LATTICE_NODES });
  const { entries, terminals } = buildAccess(board, rules, profiles, buildStaticMaps(board, rules, profiles, lattice));

  const widths = new Map<number, number>();
  for (const { pad, width } of entries) widths.set(pad, Math.max(width, widths.get(pad) ?? 0));
  const counts: Partial<Record<AccessKind, number>> = {};
  for (const { kind } of terminals) counts[kind] = (counts[kind] ?? 0) + 1;
  return {
    counts,
    restricted: terminals.flatMap(({ pad, kind }): Terminal[] =>
      kind === 'full-width-center' ? [] : [{ pad: `${board.pads[pad]?.ref}-${board.pads[pad]?.pin}`, kind, width: widths.get(pad) ?? null }],
    ),
  };
}
