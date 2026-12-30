import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { discoverLanguageTagCandidates } from '#moegirl/lib/language-tag-discovery.ts';

const scanStart = '2026-12-10T00:00:00Z';

test('Candidate discovery retains the first server timestamp and newest eligible revision per page', async () => {
	const requests: MwApiParams[] = [];
	const first = { title: '旧标题', pageid: 1, ns: 0, revisions: [{ timestamp: '2026-12-08T00:00:00Z' }] };
	const latest = { ...first, title: '新标题', revisions: [{ timestamp: '2026-12-09T00:00:00Z' }] };
	const api = {
		post: (params: MwApiParams) => {
			requests.push(params);
			return Promise.resolve({ data: params.gticontinue
				? { batchcomplete: true, query: { pages: [latest, { ...first, pageid: 2, ns: 12 }, { ...first, pageid: 3, missing: true }, { ...first, pageid: 0 }] } }
				: { curtimestamp: scanStart, 'continue': { gticontinue: 'next', 'continue': '-||' }, query: { pages: [first] } } });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual(await discoverLanguageTagCandidates(api, ['Template:Lang']), { scanStart, current: new Map([ [1, latest] ]) });
	assert.equal(requests.length, 2);
	assert.equal(requests[0].gtinamespace, '0|10|114|116|118');
	assert.equal(requests[0].gtishow, '!redirect');
});

test('Candidate discovery stops on missing start timestamp or malformed page lists and accepts an empty complete result', async () => {
	for (const response of [{ query: { pages: [] } }, { curtimestamp: scanStart }, { curtimestamp: scanStart, query: { pages: {} } }]) {
		const api = { post: () => Promise.resolve({ data: response }) } as unknown as MediaWikiApi;
		await assert.rejects(discoverLanguageTagCandidates(api, ['Template:Lang']), /停止生成报告|候选查询响应异常/u);
	}
	const api = { post: () => Promise.resolve({ data: { curtimestamp: scanStart, batchcomplete: true } }) } as unknown as MediaWikiApi;
	assert.deepEqual(await discoverLanguageTagCandidates(api, ['Template:Lang']), { scanStart, current: new Map() });
});
