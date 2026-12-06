import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { collectNullEditCategoryPages, NULL_EDIT_SUMMARY, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';

test('shared null edits preserve the site summary, tag and retry settings', async (t) => {
	t.mock.method(console, 'log', () => {});
	const calls: unknown[][] = [];
	const api = {
		postWithToken: (...args: unknown[]) => {
			calls.push(args);
			return Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } });
		},
	} as unknown as MediaWikiApi;
	await nullEditPages(api, [1], { concurrency: 5, retry: 50, tags: 'Bot' });
	await nullEditPages(api, new Set([2]), { retry: 50, summary: `[Bot] ${NULL_EDIT_SUMMARY}` });

	const base = { action: 'edit', appendtext: '', minor: true, bot: true, nocreate: true, watchlist: 'nochange' };
	assert.deepEqual(calls, [
		['csrf', { ...base, pageid: 1, summary: NULL_EDIT_SUMMARY, tags: 'Bot' }, { retry: 50 }],
		['csrf', { ...base, pageid: 2, summary: `[Bot] ${NULL_EDIT_SUMMARY}` }, { retry: 50 }],
	]);
});

test('shared null edits warn for protection but still fail on mixed errors and continue', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'log', () => {});
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const seen: unknown[] = [];
	const api = {
		postWithToken: (_token: string, { pageid }: MwApiParams) => {
			seen.push(pageid);
			switch (pageid) {
				case 1:
					return Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Edit denied' }]));
				case 2:
					return Promise.reject(new MediaWikiApiError([{ code: 'cascadeprotected', text: 'Edit denied' }]));
				case 4:
					return Promise.reject(new MediaWikiApiError([
						{ code: 'protectedpage', text: 'Edit denied' },
						{ code: 'assertbotfailed', text: 'Bot session lost' },
					]));
				default:
					return Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } });
			}
		},
	} as unknown as MediaWikiApi;
	const attemptedPageIds = new Set([1, 2, 3, 4, 5]);
	const onFailure = (id: number) => {
		attemptedPageIds.delete(id);
	};
	await nullEditPages(api, [1, 2, 3], { onFailure });
	assert.equal(process.exitCode, undefined);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'[PROTECTED] edit(pageid=1) 跳过: 页面受保护（protectedpage）: Edit denied', '[PROTECTED] edit(pageid=2) 跳过: 页面受保护（cascadeprotected）: Edit denied',
	]);
	await nullEditPages(api, [4, 5], { onFailure });
	assert.equal(process.exitCode, 1);
	assert.equal(warn.mock.callCount(), 2);
	assert.equal(error.mock.calls[0]?.arguments[0], 'edit(pageid=4) 执行失败:');
	assert.deepEqual(seen, [1, 2, 3, 4, 5]);
	assert.deepEqual([...attemptedPageIds], [1, 2, 3, 5]);
});

test('manual category depth permits only 0 to 5 and defaults to 0', () => {
	assert.equal(parseNullEditCategoryDepth(undefined), 0);
	assert.equal(parseNullEditCategoryDepth(''), 0);
	for (const depth of [0, 1, 2, 3, 4, 5]) {
		assert.equal(parseNullEditCategoryDepth(String(depth)), depth);
	}
	for (const invalid of ['6', '-1', '01', '2.5']) {
		assert.throws(() => parseNullEditCategoryDepth(invalid), /0 to 5/u);
	}
});

test('category depth refreshes categories, pages, and files, and descends by shortest path', async () => {
	const page = (pageid: number, ns: number, title: string, size?: number) => ({
		pageid, ns, title, ...size !== undefined && { categoryinfo: { size } },
	});
	for (const [depth, expected, requests] of [
		[0, [2, 3, 10, 11, 4, 12], ['Category:A_root', 'A-continued', 'Category:B'] ],
		[1, [2, 3, 10, 11, 4, 12, 20, 21, 5, 22], ['Category:A_root', 'A-continued', 'Category:B', 2, 4] ],
		[2, [2, 3, 10, 11, 4, 12, 20, 21, 5, 22, 30], ['Category:A_root', 'A-continued', 'Category:B', 2, 4, 5] ],
	] as const) {
		const reads: Array<string | number> = [];
		const api = {
			post: (params: MwApiParams, options: { retry: number }) => {
				assert.equal(params.generator, 'categorymembers');
				assert.equal(params.gcmtype, 'page|file|subcat');
				assert.equal(options.retry, 15);
				const key = params.gcmcontinue ? 'A-continued' : params.gcmtitle as string | undefined ?? Number(params.gcmpageid);
				reads.push(key);
				const level = typeof key === 'string' ? 0 : key === 5 ? 2 : 1;
				assert.equal(params.prop, level < depth ? 'categoryinfo' : undefined);
				const response = {
					'Category:A_root': [page(2, 14, 'Category:Parent', 4), page(3, 14, 'Category:Empty', 0), page(10, 0, 'Direct page')],
					'A-continued': [page(11, 6, 'File:Direct.png')],
					'Category:B': [page(2, 14, 'Category:Parent', 4), page(4, 14, 'Category:Other parent'), page(12, 0, 'Other direct page')],
					2: [page(1, 14, '分類:A root', 3), page(20, 0, 'Nested page'), page(21, 6, 'File:Nested.png'), page(5, 14, 'Category:Nested parent', 1)],
					4: [page(2, 14, 'Category:Parent', 4), page(20, 0, 'Nested page'), page(22, 0, 'Other nested page')],
					5: [page(30, 6, 'File:Deep.png')],
				}[key];
				assert(response);
				return Promise.resolve({ data: {
					query: { pages: response },
					...key === 'Category:A_root' && { 'continue': { 'continue': '-||', gcmcontinue: 'next' } },
				} });
			},
		} as unknown as MediaWikiApi;
		const logs: string[] = [];
		assert.deepEqual(await collectNullEditCategoryPages(api, ['A_root', 'B', 'A root'], depth, (line) => logs.push(line)), expected);
		assert.deepEqual(reads, requests);
		assert.match(logs[0] ?? '', /根分类：Category:A_root、Category:B/u);
		assert.match(logs[1] ?? '', /第 1 轮开始：待查 2 个分类/u);
		assert.match(logs[2] ?? '', /新增分类 3、页面 2、文件 1/u);
		assert.equal(logs.filter((line) => line.includes('轮完成')).length, depth + 1);
	}
});

test('progress is logged periodically without issuing extra category queries', async () => {
	let reads = 0;
	const api = {
		post: (params: MwApiParams) => {
			reads++;
			const pages = params.gcmtitle
				? Array.from({ length: 26 }, (_, i) => ({
					pageid: i + 2, ns: 14, categoryinfo: { size: 1 },
				}))
				: [];
			return Promise.resolve({ data: { query: { pages } } });
		},
	} as unknown as MediaWikiApi;
	const logs: string[] = [];
	assert.equal((await collectNullEditCategoryPages(api, ['A'], 1, (line) => logs.push(line))).length, 26);
	assert.equal(reads, 27);
	assert.deepEqual(logs.filter((line) => line.includes('轮进度')), [
		'分类扫描第 2 轮进度：已查 25/26，新发现 0 个成员。',
	]);
});
