import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { NULL_EDIT_SUMMARY, nullEditPages } from '#lib/wiki/nulledit.ts';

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
		['csrf', { ...base, pageid: 1, summary: NULL_EDIT_SUMMARY, tags: 'Bot' }, { retry: 50, noCache: true }],
		['csrf', { ...base, pageid: 2, summary: `[Bot] ${NULL_EDIT_SUMMARY}` }, { retry: 50, noCache: true }],
	]);
});

test('shared null edits retain opt-in protected-page warnings and continue either way', async (t) => {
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
			return pageid === 1
				? Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Edit denied' }]))
				: Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } });
		},
	} as unknown as MediaWikiApi;
	await nullEditPages(api, [1, 2], { skipProtectedPage: true });
	assert.equal(process.exitCode, undefined);
	assert.equal(warn.mock.callCount(), 1);
	await nullEditPages(api, [1, 2]);
	assert.equal(process.exitCode, 1);
	assert.equal(error.mock.callCount(), 1);
	assert.deepEqual(seen, [1, 2, 1, 2]);
});
