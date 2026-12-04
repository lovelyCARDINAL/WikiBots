import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { nulleditByTemplate, runNulleditByTemplate } from '#qiuwen/nulledit-by-template.ts';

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
			const response = responses.shift();
			if (response instanceof Error) {
				return Promise.reject(response);
			}
			return Promise.resolve({ data: response });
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
	assert.equal(queries[0].prop, 'revisions|categories');
	assert.equal(queries[0].rvprop, 'timestamp');
	assert.equal(queries[0].curtimestamp, true);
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
	assert.equal(queries[2].prop, undefined);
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

function configResponse(content: string, contentmodel = 'json') {
	return { query: { pages: [{ revisions: [{ slots: { main: { content, contentmodel } } }] }] } };
}

test('loads the station JSON configuration and permits an explicit empty rule list', async (t) => {
	t.mock.method(console, 'log', () => {});
	const { api, queries, edits } = mockApi([configResponse('[]')]);
	await runNulleditByTemplate(api);
	assert.equal(queries.length, 1);
	assert.equal(queries[0].titles, 'User:星海/Bot/nulleditByTemplate.json');
	assert.equal(queries[0].rvslots, 'main');
	assert.equal(queries[0].rvprop, 'contentmodel|content');
	assert.equal(edits.length, 0);
});

test('fails before selecting or editing pages when station config cannot be trusted', async () => {
	for (const [response, error] of [
		[new Error('Request failed'), /Request failed/u],
		[{ query: { pages: [{ missing: true }] } }, /Missing configuration page/u],
		[configResponse('[]', 'wikitext'), /Expected readable JSON content/u],
		[configResponse('[invalid'), /Invalid JSON/u],
		[configResponse('{}'), /Expected an array of null-edit rules/u],
	] as const) {
		const { api, queries, edits } = mockApi([response]);
		await assert.rejects(runNulleditByTemplate(api), error);
		assert.equal(queries.length, 1);
		assert.equal(edits.length, 0);
	}
});

test('reports MediaWiki query warnings and stops before any null edit', async () => {
	const warnings = { main: { warnings: 'Too many templates' } };
	const { api, queries, edits } = mockApi([{
		warnings,
		curtimestamp: '2026-12-04T00:00:00Z',
		query: { pages: [{ pageid: 1, ns: 118, revisions: old }] },
	}]);
	await assert.rejects(nulleditByTemplate(api, [rule]), {
		message: `MediaWiki warned while querying template transclusions: ${JSON.stringify(warnings)}`,
	});
	assert.equal(queries.length, 1);
	assert.deepEqual(edits, []);
});
