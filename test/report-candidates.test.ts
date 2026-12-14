import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { discoverShortReportPages, discoverVtuberReportPages } from '#moegirl/lib/report-candidates.ts';

function mockApi(respond: (params: MwApiParams) => object): MediaWikiApi {
	return {
		post: (params: MwApiParams) => Promise.resolve({ data: respond(params) }),
	} as unknown as MediaWikiApi;
}

test('VTuber discovery follows category and member continuation and keeps unique page IDs', async () => {
	const root = 'Category:各语言虚拟UP主';
	const fallback = 'Category:虚拟UP主';
	const calls: MwApiParams[] = [];
	const api = mockApi((params) => {
		calls.push(params);
		assert.equal(params.list, 'categorymembers');
		if (params.cmtitle === root) {
			assert.equal(params.cmtype, 'subcat');
			return params.cmcontinue
				? { query: { categorymembers: [{ title: 'Category:B' }, { title: fallback }] } }
				: { query: { categorymembers: [{ title: 'Category:A' }] }, 'continue': { 'continue': '-||', cmcontinue: 'root-next' } };
		}
		assert.equal(params.cmnamespace, '0');
		assert.equal(params.cmtype, 'page');
		switch (params.cmtitle) {
			case 'Category:A':
				if (params.cmcontinue) {
					assert.equal(params.cmcontinue, 'members-next');
					assert.equal(params.continue, '-||');
					return { query: { categorymembers: [{ pageid: 12 }] } };
				}
				return { query: { categorymembers: [{ pageid: 11 }] }, 'continue': { 'continue': '-||', cmcontinue: 'members-next' } };
			case 'Category:B':
				return { query: { categorymembers: [{ pageid: 12 }, { pageid: 13 }] } };
			default:
				assert.equal(params.cmtitle, fallback);
				return { query: { categorymembers: [{ pageid: 14 }] } };
		}
	});

	assert.deepEqual(await discoverVtuberReportPages(api), [11, 12, 13, 14]);
	assert.equal(calls.filter(({ cmtitle }) => cmtitle === fallback).length, 1);
	assert.equal(calls.filter(({ cmtitle }) => cmtitle === root).length, 2);
});

test('short page discovery follows allpages continuation in each namespace and preserves first-seen order', async () => {
	const api = mockApi((params) => {
		assert.equal(params.list, 'allpages');
		assert.equal(params.apmaxsize, '15');
		if (params.apnamespace === '4') {
			return { batchcomplete: '' };
		}
		assert.equal(params.apnamespace, '0');
		if (params.apcontinue) {
			assert.equal(params.apcontinue, 'next');
			assert.equal(params.continue, '-||');
			return { query: { allpages: [{ pageid: 11, title: 'A' }, { pageid: 12, title: 'B' }] } };
		}
		return { query: { allpages: [{ pageid: 11, title: 'A' }] }, 'continue': { 'continue': '-||', apcontinue: 'next' } };
	});
	assert.deepEqual(await discoverShortReportPages(api, ['0', '4']), [{ pageid: 11, title: 'A' }, { pageid: 12, title: 'B' }]);
});

test('incomplete discovery rejects instead of surfacing a partial candidate list', async () => {
	for (const response of [
		{ warnings: {}, query: { allpages: [] } },
		{ query: { allpages: [{ title: 'No ID' }] } },
		{ batchcomplete: true, 'continue': { apcontinue: 'next' } },
		{ query: { allpages: {} } },
	]) {
		await assert.rejects(discoverShortReportPages(mockApi(() => response), ['0']), /未更新报告/);
	}

	const lang = 'Category:各语言虚拟UP主';
	const api = mockApi(({ cmtitle }) => cmtitle === lang
		? { query: { categorymembers: [] } }
		: { query: { categorymembers: [{ pageid: '1' }] } });
	await assert.rejects(discoverVtuberReportPages(api), /未更新报告/);
});
