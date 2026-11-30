import assert from 'node:assert/strict';
import process from 'node:process';
import { afterEach, beforeEach, test } from 'node:test';
import { runTask } from '../src/utils/common/runTask.ts';

let savedExitCode: typeof process.exitCode;

beforeEach(() => {
	savedExitCode = process.exitCode;
	process.exitCode = undefined;
});

afterEach(() => {
	process.exitCode = savedExitCode;
});

test('runTask logs START and DONE with duration on normal completion', async (t) => {
	const logs: string[] = [];
	const errors: string[] = [];
	t.mock.method(console, 'log', (...args: unknown[]) => logs.push(args.map(String).join(' ')));
	t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.map(String).join(' ')));

	await runTask('Demo/normal', async () => {
		await Promise.resolve();
	});

	assert.equal(process.exitCode, undefined);
	assert.equal(errors.length, 0);
	assert.equal(logs.length, 2);
	assert.match(logs[0], /START/);
	assert.match(logs[0], /Demo\/normal/);
	assert.match(logs[1], /DONE/);
	assert.match(logs[1], /Demo\/normal/);
	assert.match(logs[1], /\(\d+(?:\.\d+)?(?:ms|s)\)/);
});

test('runTask logs DONE with duration on early return', async (t) => {
	const logs: string[] = [];
	t.mock.method(console, 'log', (...args: unknown[]) => logs.push(args.map(String).join(' ')));

	await runTask('Demo/earlyReturn', () => {
		return;
	});

	assert.equal(process.exitCode, undefined);
	assert.equal(logs.length, 2);
	assert.match(logs[0], /START/);
	assert.match(logs[1], /DONE/);
	assert.match(logs[1], /Demo\/earlyReturn/);
});

test('runTask logs FAIL when task sets non-zero process.exitCode', async (t) => {
	const logs: string[] = [];
	const errors: string[] = [];
	t.mock.method(console, 'log', (...args: unknown[]) => logs.push(args.map(String).join(' ')));
	t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.map(String).join(' ')));

	await runTask('Demo/exitCode', () => {
		process.exitCode = 1;
	});

	assert.equal(process.exitCode, 1);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /START/);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /FAIL/);
	assert.match(errors[0], /Demo\/exitCode/);
	assert.match(errors[0], /\(\d+(?:\.\d+)?(?:ms|s)\)/);
});

test('runTask catches thrown errors, sets exitCode = 1, and logs FAIL', async (t) => {
	const logs: string[] = [];
	const errors: string[] = [];
	t.mock.method(console, 'log', (...args: unknown[]) => logs.push(args.map(String).join(' ')));
	t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.map(String).join(' ')));

	await runTask('Demo/throws', () => {
		throw new Error('boom');
	});

	assert.equal(process.exitCode, 1);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /START/);
	assert.equal(errors.length, 2);
	assert.match(errors[0], /Unhandled error in Demo\/throws:/);
	assert.match(errors[1], /FAIL/);
	assert.match(errors[1], /Demo\/throws/);
});

test('runTask logs the error message without inspecting request context or causes', async (t) => {
	const errors: string[] = [];
	t.mock.method(console, 'log', () => {});
	t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.map(String).join(' ')));
	const error = Object.assign(new Error('Request failed', { cause: new Error('mock credentials in cause') }), {
		context: { request: { headers: { cookie: 'mock session cookie' } } },
	});

	await runTask('Demo/request', () => {
		throw error;
	});

	assert.match(errors[0], /Request failed/);
	assert.doesNotMatch(errors.join('\n'), /mock credentials in cause|mock session cookie/);
	assert.equal(process.exitCode, 1);
});
