export type JobResult = 'done' | 'retry' | 'stop';

export interface QueueOptions<T> {
	workers: number;
	maxAttempts: number;
	baseBackoffMs: number;
	maxBackoffMs: number;
	paceMs: number;
	run: (job: T) => Promise<JobResult>;
	onGiveUp: (job: T) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Rate-limited request queue: 'retry' requeues the job after a backoff that
// pauses every worker, since the limit is shared. Resolves true when a job
// returned 'stop', which ends the run for all workers.
export async function runQueue<T>(jobs: readonly T[], opts: QueueOptions<T>): Promise<boolean> {
	const queue = jobs.map((job) => ({ job, attempts: 0 }));
	let stopped = false;
	let pauseUntil = 0;

	const worker = async () => {
		while (queue.length > 0 && !stopped) {
			const wait = pauseUntil - Date.now();
			if (wait > 0) {
				await sleep(wait);
				continue;
			}
			const entry = queue.shift();
			if (!entry) break;
			const result = await opts.run(entry.job);
			if (result === 'stop') {
				stopped = true;
				return;
			}
			if (result === 'retry') {
				entry.attempts++;
				if (entry.attempts >= opts.maxAttempts) {
					opts.onGiveUp(entry.job);
					continue;
				}
				pauseUntil =
					Date.now() + Math.min(opts.maxBackoffMs, opts.baseBackoffMs * 2 ** entry.attempts);
				queue.push(entry);
				continue;
			}
			await sleep(opts.paceMs);
		}
	};
	await Promise.all(Array.from({ length: opts.workers }, worker));
	return stopped;
}
