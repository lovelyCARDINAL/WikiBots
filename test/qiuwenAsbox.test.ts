import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { createQiuwenCategoryRedirectRewrite, updateQiuwenTemplates } from '#qiuwen/lib/category-redirect-rules.ts';

it('replaces the Asbox category used by the Suzhou rail transit stub', () => {
	const source = `{{ asbox
| image     = <!-- 合理使用文件：Suzhou_Rail_Transit.svg -->
| subject   =
| qualifier = 与[[苏州轨道交通]]相关
| category  = 苏州轨道交通小作品
| name = Template:Szmetro-stub
}}<noinclude>
[[Category:铁路小作品模板|S]]
[[Category:苏州地铁小作品|*]]
</noinclude>`;
	const root = Parser.parse(source);
	createQiuwenCategoryRedirectRewrite('Category:苏州轨道交通小作品', '苏州地铁小作品', new Set(['苏州轨道交通小作品']))
		.apply(root, 'Template:Szmetro-stub');
	assert.equal(root.toString(), source.replace('= 苏州轨道交通小作品', '= 苏州地铁小作品'));
});

it('rewrites only matching effective literal Asbox category parameters, even with gaps in numbering', () => {
	const source = `{{Asbox|category=旧分类|category=保留|category2= 舊<!--注释-->分類 |category20=旧分类
|category3={{dynamic|旧分类}}|category4=|category5=旧分类，其他|Category6=旧分类|categoryX=旧分类|tempsort20=旧分类|subject=旧分类}}
{{Other|category2=旧分类}}
{{Other|a={{Asbox|category=旧分类}}|a=overridden}}`;
	const root = Parser.parse(source);
	updateQiuwenTemplates(root, '新分类', new Set(['旧分类', '舊分類']));
	assert.equal(root.toString(), source
		.replace('舊<!--注释-->分類', '新<!--注释-->分类')
		.replace('category20=旧分类', 'category20=新分类'));
});
