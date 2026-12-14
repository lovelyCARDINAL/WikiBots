import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { test } from 'node:test';
import { getNavboxNameContinuation, parseNavboxNamePending, processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';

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
	}, () => Promise.resolve([...Array.from({ length: 55 }, (_, i) => 55 - i), 1]), (ids) => {
		applied.push(ids);
		budget = false;
		return Promise.resolve();
	});
	assert.deepEqual(applied, [Array.from({ length: 50 }, (_, i) => i + 1)]);
	assert.deepEqual(outputs, ['[51,52,53,54,55]']);
	await processNavboxNameBatches({
		pending: parseNavboxNamePending(outputs[0]!),
		canStart: () => true,
		emit: () => Promise.reject(new Error('a continuation must not emit another handoff')),
	}, () => Promise.reject(new Error('a continuation must not rediscover candidates')), (ids) => {
		applied.push(ids);
		return Promise.resolve();
	});
	assert.deepEqual(applied[1], [51, 52, 53, 54, 55]);
	assert.equal(outputs.length, 1);
});

test('Navbox continues batching after a page write fails and preserves the failing status', async (t) => {
	const previous = process.exitCode;
	t.after(() => {
		process.exitCode = previous;
	});
	const applied: number[] = [];
	await processNavboxNameBatches({
		canStart: () => applied.length < 2,
		emit: () => Promise.reject(new Error('must not hand off a failed job')),
	}, () => Promise.resolve(Array.from({ length: 105 }, (_, i) => i + 1)), (ids) => {
		applied.push(ids[0]);
		process.exitCode = 1;
		return Promise.resolve();
	});
	assert.deepEqual(applied, [1, 51]);
	assert.equal(process.exitCode, 1);
});

test('Navbox hands off known IDs when discovery uses the whole budget, but starts no discovery if already out of time', async (t) => {
	const previous = process.exitCode;
	t.after(() => {
		process.exitCode = previous;
	});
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
	assert.equal(process.exitCode, 1);
});

test('Navbox job outputs reject malformed, duplicate and unordered page IDs', () => {
	for (const raw of ['[]', '[2,1]', '[1,1]', '[0]', '["1"]']) {
		assert.throws(() => parseNavboxNamePending(raw), /Invalid page IDs/u);
	}
});

test('only the initial Navbox segment stops starting work at 320 minutes', (t) => {
	const previous = process.env;
	const env = { ...previous, GITHUB_OUTPUT: 'unused', NAVBOX_NAME_MODE: 'initial', NAVBOX_NAME_PENDING: '[1]' };
	process.env = env;
	t.after(() => {
		process.env = previous;
	});
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const initial = getNavboxNameContinuation();
	env.NAVBOX_NAME_MODE = 'resume';
	const resume = getNavboxNameContinuation();
	now = 321 * 60_000;
	assert.equal(initial?.canStart(), false);
	assert.equal(resume?.canStart(), true);
	assert.deepEqual(resume.pending, [1]);
	assert.equal(resume.emit, undefined);
});

test('Navbox marks an oversized or unavailable handoff incomplete without emitting output', async (t) => {
	const previous = process.exitCode;
	t.after(() => {
		process.exitCode = previous;
	});
	const emit = t.mock.fn(() => Promise.resolve());
	for (const length of [2, 20_000]) {
		process.exitCode = previous;
		let budget = true;
		await processNavboxNameBatches({
			canStart: () => budget,
			...length > 2 ? { emit } : {},
		}, () => {
			budget = false;
			return Promise.resolve(Array.from({ length }, (_, i) => i + 1));
		}, () => Promise.reject(new Error('do not apply a batch after the deadline')));
		assert.equal(process.exitCode, 1);
	}
	assert.equal(emit.mock.callCount(), 0);
});
