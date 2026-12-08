import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { deleteObsoleteLanguageTagVolumes } from '#moegirl/lib/language-tag-cleanup.ts';
import { languageTagReportTitle as root, languageTagVolumeMarker as marker } from '#moegirl/lib/language-tag-report.ts';

const bot = '星海-adminbot';
const page = (id: number, suffix: string) => ({ pageid: id, title: `${root}/${suffix}`, ns: 4 });

test('Only expired bot-owned language volumes with no other editors are deleted', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'log', () => {});
	const pages = [
		page(1, '日语'), page(2, '日语/2'), page(3, '讨论'), page(4, '英语'), page(5, '中文'),
		page(6, '韩语'), page(7, '越南语'), page(8, '日语/03'),
		page(9, '日语1'), page(10, '日语3'), page(11, '日语01'), page(12, '日语1/2'), page(13, '日语0'),
	];
	const reads: Array<[number, string]> = [];
	const deleted: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'allpages') {
				assert.equal(params.apprefix, '疑似错误语言标记报告/');
				assert.equal(params.apnamespace, '4');
				return { data: { query: { allpages: pages } } };
			}
			const id = Number(params.pageids);
			const p = pages.find(({ pageid }) => pageid === id);
			assert.ok(p);
			if (params.rvexcludeuser) {
				reads.push([id, 'history']);
				assert.equal(params.rvexcludeuser, bot);
				const revisions = id === 4 ? [{ revid: 123 }] : undefined;
				return { data: { batchcomplete: true, query: { pages: [{ ...p, revisions }] } } };
			}
			reads.push([id, 'latest']);
			return { data: {
				query: {
					userinfo: { name: bot },
					pages: [{
						...p,
						redirect: id === 7,
						revisions: [{ revid: 10, user: id === 5 ? 'Human' : bot, content: id === 6 ? 'Ordinary bot edit' : `${marker}\nData` }],
					}],
				},
			} };
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			deleted.push(params);
			return { data: { 'delete': { title: pages.find(({ pageid }) => pageid === params.pageid)?.title, logid: 10 } } };
		},
	} as unknown as MediaWikiApi;
	await deleteObsoleteLanguageTagVolumes(api, new Set([pages[8].title]));
	assert.deepEqual(reads, [
		[1, 'history'], [1, 'latest'], [2, 'history'], [2, 'latest'], [4, 'history'], [5, 'history'], [5, 'latest'],
		[6, 'history'], [6, 'latest'], [7, 'history'], [7, 'latest'], [10, 'history'], [10, 'latest'],
	]);
	assert.deepEqual(deleted.map(({ action, pageid, assertuser }) => [action, pageid, assertuser]), [ ['delete', 1, bot], ['delete', 2, bot], ['delete', 10, bot] ]);
});

test('A partial or untrusted listing cannot trigger deletion', async () => {
	let queries = 0;
	const api = {
		post: () => {
			queries++;
			return { data: queries === 1
				? { 'continue': { 'continue': '-||', apcontinue: 'next' }, query: { allpages: [page(1, '日语')] } }
				: { warnings: { allpages: 'Partial list' } } };
		},
		postWithToken: () => assert.fail('Unexpected deletion'),
	} as unknown as MediaWikiApi;
	await assert.rejects(deleteObsoleteLanguageTagVolumes(api, new Set()), /未确认.*分卷列表/u);
	assert.equal(queries, 2);
});
