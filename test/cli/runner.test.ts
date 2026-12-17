import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BoardJob, BoardOutcome } from '../../src/cli/bench/runner.js';
import { CompiledPackage } from './compile.js';

let compiled: CompiledPackage;
let runJobs: (jobs: readonly BoardJob[], options: { jobs: number }) => Promise<BoardOutcome<unknown>[]>;

beforeAll(async () => {
  compiled = new CompiledPackage();
  const jobs: Readonly<Record<string, string>> = {
    echo: `export const run = async ({ board, args }) => {
      await new Promise((resolve) => setTimeout(resolve, args.delayMs));
      globalThis.calls = (globalThis.calls ?? 0) + 1;
      return { board, args, pid: process.pid, calls: globalThis.calls };
    };`,
    throw: "export const run = () => { throw new Error('bad board'); };",
    exit: 'export const run = () => process.exit(3);',
    abort: "export const run = () => { process.kill(process.pid, 'SIGKILL'); for (;;); };",
    hang: 'export const run = () => { for (;;); };',
    'stray-timer': "export const run = () => { setInterval(() => {}, 1000); return 'done'; };",
  };
  for (const [name, text] of Object.entries(jobs)) compiled.write(`dist/cli/bench/jobs/${name}.js`, text);
  ({ runJobs } = (await compiled.load('cli/bench/runner')) as typeof import('../../src/cli/bench/runner.js'));
});

afterAll(() => {
  compiled.remove();
});

const job = (board: string, name: string, changes: Partial<BoardJob> = {}): BoardJob => ({
  board,
  dsnPath: `${board}.dsn`,
  timeoutSeconds: 60,
  job: name,
  args: {},
  ...changes,
});

const withoutTime = ({ seconds: _, ...rest }: BoardOutcome<unknown>): object => rest;

describe('runJobs', () => {
  it('runs each board in a process of its own', async () => {
    const outcomes = await runJobs(['a', 'b', 'c'].map((board) => job(board, 'echo', { args: { delayMs: 0 } })), { jobs: 2 });
    const pids = outcomes.map(({ result }) => (result as { pid: number }).pid);
    expect(new Set([...pids, process.pid]).size).toBe(4);
    expect(outcomes).toMatchObject(['a', 'b', 'c'].map((board) => ({ board, status: 'ok', result: { board, args: { delayMs: 0 }, calls: 1 } })));
  });

  it('turns a crash or a timeout into the outcome of that board and goes on', async () => {
    const jobs = [
      job('throws', 'throw'),
      job('exits', 'exit'),
      job('is killed', 'abort'),
      job('hangs', 'hang', { timeoutSeconds: 1 }),
      job('leaves a timer', 'stray-timer'),
    ];
    const expected = [
      { board: 'throws', status: 'crash', error: 'bad board' },
      { board: 'exits', status: 'crash', error: 'exit code 3' },
      { board: 'is killed', status: 'crash', error: 'ended by SIGKILL' },
      { board: 'hangs', status: 'timeout', error: 'no result after 1 s' },
      { board: 'leaves a timer', status: 'ok', result: 'done' },
    ];
    const oneByOne = await runJobs(jobs, { jobs: 1 });
    expect(oneByOne.map(withoutTime)).toEqual(expected);
    expect(oneByOne[3]?.seconds).toBeGreaterThanOrEqual(1);
    expect((await runJobs(jobs, { jobs: 5 })).map(withoutTime)).toEqual(expected);
  }, 30_000);

  it('gives the outcomes in input order, whichever board ends first', async () => {
    const boards = [400, 200, 0].map((delayMs) => job(`after ${delayMs} ms`, 'echo', { args: { delayMs } }));
    const outcomes = await runJobs(boards, { jobs: 3 });
    expect(outcomes.map(({ board }) => board)).toEqual(['after 400 ms', 'after 200 ms', 'after 0 ms']);
  });

  it('accepts an empty list', async () => {
    expect(await runJobs([], { jobs: 4 })).toEqual([]);
  });
});
