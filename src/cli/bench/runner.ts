import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface BoardJob {
  board: string;
  dsnPath: string;
  timeoutSeconds: number;
  /** The module in `jobs/` whose `run` gets this object. */
  job: string;
  args: Record<string, string | number | boolean>;
}

export interface BoardOutcome<R> {
  board: string;
  status: 'ok' | 'timeout' | 'crash';
  /** Wall time. The only part that differs between two runs. */
  seconds: number;
  /** What `run` returned, as JSON. */
  result?: R;
  error?: string;
}

/** What the child process sends before it ends. */
export type JobMessage<R> = { readonly result: R } | { readonly error: string };

const CHILD = fileURLToPath(new URL('./child.js', import.meta.url));

/**
 * Runs each job in a process of its own, at most `options.jobs` at a time, and kills it after its timeout.
 * The outcomes are in input order. Never rejects because of a job.
 */
export async function runJobs<R>(jobs: readonly BoardJob[], options: { jobs: number }): Promise<BoardOutcome<R>[]> {
  const outcomes: BoardOutcome<R>[] = [];
  const queue = jobs.entries();
  // The workers share the iterator, so each takes the next job that no other has taken.
  const worker = async (): Promise<void> => {
    for (const [index, job] of queue) outcomes[index] = await runJob<R>(job);
  };
  await Promise.all(Array.from({ length: options.jobs }, worker));
  return outcomes;
}

function runJob<R>(job: BoardJob): Promise<BoardOutcome<R>> {
  return new Promise((resolve) => {
    const start = performance.now();
    const settle = (outcome: Pick<BoardOutcome<R>, 'status' | 'result' | 'error'>): void => {
      clearTimeout(timer);
      resolve({ board: job.board, seconds: (performance.now() - start) / 1000, ...outcome });
    };
    let message: JobMessage<R> | undefined;
    let timedOut = false;

    const child = fork(CHILD, [JSON.stringify(job)]);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL'); // A job that computes does not react to anything else.
    }, job.timeoutSeconds * 1000);
    child.on('message', (received) => {
      message = received as JobMessage<R>;
    });
    child.on('error', (error) => settle({ status: 'crash', error: error.message }));
    // Unlike `exit`, `close` comes after the last message.
    child.on('close', (code, signal) => {
      if (message !== undefined) settle('error' in message ? { status: 'crash', error: message.error } : { status: 'ok', result: message.result });
      else if (timedOut) settle({ status: 'timeout', error: `no result after ${job.timeoutSeconds} s` });
      else settle({ status: 'crash', error: signal === null ? `exit code ${code}` : `ended by ${signal}` });
    });
  });
}
