import { describe, expect, it } from 'vitest';
import { autoroute } from '../../src/index.js';
import { createHandler } from '../../src/worker/handler.js';
import type { Request, Response } from '../../src/worker/protocol.js';
import { readFixture } from '../helpers/fixtures.js';
import { withoutTimings } from '../helpers/result.js';

const tree = readFixture('router/route/tree.dsn');

/** A handler at a fake message port. `ended` waits for the response that ends a job. */
function openPort(onResponse: (message: Response) => void = () => {}) {
  const responses: Response[] = [];
  const waiting = new Map<string, () => void>();
  const send = createHandler((message) => {
    responses.push(message);
    onResponse(message);
    if (message.type !== 'progress') waiting.get(message.id)?.();
  });
  const ended = (id: string): Promise<void> => new Promise((resolve) => void waiting.set(id, resolve));
  const route = async (id: string, dsn: string): Promise<void> => {
    const end = ended(id);
    send({ v: 1, type: 'route', id, dsn });
    await end;
  };
  return { responses, send, ended, route };
}

const errorsOf = (responses: readonly Response[]) => responses.flatMap((message) => (message.type === 'error' ? [[message.id, message.error.name]] : []));

describe('createHandler', () => {
  it('answers a route with progress and then one result', async () => {
    const { responses, route } = openPort();
    await route('a', tree);
    expect(responses.length).toBeGreaterThan(3);
    expect(responses.slice(0, -1).every(({ type }) => type === 'progress')).toBe(true);
    const last = responses.at(-1);
    expect(last?.type === 'result' ? { ...last, result: withoutTimings(last.result) } : last).toEqual({ v: 1, type: 'result', id: 'a', result: withoutTimings(await autoroute(tree)) });
    expect(responses.every(({ v, id }) => v === 1 && id === 'a')).toBe(true);
  });

  it('passes the options on', async () => {
    const { responses, send, ended } = openPort();
    const end = ended('a');
    send({ v: 1, type: 'route', id: 'a', dsn: tree, options: { maxPasses: 0 } });
    await end;
    expect(responses.at(-1)).toMatchObject({ type: 'result', result: { status: 'partial', stoppedBy: 'passes' } });
  });

  it('aborts the job that a cancel names, and only that one', async () => {
    const { responses, send, route } = openPort((message) => {
      if (message.type === 'progress') send({ v: 1, type: 'cancel', id: 'a' });
    });
    await route('a', tree);
    expect(errorsOf(responses)).toEqual([['a', 'AbortError']]);
    await route('b', tree);
    expect(responses.at(-1)).toMatchObject({ type: 'result', id: 'b' });
  });

  it('refuses a second route while it is busy, and then takes the next', async () => {
    const { responses, send, ended, route } = openPort();
    const first = ended('a');
    send({ v: 1, type: 'route', id: 'a', dsn: tree });
    send({ v: 1, type: 'route', id: 'b', dsn: tree });
    expect(errorsOf(responses)).toEqual([['b', 'BusyError']]);
    await first;
    expect(responses.at(-1)).toMatchObject({ type: 'result', id: 'a' });
    await route('c', tree);
    expect(responses.at(-1)).toMatchObject({ type: 'result', id: 'c' });
  });

  it('is free again when it posts the last response of a job', async () => {
    const { responses, send, ended, route } = openPort((message) => {
      if (message.type === 'result' && message.id === 'a') send({ v: 1, type: 'route', id: 'b', dsn: tree });
    });
    const second = ended('b');
    await route('a', tree);
    await second;
    expect(errorsOf(responses)).toEqual([]);
  });

  it('posts only messages that survive a structured clone unchanged', async () => {
    const { responses, send, route } = openPort();
    for (const name of ['router/route/keys.dsn', 'router/access/too-narrow.dsn', 'model/normalise/netless-pad-adopted.dsn', 'dsn/dialect.dsn']) {
      await route(name, readFixture(name));
    }
    await route('unreadable', '(pcb');
    const last = route('busy', tree);
    send({ v: 1, type: 'route', id: 'refused', dsn: tree });
    await last;
    expect(errorsOf(responses)).toEqual([['dsn/dialect.dsn', 'UnsupportedBoardError'], ['unreadable', 'DsnParseError'], ['refused', 'BusyError']]);
    expect(new Set(responses.map(({ type }) => type))).toEqual(new Set<Response['type']>(['progress', 'result', 'error']));
    for (const message of responses) expect(structuredClone(message)).toStrictEqual(message);
  });

  it('does nothing for a cancel without a job', () => {
    const { responses, send } = openPort();
    const cancel: Request = { v: 1, type: 'cancel', id: 'a' };
    send(cancel);
    expect(responses).toEqual([]);
  });
});
