import { verifyDsn } from '../../../index.js';
import { openCorpusFile } from '../corpus.js';
import type { BoardJob } from '../runner.js';

export interface CalibrateResult {
  readonly unrouted: number;
  readonly preExisting: number;
}

/** Verifies one DSN with its own wiring. Argument: `root`, the corpus directory. */
export function run({ dsnPath, args }: BoardJob): CalibrateResult {
  const { unrouted, preExisting } = verifyDsn(openCorpusFile([String(args['root'])], dsnPath));
  return { unrouted, preExisting: preExisting.length };
}
