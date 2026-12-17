import { afterEach, expect, it, vi } from 'vitest';
import type { Request, Response } from '../../src/worker/protocol.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('the entry answers the messages that the worker receives', async () => {
  const scope = new EventTarget();
  const posted = new Promise<Response>((resolve) => void vi.stubGlobal('postMessage', resolve));
  vi.stubGlobal('addEventListener', scope.addEventListener.bind(scope));
  await import('../../src/worker/entry.js');
  const data: Request = { v: 1, type: 'route', id: 'a', dsn: '(pcb' };
  scope.dispatchEvent(new MessageEvent('message', { data }));
  expect(await posted).toMatchObject({ v: 1, type: 'error', id: 'a', error: { name: 'DsnParseError' } });
});
