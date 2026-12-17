import type { AutorouteOptions, AutorouteResult, Diagnostic, RouteProgress } from '../index.js';

/** The options that can be sent to a worker. The other two become messages. */
export type SerializableOptions = Omit<AutorouteOptions, 'signal' | 'onProgress'>;

/** To the worker. The `id` is chosen by the sender of a `route`, and is in every message about that job. */
export type Request =
  | { v: 1; type: 'route'; id: string; dsn: string; options?: SerializableOptions }
  | { v: 1; type: 'cancel'; id: string };

/** From the worker. Each `route` gets any number of `progress`, and then one `result` or `error`. */
export type Response =
  | { v: 1; type: 'progress'; id: string; progress: RouteProgress }
  | { v: 1; type: 'result'; id: string; result: AutorouteResult }
  | { v: 1; type: 'error'; id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } };

/** The worker already has a job, and it runs one at a time. */
export class BusyError extends Error {
  override readonly name = 'BusyError';
}
