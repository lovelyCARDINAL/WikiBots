import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { fetchInterfaceMessagePages } from '#moegirl/lib/interface-messages.ts';

test('interface message reads batch unique titles and preserve continued revisions and normalized aliases', async () => {
	const titles = ['MediaWiki:With_underscore', ...Array.from({ length: 500 }, (_, i) => `MediaWiki:Gadget-test-${i}`)];
	const normalizedTitle = 'MediaWiki:With underscore';
	const withRevision = { title: normalizedTitle, revisions: [{ content: 'content', timestamp: '2026-12-11T07:10:32Z' }] };
	const calls: Array<{ titles: string[]; continuation: unknown; rvprop: unknown }> = [];
	const api = {
		post: (params: MwApiParams) => {
			const batch = params.titles as string[];
			assert.equal(params.prop, 'revisions');
			assert.ok(batch.length <= 500);
			calls.push({ titles: batch, continuation: params.rvcontinue, rvprop: params.rvprop });
			if (batch.length === 1) {
				return Promise.resolve({ data: { query: { pages: [{ title: batch[0], missing: true }] } } });
			}
			if (params.rvcontinue) {
				return Promise.resolve({ data: { query: { pages: [withRevision] } } });
			}
			return Promise.resolve({
				data: {
					'continue': { 'continue': '||', rvcontinue: 'next' },
					query: {
						normalized: [{ from: titles[0], to: normalizedTitle }],
						pages: [{ title: normalizedTitle }],
					},
				},
			});
		},
	} as unknown as MediaWikiApi;

	const found = await fetchInterfaceMessagePages(api, [...titles, titles[0]], 'timestamp|content');
	assert.deepEqual(calls.map(({ titles: batch }) => batch.length), [500, 500, 1]);
	assert.deepEqual(calls.map(({ continuation }) => continuation), [undefined, 'next', undefined]);
	assert.ok(calls.every(({ rvprop }) => rvprop === 'timestamp|content'));
	assert.deepEqual(found.get(titles[0]), withRevision);
	assert.deepEqual(found.get(titles[500]), { title: titles[500], missing: true });
});

test('target interface message reads preserve content-only queries and skip empty batches', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: { query: { pages: [] } } });
		},
	} as unknown as MediaWikiApi;
	assert.equal((await fetchInterfaceMessagePages(api, [], 'content')).size, 0);
	await fetchInterfaceMessagePages(api, ['MediaWiki:Gadget-test'], 'content');
	assert.deepEqual(calls, [{ prop: 'revisions', titles: ['MediaWiki:Gadget-test'], rvprop: 'content' }]);
});
