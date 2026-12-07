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
