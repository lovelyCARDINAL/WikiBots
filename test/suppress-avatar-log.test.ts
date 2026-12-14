import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi } from 'wiki-saikou';
import { assertSuppressedLogIds, queryAvatarDeletionLogs } from '../tasks/moegirl/lib/suppress-helper.ts';

test('avatar log reconciliation uses the actual actor and full checkpoint window across pages', async () => {
	const from = '2026-12-01T00:00:00Z';
	const to = '2026-12-08T00:02:00Z';
	const requests: unknown[] = [];
	const api = {
		post(params: unknown) {
			requests.push(params);
			return Promise.resolve(requests.length === 1
				? { data: { 'continue': { le'continue': 'next', 'continue': '-||' }, query: { logevents: [
					{ logid: 5, comment: '被隐藏的用户' },
					{ logid: 6, comment: 'other' },
				] } } }
				: { data: { query: { logevents: [
					{ logid: 5, comment: '被隐藏的用户' },
					{ logid: 7, comment: '被隐藏的用户', suppressed: true },
					{ logid: 8, comment: '被隐藏的用户' },
				] } } });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual(await queryAvatarDeletionLogs(api, 'Actual supervisor', from, to), [5, 8]);
	const first = {
		list: 'logevents', leprop: 'ids|comment', leaction: 'avatar/delete',
		leuser: 'Actual supervisor', lestart: to, leend: from, lelimit: 'max',
	};
	assert.deepEqual(requests, [first, { ...first, le'continue': 'next', 'continue': '-||' }]);
});

test('log suppression must confirm the exact requested IDs', () => {
	assert.doesNotThrow(() => assertSuppressedLogIds({ revisiondelete: { items: [{ id: 2 }, { id: 1 }] } }, '1|2'));
	for (const ids of [ [1], [1, 1], [1, 3] ]) {
		assert.throws(() => assertSuppressedLogIds({ revisiondelete: { items: ids.map((id) => ({ id })) } }, '1|2'));
	}
});
