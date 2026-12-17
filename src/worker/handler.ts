import { DsnParseError, UnsupportedBoardError, autoroute } from '../index.js';
import { BusyError, type Request, type Response } from './protocol.js';

/**
 * The worker side of the protocol, without the worker: takes each request, and passes the responses to `post`.
 * A `cancel` for a job that is not running does nothing, because the job may have ended in the meantime.
 */
export function createHandler(post: (message: Response) => void): (message: Request) => void {
  let active: { readonly id: string; readonly controller: AbortController } | undefined;

  const route = async ({ id, dsn, options }: Request & { type: 'route' }): Promise<void> => {
    const controller = new AbortController();
    active = { id, controller };
    const response = await autoroute(dsn, {
      ...options,
      signal: controller.signal,
      onProgress: (progress) => post({ v: 1, type: 'progress', id, progress }),
    }).then(
      (result): Response => ({ v: 1, type: 'result', id, result }),
      (error: unknown) => errorResponse(id, error),
    );
    active = undefined; // Before the response, which the receiver may answer with the next job.
    post(response);
  };

  return (request) => {
    if (request.type === 'cancel') {
      if (request.id === active?.id) active.controller.abort();
    } else if (active !== undefined) {
      post(errorResponse(request.id, new BusyError('The worker is busy with another board')));
    } else {
      void route(request);
    }
  };
}

function errorResponse(id: string, error: unknown): Response {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  const hasDiagnostics = error instanceof DsnParseError || error instanceof UnsupportedBoardError;
  return { v: 1, type: 'error', id, error: { name, message, ...(hasDiagnostics ? { diagnostics: [...error.diagnostics] } : {}) } };
}
