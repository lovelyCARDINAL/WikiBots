import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { fetchDisplayTitlePages } from '#moegirl/lib/display-title-pages.ts';

const page = (pageid: number) => ({ pageid, title: `Page ${pageid}`, revisions: [{ content: 'example' }] });
const denial = new MediaWikiApiError([{ code: 'accessdenied', text: '您不被允许查看示例。' }]);

test('display title scan keeps the generator fast path and all continuation tokens', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: {
				...calls.length === 1 && { 'continue': { 'continue': 'g||', geicontinue: 'next' } },
				query: { pages: [page(calls.length)] },
			} });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual((await Array.fromAsync(fetchDisplayTitlePages(api))).map(({ pageid }) => pageid), [1, 2]);
	assert.equal(calls.length, 2);
	assert.equal(calls[0]?.generator, 'embeddedin');
	assert.equal(calls[1]?.geicontinue, 'next');
	assert.equal(calls[1]?.continue, 'g||');
});

test('display title scan warns once on a read restriction and keeps readable pages', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const calls: Array<string | number[]> = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.generator) {
				calls.push('generator');
				return params.geicontinue ? Promise.reject(denial) : Promise.resolve({ data: {
					'continue': { 'continue': 'g||', geicontinue: 'next' },
					query: { pages: { 1: page(1) } },
				} });
			}
			if (params.list) {
				assert.equal(params.prop, undefined);
				calls.push('list');
				return Promise.resolve({ data: {
					...!params.eicontinue && { 'continue': { 'continue': '-||', eicontinue: 'more' } },
					query: { embeddedin: (params.eicontinue ? [2, 4] : [1, 2, 3]).map((pageid) => ({ pageid })) },
				} });
			}
			assert.equal(typeof params.pageids, 'string');
			const ids = String(params.pageids).split('|').map(Number);
			calls.push(ids);
			assert.equal(params.rvsection, '0');
			return ids.includes(2)
				? Promise.reject(denial)
				: Promise.resolve({ data: { query: { pages: ids.map(page) } } });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual((await Array.fromAsync(fetchDisplayTitlePages(api))).map(({ pageid }) => pageid), [1, 3, 4]);
	assert.deepEqual(calls, ['generator', 'generator', 'list', [2, 3], [2], [3], 'list', [4] ]);
	assert.equal(warn.mock.callCount(), 1);
	assert.match(String(warn.mock.calls[0]?.arguments[0]), /^\[PROTECTED\] .*限制访问（accessdenied）/u);
});

test('display title scan does not swallow API-wide or mixed failures', async () => {
	for (const errors of [ [{ code: 'action-notallowed', text: 'Unauthorized API call' }], [
		{ code: 'accessdenied', text: 'Restricted page' },
		{ code: 'assertuserfailed', text: 'Session lost' },
	] ]) {
		const failure = new MediaWikiApiError(errors);
		const api = {
			post: (params: MwApiParams) => {
				assert.equal(params.generator, 'embeddedin');
				return Promise.reject(failure);
			},
		} as unknown as MediaWikiApi;
		await assert.rejects(Array.fromAsync(fetchDisplayTitlePages(api)), (error) => error === failure);
	}
});
