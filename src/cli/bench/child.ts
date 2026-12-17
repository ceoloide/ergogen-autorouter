// The process of one job: `runner.ts` starts it with the `BoardJob` as its only argument.
import type { BoardJob, JobMessage } from './runner.js';

const job = JSON.parse(process.argv[2] ?? '') as BoardJob;
const { run } = (await import(`./jobs/${job.job}.js`)) as { run: (job: BoardJob) => unknown };
let message: JobMessage<unknown>;
try {
  message = { result: await run(job) };
} catch (error) {
  message = { error: error instanceof Error ? error.message : String(error) };
}
process.send?.(message, undefined, undefined, () => process.exit());
