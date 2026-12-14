import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { finishIncompleteAnchorScan, runAnchorWindows, windowTargets } from '#lib/wiki/anchor/windows.ts';

const MINUTE = 60_000;
const WINDOW = 6 * 60 * MINUTE;

test('150-minute saves capture only completed windows; stop starting work at 320 minutes', async (t) => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	let now = 0;
	const saves: number[] = [];
	const scanned: number[] = [];
	const { caughtUp, canStartWork, shouldContinue } = await runAnchorWindows({
		start: 0,
		end: 5 * WINDOW,
		clock: () => now,
		save: (point) => {
			saves.push(point);
			return Promise.resolve();
		},
		scan: async (from, to, canStart) => {
			scanned.push(from);
			assert.equal(to - from, WINDOW);
			if (from === 0) {
				return true;
			}
			const advance = from === WINDOW || from === 2 * WINDOW ? 150 : 20;
			now += advance * MINUTE;
			t.mock.timers.tick(advance * MINUTE);
			await setImmediate();
			assert.deepEqual(saves, from === WINDOW ? [WINDOW] : [WINDOW, 2 * WINDOW]);
			return canStart();
		},
	});
	assert.equal(caughtUp, false);
	assert.ok(shouldContinue);
	assert.equal(canStartWork(), false);
	assert.deepEqual(scanned, [0, WINDOW, 2 * WINDOW, 3 * WINDOW]);
	assert.deepEqual(saves, [WINDOW, 2 * WINDOW, 3 * WINDOW]);
});

test('a short run flushes at completion, without passing a failed or incomplete interval', async () => {
	for (const stop of ['complete', 'complete-at-deadline', 'incomplete', 'throw'] as const) {
		let now = 0;
		const complete = stop === 'complete' || stop === 'complete-at-deadline';
		const writes: number[] = [];
		const error = new Error('Recent changes query failed');
		const run = runAnchorWindows({
			start: 0,
			end: 2 * WINDOW,
			clock: () => now,
			save: (point) => {
				writes.push(point);
				return Promise.resolve();
			},
			scan: (from) => {
				if (from === WINDOW && stop === 'throw') {
					throw error;
				}
				if (from === WINDOW && stop === 'complete-at-deadline') {
					now = 320 * MINUTE;
				}
				return Promise.resolve(from === 0 || complete);
			},
		});
		if (stop === 'throw') {
			await assert.rejects(run, (err) => err === error);
		} else {
			const result = await run;
			assert.equal(result.caughtUp, complete);
			assert.equal(result.shouldContinue, false);
			assert.equal(result.canStartWork(), stop !== 'complete-at-deadline');
			now = 320 * MINUTE;
			assert.equal(result.canStartWork(), false, 'cleanup uses the same live deadline after the scan returns');
		}
		assert.deepEqual(writes, [complete ? 2 * WINDOW : WINDOW]);
	}
});

test('the budget alone cannot continue a run without a durable checkpoint', async () => {
	for (const checkpointFails of [false, true]) {
		let now = 0;
		const run = runAnchorWindows({
			start: 0,
			end: 2 * WINDOW,
			clock: () => now,
			scan: (from) => {
				if (!checkpointFails || from > 0) {
					now = 320 * MINUTE;
					return Promise.resolve(false);
				}
				return Promise.resolve(true);
			},
			save: () => Promise.reject(new Error('Checkpoint write failed')),
		});
		if (checkpointFails) {
			await assert.rejects(run, /Checkpoint write failed/u);
		} else {
			assert.equal((await run).shouldContinue, false);
		}
	}
});

test('adjacent window queries cover the boundary once, preserve pagination and reject incomplete data', async () => {
	const start = Date.parse('2026-12-01T00:00:00Z');
	const boundary = start + WINDOW;
	const iso = (time: number): string => new Date(time).toISOString();
	const requests: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			requests.push(params);
			const boundaryEdit = { title: 'On boundary', timestamp: iso(boundary) };
			const firstWindow = params.rcstart === iso(start);
			const recentchanges = !firstWindow ? [boundaryEdit] : params.rccontinue
				? [{ title: 'Before boundary', timestamp: iso(boundary - 1000) }, boundaryEdit]
				: [{ title: 'Ignored', timestamp: iso(start) }];
			return Promise.resolve({
				data: {
					query: { recentchanges },
					...params.rcstart === iso(start) && !params.rccontinue && { 'continue': { rccontinue: 'next' } },
				},
			});
		},
	} as unknown as MediaWikiApi;
	const include = (title: string): string | undefined => title === 'Ignored' ? undefined : title;
	assert.deepEqual(await windowTargets(api, start, boundary, include, () => true), new Set(['Before boundary']));
	assert.deepEqual(await windowTargets(api, boundary, boundary + WINDOW, include, () => true), new Set(['On boundary']));
	assert.equal(requests[0].rcend, iso(boundary));
	assert.equal(requests[1].rccontinue, 'next');
	assert.equal(requests[2].rcstart, iso(boundary));
	assert.equal(await windowTargets(api, start, boundary, include, () => false), undefined);
	const malformed = { post: () => Promise.resolve({ data: { query: {} } }) } as unknown as MediaWikiApi;
	await assert.rejects(windowTargets(malformed, start, boundary, include, () => true), /Missing recent changes/u);
});

test('the final anchor segment keeps scanning past 320 minutes without another handoff', async () => {
	let now = 0;
	const saved: number[] = [];
	const result = await runAnchorWindows({
		start: 0,
		end: 2 * WINDOW,
		finalSegment: true,
		clock: () => now,
		scan: (_from, _to, canStart) => {
			now = 321 * MINUTE;
			return Promise.resolve(canStart());
		},
		save: (point) => {
			saved.push(point);
			return Promise.resolve();
		},
	});
	assert.deepEqual(saved, [2 * WINDOW]);
	assert.ok(result.caughtUp && result.canStartWork());
	assert.equal(result.shouldContinue, false);
});

test('an unfinished anchor scan succeeds only when it can signal a durable handoff', async (t) => {
	const previous = process.exitCode;
	t.after(() => {
		process.exitCode = previous;
	});
	const emit = t.mock.fn(() => Promise.resolve());
	await finishIncompleteAnchorScan(true, emit);
	assert.equal(emit.mock.callCount(), 1);
	assert.equal(process.exitCode, previous);
	await finishIncompleteAnchorScan(false, emit);
	assert.equal(emit.mock.callCount(), 1, 'no checkpoint means no continuation');
	assert.equal(process.exitCode, 1);
	process.exitCode = previous;
	await finishIncompleteAnchorScan(true);
	assert.equal(process.exitCode, 1, 'a checkpoint alone does not start the follow-up job');
});
