import assert from 'node:assert/strict';
import { it } from 'node:test';
import Parser from 'wikiparser-node';
import { categoryName } from '#lib/wiki/categoryParameters.ts';
import { updateCmTemplates, updateZhTemplates } from '#moegirl/lib/category-redirect-rules.ts';

function variants(...names: string[]): Set<string> {
	return new Set(names.map((name) => {
		const normalized = categoryName(name);
		assert.ok(normalized);
		return normalized;
	}));
}

it('updates Moegirl Cate and MoePoint parameters without changing positions, labels or comments', () => {
	const root = Parser.parse(`{{Cate|旧分类| <!--旧分类-->旧<!--注释-->分类 |other=旧分类}}
{{Cate|标签|分类:旧分类|模板:旧分类}}
{{Cate|标签|2=旧分类|2=实际分类}}
{{萌点|旧分类|旧分类，黑幕|旧分类,{{lang|en|A,B}},b|旧分类,新{{=}}分类,b|旧分类,新<!--保留--> {{=}}分类}}
{{萌點|其他分类}}`);
	updateZhTemplates(root, '新=分类', variants('旧分类', '模板:旧分类'));
	assert.equal(root.toString(), `{{Cate|旧分类| <!--旧分类-->新<!--注释-->{{=}}分类 |other=旧分类}}
{{Cate|标签|分类:旧分类|新{{=}}分类}}
{{Cate|标签|2=旧分类|2=实际分类}}
{{萌点|新{{=}}分类,旧分类|新{{=}}分类,旧分类，黑幕|新{{=}}分类,{{lang|en|A,B}},b|新{{=}}分类,b|新{{=}}分类,新<!--保留--> {{=}}分类}}
{{萌點|其他分类}}`);
	const reparsed = Parser.parse(root.toString());
	updateZhTemplates(reparsed, '目标分类', variants('新=分类'));
	assert.match(reparsed.toString(), /\{\{萌点\|目标分类,旧分类\|目标分类,旧分类，黑幕\|目标分类,\{\{lang\|en\|A,B\}\},b/);

	const multiline = Parser.parse('{{萌点\n|旧分类\n|旧分类 ,黑幕\n|其他\n}}');
	updateZhTemplates(multiline, '新分类', variants('旧分类'));
	assert.equal(multiline.toString(), '{{萌点\n|新分类,旧分类\n|新分类,旧分类 ,黑幕\n|其他\n}}');
});

it('keeps MoePoint category comments before an automatically inserted display name', () => {
	const root = Parser.parse(`{{萌点
| 很长的旧<!--分类说明-->分类名称<!--末尾-->
|旧{{=}}分类<!--逗号，=--> ，黑幕
|3=旧=分类<!--分类说明-->
}}`);
	updateZhTemplates(root, '新=名', variants('很长的旧分类名称', '旧=分类'));
	assert.equal(root.toString(), `{{萌点
| 新{{=}}名<!--分类说明--><!--末尾-->,很长的旧分类名称
|新{{=}}名<!--逗号，=-->,旧{{=}}分类 ，黑幕
|3=新=名<!--分类说明-->,旧=分类
}}`);
});

it('rewrites only voice actor categories whose targets retain the suffix', () => {
	const root = Parser.parse('{{信息|声优= <!--旧演员-->旧<!--中间-->演员 }} {{信息|配音=旧演员}}');
	const original = root.toString();
	updateZhTemplates(root, '其他分类', variants('旧演员配音角色'));
	assert.equal(root.toString(), original);
	updateZhTemplates(root, '甲=乙配音角色', variants('旧演员配音角色'));
	assert.equal(root.toString(), '{{信息|声优= <!--旧演员-->甲<!--中间-->=乙 }} {{信息|配音=甲=乙}}');
});

it('updates Commons series and character templates including their first positional argument', () => {
	const root = Parser.parse(`{{作品|模板:旧系列|旧_系列|more=旧 系列}}
{{作品相关文件|1=旧 系列|2=分类:旧系列}} {{作品|旧 系列}}
{{虚拟角色/作|旧作品|more=旧作品}} {{虛擬角色/作|旧<!--对象-->作品|其他作品}}`);
	updateCmTemplates(root, '新=系列', variants('模板:旧系列', '旧 系列'));
	updateCmTemplates(root, '甲=乙角色', variants('旧作品角色'));
	assert.equal(root.toString(), `{{作品|新{{=}}系列|新{{=}}系列|more=旧 系列}}
{{作品相关文件|1=新=系列|2=分类:旧系列}} {{作品|新{{=}}系列}}
{{虚拟角色/作|甲{{=}}乙|more=旧作品}} {{虛擬角色/作|甲<!--对象-->{{=}}乙|其他作品}}`);
});
