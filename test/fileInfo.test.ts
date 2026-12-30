import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { collectFileInfoPages, notifyAndLog, processFilePage } from '#moegirl/file-info.ts';

test('file-info distinguishes notices that were sent, blocked, or intentionally not sent', async (t) => {
	const warnings = t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'log', () => {});
	const writes: Array<MwApiParams['title']> = [];
	const api = {
		postWithToken: (_token: string, { title }: MwApiParams) => {
			writes.push(title);
			return Promise.resolve({ data: title === 'User talk:Protected'
				? { errors: [{ code: 'protectedpage', text: 'Cannot post notice' }] }
				: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	for (const [user, optedOut, expected] of [
		['Normal', false, ''],
		['Protected', false, ' 未通知'],
		['OptedOut', true, ' {{tlx|bots}}'],
	] as const) {
		assert.equal(await notifyAndLog(api, user, optedOut, '通知', '文件 || 问题'), `\n|-\n|{{user|${user}}} || 文件 || 问题 ||${expected}`);
	}
	assert.deepEqual(writes, ['User talk:Normal', 'User talk:Protected']);
	assert.equal(warnings.mock.callCount(), 1);
});

function categoryFixture(parseResponse: unknown) {
	const requests: MwApiParams[] = [];
	const writes: MwApiParams[] = [];
	const ctx: Parameters<typeof processFilePage>[1] = {
		cmapi: {
			post: (params: MwApiParams) => {
				requests.push(params);
				if (parseResponse instanceof Error) {
					return Promise.reject(parseResponse);
				}
				return Promise.resolve({ data: parseResponse });
			},
		} as unknown as MediaWikiApi,
		zhapi: {
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi,
		badCatSet: new Set(['Category:Bad']),
		prefixRegex: /$^/,
		noCatSet: new Set(['Category:原作者保留权利', 'Category:License notice']),
		noBotsUser: new Set(),
		badCatUser: new Set(),
		titleUser: new Set(),
		linkUser: new Set(),
		noCatUser: new Set(),
	};
	const page = {
		title: 'File:HanjinKi search.mp3',
		revisions: [{ parentid: 0, user: 'Uploader' }],
		categories: [{ title: 'Category:原作者保留权利' }],
	};
	return { ctx, page, requests, writes };
}

test('file-info verifies indexed no-category candidates against parser output', async (t) => {
	t.mock.method(console, 'log', () => {});
	const { ctx, page, requests, writes } = categoryFixture({
		parse: { categories: [{ category: '原作者保留权利' }, { category: '刀剑乱舞:泛尘' }] },
	});
	assert.equal(await processFilePage(page, ctx), '');
	assert.deepEqual(requests, [{
		action: 'parse', page: page.title, prop: 'categories', formatversion: 2,
	}]);
	assert.equal(writes.length, 0);
	assert.equal(ctx.noCatUser.size, 0);

	// Indexed substantive categories and other category checks do not require parsing.
	assert.match(await processFilePage({ ...page, categories: [{ title: 'Category:Bad' }] }, ctx), /Category:Bad/);
	assert.equal(requests.length, 1);
	assert.equal(writes.length, 1);
	assert.match(String(writes[0]?.text), /BotMessages\/FileCat/);
});

test('file-info still notifies once if both sources confirm no substantive category', async (t) => {
	t.mock.method(console, 'log', () => {});
	for (const categories of [ [], [{ category: '原作者保留权利' }, { category: 'License_notice' }] ]) {
		const { ctx, page, requests, writes } = categoryFixture({ parse: { categories } });
		const logs = await Promise.all([
			processFilePage(page, ctx),
			processFilePage({ ...page, title: 'File:Second.mp3', categories: undefined }, ctx),
		]);
		assert.equal(logs.filter((log) => log.includes('无实质分类')).length, 1);
		assert.equal(writes.length, 1);
		assert.match(String(writes[0]?.text), /BotMessages\/FileNoCat/);
		assert.equal(ctx.noCatUser.has('Uploader'), true);
		assert.equal(await processFilePage(page, ctx), '');
		assert.equal(requests.length, 2);
	}
});

test('file-info skips unconfirmed no-category notices on parse failure', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	for (const response of [new Error('timeout'), {}, { parse: {} }, { parse: { categories: [{}] } }]) {
		const { ctx, page, writes } = categoryFixture(response);
		assert.equal(await processFilePage(page, ctx), '');
		assert.equal(writes.length, 0);
		assert.equal(ctx.noCatUser.size, 0);
	}
	assert.equal(warn.mock.callCount(), 4);
});

test('file-info merges category continuation without discarding earlier revisions', async () => {
	const calls: MwApiParams[] = [];
	const revision = [{ parentid: 0, user: 'Uploader' }];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: calls.length === 1
				? { query: { pages: [{ title: 'File:A.png', revisions: revision, categories: [{ title: 'Category:A' }] }] }, 'continue': { clcontinue: 'next', 'continue': '-||' } }
				: { query: { pages: [{ title: 'File:A.png', categories: [{ title: 'Category:B' }] }] } } });
		},
	} as unknown as MediaWikiApi;
	const from = '2026-12-01T00:00:00Z';
	const to = '2026-12-30T00:00:00Z';
	const pages = await collectFileInfoPages(api, from, to);
	assert.deepEqual([...pages.values()], [{ title: 'File:A.png', revisions: revision, categories: [{ title: 'Category:A' }, { title: 'Category:B' }] }]);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].gaistart, from);
	assert.equal(calls[0].gaiend, to);
	assert.equal(calls[1].clcontinue, 'next');
});
