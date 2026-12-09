import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQueue, type JobResult } from './runQueue.ts';

const fast = { workers: 2, baseBackoffMs: 1, maxBackoffMs: 5, paceMs: 0 };

test('retries a job until it succeeds, then runs the rest', async () => {
	const calls: string[] = [];
	let aFails = 2;
	const stopped = await runQueue(['a', 'b'], {
		...fast,
		maxAttempts: 4,
		run: async (job): Promise<JobResult> => {
			calls.push(job);
			if (job === 'a' && aFails-- > 0) return 'retry';
			return 'done';
		},
		onGiveUp: () => assert.fail('should not give up')
	});
	assert.equal(stopped, false);
	assert.equal(calls.filter((c) => c === 'a').length, 3);
	assert.equal(calls.filter((c) => c === 'b').length, 1);
});

test('gives up after maxAttempts retries', async () => {
	const gaveUp: number[] = [];
	await runQueue([1], {
		...fast,
		maxAttempts: 3,
		run: async () => 'retry',
		onGiveUp: (job) => gaveUp.push(job)
	});
	assert.deepEqual(gaveUp, [1]);
});

test('stop ends the run for every worker', async () => {
	const seen: number[] = [];
	const stopped = await runQueue([1, 2, 3, 4, 5], {
		...fast,
		workers: 1,
		maxAttempts: 3,
		run: async (job) => {
			seen.push(job);
			return job === 2 ? 'stop' : 'done';
		},
		onGiveUp: () => {}
	});
	assert.equal(stopped, true);
	assert.deepEqual(seen, [1, 2]);
});
