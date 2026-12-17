// `index.ts` exports this file, so the two import each other. Nothing here may use an import while it loads.
import { type AutorouteOptions, type AutorouteResult, DsnParseError, type RouteProgress, UnsupportedBoardError } from '../index.js';
import { BusyError, type Request, type Response } from './protocol.js';

export interface AutorouterClient {
  /**
   * Like `autoroute`, but in the worker. It also rejects with an `AbortError` if `signal` is aborted while the result
   * is on its way, and with a `BusyError` if the worker is still at another board when it gets to this one.
   */
  route(dsn: string, options?: AutorouteOptions): Promise<AutorouteResult>;
  /** Terminates the worker. A board that is being routed, and any later one, rejects with an `AbortError`. */
  dispose(): void;
}

interface Job {
  readonly signal: AbortSignal | undefined;
  readonly cancel: () => void;
  readonly onProgress: ((progress: RouteProgress) => void) | undefined;
  readonly resolve: (result: AutorouteResult) => void;
  readonly reject: (error: Error) => void;
}

/** The main-thread side of the protocol. `worker` runs the `./worker` export, and is for this client alone. */
export function createWorkerClient(worker: Worker): AutorouterClient {
  const jobs = new Map<string, Job>();
  let jobCount = 0;
  let isDisposed = false;
  const post = (request: Request): void => worker.postMessage(request);

  const end = (id: string): Job | undefined => {
    const job = jobs.get(id);
    jobs.delete(id);
    job?.signal?.removeEventListener('abort', job.cancel);
    return job;
  };
  const failAll = (error: Error): void => {
    for (const id of [...jobs.keys()]) end(id)?.reject(error);
  };

  worker.addEventListener('message', ({ data }: MessageEvent<Response>) => {
    if (data.type === 'progress') {
      jobs.get(data.id)?.onProgress?.(data.progress);
      return;
    }
    const job = end(data.id);
    if (job?.signal?.aborted) job.reject(abortError());
    else if (data.type === 'result') job?.resolve(data.result);
    else job?.reject(rebuildError(data.error));
  });
  // The handler answers every failure of a job, so this is a worker that could not start or has broken down.
  worker.addEventListener('error', ({ message }) => failAll(new Error(message || 'The worker failed')));

  return {
    route: (dsn, { signal, onProgress, ...options } = {}) =>
      new Promise((resolve, reject) => {
        if (isDisposed || signal?.aborted) throw abortError();
        const id = String((jobCount += 1));
        post({ v: 1, type: 'route', id, dsn, options });
        const cancel = (): void => post({ v: 1, type: 'cancel', id });
        signal?.addEventListener('abort', cancel);
        jobs.set(id, { signal, cancel, onProgress, resolve, reject });
      }),
    dispose: () => {
      isDisposed = true;
      worker.terminate();
      failAll(abortError());
    },
  };
}

const abortError = (message = 'The routing was aborted'): DOMException => new DOMException(message, 'AbortError');

/** The error that the direct call would have thrown. */
function rebuildError({ name, message, diagnostics = [] }: (Response & { type: 'error' })['error']): Error {
  switch (name) {
    case 'DsnParseError':
      return new DsnParseError(diagnostics);
    case 'UnsupportedBoardError':
      return new UnsupportedBoardError(diagnostics);
    case 'BusyError':
      return new BusyError(message);
    case 'AbortError':
      return abortError(message);
    default:
      return Object.assign(new Error(message), { name });
  }
}
