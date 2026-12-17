/**
 * Returns a function that gives pseudo-random integers from 0 to below `bound`, which must be at most 2^32. The
 * sequence depends on the 32 low bits of `seed` only, and is the same on every engine.
 */
export function createPrng(seed: number): (bound: number) => number {
  let state = seed >>> 0;
  return (bound) => {
    // A counter with an odd step runs through every state, and two multiply-xorshift rounds mix its bits.
    state = (state + 0x9e3779b9) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 16), 0x85ebca6b);
    mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35);
    return Math.floor((((mixed ^ (mixed >>> 16)) >>> 0) / 2 ** 32) * bound);
  };
}
