import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { addCategoryRedirectDocs } from '#lib/wiki/categoryRedirectDocs.ts';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit, type CategoryRedirectMember } from '#lib/wiki/categoryRedirectEdits.ts';
import { createDirectCategoryAliasFinder, queueCategoryRedirectWithAliasFallback } from '#lib/wiki/directCategoryAliases.ts';
import { createMoegirlCategoryRedirectRewrite } from '#moegirl/lib/category-redirect-rules.ts';

function member(pageid: number, ns: number, title: string, content: string, contentmodel = 'wikitext'): CategoryRedirectMember {
	return { pageid, ns, title, revisions: [{ revid: pageid + 100, slots: { main: { content, contentmodel } } }] };
}

test('looks up actual Template and Module /doc transclusions, then rewrites the documents and ordinary members', async () => {
	const template = member(10, 10, 'Template:Demo', '{{Documentation}}');
	const module = member(11, 828, 'Module:Demo', 'return "[[Category:Old]]"', 'Scribunto');
	const unrelated = member(12, 10, 'Template:Unrelated', '{{Template:UsesAnotherDoc}}');
	const article = member(13, 0, 'Article', '[[Category:Old]]');
	const templateDoc = member(20, 10, 'Template:Demo/doc', '<noinclude>[[Category:Old]]</noinclude>\n<includeonly>[[Category:Old|sort]]</includeonly>');
	const moduleDoc = member(21, 828, 'Module:Demo/doc', '[[Category:Old]]\n<onlyinclude>[[Category:Old|module]]</onlyinclude>');
	const directDoc = member(22, 10, 'Template:Direct/doc', '<noinclude>[[Category:Old|direct]]</noinclude><includeonly>[[Category:Old|other]]</includeonly>');
	const requests: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			requests.push(params);
			if (params.prop === 'templates') {
				assert.equal(params.pageids, '10|11|12');
				assert.deepEqual(params.tltemplates, ['Template:Demo/doc', 'Module:Demo/doc', 'Template:Unrelated/doc']);
				return params.tlcontinue
					? { data: { query: { pages: [{ pageid: 11, templates: [{ title: moduleDoc.title }] }] } } }
					: { data: {
						'continue': { tlcontinue: 'next', 'continue': '||' },
						query: { pages: [
							{ pageid: 10, templates: [{ title: templateDoc.title }] },
							{ pageid: 12, templates: [{ title: moduleDoc.title }] },
						] },
					} };
			}
			assert.equal(params.prop, 'revisions');
			assert.equal(params.titles, 'Module:Demo/doc');
			assert.equal(params.redirects, undefined);
			return { data: { query: { pages: [moduleDoc] } } };
		},
	} as unknown as MediaWikiApi;
	const pages = await addCategoryRedirectDocs(api, [template, module, unrelated, article, templateDoc, directDoc]);
	const edits: Record<number, CategoryRedirectEdit> = {};
	const rewrite = createMoegirlCategoryRedirectRewrite('zh', 'Category:Old', 'New', new Set(['Old']));
	for (const page of pages) {
		queueCategoryRedirectEdit(edits, page, rewrite);
	}
	assert.equal(requests.length, 3);
	assert.deepEqual(Object.keys(edits), ['13', '20', '21', '22']);
	assert.equal(edits[13].content, '[[Category:New]]');
	assert.equal(edits[20].content, '<noinclude>[[Category:New]]</noinclude>\n<includeonly>[[Category:New|sort]]</includeonly>');
	assert.equal(edits[21].content, '[[Category:Old]]\n<onlyinclude>[[Category:New|module]]</onlyinclude>');
	assert.equal(edits[22].content, '<noinclude>[[Category:New|direct]]</noinclude><includeonly>[[Category:Old|other]]</includeonly>');
	assert.equal(edits[21].expectedTitle, 'Module:Demo/doc');
});

test('uses the same transclusion view for mixed-spelling lookup and edits, while honoring doc opt-outs', async () => {
	const source = '舊分類';
	const mixed = '舊分类';
	const target = '新分類';
	const doc = member(21, 828, 'Module:Demo/doc', `<noinclude>[[Category:其它類]]</noinclude>\n[[Category:${mixed}]]`);
	const blocked = member(22, 10, 'Template:Demo/doc', '<noinclude>{{Nobots}}</noinclude>\n[[Category:舊分類]]');
	const denies = (root: Parameters<ReturnType<typeof createMoegirlCategoryRedirectRewrite>['apply']>[0]) => root.toString().includes('{{Nobots}}');
	const api = {
		post(params: MwApiParams) {
			assert.deepEqual(params.titles, [`Category:${mixed}`]);
			return { data: { query: {
				converted: [{ from: `Category:${mixed}`, to: `Category:${source}` }],
				pages: [{ title: `Category:${source}` }],
			} } };
		},
	} as unknown as MediaWikiApi;
	const variants = new Set([source]);
	const edits: Record<number, CategoryRedirectEdit> = {};
	await queueCategoryRedirectWithAliasFallback(
		[{ ...doc, transcludedDoc: true }, { ...blocked, transcludedDoc: true }],
		(aliases) => createMoegirlCategoryRedirectRewrite('zh', `Category:${source}`, target, variants, aliases),
		(pages) => createDirectCategoryAliasFinder(api, denies)(pages, target, variants),
		(page, rewrite) => queueCategoryRedirectEdit(edits, page, rewrite, denies),
	);
	assert.deepEqual(Object.keys(edits), ['21']);
	assert.equal(edits[21].content, `<noinclude>[[Category:其它類]]</noinclude>\n[[Category:${target}]]`);
});

test('does not remove a shared membership in favor of a target visible in only one scope', async () => {
	const parent = member(10, 10, 'Template:Demo', '{{Documentation}}');
	const doc = member(20, 10, 'Template:Demo/doc', '<noinclude>[[Category:New]]</noinclude>\n[[Category:Old|shared]]');
	const api = { post: () => Promise.resolve({ data: { query: {
		pages: [{ pageid: parent.pageid, templates: [{ title: doc.title }] }],
	} } }) } as unknown as MediaWikiApi;
	const edits: Record<number, CategoryRedirectEdit> = {};
	const rewrite = createMoegirlCategoryRedirectRewrite('zh', 'Category:Old', 'New', new Set(['Old']));
	for (const page of await addCategoryRedirectDocs(api, [parent, doc])) {
		queueCategoryRedirectEdit(edits, page, rewrite);
	}
	assert.equal(edits[20].content, '<noinclude>[[Category:New]]</noinclude>\n[[Category:New|shared]]');
});
