import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseNavboxNamePending, processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';

test('Navbox passes only unprocessed IDs as a job output and resumes without searching again', async () => {
	const outputs: string[] = [];
	const applied: number[][] = [];
	let budget = true;
	await processNavboxNameBatches({
		canStart: () => budget,
		emit: (pending) => {
			outputs.push(pending);
			return Promise.resolve();
		},
	}, () => Promise.resolve([...Array.from({ length: 55 }, (_, i) => 55 - i), 1]), (ids, canFinish) => {
		applied.push(ids);
		budget = false;
		assert.equal(canFinish(), true);
		return Promise.resolve(true);
	});
	assert.deepEqual(applied, [Array.from({ length: 50 }, (_, i) => i + 1)]);
	assert.deepEqual(outputs, ['[51,52,53,54,55]']);
	await processNavboxNameBatches({
		pending: parseNavboxNamePending(outputs[0]!),
		canStart: () => true,
		emit: () => Promise.reject(new Error('a continuation must not emit another handoff')),
	}, () => Promise.reject(new Error('a continuation must not rediscover candidates')), (ids) => {
		applied.push(ids);
		return Promise.resolve(true);
	});
	assert.deepEqual(applied[1], [51, 52, 53, 54, 55]);
	assert.equal(outputs.length, 1);
});

test('Navbox hands off known IDs when discovery uses the whole budget, but starts no discovery if already out of time', async () => {
	const outputs: string[] = [];
	let budget = true;
	const continuation = {
		canStart: () => budget,
		emit: (pending: string) => {
			outputs.push(pending);
			return Promise.resolve();
		},
	};
	const apply = () => Promise.reject(new Error('must not start an edit after the deadline'));
	await processNavboxNameBatches(continuation, () => {
		budget = false;
		return Promise.resolve([7, 5, 7]);
	}, apply);
	await processNavboxNameBatches(continuation, () => Promise.reject(new Error('must not start discovery after the deadline')), apply);
	assert.deepEqual(outputs, ['[5,7]']);
});

test('Navbox job outputs reject malformed, duplicate and unordered page IDs', () => {
	for (const raw of ['[]', '[2,1]', '[1,1]', '[0]', '["1"]']) {
		assert.throws(() => parseNavboxNamePending(raw), /Invalid page IDs/u);
	}
});
