import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import type { MediaWikiApi } from 'wiki-saikou';
import { processCategoryRedirect } from '#moegirl/category-redirect-fix.ts';

test('category redirect processing rejects fragments, other namespaces and self redirects before reading members', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const api = { post: () => assert.fail('Unexpected member lookup') } as unknown as MediaWikiApi;
	const page = { title: 'Category:Old', pageid: 1, categoryinfo: { size: 1 }, revisions: [] };
	const contentData = {};
	for (const redirect of [
		{ from: page.title, to: 'Category:New', tofragment: 'Section' },
		{ from: page.title, to: 'Category:New#Section' },
		{ from: page.title, to: 'Template:New' },
		{ from: page.title, to: 'Category:Old' },
		{ from: 'Category:Unrelated', to: 'Category:New' },
	]) {
		await processCategoryRedirect({
			api, site: 'zh', contentData, redirects: [redirect],
			findAliases: () => Promise.resolve(new Set<string>()),
		}, page);
	}
	assert.deepEqual(contentData, {});
	assert.equal(process.exitCode ?? 0, 0);
});
