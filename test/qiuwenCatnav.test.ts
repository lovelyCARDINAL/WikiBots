import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { updateQiuwenTemplates } from '#qiuwen/lib/category-redirect-rules.ts';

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
