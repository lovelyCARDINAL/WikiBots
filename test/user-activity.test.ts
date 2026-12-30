import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { isInactiveSince } from '#lib/api/userActivity.ts';

test('activity check uses the caller cutoff and treats zero recent edits as inactive', async () => {
	const calls: Array<[MwApiParams, unknown]> = [];
	let contributions: unknown[] | undefined = [];
	const api = {
		post(params: MwApiParams, options: unknown) {
			calls.push([params, options]);
			return Promise.resolve({ data: { query: { usercontribs: contributions } } });
		},
	} as unknown as MediaWikiApi;
	const cutoff = '2026-06-30T00:00:00.000Z';
	assert.equal(await isInactiveSince(api, 'User', cutoff), true);
	contributions = [{}];
	assert.equal(await isInactiveSince(api, 'User', cutoff), false);
	contributions = undefined;
	assert.equal(await isInactiveSince(api, 'User', cutoff), true);

	assert.deepEqual(calls, Array.from({ length: 3 }, () => [{
		list: 'usercontribs',
		ucuser: 'User',
		ucnamespace: '*',
		uclimit: '1',
		ucend: cutoff,
	}, { retry: 15 }]));
});
