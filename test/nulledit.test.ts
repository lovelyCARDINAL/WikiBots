import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { collectNullEditCategoryDepthOne, NULL_EDIT_SUMMARY, nullEditPages } from '#lib/wiki/nulledit.ts';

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
	await nullEditPages(api, [1, 2, 3]);
	assert.equal(process.exitCode, undefined);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'[PROTECTED] edit(pageid=1) 跳过: 页面受保护（protectedpage）: Edit denied', '[PROTECTED] edit(pageid=2) 跳过: 页面受保护（cascadeprotected）: Edit denied',
	]);
	await nullEditPages(api, [4, 5]);
	assert.equal(process.exitCode, 1);
	assert.equal(warn.mock.callCount(), 2);
	assert.equal(error.mock.calls[0]?.arguments[0], 'edit(pageid=4) 执行失败:');
	assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test('depth one reads direct subcategories with pagination and deduplicates page IDs', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams, options: { retry: number }) => {
			calls.push(params);
			assert.equal(options.retry, 15);
			assert.equal(params.list, 'categorymembers');
			if (params.cmtitle === 'Category:Root') {
				assert.equal(params.cmtype, 'page|file|subcat');
				return Promise.resolve({
					data: params.cmcontinue ? { query: { categorymembers: [{ pageid: 2, type: 'subcat' }] } } : {
						'continue': { 'continue': '-||', cmcontinue: 'root-next' },
						query: { categorymembers: [{ pageid: 1, type: 'page' }, { pageid: 2, type: 'subcat' }] },
					},
				});
			}
			if (params.cmtitle === 'Category:Other root') {
				return Promise.resolve({ data: { query: { categorymembers: [{ pageid: 2, type: 'subcat' }] } } });
			}
			assert.equal(params.cmpageid, 2);
			assert.equal(params.cmtype, 'page|file');
			return Promise.resolve({
				data: params.cmcontinue ? { query: { categorymembers: [{ pageid: 4 }] } } : {
					'continue': { 'continue': '-||', cmcontinue: 'child-next' },
					query: { categorymembers: [{ pageid: 1 }, { pageid: 3 }] },
				},
			});
		},
	} as unknown as MediaWikiApi;
	const visited = new Set<number>();
	assert.deepEqual(await collectNullEditCategoryDepthOne(api, 'Root', visited), [1, 2, 3, 4]);
	assert.deepEqual(await collectNullEditCategoryDepthOne(api, 'Other root', visited), [2]);
	assert.deepEqual(calls.map(({ cmtitle, cmpageid, cmcontinue }) => [cmtitle ?? cmpageid, cmcontinue]), [
		['Category:Root', undefined], ['Category:Root', 'root-next'],
		[2, undefined], [2, 'child-next'], ['Category:Other root', undefined],
	]);
});
