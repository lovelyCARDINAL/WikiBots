import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { nulleditByTemplate } from '#qiuwen/template/nulledit.ts';

const rule = {
	templates: ['Template:Draft', 'Template:Draft article'],
	namespaces: [118, 218],
	minAgeDays: 181,
	excludeCategories: ['Category:快速删除候选'],
};
const old = [{ timestamp: '2025-12-01T00:00:00Z' }];
const recent = [{ timestamp: '2026-12-01T00:00:00Z' }];

function mockApi(responses: unknown[]) {
	const queries: MwApiParams[] = [];
	const edits: Array<{ token: string; params: MwApiParams }> = [];
	const api = {
		post: (params: MwApiParams) => {
			queries.push(params);
			assert.ok(responses.length, 'unexpected query');
			return Promise.resolve({ data: responses.shift() });
		},
		postWithToken: (token: string, params: MwApiParams) => {
			edits.push({ token, params });
			return Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } });
		},
	} as unknown as MediaWikiApi;
	return { api, queries, edits };
}

test('combines template titles and namespaces, then empty-appends only eligible pages', async (t) => {
	t.mock.method(console, 'log', () => {});
	const { api, queries, edits } = mockApi([{
		curtimestamp: '2026-12-04T00:00:00Z',
		query: { pages: [
			{ pageid: 1, ns: 118, revisions: old },
			{ pageid: 2, ns: 218, revisions: old },
			{ pageid: 3, ns: 2, revisions: old },
			{ pageid: 4, ns: 118, revisions: recent },
			{ pageid: 5, ns: 118, revisions: old, redirect: true },
			{ pageid: 6, ns: 118, revisions: old, categories: [{ title: 'Category:快速删除候选' }] },
			{ pageid: 7, ns: 118 },
		] },
	}]);
	await nulleditByTemplate(api, [rule]);
	assert.equal(queries.length, 1);
	assert.equal(queries[0].generator, 'transcludedin');
	assert.equal(queries[0].titles, 'Template:Draft|Template:Draft article');
	assert.equal(queries[0].gtinamespace, '118|218');
	assert.equal(queries[0].gtishow, '!redirect');
	assert.equal(queries[0].clcategories, 'Category:快速删除候选');
	assert.deepEqual(edits.map(({ params }) => params.pageid), [1, 2]);
	for (const { token, params } of edits) {
		assert.equal(token, 'csrf');
		assert.equal(params.action, 'edit');
		assert.equal(params.appendtext, '');
		assert.equal(params.text, undefined);
		assert.equal(params.nocreate, true);
	}
});

test('waits for category continuation before editing and deduplicates across rules', async (t) => {
	t.mock.method(console, 'log', () => {});
	const { api, queries, edits } = mockApi([
		{
			curtimestamp: '2026-12-04T00:00:00Z',
			'continue': { clcontinue: '1|快速删除候选', 'continue': '||' },
			query: { pages: [{ pageid: 1, ns: 118, revisions: old }, { pageid: 2, ns: 118, revisions: old }] },
		},
		{ query: { pages: [{ pageid: 1, ns: 118, categories: [{ title: 'Category:快速删除候选' }] }] } },
		{ query: { pages: [{ pageid: 2, ns: 118 }, { pageid: 3, ns: 118 }] } },
	]);
	await nulleditByTemplate(api, [rule, { templates: ['Template:Other'], namespaces: [118] }]);
	assert.equal(queries[1].clcontinue, '1|快速删除候选');
	assert.equal(queries[2].curtimestamp, undefined);
	assert.equal(queries[2].clcategories, undefined);
	assert.deepEqual(edits.map(({ params }) => params.pageid), [2, 3]);
});

test('does not query when configuration is empty or rejectable', async (t) => {
	t.mock.method(console, 'log', () => {});
	const { api, queries, edits } = mockApi([]);
	await nulleditByTemplate(api, []);
	await assert.rejects(nulleditByTemplate(api, [{ ...rule, namespaces: [] }]), /nonempty namespaces/u);
	await assert.rejects(nulleditByTemplate(api, [{ ...rule, minAgeDays: '181' }]), /nonnegative integer/u);
	assert.deepEqual(queries, []);
	assert.deepEqual(edits, []);
});
