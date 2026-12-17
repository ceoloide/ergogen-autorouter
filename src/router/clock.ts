/** How long the router works before it lets other tasks of its thread run, in milliseconds. */
const SLICE_MS = 50;

export interface Clock {
  /** The time since the clock was started. */
  elapsedMs(): number;
  /**
   * To be awaited between two pieces of work. Lets other tasks run if the time slice is over.
   * Rejects with a `DOMException` named `AbortError` if the signal is aborted.
   */
  checkpoint(): Promise<void>;
}

/** The only place where the router meets the time. Nothing but a time limit may make a result depend on it. */
export function startClock(signal: AbortSignal | undefined): Clock {
  const start = performance.now();
  let sliceStart = start;
  const throwIfAborted = (): void => {
    if (signal?.aborted) throw new DOMException('The routing was aborted', 'AbortError');
  };
  return {
    elapsedMs: () => performance.now() - start,
    checkpoint: async () => {
      throwIfAborted();
      if (performance.now() - sliceStart < SLICE_MS) return;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      throwIfAborted();
      sliceStart = performance.now();
    },
  };
}
