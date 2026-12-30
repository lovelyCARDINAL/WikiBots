import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { protectNewsArchives } from '#moegirl/news-protection.ts';

test('archive protection paginates, normalizes managed rules and preserves unrelated direct rules', async () => {
	const edit = { type: 'edit', level: 'patrolleredit', expiry: 'infinity' };
	const move = { type: 'move', level: 'sysop', expiry: 'infinite' };
	const page = (pageid: number, protection: unknown[], month = 1) => ({
		pageid, ns: 4, title: `萌娘百科:萌娘百科月报/2026年${month}月/${pageid}`, protection,
	});
	const writes: MwApiParams[] = [];
	const reads: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			reads.push(params);
			const pages = params.gapprefix === '萌娘百科月报/月饼/20' ? [page(3, [edit, move])]
				: params.gapcontinue ? [
					page(2, [edit]),
					page(4, [{ ...edit, expiry: '2027-01-01T00:00:00Z' }, move]),
					page(5, [edit, move], 12),
					page(6, [{ ...edit, level: 'sysop', cascade: true }, move]),
				] : [
					page(1, [{ ...edit, level: 'sysop' }, move,
						{ type: 'upload', level: 'sysop', expiry: '2027-02-01T00:00:00Z' },
						{ ...edit, source: 'Elsewhere' }]),
				];
			const next = reads.length === 1 ? { 'continue': 'gapcontinue||', gapcontinue: 'next' } : undefined;
			return Promise.resolve({ data: { query: { pages }, 'continue': next } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { protect: {} } });
		},
	} as unknown as MediaWikiApi;

	await protectNewsArchives(api, new Date(2026, 11, 5));
	assert.equal(reads.length, 3);
	assert.ok(reads.some(({ gapcontinue, inprop }) => gapcontinue === 'next' && inprop === 'protection'));
	assert.deepEqual(writes.map(({ pageid }) => pageid), [1, 2, 4]);
	assert.equal(writes[0].protections, 'upload=sysop|edit=patrolleredit|move=sysop');
	assert.equal(writes[0].expiry, '2027-02-01T00:00:00Z|infinite|infinite');
	assert.equal(writes[1].protections, 'edit=patrolleredit|move=sysop');
});

test('archive candidates exclude current-month, malformed and non-project pages before writes', async () => {
	const page = { pageid: 123, ns: 4, title: '萌娘百科:萌娘百科月报/2026年1月', protection: [] };
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => Promise.resolve({ data: { query: { pages: params.gapprefix === '萌娘百科月报/20' ? [
			page,
			{ ...page, pageid: 124, ns: 0 },
			{ ...page, pageid: 0 },
			{ ...page, pageid: -1 },
			{ ...page, pageid: 1.5 },
			{ ...page, pageid: 125, title: undefined },
			{ ...page, pageid: 126, title: '萌娘百科:萌娘百科月报/2026年12月' },
			{ ...page, pageid: 127, invalid: true },
			{ ...page, pageid: 128, missing: true },
		] : [page] } } }),
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { protect: {} } });
		},
	} as unknown as MediaWikiApi;
	await protectNewsArchives(api, new Date(2026, 11, 5));
	assert.deepEqual(writes.map(({ pageid }) => pageid), [123]);
});
