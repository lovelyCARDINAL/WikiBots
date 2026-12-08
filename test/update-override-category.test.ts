import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { updateOverrideCategory } from '../tasks/moegirl/internal/update-override-category.ts';

const wikiConfig = {
	page: ['Category:Page B', 'Category:Page A', 'Category:Page A'],
	temp: ['Category:Template'],
	cat: ['Category:Root', 'Category:Root'],
	vtuber_cat: ['Category:Root', 'Category:Other'],
	vtuber: ['Category:C', 'Category:Manual'],
	_extra: 'not published',
	note: 'preserved',
};

const expected = {
	page: ['Category:Page A', 'Category:Page B'],
	temp: ['Category:Template'],
	vtuber: ['Category:A', 'Category:B', 'Category:C', 'Category:Manual'],
	note: 'preserved',
	cat: ['Category:A', 'Category:B'],
};

const wikiPage = (content: string) => ({
	query: { pages: [{ revisions: [{ slots: { main: { content } } }] }] },
});

const children = (...titles: string[]) => ({ query: { categorymembers: titles.map((title) => ({ title })) } });

function mockApi(
	configResult: unknown,
	categoryResponse: (params: MwApiParams) => unknown = () => {
		throw new Error('Unexpected category query');
	},
) {
	const calls: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			calls.push(params);
			return Promise.resolve({ data: params.prop === 'revisions' ? configResult : categoryResponse(params) });
		},
	} as unknown as MediaWikiApi;
	return { api, calls };
}

function mockRepo(content: string) {
	const writes: Array<{ path: string; content: string; sha?: string }> = [];
	const reads: string[] = [];
	return {
		writes,
		reads,
		read(path: string) {
			reads.push(path);
			return Promise.resolve({ content, sha: 'current-file-sha' });
		},
		write(path: string, update: { content: string; sha?: string }) {
			writes.push({ path, content: update.content, sha: update.sha });
			return Promise.resolve();
		},
	};
}

function readChildren(params: MwApiParams) {
	if (params.cmtitle === 'Category:Other') {
		return children('Category:C');
	}
	assert.equal(params.cmtitle, 'Category:Root');
	if (params.cmcontinue) {
		assert.equal(params.continue, '-||');
		assert.equal(params.cmcontinue, 'next');
		return children('Category:A', 'Category:B');
	}
	return { ...children('Category:B'), 'continue': { 'continue': '-||', cmcontinue: 'next' } };
}

test('override category updater expands every page of direct children, deduplicates shared roots, and writes with the observed SHA', async () => {
	const { api, calls } = mockApi(wikiPage(JSON.stringify(wikiConfig)), readChildren);
	const repo = mockRepo(JSON.stringify({ page: [], temp: [], cat: [], vtuber: [] }));
	assert.equal(await updateOverrideCategory(api, repo), true);
	assert.equal(calls[0].rvslots, 'main');
	assert.deepEqual(calls.filter(({ list }) => list === 'categorymembers').map(({ cmtitle, cmtype, cmcontinue }) => [cmtitle, cmtype, cmcontinue]), [
		['Category:Root', 'subcat', undefined], ['Category:Other', 'subcat', undefined], ['Category:Root', 'subcat', 'next'],
	]);
	assert.deepEqual(repo.reads, ['data/moegirl/overrideCategory.json']);
	assert.deepEqual(repo.writes, [{ path: 'data/moegirl/overrideCategory.json', sha: 'current-file-sha', content: JSON.stringify(expected, null, '\t') }]);
});

test('override category updater avoids a commit when only ordering, duplicates, or JSON formatting differ', async () => {
	const { api } = mockApi(wikiPage(JSON.stringify(wikiConfig)), readChildren);
	const repo = mockRepo(JSON.stringify({ ...expected, cat: ['Category:B', 'Category:A', 'Category:A'], vtuber: [...expected.vtuber].reverse() }, null, 2));
	assert.equal(await updateOverrideCategory(api, repo), false);
	assert.deepEqual(repo.writes, []);
});

test('override category updater does not write when the configuration or a later API page is invalid', async () => {
	for (const response of [
		{ query: { pages: [{ missing: true }] } },
		wikiPage(' '),
		wikiPage('[]'),
		wikiPage(JSON.stringify({ ...wikiConfig, cat: undefined })),
		wikiPage(JSON.stringify({ ...wikiConfig, vtuber_cat: [1] })),
	]) {
		const { api } = mockApi(response);
		const repo = mockRepo(JSON.stringify(expected));
		await assert.rejects(updateOverrideCategory(api, repo), /分类过滤配置/);
		assert.deepEqual(repo.writes, []);
	}
	const { api } = mockApi(wikiPage(JSON.stringify(wikiConfig)), (params) => params.cmcontinue ? { query: {} } : readChildren(params));
	const repo = mockRepo(JSON.stringify(expected));
	await assert.rejects(updateOverrideCategory(api, repo), /未能完整读取 Category:Root 的直属子分类/);
	assert.deepEqual(repo.writes, []);
});

test('override category updater accepts explicitly empty configured lists', async () => {
	const { api, calls } = mockApi(wikiPage('{"page":[],"temp":[],"cat":[],"vtuber_cat":[]}'));
	const repo = mockRepo(JSON.stringify(expected));
	assert.equal(await updateOverrideCategory(api, repo), true);
	assert.equal(calls.length, 1);
	assert.deepEqual(JSON.parse(repo.writes[0].content), { page: [], temp: [], cat: [], vtuber: [] });
});

test('an older category scan cannot overwrite a newer concurrent update', async () => {
	const scanStarted = Promise.withResolvers<void>();
	const resumeScan = Promise.withResolvers<void>();
	const configuration = wikiPage('{"page":[],"temp":[],"cat":["Category:Root"],"vtuber_cat":[]}');
	const olderWiki = mockApi(configuration, async () => {
		scanStarted.resolve();
		await resumeScan.promise;
		return children('Category:Old');
	});
	const newerWiki = mockApi(configuration, () => children('Category:New'));

	let file = { content: '{"page":[],"temp":[],"cat":[],"vtuber":[]}', sha: 'initial' };
	const repo = {
		read: () => Promise.resolve(file),
		write(_path: string, update: { content: string; sha?: string }) {
			if (update.sha !== file.sha) {
				return Promise.reject(new Error('stale SHA'));
			}
			file = { content: update.content, sha: 'updated' };
			return Promise.resolve();
		},
	};

	const older = updateOverrideCategory(olderWiki.api, repo);
	try {
		await scanStarted.promise;
		assert.equal(await updateOverrideCategory(newerWiki.api, repo), true);
	} finally {
		resumeScan.resolve();
	}
	await assert.rejects(older, /stale SHA/);
	assert.deepEqual(JSON.parse(file.content), { page: [], temp: [], cat: ['Category:New'], vtuber: [] });
});
