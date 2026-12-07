import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { createQiuwenCategoryRedirectRewrite } from '#qiuwen/lib/category-redirect-rules.ts';

it('repairs only the effective Cat, cat, or CAT parameter of Disambiguation', () => {
	const root = Parser.parse(`{{Disambiguation|A|Cat= 符號<!--保留-->消歧義 |cat=符號消歧義}}
{{Disambiguation|cat=符号消歧义|CAT=符號消歧義}}
{{Disambiguation|CAT=符號消歧義}}
{{Disambiguation|Cat=|cat=符號消歧義}}
{{Disambiguation|Cat=其他分類|CAT=符號消歧義}}
{{Disambiguation|Cat=符號{{例}}消歧義}}
{{Disambiguation|符號消歧義|Help=yes}}
{{Other|Cat=符號消歧義}}`);
	const rewrite = createQiuwenCategoryRedirectRewrite('Category:符號消歧義', '符号消歧义页面', new Set(['符號消歧義', '符号消歧义']));
	rewrite.apply(root, '示例（消歧义）');
	assert.equal(root.toString(), `{{Disambiguation|A|Cat= 符号<!--保留-->消歧义页面 |cat=符號消歧義}}
{{Disambiguation|cat=符号消歧义页面|CAT=符號消歧義}}
{{Disambiguation|CAT=符号消歧义页面}}
{{Disambiguation|Cat=|cat=符號消歧義}}
{{Disambiguation|Cat=其他分類|CAT=符號消歧義}}
{{Disambiguation|Cat=符號{{例}}消歧義}}
{{Disambiguation|符號消歧義|Help=yes}}
{{Other|Cat=符號消歧義}}`);
});

it('combines every Disambiguation alias with simplified and traditional category values', () => {
	const names = ['Disambiguation', 'Disambig', 'Disamb', 'Dab', 'Aimai', '消歧义', '消歧義', '消歧义模板', '消歧義模板'];
	const variants = ['符号消歧义', '符號消歧義'];
	const rewrite = createQiuwenCategoryRedirectRewrite('Category:符號消歧義', '符号消歧义页面', new Set(variants));
	for (const name of names) {
		for (const cat of variants) {
			const root = Parser.parse(`{{${name}|Cat=${cat}}}`);
			rewrite.apply(root);
			assert.equal(root.toString(), `{{${name}|Cat=符号消歧义页面}}`);
		}
	}
});

it('also rewrites category variants through aliases of existing supported templates', () => {
	const source = `{{Year by category|parent=舊分類}}
{{依分类划分的年份|subcat=旧分类}}
{{依分类划分的世纪|parent=舊分類}}
{{Stub Category|category=舊分類}}
{{Cat2|旧分类}}
{{消歧义测试|Cat=舊分類}}`;
	const expected = `{{Year by category|parent=新分类}}
{{依分类划分的年份|subcat=新分类}}
{{依分类划分的世纪|parent=新分类}}
{{Stub Category|category=新分类}}
{{Cat2|新分类}}
{{消歧义测试|Cat=舊分類}}`;
	const root = Parser.parse(source);
	const rewrite = createQiuwenCategoryRedirectRewrite('Category:舊分類', '新分类', new Set(['旧分类', '舊分類']));
	rewrite.apply(root);
	assert.equal(root.toString(), expected);
});
