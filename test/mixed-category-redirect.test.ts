import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit } from '#lib/wiki/categoryRedirectEdits.ts';
import { createDirectCategoryAliasFinder, queueCategoryRedirectWithAliasFallback } from '#lib/wiki/directCategoryAliases.ts';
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
	const aliases = await findAliases(members, target, variants);
	assert.deepEqual(aliases, new Set([mixed]));
	assert.deepEqual(await findAliases(members, target, new Set(['别的分类也不匹配标题'])), new Set());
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
	await createDirectCategoryAliasFinder(api)([members[2]], target, variants);
	assert.equal(calls.length, fetched);
});

test('Moegirl zh and Commons use local title results without changing their template rules', async () => {
	Parser.config = 'moegirl';
	const mixed = '測试舊分類';
	const source = '測試舊分類';
	const convertedVariant = '测试旧分类';
	const target = '测试新分类';
	const variants = new Set([source, '测试旧分类']);
	const template = { zh: '{{萌点|测试旧分类}}', cm: '{{作品|测试旧分类}}' };
	const rewritten = { zh: `{{萌点|${target},测试旧分类}}`, cm: `{{作品|${target}}}` };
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
					converted: [{ from: `Category:${mixed}`, to: `Category:${convertedVariant}` }],
					pages: [{ pageid, ns: 14, title: `Category:${convertedVariant}` }],
				} } };
			},
		} as unknown as MediaWikiApi;
		const findAliases = createDirectCategoryAliasFinder(api);
		const [aliases, unrelated] = await Promise.all([
			findAliases(member(site), target, variants),
			findAliases(member(site), target, new Set(['另外的分類'])),
		]);
		assert.deepEqual(aliases, new Set([mixed]));
		assert.deepEqual(unrelated, new Set());
		const edit: Record<number, CategoryRedirectEdit> = {};
		assert.ok(queueCategoryRedirectEdit(edit, member(site)[0], createMoegirlCategoryRedirectRewrite(site, `Category:${source}`, target, variants, aliases)));
		assert.equal(edit[1].content, `${rewritten[site]}\n[[Category:${target}|A]]`);
	}
	assert.deepEqual(calls, { zh: 1, cm: 1 });
});

test('only unmatched members enter alias lookup, and a fully matched batch adds no requests', async () => {
	useQiuwenParser();
	const source = '舊分類';
	const target = '新分類';
	const mixed = '舊的分类';
	const variants = new Set([source, '旧的分类']);
	const from = `Category:${source}`;
	const create = (aliases?: Set<string>) => createQiuwenCategoryRedirectRewrite(from, target, variants, aliases);
	const member = (pageid: number, content: string) => ({ pageid, revisions: [{ revid: pageid + 10, content }] });
	const standard = member(1, `[[Category:${source}]]\n[[Category:不要查]]`);
	const template = member(2, `{{Stub category|category=${source}}}\n[[Category:也不要查]]`);
	const unmatched = member(3, `[[Category:${mixed}|排序鍵]]\n[[Category:长度不符的分类]]`);
	const calls: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			calls.push(params);
			return Promise.resolve({ data: { query: {
				converted: [{ from: `Category:${mixed}`, to: from }],
				pages: [{ ns: 14, title: from, pageid: 20 }],
			} } });
		},
	} as unknown as MediaWikiApi;
	const finder = createDirectCategoryAliasFinder(api);
	const execute = async (members: ReturnType<typeof member>[]) => {
		const edits: Record<number, CategoryRedirectEdit> = {};
		await queueCategoryRedirectWithAliasFallback(
			members, create, (misses) => finder(misses, target, variants), (page, rewrite) => queueCategoryRedirectEdit(edits, page, rewrite),
		);
		return edits;
	};
	assert.equal(Object.keys(await execute([standard, template])).length, 2);
	assert.deepEqual(calls, []);
	const edits = await execute([standard, template, unmatched]);
	assert.equal(edits[1].content, `[[Category:${target}]]\n[[Category:不要查]]`);
	assert.equal(edits[2].content, `{{Stub category|category=${target}}}\n[[Category:也不要查]]`);
	assert.equal(edits[3].content, `[[Category:${target}|排序鍵]]\n[[Category:长度不符的分类]]`);
	assert.deepEqual(calls.map(({ titles }) => titles), [ [`Category:${mixed}`] ]);
});
