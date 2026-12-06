import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { runAnchorWindows, windowTargets } from '#lib/wiki/anchor/windows.ts';

const MINUTE = 60_000;
const WINDOW = 6 * 60 * MINUTE;

test('150-minute saves capture only completed windows; stop starting work at 320 minutes', async (t) => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	let now = 0;
	const saves: number[] = [];
	const scanned: number[] = [];
	const caughtUp = await runAnchorWindows({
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
	assert.deepEqual(scanned, [0, WINDOW, 2 * WINDOW, 3 * WINDOW]);
	assert.deepEqual(saves, [WINDOW, 2 * WINDOW, 3 * WINDOW]);
});

test('a short run flushes at completion, without passing a failed or incomplete interval', async () => {
	for (const stop of ['complete', 'incomplete', 'throw'] as const) {
		const writes: number[] = [];
		const error = new Error('Recent changes query failed');
		const run = runAnchorWindows({
			start: 0,
			end: 2 * WINDOW,
			save: (point) => {
				writes.push(point);
				return Promise.resolve();
			},
			scan: (from) => {
				if (from === WINDOW && stop === 'throw') {
					throw error;
				}
				return Promise.resolve(from === 0 || stop === 'complete');
			},
		});
		if (stop === 'throw') {
			await assert.rejects(run, (err) => err === error);
		} else {
			assert.equal(await run, stop === 'complete');
		}
		assert.deepEqual(writes, [stop === 'complete' ? 2 * WINDOW : WINDOW]);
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
			const timestamp = iso(params.rcstart === iso(start) ? boundary - 1000 : boundary);
			let recentchanges = [{ title: 'Included', timestamp }];
			if (params.rcstart === iso(start)) {
				recentchanges = params.rccontinue ? recentchanges : [{ title: 'Ignored', timestamp }];
			}
			return Promise.resolve({
				data: {
					query: { recentchanges },
					...params.rcstart === iso(start) && !params.rccontinue && { 'continue': { rccontinue: 'next' } },
				},
			});
		},
	} as unknown as MediaWikiApi;
	const include = (title: string): string | undefined => title === 'Ignored' ? undefined : title;
	assert.deepEqual(await windowTargets(api, start, boundary, include, () => true), new Set(['Included']));
	assert.deepEqual(await windowTargets(api, boundary, boundary + WINDOW, include, () => true), new Set(['Included']));
	assert.equal(requests[0].rcend, iso(boundary));
	assert.equal(requests[1].rccontinue, 'next');
	assert.equal(requests[2].rcstart, iso(boundary));
	assert.equal(await windowTargets(api, start, boundary, include, () => false), undefined);
	const malformed = { post: () => Promise.resolve({ data: { query: {} } }) } as unknown as MediaWikiApi;
	await assert.rejects(windowTargets(malformed, start, boundary, include, () => true), /Missing recent changes/u);
});
