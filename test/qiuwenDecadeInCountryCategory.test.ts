import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { createQiuwenCategoryRedirectRewrite, updateQiuwenTemplates } from '#qiuwen/lib/category-redirect-rules.ts';

it('updates only matching generated decade categories in parameters 4–6', () => {
	const root = Parser.parse(`{{Decade in country category|19|9|旧分类|舊<!--保留-->分類|原分类|6= 舊分類 }}
{{Decade_in_country_category|19|8|旧分类|舊分類|原分类}}
{{Decade in country category|19|9|舊分類|原分类|5=舊分類|5=其他分类}}`);
	const rewrite = createQiuwenCategoryRedirectRewrite('Category:1990年代舊分類', '1990年代新=类', new Set(['1990年代舊分類', '1990年代旧分类']));
	rewrite.apply(root, 'Category:1990年代旧分类');
	assert.equal(root.toString(), `{{Decade in country category|19|9|旧分类|新<!--保留-->{{=}}类|原分类|6= 新=类 }}
{{Decade_in_country_category|19|8|旧分类|舊分類|原分类}}
{{Decade in country category|19|9|舊分類|原分类|5=舊分類|5=其他分类}}`);
});

it('skips dynamic dates or suffixes, different decade targets, and unrelated template outputs', () => {
	const source = `{{Decade in country category|19|{{{d}}}|原分类|旧分类}}
{{Decade in country category|19 |9|原分类|旧分类}}
{{Decade in country category|19|9|旧分类|{{'旧分类'}}|其他}}
{{Decade in country category|19|9|旧分类|旧分类}}
{{Wrapper|x={{Decade in country category|19|9|原分类|旧分类}}|x=其他}}`;
	const root = Parser.parse(source);
	updateQiuwenTemplates(root, '1980年代新分类', new Set(['1990年代旧分类']));
	updateQiuwenTemplates(root, '20世紀新分类', new Set(['20世紀旧分类']));
	updateQiuwenTemplates(root, '依年代劃分的新分类', new Set(['依年代劃分的旧分类']));
	assert.equal(root.toString(), source);
	const dynamic = Parser.parse(source.split('\n').filter((_, i) => i !== 3).join('\n'));
	updateQiuwenTemplates(dynamic, '1990年代新分类', new Set(['1990年代旧分类']));
	assert.equal(dynamic.toString(), source.split('\n').filter((_, i) => i !== 3).join('\n'));
});

it('matches leading-space suffixes, early decades, and negative decades without guessing', () => {
	const root = Parser.parse(`{{Decade in country category|19|9|地区| 旧分类}}
{{Decade in country category||0|地区|旧分类}}
{{Decade in country category|-1|9|地区|旧分类}}`);
	updateQiuwenTemplates(root, '1990年代新分类', new Set(['1990年代旧分类', '1990年代 旧分类']));
	updateQiuwenTemplates(root, '1990年代 新分类', new Set(['1990年代 旧分类']));
	updateQiuwenTemplates(root, '0年代新分类', new Set(['0年代旧分类']));
	updateQiuwenTemplates(root, '前190年代新分类', new Set(['前190年代旧分类']));
	assert.equal(root.toString(), `{{Decade in country category|19|9|地区| 新分类}}
{{Decade in country category||0|地区|新分类}}
{{Decade in country category|-1|9|地区|新分类}}`);
});
