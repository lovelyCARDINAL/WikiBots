import assert from 'node:assert/strict';
import { test } from 'node:test';
import { processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';

test('Navbox continuation records remaining stable IDs and resumes without new candidate search', async () => {
	const pendingWrites: string[][] = [];
	const applied: number[][] = [];
	let signal = 0;
	let budget = true;
	await processNavboxNameBatches({
		load: () => Promise.resolve({ stale: false }),
		canStart: () => budget,
		save: (pending) => {
			pendingWrites.push(pending);
			return Promise.resolve();
		},
		signalResume: () => {
			signal++;
			return Promise.resolve();
		},
	}, () => Promise.resolve([...Array.from({ length: 55 }, (_, i) => 55 - i), 1]), (ids) => {
		applied.push(ids);
		budget = false;
		return Promise.resolve(true);
	});
	assert.deepEqual(applied, [Array.from({ length: 50 }, (_, i) => i + 1)]);
	assert.deepEqual(pendingWrites, [ ['51', '52', '53', '54', '55'] ]);
	assert.equal(signal, 1);
	await processNavboxNameBatches({
		load: () => Promise.resolve({ stale: false, pending: pendingWrites[0] }),
		canStart: () => true,
		save: (pending) => {
			pendingWrites.push(pending);
			return Promise.resolve();
		},
		signalResume: () => Promise.reject(new Error('no next run expected')),
	}, () => Promise.reject(new Error('continuation must not rediscover')), (ids) => {
		applied.push(ids);
		return Promise.resolve(true);
	});
	assert.deepEqual(applied[1], [51, 52, 53, 54, 55]);
	assert.deepEqual(pendingWrites[1], []);
});
