import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { createQiuwenCategoryRedirectRewrite } from '#qiuwen/lib/category-redirect-rules.ts';

const rewrite = createQiuwenCategoryRedirectRewrite(
	'Category:浙江全国重点文物保护单位',
	'浙江省全国重点文物保护单位',
	new Set(['浙江全国重点文物保护单位', '浙江全國重點文物保護單位']),
);

it('repairs the effective Cat parameter of the cultural relic infobox and its redirect', () => {
	const prefixes = ['', '全国重点', '全國重点', '全国重點', '全國重點'];
	const titles = ['文物保护单位', '文物保护單位', '文物保護单位', '文物保護單位'];
	const names = prefixes.flatMap((prefix) => titles.map((name) => prefix + name));
	for (const name of names) {
		for (const [grade, key, old] of [
			['级别 = 全国', 'Cat', '浙江全国重点文物保护单位'],
			['級別 = N', 'cat', '浙江全國重點文物保護單位'],
			['grade = 1', 'Cat', '浙江全國重點文物保護單位'],
		]) {
			const source = `{{${name}
| ${grade}
| 名称 = 保俶塔
| 分类 = 古建筑
| ${key} = ${old}
| CAT = ${old}
}}`;
			const root = Parser.parse(source);
			assert.equal(rewrite.apply(root, '保俶塔'), false);
			assert.equal(root.toString(), source.replace(`| ${key} = ${old}`, `| ${key} = 浙江省全国重点文物保护单位`));
		}
	}
});

it('repairs the fallback branch only when it categorizes the article', () => {
	const source = '{{文物保护单位|Cat=浙江全国重点文物保护单位}}';
	const article = Parser.parse(source);
	assert.equal(rewrite.apply(article, '保俶塔'), true);
	assert.equal(article.toString(), '{{文物保护单位|Cat=浙江省全国重点文物保护单位}}');

	for (const title of ['Template:示例', 'Talk:保俶塔', undefined]) {
		const root = Parser.parse(source);
		assert.equal(rewrite.apply(root, title), false);
		assert.equal(root.toString(), source);
	}
});

it('leaves inactive or dynamic category parameters untouched', () => {
	const source = `{{文物保护单位|级别=省级|Cat=浙江全国重点文物保护单位}}
{{文物保护单位|级别=市级|grade=N|Cat=浙江全国重点文物保护单位}}
{{文物保护单位|CAT=浙江全国重点文物保护单位|级别=全国}}
{{文物保护单位|Cat=|cat=浙江全国重点文物保护单位|级别=N}}
{{文物保护单位|Cat=无关分类|cat=浙江全国重点文物保护单位|级别=N}}
{{文物保护单位|Cat=浙江全国重点文物保护单位|级别={{动态}}}}
{{文物保护单位|Cat=浙江{{动态}}全国重点文物保护单位|级别=N}}
{{全国重点文物保护单位|省名=浙江|Cat=浙江全国重点文物保护单位}}
{{文物保护单位|市/縣名={{动态}}|Cat=浙江全国重点文物保护单位}}
{{其他模板|Cat=浙江全国重点文物保护单位|级别=N}}`;
	const root = Parser.parse(source);
	assert.equal(rewrite.apply(root, '保俶塔'), false);
	assert.equal(root.toString(), source);
});
