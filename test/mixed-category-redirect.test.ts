import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit } from '#lib/wiki/categoryRedirectEdits.ts';
import { createDirectCategoryAliasFinder } from '#lib/wiki/directCategoryAliases.ts';
import { createMoegirlCategoryRedirectRewrite } from '#moegirl/lib/category-redirect-rules.ts';
import { createQiuwenCategoryRedirectRewrite } from '#qiuwen/lib/category-redirect-rules.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

test('confirms the existing mixed-spelling member, preserves its sort key, and leaves other categories alone', async () => {
	useQiuwenParser();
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
	const findAliases = createDirectCategoryAliasFinder(api);
	const aliases = await findAliases(members, 7, target, variants);
	assert.deepEqual(aliases, new Set([mixed]));
	assert.deepEqual(await findAliases(members, 8, target, variants), new Set());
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
	await createDirectCategoryAliasFinder(api)([members[2]], 7, target, variants);
	assert.equal(calls.length, fetched);
});

test('Moegirl zh and Commons use local title results without changing their template rules', async () => {
	Parser.config = 'moegirl';
	const mixed = '測试舊分類';
	const source = '測試舊分類';
	const target = '测试新分类';
	const variants = new Set([source, '测试旧分类']);
	const template = { zh: '{{Cate|标签|测试旧分类}}', cm: '{{作品|测试旧分类}}' };
	const content = (site: keyof typeof template) => `${template[site]}\n[[Category:${mixed}|A]]`;
	const member = (site: keyof typeof template) => [{ pageid: 1, revisions: [{ revid: 2, content: content(site) }] }];
	const calls = { zh: 0, cm: 0 };
	for (const site of ['zh', 'cm'] as const) {
		const pageid = site === 'zh' ? 100 : 200;
		const api = {
			async post(params: MwApiParams) {
				calls[site]++;
				assert.deepEqual(params.titles, [`Category:${mixed}`]);
				assert.equal(params.redirects, undefined);
				await Promise.resolve();
				return { data: { query: {
					converted: [{ from: `Category:${mixed}`, to: `Category:${source}` }],
					pages: [{ pageid, ns: 14, title: `Category:${source}` }],
				} } };
			},
		} as unknown as MediaWikiApi;
		const findAliases = createDirectCategoryAliasFinder(api);
		const [aliases, unrelated] = await Promise.all([
			findAliases(member(site), pageid, target, variants),
			findAliases(member(site), 300, target, variants),
		]);
		assert.deepEqual(aliases, new Set([mixed]));
		assert.deepEqual(unrelated, new Set());
		const edit: Record<number, CategoryRedirectEdit> = {};
		assert.ok(queueCategoryRedirectEdit(edit, member(site)[0], createMoegirlCategoryRedirectRewrite(site, `Category:${source}`, target, variants, aliases)));
		assert.equal(edit[1].content, `${template[site].replace('测试旧分类', target)}\n[[Category:${target}|A]]`);
	}
	assert.deepEqual(calls, { zh: 1, cm: 1 });
});
