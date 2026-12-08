import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import {
	fetchDeletedWatchedSubpages,
	fetchSubpagesByPrefixes,
	SUBPAGE_PREFIXES,
	syncWatchlist,
} from '../tasks/moegirl/watch.ts';

test('fetchSubpagesByPrefixes resolves namespaces and queries each prefix with pagination', async () => {
	const postCalls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			postCalls.push(params);
			if (params.apnamespace === '4' && params.apprefix === '受损文件详细信息/' && !params.apcontinue) {
				return Promise.resolve({
					data: {
						'continue': { apcontinue: '图像2' },
						query: {
							allpages: [
								{ title: '萌娘百科:受损文件详细信息/图像1' },
								{ title: '' },
							],
						},
					},
				});
			}
			if (params.apnamespace === '4' && params.apprefix === '受损文件详细信息/' && params.apcontinue === '图像2') {
				return Promise.resolve({
					data: {
						query: {
							allpages: [{ title: '萌娘百科:受损文件详细信息/图像2' }],
						},
					},
				});
			}
			if (params.apnamespace === '2' && params.apprefix === '星海子/') {
				return Promise.resolve({
					data: {
						query: {
							allpages: [{ title: 'User:星海子/BotConfig/purge.json' }],
						},
					},
				});
			}
			return Promise.resolve({
				data: {
					query: {
						allpages: [],
					},
				},
			});
		},
	} as unknown as MediaWikiApi;

	const titles = await fetchSubpagesByPrefixes(api);
	assert.deepEqual(titles, [
		'萌娘百科:受损文件详细信息/图像1',
		'萌娘百科:受损文件详细信息/图像2',
		'User:星海子/BotConfig/purge.json',
	]);
	assert.deepEqual(
		new Set(postCalls.map((call) => `${call.apnamespace}:${call.apprefix}`)),
		new Set([
			'4:受损文件详细信息/',
			'4:疑似错误语言标记报告/',
			'4:疑似不当文件名数据/',
			'4:公告/',
			'2:星海子/',
		]),
	);
	for (const call of postCalls) {
		assert.equal(call.action, 'query');
		assert.equal(call.list, 'allpages');
		assert.equal(call.apfilterredir, 'nonredirects');
		assert.equal(call.aplimit, 'max');
	}
});

test('fetchDeletedWatchedSubpages paginates watchlistraw and unwatches only when both subject and talk pages are missing', async () => {
	const infoCalls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'watchlistraw' && !params.wrcontinue) {
				return Promise.resolve({
					data: {
						'continue': { wrcontinue: '4|萌娘百科:公告/旧公告' },
						watchlistraw: [
							{ title: '萌娘百科:受损文件详细信息/图像1' },
							{ title: '萌娘百科:受损文件详细信息/图像2' },
							{ title: '萌娘百科:其他页面' },
						],
					},
				});
			}
			if (params.list === 'watchlistraw' && params.wrcontinue === '4|萌娘百科:公告/旧公告') {
				return Promise.resolve({
					data: {
						watchlistraw: [
							{ title: '萌娘百科:公告/旧公告' },
							{ title: '萌娘百科:公告/讨论页仍在的旧公告' },
							{ title: '萌娘百科:疑似错误语言标记报告/日语1' },
							{ title: '萌娘百科:疑似不当文件名数据/已重定向' },
						],
					},
				});
			}
			if (params.prop === 'info') {
				infoCalls.push(params);
				return Promise.resolve({
					data: {
						query: {
							pages: [
								{ title: '萌娘百科:受损文件详细信息/图像2', missing: true },
								{ title: '萌娘百科:公告/旧公告', missing: true },
								{ title: '萌娘百科:公告/讨论页仍在的旧公告', missing: true },
								{ title: '萌娘百科:疑似错误语言标记报告/日语1', missing: false },
								{ title: '萌娘百科:疑似不当文件名数据/已重定向' },
								{ title: '萌娘百科 talk:受损文件详细信息/图像2', missing: true },
								{ title: '萌娘百科 talk:公告/旧公告', missing: true },
								{ title: '萌娘百科 talk:公告/讨论页仍在的旧公告', missing: false },
								{ title: '萌娘百科 talk:疑似错误语言标记报告/日语1', missing: true },
								{ title: '萌娘百科 talk:疑似不当文件名数据/已重定向', missing: true },
							],
						},
					},
				});
			}
			throw new Error(`Unexpected query: ${JSON.stringify(params)}`);
		},
	} as unknown as MediaWikiApi;

	const deleted = await fetchDeletedWatchedSubpages(api, ['萌娘百科:受损文件详细信息/图像1']);
	assert.deepEqual(deleted, [
		'萌娘百科:受损文件详细信息/图像2',
		'萌娘百科:公告/旧公告',
	]);
	assert.equal(infoCalls.length, 1);
	assert.equal(
		infoCalls[0].titles,
		[
			'萌娘百科:受损文件详细信息/图像2',
			'萌娘百科:公告/旧公告',
			'萌娘百科:公告/讨论页仍在的旧公告',
			'萌娘百科:疑似错误语言标记报告/日语1',
			'萌娘百科:疑似不当文件名数据/已重定向',
			'萌娘百科_talk:受损文件详细信息/图像2',
			'萌娘百科_talk:公告/旧公告',
			'萌娘百科_talk:公告/讨论页仍在的旧公告',
			'萌娘百科_talk:疑似错误语言标记报告/日语1',
			'萌娘百科_talk:疑似不当文件名数据/已重定向',
		].join('|'),
	);
});

test('syncWatchlist watches current subpages and unwatches deleted subpages plus Sunday archived talks', async (t) => {
	t.mock.method(console, 'log', () => {});
	const watchCalls: Array<{ token: string; params: MwApiParams }> = [];
	const allpagesCalls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'allusers') {
				return Promise.resolve({
					data: {
						query: {
							allusers: [{ name: 'Alice' }, { name: '星海子' }],
						},
					},
				});
			}
			if (params.list === 'categorymembers') {
				return Promise.resolve({
					data: {
						query: {
							categorymembers: [
								{ title: 'User:星海子' },
								{ title: '萌娘百科_talk:讨论版/提案/测试' },
							],
						},
					},
				});
			}
			if (params.list === 'allpages') {
				allpagesCalls.push(params);
				if (params.apnamespace === '4' && params.apprefix === '疑似不当文件名数据/') {
					return Promise.resolve({ data: { query: { allpages: [{ title: '萌娘百科:疑似不当文件名数据/A-D' }] } } });
				}
				if (params.apnamespace === '4' && params.apprefix === '公告/') {
					return Promise.resolve({ data: { query: { allpages: [{ title: '萌娘百科:公告/站务通告' }] } } });
				}
				if (params.apnamespace === '2' && params.apprefix === '星海子/') {
					return Promise.resolve({
						data: {
							query: {
								allpages: [
									{ title: 'User:星海子/BotConfig/purge.json' },
									{ title: 'User:星海子/BotLog/FileInfo' },
								],
							},
						},
					});
				}
				return Promise.resolve({ data: { query: { allpages: [] } } });
			}
			if (params.list === 'watchlistraw' && params.wrnamespace === '4') {
				return Promise.resolve({
					data: {
						watchlistraw: [
							{ title: '萌娘百科:受损文件详细信息/图像99' },
							{ title: '萌娘百科:公告/站务通告' },
							{ title: '萌娘百科:公告' },
						],
					},
				});
			}
			if (params.prop === 'info') {
				return Promise.resolve({
					data: {
						query: {
							pages: [
								{ title: '萌娘百科:受损文件详细信息/图像99', missing: true },
								{ title: '萌娘百科 talk:受损文件详细信息/图像99', missing: true },
							],
						},
					},
				});
			}
			if (params.list === 'watchlistraw' && params.wrnamespace === '5') {
				return Promise.resolve({
					data: {
						watchlistraw: [
							{ title: '萌娘百科_talk:讨论版/存档/2026年11月' },
							{ title: '萌娘百科_talk:讨论版/方针' },
						],
					},
				});
			}
			throw new Error(`Unexpected query: ${JSON.stringify(params)}`);
		},
		postWithToken: (token: string, params: MwApiParams) => {
			watchCalls.push({ token, params });
			return Promise.resolve({ data: { batchcomplete: true, watch: [] } });
		},
	} as unknown as MediaWikiApi;

	await syncWatchlist(api, true);

	assert.equal(allpagesCalls.length, SUBPAGE_PREFIXES.length);
	assert.deepEqual(watchCalls, [
		{
			token: 'watch',
			params: {
				action: 'watch',
				titles: [
					'User:Alice',
					'User:星海子',
					'萌娘百科_talk:讨论版/提案/测试',
					'萌娘百科:疑似不当文件名数据/A-D',
					'萌娘百科:公告/站务通告',
					'User:星海子/BotConfig/purge.json',
					'User:星海子/BotLog/FileInfo',
				].join('|'),
				unwatch: false,
			},
		},
		{
			token: 'watch',
			params: {
				action: 'watch',
				titles: [
					'萌娘百科:受损文件详细信息/图像99',
					'萌娘百科_talk:讨论版/存档/2026年11月',
				].join('|'),
				unwatch: true,
			},
		},
	]);
});
