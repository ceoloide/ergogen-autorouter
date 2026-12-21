import { readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { type AutorouteOptions, BusyError, DsnParseError, type RouteProgress, UnsupportedBoardError, autoroute, createWorkerClient } from '../../src/index.js';
import { InProcessWorker } from '../../src/worker/in-process.js';
import type { Request, Response } from '../../src/worker/protocol.js';
import { readFixture } from '../helpers/fixtures.js';
import { withoutTimings } from '../helpers/result.js';

const FIXTURES = readdirSync(new URL('../fixtures/router/', import.meta.url), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.dsn'))
  .map((name) => `router/${name.replaceAll('\\', '/')}`);
const tree = readFixture('router/route/tree.dsn');

const reasonOf = (result: Promise<unknown>): Promise<unknown> => result.then(() => expect.unreachable('it did not reject'), (error: unknown) => error);

/** A client, and the requests that it has sent. */
function connect() {
  const worker = new InProcessWorker();
  const requests: Request[] = [];
  const postMessage = worker.postMessage.bind(worker);
  const spy = vi.spyOn(worker, 'postMessage').mockImplementation((message) => {
    requests.push(message);
    postMessage(message);
  });
  return { worker, requests, spy, client: createWorkerClient(worker) };
}

/** Like `connect`, with a worker that does not answer. The test sends the responses to the last request. */
function connectSilent() {
  const { worker, requests, spy, client } = connect();
  spy.mockImplementation((message) => void requests.push(message));
  const respond = (body: Omit<Response & { type: 'error' }, 'v' | 'id'> | Omit<Response & { type: 'result' }, 'v' | 'id'>): void => {
    worker.dispatchEvent(new MessageEvent('message', { data: { v: 1, id: requests.at(-1)?.id, ...body } }));
  };
  return { worker, requests, client, respond };
}

describe('a result through the worker protocol', () => {
  it.each(FIXTURES)('is that of the direct call: %s', async (name) => {
    const dsn = readFixture(name);
    const direct = await autoroute(dsn);
    const result = await connect().client.route(dsn);
    expect(withoutTimings(result)).toStrictEqual(withoutTimings(direct));
    expect(result.ses).toBe(direct.ses);
  }, 60_000);

  it('follows the options, and reports the same progress', async () => {
    const run = async (route: typeof autoroute) => {
      const reports: RouteProgress[] = [];
      const result = await route(tree, { seed: 2, effortLimit: 2000, onProgress: (progress) => reports.push(progress) });
      return { reports, result: withoutTimings(result) };
    };
    const direct = await run(autoroute);
    expect(direct.result.stoppedBy).toBe('effort');
    expect(await run(connect().client.route)).toStrictEqual(direct);
  });

  it('is there for one board after the other', async () => {
    const { client } = connect();
    expect(withoutTimings(await client.route(tree))).toEqual(withoutTimings(await client.route(tree)));
  });
});

describe('the requests', () => {
  it('survive a structured clone unchanged, without the signal and the callback', async () => {
    const { client, requests } = connect();
    const controller = new AbortController();
    const options: AutorouteOptions = { seed: 2, edgeClearance: 250.5, signal: controller.signal, onProgress: () => controller.abort() };
    await reasonOf(client.route(tree, options));
    const id = requests[0]?.id;
    expect(requests).toEqual([
      { v: 1, type: 'route', id, dsn: tree, options: { seed: 2, edgeClearance: 250.5 } },
      { v: 1, type: 'cancel', id },
    ]);
    for (const request of requests) expect(structuredClone(request)).toStrictEqual(request);
  });

  it('do not include a cancel once the job has ended', async () => {
    const { client, requests } = connect();
    const controller = new AbortController();
    await client.route(tree, { signal: controller.signal });
    controller.abort();
    expect(requests.map(({ type }) => type)).toEqual(['route']);
  });
});

describe('a call that fails', () => {
  it.each([
    ['DsnParseError', DsnParseError, '(pcb'],
    ['UnsupportedBoardError', UnsupportedBoardError, readFixture('dsn/dialect.dsn')],
  ])('rejects with the %s of the direct call', async (name, type, dsn) => {
    const direct = await reasonOf(autoroute(dsn));
    const error = await reasonOf(connect().client.route(dsn));
    expect(error).toBeInstanceOf(type);
    const { message, diagnostics } = direct as DsnParseError | UnsupportedBoardError;
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(error).toMatchObject({ name, message, diagnostics });
  });

  it('rejects with a BusyError while another board is routed, which goes on', async () => {
    const { client } = connect();
    const first = client.route(tree);
    const error = await reasonOf(client.route(tree));
    expect(error).toBeInstanceOf(BusyError);
    expect(error).toMatchObject({ name: 'BusyError', message: expect.stringContaining('busy') });
    expect((await first).status).toBe('complete');
  });

  it('rejects with any other error by its name and message', async () => {
    const { client, respond } = connectSilent();
    const result = reasonOf(client.route(tree));
    respond({ type: 'error', error: { name: 'RangeError', message: 'out of range' } });
    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: 'RangeError', message: 'out of range' });
  });

  it('rejects when the worker breaks down', async () => {
    const { client, worker } = connectSilent();
    const result = reasonOf(client.route(tree));
    worker.dispatchEvent(Object.assign(new Event('error'), { message: 'cannot load the script' }));
    expect(await result).toMatchObject({ name: 'Error', message: 'cannot load the script' });
  });
});

describe('an abort', () => {
  const expectAbort = async (result: Promise<unknown>): Promise<void> => {
    const error = await reasonOf(result);
    expect(error).toBeInstanceOf(DOMException);
    expect(error).toMatchObject({ name: 'AbortError', message: expect.stringMatching(/./) });
  };

  it.each(['prepare', 'route', 'finalize'] as const)('in the phase %s rejects with an AbortError, and frees the worker', async (phase) => {
    const { client } = connect();
    const controller = new AbortController();
    const onProgress = (progress: RouteProgress): void => {
      if (progress.phase === phase) controller.abort();
    };
    await expectAbort(client.route(tree, { signal: controller.signal, onProgress }));
    expect((await client.route(tree)).status).toBe('complete');
  });

  it('before the start rejects with an AbortError, also for a DSN that is not valid', async () => {
    const { client, requests } = connect();
    await expectAbort(client.route('(pcb', { signal: AbortSignal.abort(new Error('another reason')) }));
    expect(requests).toEqual([]);
  });

  it('rejects with an AbortError also if the result was on its way', async () => {
    const { client, respond } = connectSilent();
    const controller = new AbortController();
    const result = client.route(tree, { signal: controller.signal });
    controller.abort();
    respond({ type: 'result', result: await autoroute(tree) });
    await expectAbort(result);
  });

  it('is what dispose does to a board that is being routed, and to any later one', async () => {
    const { client, worker } = connect();
    const terminate = vi.spyOn(worker, 'terminate');
    const running = client.route(tree);
    client.dispose();
    expect(terminate).toHaveBeenCalledOnce();
    await expectAbort(running);
    await expectAbort(client.route(tree));
  });
});
