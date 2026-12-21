import type { AutorouteResult } from '../../src/index.js';

/** The result without its wall-clock timings, which differ from run to run, unlike the rest of it. */
export function withoutTimings<T extends Pick<AutorouteResult, 'timings'>>({ timings: _timings, ...rest }: T): Omit<T, 'timings'> {
  return rest;
}
