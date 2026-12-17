import { createHandler } from './handler.js';
import type { Request, Response } from './protocol.js';

/**
 * Both ends of a message pair in one thread, to check the protocol without a real worker. As with a real one, each
 * message is a structured clone and arrives after the sender has gone on.
 */
export class InProcessWorker extends EventTarget implements Worker {
  onmessage = null;
  onmessageerror = null;
  onerror = null;
  #isTerminated = false;
  readonly #handle = createHandler((message) =>
    this.#send(message, (data: Response) => this.dispatchEvent(new MessageEvent('message', { data }))),
  );

  postMessage(message: Request): void {
    this.#send(message, this.#handle);
  }

  terminate(): void {
    this.#isTerminated = true;
  }

  #send<T>(message: T, receive: (message: T) => void): void {
    const copy = structuredClone(message);
    queueMicrotask(() => {
      if (!this.#isTerminated) receive(copy);
    });
  }
}
