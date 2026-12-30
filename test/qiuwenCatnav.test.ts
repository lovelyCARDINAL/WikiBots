import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { readCategoryTargetEvidence, resolveBatchCategoryTargets } from '#qiuwen/category-redirect-fix.ts';
import { updateQiuwenTemplates } from '#qiuwen/lib/category-redirect-rules.ts';

it('updates later category templates even after a Catnav rewrite depends on the page title', () => {
	const root = Parser.parse('{{Catnav|Old|Current}}{{Category2|Old}}');
	assert.equal(updateQiuwenTemplates(root, 'New', new Set(['Old']), 'Current', 14), true);
	assert.equal(root.toString(), '{{Catnav|New|Current}}{{Category2|New}}');
});

it('moves the effective parent of a Qiuwen Catnav category without rewriting ancestors or flags', () => {
	const root = Parser.parse(`{{catnav|旧分类|根分类|旧<!--注释-->分类}}
{{Catnav|旧分类|2=旧分类|3=德国军事史|noroot=1|nohere=1}}
{{Catnav|2=旧分类|1=德国历史|nocat=no|auto=0}}
{{Catnav|德国历史|旧分类|2=其他分类}}`);
	updateQiuwenTemplates(root, '新=分类', new Set(['旧分类']), '德国军事史');
	assert.equal(root.toString(), `{{catnav|旧分类|根分类|新<!--注释-->{{=}}分类}}
{{Catnav|旧分类|2=新=分类|3=德国军事史|noroot=1|nohere=1}}
{{Catnav|2=新=分类|1=德国历史|nocat=no|auto=0}}
{{Catnav|德国历史|旧分类|2=其他分类}}`);
});

it('leaves non-categorizing and ambiguous Catnav calls unchanged', () => {
	const source = `{{Catnav|旧分类|auto=yes}}
{{Catnav|旧分类|nocat=是}}
{{Catnav|旧分类|nocat={{dynamic}}}}
{{Catnav|旧分类|3=旧分类}}
{{Catnav|根分类|旧分类|{{PAGENAME}}}}
{{Catnav|德国军事史}}`;
	const root = Parser.parse(source);
	updateQiuwenTemplates(root, '新分类', new Set(['旧分类']), '德国军事史');
	assert.equal(root.toString(), source);
	const article = Parser.parse('{{Catnav|旧分类}}');
	updateQiuwenTemplates(article, '新分类', new Set(['旧分类']));
	assert.equal(article.toString(), '{{Catnav|旧分类}}');
});

it('matches Catnav self-titles literally and ignores parent= as a navigation field', () => {
	const root = Parser.parse(`{{Catnav|旧分类|德国_历史|parent=旧分类}}
{{Catnav|旧分类|德国 历史|parent=旧分类}}
{{Catnav|无关分类|parent=旧分类}}`);
	updateQiuwenTemplates(root, '新分类', new Set(['旧分类']), '德国 历史');
	assert.equal(root.toString(), `{{Catnav|旧分类|德国_历史|parent=旧分类}}
{{Catnav|新分类|德国 历史|parent=旧分类}}
{{Catnav|无关分类|parent=旧分类}}`);
});

it('resolves soft and hard chains using the existing batch regardless of order', () => {
	const pages = [
		{ pageid: 2, title: 'Category:B' },
		{ pageid: 1, title: 'Category:A' },
		{ pageid: 3, title: 'Category:Direct' },
		{ pageid: 4, title: 'Category:Outside' },
	];
	const redirects = [
		{ from: 'Category:B', to: 'Category:Hard intermediate' },
		{ from: 'Category:Hard intermediate', to: 'Category:C' },
	];
	const source = new Map([
		[1, '{{CR|B}}'],
		[3, '{{CR|D}}'],
		[4, '{{CR|Not in this batch}}'],
	]);
	assert.deepEqual(Object.fromEntries(resolveBatchCategoryTargets(pages, redirects, source)), {
		'Category:A': 'C',
		'Category:B': 'C',
		'Category:Direct': 'D',
		'Category:Outside': 'Not in this batch',
	});
});

it('skips cycles, invalid destinations, and unresolved redirects already in the batch', () => {
	const pages = ['A', 'B', 'Self', 'Broken', 'Missing', 'Unresolved', 'Fragment']
		.map((title, pageid) => ({ title: `Category:${title}`, pageid }));
	const redirects = [{ from: 'Category:Fragment', to: 'Category:Valid', tofragment: 'Section' }];
	const source = new Map([
		[0, '{{CR|B}}'],
		[1, '{{CR|A}}'],
		[2, '{{CR|Self}}'],
		[3, '{{CR|Help:Not a category}}'],
		[4, '{{CR|Unresolved}}'],
	]);
	assert.equal(resolveBatchCategoryTargets(pages, redirects, source).size, 0);
});

it('accumulates category target evidence across response shapes and pagination without extra target reads', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: calls.length === 1 ? {
				'continue': { rvcontinue: 'next', 'continue': '||' },
				query: { redirects: [{ from: 'Category:A', to: 'Category:B' }], pages: { 2: { pageid: 2 } } },
			} : {
				query: { pages: [{ pageid: 2, revisions: [{ content: '{{分类重定向|C}}' }] }] },
			} });
		},
	} as unknown as MediaWikiApi;
	const pages = [{ pageid: 1, title: 'Category:A' }, { pageid: 2, title: 'Category:B' }];
	const evidence = await readCategoryTargetEvidence(api, pages);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].rvcontinue, 'next');
	assert.deepEqual(Object.fromEntries(resolveBatchCategoryTargets(pages, evidence.redirects, evidence.contentByPageId)), {
		'Category:A': 'C', 'Category:B': 'C',
	});
});
