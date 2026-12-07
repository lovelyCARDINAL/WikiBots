import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit } from '#lib/wiki/categoryRedirectEdits.ts';
import { findDirectCategoryAliases } from '#qiuwen/category-redirect-fix.ts';
import { createQiuwenCategoryRedirectRewrite } from '#qiuwen/lib/category-redirect-rules.ts';

test('confirms the existing mixed-spelling member, preserves its sort key, and leaves other categories alone', async () => {
	const source = '傑克遜縣城鎮 (喬治亞州)';
	const mixed = '傑克遜縣城鎮 (佐治亚州)';
	const target = '傑克遜縣城鎮（喬治亞州）';
	const different = '杰克逊县城镇 (佐治亚州)';
	const variants = new Set([source, '杰克逊县城镇 (乔治亚州)']);
	const member = (pageid: number, text: string) => ({
		pageid, title: '梅斯維爾（喬治亞州）', revisions: [{ revid: pageid + 11, content: text }],
	});
	const members = [
		member(100, `[[Category:${mixed}|Maysville]]\n[[Category:${different}]]`),
		member(101, `[[Category:${source}]]\n[[Category:${mixed}|B]]`),
		member(102, `[[Category:${source}]]`),
	];
	const calls: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			calls.push(params);
			return Promise.resolve({ data: { query: {
				converted: [{ from: `Category:${mixed}`, to: `Category:${source}` }],
				pages: [{ ns: 14, title: `Category:${source}`, pageid: 7 }, { ns: 14, title: `Category:${different}`, missing: true }],
			} } });
		},
	} as unknown as MediaWikiApi;
	const cache = new Map<string, number | undefined>();
	const aliases = await findDirectCategoryAliases(api, members, { pageid: 7 }, target, variants, cache);
	assert.deepEqual(aliases, new Set([mixed]));
	assert.deepEqual(await findDirectCategoryAliases(api, members, { pageid: 8 }, target, variants, cache), new Set());
	assert.deepEqual(calls, [{ action: 'query', titles: [mixed, different].map((name) => `Category:${name.replaceAll(' ', '_')}`), converttitles: true, formatversion: 2 }]);
	const edits: Record<number, CategoryRedirectEdit> = {};
	const rewrite = createQiuwenCategoryRedirectRewrite(`Category:${source}`, target, variants, aliases);
	for (const page of members) {
		assert.ok(queueCategoryRedirectEdit(edits, page, rewrite));
	}
	assert.equal(edits[100].content, `[[Category:${target}|Maysville]]\n[[Category:${different}]]`);
	assert.equal(edits[101].content, `[[Category:${target}|B]]\n`);
	assert.equal(edits[102].content, `[[Category:${target}]]`);
	const fetched = calls.length;
	await findDirectCategoryAliases(api, [members[2]], { pageid: 7 }, target, variants, new Map());
	assert.equal(calls.length, fetched);
});
