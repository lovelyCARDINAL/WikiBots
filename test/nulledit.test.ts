import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { collectEmptyMaintenanceSubcategories, collectNullEditCategoryPages, NULL_EDIT_SUMMARY, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';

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

test('category depth uses the shortest path, paginates, and stops cycles and duplicate edits', async () => {
	const rootIds = new Map([ ['Category:A', 1], ['Category:B', 2] ]);
	const graph = new Map([
		[1, [3, 4] ], [2, [4, 5] ], [3, [5] ], [4, [2] ], [5, [6] ],
		[6, [7] ], [7, [8] ], [8, [9] ], [9, [10] ],
	]);
	for (const depth of [0, 1, 2, 5]) {
		const visited: number[] = [];
		let continued = 0;
		const api = {
			post: (params: MwApiParams, options: { retry: number }) => {
				assert.equal(params.list, 'categorymembers');
				assert.equal(options.retry, 15);
				const root = rootIds.get(String(params.cmtitle));
				const id = root ?? Number(params.cmpageid);
				assert(graph.has(id));
				if (params.cmcontinue) {
					continued++;
					return Promise.resolve({ data: { query: { categorymembers: [{ pageid: 201, type: 'page' }] } } });
				}
				visited.push(id);
				const subcats = String(params.cmtype).includes('subcat') ? graph.get(id) ?? [] : [];
				return Promise.resolve({
					data: {
						...id === 4 && { 'continue': { 'continue': '-||', cmcontinue: 'next' } },
						query: {
							...root && { pages: [{ pageid: root }] },
							categorymembers: [
								{ pageid: id + 100, type: 'page' },
								...subcats.map((child) => ({ pageid: child, type: 'subcat' })),
							],
						},
					},
				});
			},
		} as unknown as MediaWikiApi;
		const expectedIds = depth === 0 ? [1, 2] : depth === 1 ? [1, 2, 3, 4, 5] : depth === 2
			? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 7, 8, 9];
		const pageIds = await collectNullEditCategoryPages(api, ['A', 'B', 'A'], depth);
		assert.deepEqual(visited, expectedIds);
		assert.equal(continued, depth > 0 ? 1 : 0);
		const expectedPages = new Set([3, 4, 5, ...expectedIds.map((id) => id + 100)]);
		if (depth > 0) {
			expectedPages.add(201);
		}
		assert.deepEqual(new Set(pageIds), expectedPages);
		assert.equal(pageIds.length, new Set(pageIds).size);
	}
});

test('maintenance roots honor depth while refreshing only empty subcategories', async () => {
	const page = (pageid: number, title: string, size?: number, subcats?: number) => ({
		pageid, title: `Category:${title}`, ...size !== undefined && { categoryinfo: { size, subcats } },
	});
	for (const [depth, expected, requests] of [
		[0, [10, 11], ['Category:A', 'A-continued', 'Category:B'] ],
		[1, [10, 11, 20], ['Category:A', 'A-continued', 'Category:B', 2, 5] ],
		[2, [10, 11, 20, 30], ['Category:A', 'A-continued', 'Category:B', 2, 5, 6] ],
	] as const) {
		const reads: Array<string | number> = [];
		const api = {
			post: (params: MwApiParams, options: { retry: number }) => {
				assert.equal(params.generator, 'categorymembers');
				assert.equal(params.gcmtype, 'subcat');
				assert.equal(params.prop, 'categoryinfo');
				assert.equal(options.retry, 15);
				const key = params.gcmcontinue ? 'A-continued' : params.gcmtitle as string | undefined ?? Number(params.gcmpageid);
				reads.push(key);
				const pages = {
					'Category:A': [page(2, 'Parent', 3, 2), page(3, 'No subcategories', 4, 0), page(10, 'Empty', 0, 0)],
					'A-continued': [page(11, 'Continued empty', 0, 0), page(5, 'Unknown counts')],
					'Category:B': [page(2, 'Parent', 3, 2), page(1, 'A', 5, 3)],
					2: [page(4, 'B', 2, 1), page(6, 'Deep parent', 1, 1), page(20, 'Nested empty', 0, 0)],
					5: [page(2, 'Parent', 3, 2), page(20, 'Nested empty', 0, 0)],
					6: [page(30, 'Third-level empty', 0, 0)],
				}[key];
				assert(pages);
				return Promise.resolve({ data: {
					query: { pages },
					...key === 'Category:A' && { 'continue': { 'continue': '-||', gcmcontinue: 'next' } },
				} });
			},
		} as unknown as MediaWikiApi;
		assert.deepEqual(await collectEmptyMaintenanceSubcategories(api, ['A', 'B', 'A'], depth), expected);
		assert.deepEqual(reads, requests);
	}
});
