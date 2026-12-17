// The module to start a worker with. `createWorkerClient` is its counterpart in the main thread.
import { createHandler } from './handler.js';
import type { Request } from './protocol.js';

const handle = createHandler((message) => postMessage(message));
addEventListener('message', ({ data }: MessageEvent<Request>) => handle(data));
